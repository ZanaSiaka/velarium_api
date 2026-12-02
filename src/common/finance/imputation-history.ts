import { Prisma } from '../../../generated/prisma/client';
import { exactMoney } from './financial-read';

/**
 * FINANCE F04.5d — imputations of provisions: active rows and history are read SEPARATELY.
 * - Every financial calculation loads active rows only (ACTIVE_IMPUTATION_WHERE, see billing.ts);
 * - withdrawn rows (active = NULL) are history: read here, serialised for display, never passed to a
 *   calculation. A withdrawn imputation is immutable (database triggers, migration 20261126010000).
 */
export const ACTIVE_IMPUTATION_WHERE = { active: true } satisfies Prisma.ImputationProvisionWhereInput;
export const WITHDRAWN_IMPUTATION_WHERE = { active: null } satisfies Prisma.ImputationProvisionWhereInput;

/** Only the audit fields needed by the history (user identity limited to id + name). */
export const IMPUTATION_HISTORY_SELECT = {
  id: true, montant: true, dateImputation: true, dateRetrait: true, motifRetrait: true,
  facture: { select: { id: true, numero: true } },
  provision: { select: { id: true, dossierId: true } },
  createdBy: { select: { id: true, name: true } },
  retraitPar: { select: { id: true, name: true } },
} satisfies Prisma.ImputationProvisionSelect;

export type ImputationHistoryRecord = Prisma.ImputationProvisionGetPayload<{ select: typeof IMPUTATION_HISTORY_SELECT }>;

/**
 * Withdrawn imputations of a dossier, of provisions or of invoices (oldest withdrawal first).
 * `db` may be the pool client or a TRANSACTION client (FINANCE F04.7.2d: the invoice detail and the dossier
 * ledger read it in their RepeatableRead snapshot). Same selection and order as IMPUTATION_HISTORY_SELECT,
 * but its relations are read SEQUENTIALLY (one statement each, only when rows exist): Prisma loads the
 * relations of a `select` concurrently, which a transaction connection must not receive (pg@9).
 */
export async function readWithdrawnImputations(
  db: Prisma.TransactionClient,
  scope: { dossierId: string } | { dossierIds: readonly string[] } | { provisionIds: readonly string[] } | { factureIds: readonly string[] },
): Promise<ImputationHistoryRecord[]> {
  const where: Prisma.ImputationProvisionWhereInput = { ...WITHDRAWN_IMPUTATION_WHERE,
    ...('dossierId' in scope ? { provision: { is: { dossierId: scope.dossierId } } }
      : 'dossierIds' in scope ? { provision: { is: { dossierId: { in: [...scope.dossierIds] } } } }
      : 'provisionIds' in scope ? { provisionId: { in: [...scope.provisionIds] } }
      : { factureId: { in: [...scope.factureIds] } }) };
  const { facture, provision, createdBy, retraitPar, ...scalars } = IMPUTATION_HISTORY_SELECT;
  const rows = await db.imputationProvision.findMany({
    where, orderBy: [{ dateRetrait: 'asc' }, { id: 'asc' }],
    select: { ...scalars, factureId: true, provisionId: true, createdById: true, retraitParId: true },
  });
  if (!rows.length) return [];
  const ids = (values: readonly (string | null)[]) => [...new Set(values.filter((value): value is string => value !== null))];
  const invoices = new Map((await db.facture.findMany({ where: { id: { in: ids(rows.map(row => row.factureId)) } }, select: facture.select })).map(row => [row.id, row]));
  const provisions = new Map((await db.provision.findMany({ where: { id: { in: ids(rows.map(row => row.provisionId)) } }, select: provision.select })).map(row => [row.id, row]));
  const people = ids([...rows.map(row => row.createdById), ...rows.map(row => row.retraitParId)]);
  // Both people share one user read: the union of their projections (today both are id + name).
  const users = new Map((await db.user.findMany({ where: { id: { in: people } }, select: { ...createdBy.select, ...retraitPar.select } })).map(row => [row.id, row]));
  const usersOf = (userId: string | null) => (userId === null ? null : users.get(userId) ?? null);
  return rows.map(({ factureId, provisionId, createdById, retraitParId, ...row }) => ({
    ...row, facture: invoices.get(factureId)!, provision: provisions.get(provisionId)!, createdBy: usersOf(createdById)!, retraitPar: usersOf(retraitParId),
  }));
}

/**
 * History contract (F04.5d): original amount, invoice, provision, original author and date, author,
 * date and reason of the withdrawal. The internal withdrawal identifier (idempotency) is not exposed.
 */
export function serializeImputationHistory(row: ImputationHistoryRecord) {
  return {
    id: row.id,
    montant: Number(row.montant), montantExact: exactMoney(row.montant),
    facture: row.facture, provision: row.provision,
    auteurInitial: row.createdBy, dateImputation: row.dateImputation,
    retrait: { auteur: row.retraitPar, date: row.dateRetrait, motif: row.motifRetrait },
  };
}
