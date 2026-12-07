import { ACTIVE_PAYMENT_WHERE, readInvoiceBalance } from '../../common/finance/billing';
import { readIssuedInvoices } from '../../common/finance/dashboard-read';
import { sumMoney } from '../../common/finance/financial-read';
import { BUSINESS_TIME_ZONE, businessMonth, businessYearBounds, MAX_FLOW_YEAR, MIN_FLOW_YEAR, monthlyTreasuryFlows, parseFlowYear, splitTreasuryFlows } from '../../common/finance/treasury-flows';
import { financeReadTransaction, readTreasuryAccounts } from '../../common/finance/treasury';
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, TypeMouvementFinance } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { PERMISSIONS } from '../../common/authorization/permissions';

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
    // PERM-03.4 — central authorization is MANDATORY (fail-closed). Statistics follow the permissions of the actor read from the
    // database; a global statistic never opens the individual resources it counts.
    private readonly authorization: AuthorizationService,
  ) {}

  /**
   * DASH-01 — entries and exits of one business year, month by month (January to December), from treasury
   * movements only, dated by their business date in Africa/Abidjan. Same permission as the former chart.
   */
  async getAnnualFlows(userId: string | undefined, yearParam?: string) {
    // Monthly entries/exits chart: principal and accountant only.
    const chartActor = await this.authorization.actor(userId);
    if (!this.authorization.can(chartActor, PERMISSIONS.DASHBOARD_FINANCE_CHART)) throw new ForbiddenException('Consultation des flux financiers non autorisée.');
    const now = new Date();
    const year = parseFlowYear(yearParam, now);
    if (year === null) throw new BadRequestException(`Année invalide. Format attendu : AAAA, entre ${MIN_FLOW_YEAR} et ${MAX_FLOW_YEAR}.`);
    const { start, end } = businessYearBounds(year);
    const inYear = { gte: start, lt: end };
    const read = await financeReadTransaction(this.prisma, async tx => {
      const movements = await tx.mouvementFinance.findMany({
        where: { type: { in: [TypeMouvementFinance.ENTREE, TypeMouvementFinance.SORTIE] }, date: inYear },
        select: { type: true, montant: true, date: true, source: true, caisse: { select: { devise: true } } },
      });
      const bounds = await tx.mouvementFinance.aggregate({ where: { type: { in: [TypeMouvementFinance.ENTREE, TypeMouvementFinance.SORTIE] } }, _min: { date: true }, _max: { date: true } });
      const paiementsSansMouvement = await tx.paiement.count({ where: { mouvementFinanceId: null, datePaiement: inYear } });
      const provisionsSansMouvement = await tx.provision.count({ where: { mouvementFinanceId: null, datePaiement: inYear } });
      return { movements, bounds, paiementsSansMouvement, provisionsSansMouvement };
    });
    const currencies = new Set(read.movements.map(row => row.caisse.devise));
    const devise = currencies.size === 0 ? 'XOF' : currencies.size === 1 && /^[A-Z]{3}$/.test([...currencies][0]) ? [...currencies][0] : null;
    const current = businessMonth(now).year;
    const first = Math.max(MIN_FLOW_YEAR, Math.min(current, year, read.bounds._min.date ? businessMonth(read.bounds._min.date).year : current));
    const last = Math.min(MAX_FLOW_YEAR, Math.max(current, year, read.bounds._max.date ? businessMonth(read.bounds._max.date).year : current));
    return {
      annee: year,
      anneesDisponibles: Array.from({ length: last - first + 1 }, (_, index) => last - index),
      fuseau: BUSINESS_TIME_ZONE,
      devise,
      ...monthlyTreasuryFlows(year, read.movements, devise !== null),
      // Historical records without a movement moved no recorded cash: reported, never added.
      historiqueSansMouvement: { paiements: read.paiementsSansMouvement, provisions: read.provisionsSansMouvement },
    };
  }

  async getSummary(userId: string | undefined, startDateParam?: string, endDateParam?: string) {
    const actor = await this.authorization.actor(userId);
    const now = new Date();
    const startDate = startDateParam !== undefined ? day(startDateParam, false)
      : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const endDate = endDateParam !== undefined ? day(endDateParam, true) : now;
    if (startDate > endDate) throw new BadRequestException('La date de début doit être antérieure à la date de fin.');

    // Global statistics (dossiers: principal, lawyers, accountant; clients: principal, accountant, secretariat); every other
    // profile counts only what its own permissions reach. Financial figures: principal and accountant for the cabinet;
    // an ordinary lawyer only the dossiers he is assigned to (no cash balance, no flows, no cabinet-wide aggregate).
    const globalDossiers = this.authorization.hasGlobal(actor, PERMISSIONS.DASHBOARD_DOSSIER_STATS_GLOBAL);
    const globalClients = this.authorization.hasGlobal(actor, PERMISSIONS.DASHBOARD_CLIENT_STATS_GLOBAL);
    const financeGlobal = this.authorization.hasGlobal(actor, PERMISSIONS.DASHBOARD_FINANCE_GLOBAL);
    const assignedFinanceIds = !financeGlobal && this.authorization.holds(actor, PERMISSIONS.INVOICE_READ)
      ? await this.authorization.financeDossierIds(actor, PERMISSIONS.INVOICE_READ) : null;
    const canViewFinance = financeGlobal || assignedFinanceIds !== null;
    const canViewCaisses = financeGlobal;
    const canViewMouvements = financeGlobal;
    const canViewPayments = financeGlobal || assignedFinanceIds !== null;
    const capabilities = { canViewFinance, canViewCaisses, canViewMouvements };
    const dossierScope: Prisma.DossierWhereInput = globalDossiers ? {} : this.authorization.assignedDossierWhere(actor);
    const clientScope = globalClients ? {} : this.authorization.clientScopeWhere(actor, PERMISSIONS.CLIENT_READ);
    const eventScope: Prisma.EvenementWhereInput = { OR: [
      this.authorization.hasGlobal(actor, PERMISSIONS.EVENT_GENERAL_READ) ? { dossierId: null } : { dossierId: null, participants: { some: { userId: actor.id } } },
      { dossierId: { not: null }, dossier: this.authorization.dossierScopeWhere(actor, PERMISSIONS.EVENT_DOSSIER_READ) },
    ] };
    // FINANCE F04.7.2d — ONE RepeatableRead snapshot for EVERY figure of the answer (operational counts
    // included), read SEQUENTIALLY on its transaction client: no Promise.all on that connection, no read
    // through the global client, no nested transaction (readTreasuryAccounts and readIssuedInvoices receive
    // the same client). Access is decided before (role capabilities, no database read): a profile without
    // Finance capabilities reads the operational counts only, in the same kind of snapshot.
    const sevenDaysLater = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const optional = async <T>(enabled: boolean, read: () => Promise<T[]>): Promise<T[]> => (enabled ? read() : []);
    const snapshot = await financeReadTransaction(this.prisma, async tx => {
      const clientsTotal = await tx.client.count({ where: { AND: [{ createdAt: { gte: startDate, lte: endDate } }, clientScope] } });
      const clientsActifs = await tx.client.count({ where: { AND: [{ createdAt: { gte: startDate, lte: endDate }, dossiers: { some: { statut: 'EN_COURS' } } }, clientScope] } });
      const dossiersActifs = await tx.dossier.count({ where: { AND: [{ statut: 'EN_COURS' }, dossierScope] } });
      const echeancesSemaine = await tx.evenement.count({ where: { AND: [{ start: { gte: now, lte: sevenDaysLater } }, eventScope] } });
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
      const allIssued = await readIssuedInvoices(tx);
      // Ordinary lawyer: only the invoices (and payments) of his assigned dossiers.
      const allowedInvoiceIds = assignedFinanceIds === null ? null : new Set((await tx.facture.findMany({
        where: { dossierId: { in: assignedFinanceIds }, statut: { not: 'BROUILLON' } }, select: { id: true } })).map(row => row.id));
      const factures = allowedInvoiceIds ? allIssued.filter(row => allowedInvoiceIds.has((row as { id: string }).id)) : allIssued;
      const paiements = await optional(canViewPayments, () => tx.paiement.findMany({
        // FINANCE F04.4 — "derniers paiements": payments in force only (same rule as billing.ts).
        where: { datePaiement: { gte: startDate, lte: endDate }, ...ACTIVE_PAYMENT_WHERE, ...(assignedFinanceIds === null ? {} : { facture: { dossierId: { in: assignedFinanceIds } } }) },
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
    // FINANCE F04.2 — counter-entries neutralise the flow they reverse (splitTreasuryFlows):
    // +180 000 then its reversal → receipts 0, expenses 0.
    const signed = splitTreasuryFlows(movements);
    const cashIn = [
      ...signed.entrees,
      ...paiementsLegacy.map(row => ({ date: row.datePaiement, montant: row.montant })),
      ...provisionsLegacy.map(row => ({ date: row.datePaiement, montant: row.montant })),
    ];
    const cashOut = signed.sorties;
    const accountCurrencies = new Set(caisses.map(row => row.devise));
    const deviseSolde = !caisses.length ? 'XOF' : accountCurrencies.size === 1 && /^[A-Z]{3}$/.test(caisses[0].devise) ? caisses[0].devise : null;
    const balances: Awaited<ReturnType<typeof readTreasuryAccounts>> = caisses;
    const soldeGlobal = deviseSolde ? balances.reduce<Prisma.Decimal>((total, row) => total.plus(row.solde), new Prisma.Decimal(0)) : null;
    // DASH-01 — `impayes` stays the complete total (null as soon as one issued invoice cannot be read with
    // certainty). `impayesDetail` adds the exact sum of the determinable balances and says how many
    // invoices are left out: a partial figure is announced as partial, an unknown is never turned into zero.
    const soldes = factures.map(row => readInvoiceBalance(row).solde);
    const determinables = soldes.filter((value): value is string => value !== null);
    const nonDeterminables = soldes.length - determinables.length;
    const outstanding = nonDeterminables ? null : sumMoney(determinables);
    const impayes = outstanding === null ? null : Number(outstanding);
    const impayesDetail = {
      montantExact: nonDeterminables && !determinables.length ? null : sumMoney(determinables),
      facturesPrisesEnCompte: determinables.length,
      facturesNonDeterminables: nonDeterminables,
      complet: nonDeterminables === 0,
    };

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
      impayesDetail,
      ...(canViewCaisses ? { soldeGlobal: soldeGlobal?.toNumber() ?? null, deviseSolde } : {}),
      ...(canViewMouvements ? {
        totalEntrees: deviseFlux ? cashIn.reduce((total, row) => total.plus(row.montant), new Prisma.Decimal(0)).toNumber() : null,
        totalSorties: deviseFlux ? cashOut.reduce((total, row) => total.plus(row.montant), new Prisma.Decimal(0)).toNumber() : null,
        deviseFlux,
        entreesParMois: series(cashIn, !!deviseFlux), sortiesParMois: series(cashOut, !!deviseFlux),
      } : {}),
      ...(canViewPayments ? {
        derniersPaiements: paiements.map(row => ({
          id: row.id, montant: num(row.montant), datePaiement: row.datePaiement,
          numero: row.facture.numero, client: row.facture.client.nom,
        })),
      } : {}),
      avertissementsFinanciers: warnings,
    };
  }
}
