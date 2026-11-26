import { ACTIVE_PAYMENT_WHERE, readInvoiceBalance } from '../../common/finance/billing';
import { readIssuedInvoices } from '../../common/finance/dashboard-read';
import { sumMoney } from '../../common/finance/financial-read';
import { financeReadTransaction, readTreasuryAccounts } from '../../common/finance/treasury';
import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, Role, SourceMouvementFinance, TypeMouvementFinance } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { FinancePermissionService } from '../finance/finance-permission.service';

// An empty, successfully loaded set sums to zero. Missing/invalid amounts do not.
const num = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
};
const sum = (values: readonly (number | null)[]): number | null =>
  values.some(value => value === null) ? null : num(values.reduce<number>((total, value) => total + value!, 0));
const remaining = (amount: number | null, paid: number | null) =>
  amount === null || paid === null ? null : Math.max(amount - paid, 0);

function day(value: string, end: boolean) {
  const date = new Date(value + (end ? 'T23:59:59.999Z' : 'T00:00:00.000Z'));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException('Dates invalides. Format attendu : AAAA-MM-JJ.');
  }
  return date;
}

@Injectable()
export class DashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: FinancePermissionService,
  ) {}

  async getSummary(role: Role, startDateParam?: string, endDateParam?: string) {
    const now = new Date();
    const startDate = startDateParam !== undefined ? day(startDateParam, false)
      : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const endDate = endDateParam !== undefined ? day(endDateParam, true) : now;
    if (startDate > endDate) throw new BadRequestException('La date de début doit être antérieure à la date de fin.');

    const canViewFinance = this.permissions.canViewFinance(role);
    const canViewCaisses = canViewFinance && this.permissions.canViewCaisses(role);
    const canViewMouvements = canViewFinance && this.permissions.canViewMouvements(role);
    const capabilities = { canViewFinance, canViewCaisses, canViewMouvements };
    // FINANCE F04.7.2d — ONE RepeatableRead snapshot for EVERY figure of the answer (operational counts
    // included), read SEQUENTIALLY on its transaction client: no Promise.all on that connection, no read
    // through the global client, no nested transaction (readTreasuryAccounts and readIssuedInvoices receive
    // the same client). Access is decided before (role capabilities, no database read): a profile without
    // Finance capabilities reads the operational counts only, in the same kind of snapshot.
    const sevenDaysLater = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const optional = async <T>(enabled: boolean, read: () => Promise<T[]>): Promise<T[]> => (enabled ? read() : []);
    const snapshot = await financeReadTransaction(this.prisma, async tx => {
      const clientsTotal = await tx.client.count({ where: { createdAt: { gte: startDate, lte: endDate } } });
      const clientsActifs = await tx.client.count({ where: { createdAt: { gte: startDate, lte: endDate }, dossiers: { some: { statut: 'EN_COURS' } } } });
      const dossiersActifs = await tx.dossier.count({ where: { statut: 'EN_COURS' } });
      const echeancesSemaine = await tx.evenement.count({ where: { start: { gte: now, lte: sevenDaysLater } } });
      const counts = { clientsTotal, clientsActifs, dossiersActifs, echeancesSemaine };
      // No financial query or secondary projection for users without Finance capabilities.
      if (!canViewFinance) return { counts, finance: null };
      // FINANCE F04.7.2b — entries and exits from ONE read split by type; issued invoices from ONE targeted
      // statement (invoiceJsonSql, exactly the inputs of readInvoiceBalance).
      const flows = await optional(canViewMouvements, () => tx.mouvementFinance.findMany({
        where: { type: { in: [TypeMouvementFinance.ENTREE, TypeMouvementFinance.SORTIE] }, date: { gte: startDate, lte: endDate } },
        select: { type: true, montant: true, date: true, source: true, caisse: { select: { devise: true } } },
      }));
      const paiementsLegacy = await optional(canViewMouvements, () => tx.paiement.findMany({
        where: { mouvementFinanceId: null, datePaiement: { gte: startDate, lte: endDate } },
        select: { montant: true, datePaiement: true },
      }));
      const provisionsLegacy = await optional(canViewMouvements, () => tx.provision.findMany({
        where: { mouvementFinanceId: null, datePaiement: { gte: startDate, lte: endDate } },
        select: { montant: true, datePaiement: true },
      }));
      const caisses = await optional(canViewCaisses, () => readTreasuryAccounts(tx));
      const factures = await readIssuedInvoices(tx);
      const paiements = await optional(canViewMouvements, () => tx.paiement.findMany({
        // FINANCE F04.4 — "derniers paiements": payments in force only (same rule as billing.ts).
        where: { datePaiement: { gte: startDate, lte: endDate }, ...ACTIVE_PAYMENT_WHERE },
        orderBy: { datePaiement: 'desc' }, take: 7,
        select: { id: true, montant: true, datePaiement: true,
          facture: { select: { numero: true, client: { select: { nom: true } } } } },
      }));
      return { counts, finance: { flows, paiementsLegacy, provisionsLegacy, caisses, factures, paiements } };
    });
    const { clientsTotal, clientsActifs, dossiersActifs, echeancesSemaine } = snapshot.counts;
    const operational = {
      dossiersActifs, echeancesSemaine,
      clients: { total: clientsTotal, actifs: clientsActifs, inactifs: clientsTotal - clientsActifs },
      periode: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
      permissions: capabilities,
    };
    if (!snapshot.finance) return operational;
    const { flows, paiementsLegacy, provisionsLegacy, caisses, factures, paiements } = snapshot.finance;
    const movements: (typeof flows)[number][] = flows;
    const entrees = movements.filter(row => row.type === TypeMouvementFinance.ENTREE);
    const sorties = movements.filter(row => row.type === TypeMouvementFinance.SORTIE);

    // Preserve the existing historical inclusion rules; reconciliation belongs to F3.
    // FINANCE F04.2 — a counter-entry is not a receipt or an expense: the reversal of an entry (a
    // SORTIE) is a negative receipt, the reversal of an exit (an ENTREE) a negative expense, dated on
    // its own effective date. +180 000 then its reversal → receipts 0, expenses 0.
    const reversal = (row: { source: SourceMouvementFinance }) => row.source === SourceMouvementFinance.CONTRE_PASSATION;
    const negative = (row: { date: Date; montant: Prisma.Decimal }) => ({ date: row.date, montant: new Prisma.Decimal(row.montant).negated() });
    const cashIn = [
      ...entrees.filter(row => !reversal(row)).map(row => ({ date: row.date, montant: row.montant })),
      ...sorties.filter(reversal).map(negative),
      ...paiementsLegacy.map(row => ({ date: row.datePaiement, montant: row.montant })),
      ...provisionsLegacy.map(row => ({ date: row.datePaiement, montant: row.montant })),
    ];
    const cashOut = [
      ...sorties.filter(row => !reversal(row)).map(row => ({ date: row.date, montant: row.montant })),
      ...entrees.filter(reversal).map(negative),
    ];
    const accountCurrencies = new Set(caisses.map(row => row.devise));
    const deviseSolde = !caisses.length ? 'XOF' : accountCurrencies.size === 1 && /^[A-Z]{3}$/.test(caisses[0].devise) ? caisses[0].devise : null;
    const balances: Awaited<ReturnType<typeof readTreasuryAccounts>> = caisses;
    const soldeGlobal = deviseSolde ? balances.reduce<Prisma.Decimal>((total, row) => total.plus(row.solde), new Prisma.Decimal(0)) : null;
    const outstanding = sumMoney(factures.map(row => readInvoiceBalance(row).solde));
    const impayes = outstanding === null ? null : Number(outstanding);

    // Cards and chart use the same rows and inclusive UTC bounds, including multi-year periods.
    const series = (rows: typeof cashIn, available: boolean) => {
      const buckets = new Map<string, { month: string; total: Prisma.Decimal }>();
      const cursor = new Date(startDate);
      cursor.setUTCDate(1);
      while (cursor <= endDate) {
        const key = cursor.toISOString().slice(0, 7);
        buckets.set(key, { month: cursor.toLocaleDateString('fr-FR', { month: 'short', year: 'numeric', timeZone: 'UTC' }), total: new Prisma.Decimal(0) });
        cursor.setUTCMonth(cursor.getUTCMonth() + 1);
      }
      if (!available) return [...buckets.values()].map(row => ({ ...row, total: null }));
      for (const row of rows) {
        const bucket = buckets.get(row.date.toISOString().slice(0, 7));
        if (bucket) bucket.total = bucket.total.plus(row.montant);
      }
      return [...buckets.values()].map(row => ({ ...row, total: row.total.toNumber() }));
    };
    const warnings: string[] = [];
    const flowCurrencies = new Set([...entrees, ...sorties].map(row => row.caisse.devise));
    const deviseFlux = paiementsLegacy.length || provisionsLegacy.length ? null : flowCurrencies.size === 0 ? 'XOF' : flowCurrencies.size === 1 && /^[A-Z]{3}$/.test([...flowCurrencies][0]) ? [...flowCurrencies][0] : null;
    if ((canViewCaisses && !deviseSolde) || (canViewMouvements && !deviseFlux)) warnings.push('Total indisponible : les devises sont différentes ou non confirmées. Les montants ne sont pas convertis ni additionnés.');
    const currencies = new Set([
      ...caisses.map(row => row.devise),
      ...entrees.map(row => row.caisse.devise),
      ...sorties.map(row => row.caisse.devise),
    ]);
    if ([...currencies].some(currency => currency !== 'XOF')) {
      warnings.push('Les agrégats historiques peuvent mélanger des devises ou libellés monétaires différents, notamment FCFA et XOF. Aucune conversion appliquée ; clarification prévue en F2.');
    }
    if (paiementsLegacy.length || provisionsLegacy.length) {
      warnings.push('Les encaissements incluent des paiements ou provisions historiques sans mouvement lié : leur devise et leur rapprochement restent à vérifier en F3.');
    }
    return {
      ...operational,
      impayes,
      ...(canViewCaisses ? { soldeGlobal: soldeGlobal?.toNumber() ?? null, deviseSolde } : {}),
      ...(canViewMouvements ? {
        totalEntrees: deviseFlux ? cashIn.reduce((total, row) => total.plus(row.montant), new Prisma.Decimal(0)).toNumber() : null,
        totalSorties: deviseFlux ? cashOut.reduce((total, row) => total.plus(row.montant), new Prisma.Decimal(0)).toNumber() : null,
        deviseFlux,
        entreesParMois: series(cashIn, !!deviseFlux), sortiesParMois: series(cashOut, !!deviseFlux),
        derniersPaiements: paiements.map(row => ({
          id: row.id, montant: num(row.montant), datePaiement: row.datePaiement,
          numero: row.facture.numero, client: row.facture.client.nom,
        })),
      } : {}),
      avertissementsFinanciers: warnings,
    };
  }
}
