import { BadRequestException } from '@nestjs/common';
import { decodeCursor, encodeCursor } from '../pagination/keyset';
import { isCancelledCash, paymentCancellation } from './billing';
import { exactMoney } from './financial-read';
import type { ImputationHistoryRecord } from './imputation-history';
import type { readDossierFinance } from '../../modules/dossiers/dossier-finance-read';

// DEV-08 — consolidated history of the financial operations of a client (all dossiers), built ONLY from the
// recorded dossier consolidations (readDossierFinance) and the withdrawn-imputation history. Nothing is
// recomputed or converted: XOF is the only accounting currency.
//
// No double counting: every row says whether it IS a real encashment (`compteDansEncaissements`).
//  - a payment / provision / direct opening fee that is active and confirmed counts once;
//  - a cancelled operation stays listed but no longer counts (its cancellation row is informational);
//  - an imputation / withdrawal is an allocation of an existing provision, never an encashment;
//  - an opening fee billed through an invoice is already in that invoice's payments.

export const LEDGER_OPERATION_TYPES = ['PAIEMENT', 'PROVISION', 'FRAIS_OUVERTURE', 'IMPUTATION', 'RETRAIT_IMPUTATION', 'ANNULATION'] as const;
export type LedgerOperationType = (typeof LEDGER_OPERATION_TYPES)[number];

export type LedgerStatus = 'CONFIRME' | 'A_VERIFIER' | 'ANNULE' | 'ACTIVE' | 'RETIRE' | 'INCLUS_FACTURE' | 'ANNULATION';

export type LedgerOperation = {
  id: string;
  type: LedgerOperationType;
  nature: string;
  date: Date;
  dossier: { id: string; reference: string };
  reference: string | null;
  facture: { id: string; numero: string } | null;
  recu: { id: string; numero: string } | null;
  montant: string | null;
  devise: 'XOF';
  moyenPaiement: string | null;
  statut: LedgerStatus;
  compteDansEncaissements: boolean;
  motif: string | null;
  auteur: string | null;
  note: string | null;
};

export const DEFAULT_LEDGER_PAGE_SIZE = 10;
export const MAX_LEDGER_PAGE_SIZE = 50;

export type LedgerQuery = { dossierId?: string; du?: string; au?: string; type?: string; limit?: string | number; cursor?: string };
export type ParsedLedgerQuery = { dossierId: string | null; from: Date | null; to: Date | null; type: LedgerOperationType | null; limit: number; cursor: { at: Date; id: string } | null };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function day(value: string | undefined, end: boolean): Date | null {
  if (value === undefined || value === '') return null;
  if (!DAY.test(value)) throw new BadRequestException('Période invalide : utilisez des dates au format AAAA-MM-JJ.');
  // Abidjan is UTC+0: the calendar day is the UTC day.
  const date = new Date(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new BadRequestException('Période invalide : date inexistante.');
  return date;
}

function integer(value: string | number | undefined, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined || value === '') return fallback;
  const number = typeof value === 'number' ? value : /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(number) || number < min || number > max) throw new BadRequestException(`${label} invalide.`);
  return number;
}

export function parseLedgerQuery(query: LedgerQuery = {}): ParsedLedgerQuery {
  const from = day(query.du, false), to = day(query.au, true);
  if (from && to && from.getTime() > to.getTime()) throw new BadRequestException('La date de début doit précéder la date de fin.');
  const type = query.type === undefined || query.type === '' ? null : query.type;
  if (type !== null && !(LEDGER_OPERATION_TYPES as readonly string[]).includes(type)) throw new BadRequestException('Type d’opération invalide.');
  return {
    dossierId: query.dossierId?.trim() || null, from, to, type: type as LedgerOperationType | null,
    limit: integer(query.limit, DEFAULT_LEDGER_PAGE_SIZE, 1, MAX_LEDGER_PAGE_SIZE, 'Taille de page'),
    // DEV-12 — keyset cursor (date, id) instead of an offset: a new operation between two pages can neither repeat nor skip a row.
    cursor: query.cursor ? decodeCursor(query.cursor) : null,
  };
}

type Consolidation = ReturnType<typeof readDossierFinance>;
type LedgerDossier = {
  id: string; reference: string;
  fraisOuverture: null | {
    id: string; statut: string; montant: unknown; datePaiement: Date | null; createdAt: Date; factureId: string | null;
    mouvementFinance: (Parameters<typeof paymentCancellation>[0] & { description?: string | null }) | null;
  };
};

const negative = (amount: string | null) => (amount === null ? null : amount.startsWith('-') ? amount.slice(1) : `-${amount}`);

/** Every operation of the given dossiers (unsorted order is irrelevant: sorted most recent first, stable). */
export function buildLedgerOperations(
  scopes: readonly { dossier: LedgerDossier; consolidation: Consolidation }[],
  withdrawn: readonly (ImputationHistoryRecord & { dossierId?: string })[],
): LedgerOperation[] {
  const rows: LedgerOperation[] = [];
  const dossierOf = new Map(scopes.map(({ dossier }) => [dossier.id, { id: dossier.id, reference: dossier.reference }]));
  const base = (dossierId: string) => dossierOf.get(dossierId)!;

  for (const { dossier, consolidation } of scopes) {
    const where = base(dossier.id);
    const invoiceNumber = new Map(consolidation.factures.map((invoice) => [invoice.id, invoice.numero]));

    for (const invoice of consolidation.factures) {
      for (const payment of invoice.paiements) {
        const cancelled = payment.annule === true;
        rows.push({
          id: `PAIEMENT:${payment.id}`, type: 'PAIEMENT', nature: 'Règlement de facture', date: payment.date, dossier: where,
          reference: invoice.numero, facture: { id: invoice.id, numero: invoice.numero }, recu: payment.recu ? { id: payment.recu.id, numero: payment.recu.numero } : null,
          montant: payment.montant, devise: 'XOF', moyenPaiement: payment.moyenPaiement ?? null,
          statut: cancelled ? 'ANNULE' : payment.encaissementConfirme ? 'CONFIRME' : 'A_VERIFIER',
          compteDansEncaissements: !cancelled && payment.encaissementConfirme === true, motif: null, auteur: null, note: payment.note ?? null,
        });
        if (cancelled && payment.annulation) rows.push(cancellationRow(`PAIEMENT:${payment.id}`, 'Annulation d’un règlement', where, payment.annulation, payment.montant, invoice.numero, { id: invoice.id, numero: invoice.numero }, payment.recu));
      }
    }

    for (const provision of consolidation.provisions) {
      const cancelled = provision.annule === true;
      rows.push({
        id: `PROVISION:${provision.id}`, type: 'PROVISION', nature: 'Provision', date: provision.date, dossier: where,
        reference: provision.recu?.numero ?? null, facture: null, recu: provision.recu ? { id: provision.recu.id, numero: provision.recu.numero } : null,
        montant: provision.montantInitial, devise: 'XOF', moyenPaiement: provision.moyenPaiement ?? null,
        statut: cancelled ? 'ANNULE' : provision.encaissementConfirme ? 'CONFIRME' : 'A_VERIFIER',
        compteDansEncaissements: !cancelled && provision.encaissementConfirme === true, motif: null, auteur: null, note: provision.note ?? null,
      });
      if (cancelled && provision.annulation) rows.push(cancellationRow(`PROVISION:${provision.id}`, 'Annulation d’une provision', where, provision.annulation, provision.montantInitial, provision.recu?.numero ?? null, null, provision.recu));
      for (const allocation of provision.imputations) {
        const number = invoiceNumber.get(allocation.factureId) ?? null;
        rows.push({
          id: `IMPUTATION:${allocation.id}`, type: 'IMPUTATION', nature: 'Imputation de provision sur facture', date: allocation.dateImputation, dossier: where,
          reference: number, facture: number ? { id: allocation.factureId, numero: number } : null, recu: null,
          montant: allocation.montant, devise: 'XOF', moyenPaiement: null, statut: 'ACTIVE', compteDansEncaissements: false,
          motif: null, auteur: allocation.auteur?.name ?? null, note: null,
        });
      }
    }

    const fee = dossier.fraisOuverture;
    const feeInfo = consolidation.fraisOuverture;
    if (fee && fee.statut === 'PAYE' && feeInfo) {
      const cash = fee.mouvementFinance;
      const cancelled = isCancelledCash(cash);
      const viaInvoice = !!fee.factureId;
      rows.push({
        id: `FRAIS_OUVERTURE:${fee.id}`, type: 'FRAIS_OUVERTURE', nature: 'Frais d’ouverture de dossier', date: fee.datePaiement ?? fee.createdAt, dossier: where,
        reference: feeInfo.recu?.numero ?? feeInfo.facture?.numero ?? null, facture: feeInfo.facture, recu: feeInfo.recu ? { id: feeInfo.recu.id, numero: feeInfo.recu.numero } : null,
        montant: feeInfo.montant, devise: 'XOF', moyenPaiement: feeInfo.moyenPaiement,
        statut: cancelled ? 'ANNULE' : viaInvoice ? 'INCLUS_FACTURE' : feeInfo.encaissement === 'DIRECT' ? 'CONFIRME' : 'A_VERIFIER',
        compteDansEncaissements: !cancelled && !viaInvoice && feeInfo.encaissement === 'DIRECT', motif: null, auteur: null, note: cash?.description ?? null,
      });
      const cancellation = paymentCancellation(cash);
      if (cancelled && cancellation) rows.push(cancellationRow(`FRAIS_OUVERTURE:${fee.id}`, 'Annulation des frais d’ouverture', where, cancellation, feeInfo.montant, feeInfo.recu?.numero ?? null, null, feeInfo.recu));
    }
  }

  for (const entry of withdrawn) {
    const dossierId = entry.provision?.dossierId ?? entry.dossierId;
    const where = dossierId ? dossierOf.get(dossierId) : undefined;
    if (!where) continue;
    const amount = exactMoney(entry.montant as never);
    const number = entry.facture?.numero ?? null;
    const invoice = entry.facture ? { id: entry.facture.id, numero: entry.facture.numero } : null;
    rows.push({
      id: `IMPUTATION:${entry.id}`, type: 'IMPUTATION', nature: 'Imputation de provision sur facture', date: entry.dateImputation, dossier: where,
      reference: number, facture: invoice, recu: null, montant: amount, devise: 'XOF', moyenPaiement: null, statut: 'RETIRE', compteDansEncaissements: false,
      motif: null, auteur: entry.createdBy?.name ?? null, note: null,
    });
    rows.push({
      id: `RETRAIT_IMPUTATION:${entry.id}`, type: 'RETRAIT_IMPUTATION', nature: 'Retrait d’une imputation', date: entry.dateRetrait as Date, dossier: where,
      reference: number, facture: invoice, recu: null, montant: negative(amount), devise: 'XOF', moyenPaiement: null, statut: 'RETIRE', compteDansEncaissements: false,
      motif: entry.motifRetrait ?? null, auteur: entry.retraitPar?.name ?? null, note: null,
    });
  }

  // Most recent first; ties broken by id so that pages never overlap or skip.
  return rows.sort((a, b) => b.date.getTime() - a.date.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function cancellationRow(
  origin: string, nature: string, dossier: { id: string; reference: string },
  cancellation: { date: Date; motif: string | null; auteur: { name: string } | null }, amount: string | null, reference: string | null,
  facture: { id: string; numero: string } | null, recu: { id: string; numero: string } | null | undefined,
): LedgerOperation {
  return {
    id: `ANNULATION:${origin}`, type: 'ANNULATION', nature, date: cancellation.date, dossier, reference, facture, recu: recu ? { id: recu.id, numero: recu.numero } : null,
    montant: negative(amount), devise: 'XOF', moyenPaiement: null, statut: 'ANNULATION', compteDansEncaissements: false,
    motif: cancellation.motif, auteur: cancellation.auteur?.name ?? null, note: null,
  };
}

export function pageLedger(rows: readonly LedgerOperation[], query: ParsedLedgerQuery) {
  const kept = rows.filter((row) =>
    (!query.type || row.type === query.type)
    && (!query.from || row.date.getTime() >= query.from.getTime())
    && (!query.to || row.date.getTime() <= query.to.getTime()));
  // Rows are ordered by (date DESC, id ASC); the cursor is the last row of the previous page.
  const after = query.cursor
    ? kept.filter((row) => row.date.getTime() < query.cursor!.at.getTime() || (row.date.getTime() === query.cursor!.at.getTime() && row.id > query.cursor!.id))
    : kept;
  const operations = after.slice(0, query.limit);
  const hasMore = after.length > operations.length;
  const last = operations.at(-1);
  return {
    operations,
    pagination: { total: kept.length, limit: query.limit, hasMore, nextCursor: hasMore && last ? encodeCursor(last.date, last.id) : null },
  };
}
