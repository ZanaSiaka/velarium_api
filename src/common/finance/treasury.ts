import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { allowedPaymentMethods } from './payment-methods';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CONCURRENCY_CONFLICT_CODE } from './idempotency';

const RETRYABLE_SQLSTATES = new Set(['40001', '40P01']); // serialization failure, deadlock

export function isTreasuryConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  if (error.code === 'P2034') return true;
  if (
    error.code !== 'P2010' ||
    !('meta' in error) ||
    !error.meta ||
    typeof error.meta !== 'object'
  )
    return false;
  const meta = error.meta as {
    code?: unknown;
    driverAdapterError?: { cause?: { originalCode?: unknown; kind?: unknown } };
  };
  // FINANCE F03 — with Prisma 7 driver adapters (@prisma/adapter-pg) the SQLSTATE is reported in
  // meta.driverAdapterError.cause.originalCode, not in meta.code (observed on PostgreSQL 18).
  const cause = meta.driverAdapterError?.cause;
  return (
    RETRYABLE_SQLSTATES.has(String(meta.code)) ||
    RETRYABLE_SQLSTATES.has(String(cause?.originalCode)) ||
    cause?.kind === 'TransactionWriteConflict'
  );
}

/**
 * FINANCE F04.4b.2 — limits of the financial transactions that load a whole invoice/billing tree
 * (cancellation preview and confirmation). Prisma's default relation strategy issues one SQL
 * statement per relation level: 60 to 130 round trips for one payment. On a remote PostgreSQL
 * (Neon, ~100–200 ms per round trip) that is 6 to 25 s, beyond Prisma's defaults (timeout 5 s,
 * maxWait 2 s). Same values as the client import (src/modules/clients/import), the other long
 * financial transaction. Isolation levels are unchanged.
 */
export const FINANCE_TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 30_000 } as const;

export const FINANCE_TRANSACTION_TIMEOUT_CODE = 'FINANCE_TRANSACTION_TIMEOUT';
export const FINANCE_READ_TIMEOUT_MESSAGE = 'Le délai de vérification financière a été dépassé. Veuillez réessayer.';
export const FINANCE_WRITE_TIMEOUT_MESSAGE =
  'Le délai de vérification financière a été dépassé : l’opération n’est pas confirmée. Vérifiez les opérations enregistrées, puis réessayez : la même demande sera reprise sans doublon.';

/** P2028: interactive transaction expired (timeout) or could not start in time (maxWait). */
export const isTransactionTimeout = (error: unknown) =>
  !!error && typeof error === 'object' && 'code' in error && error.code === 'P2028';

/**
 * Explicit, temporary error (503 + stable code) instead of a generic 500. For a write, the outcome
 * is presented as NOT confirmed: the client keeps its Idempotency-Key and resends the same request
 * (a replay returns the original result; uniqueness constraints forbid a second counter-entry).
 */
export function transactionTimeoutError(kind: 'read' | 'write') {
  return new ServiceUnavailableException({
    message: kind === 'read' ? FINANCE_READ_TIMEOUT_MESSAGE : FINANCE_WRITE_TIMEOUT_MESSAGE,
    code: FINANCE_TRANSACTION_TIMEOUT_CODE,
  });
}

/**
 * FINANCE F04.4b.2 — consistent read-only snapshot for financial previews (RepeatableRead, as
 * before), with the remote-database limits and the explicit timeout error.
 */
export async function financeReadTransaction<T>(prisma: PrismaService, work: (tx: Prisma.TransactionClient) => Promise<T>, limits: { maxWait?: number; timeout?: number } = FINANCE_TRANSACTION_LIMITS): Promise<T> {
  try {
    return await prisma.$transaction(work, { isolationLevel: 'RepeatableRead', ...limits });
  } catch (error) {
    if (isTransactionTimeout(error)) throw transactionTimeoutError('read');
    throw error;
  }
}

type TreasuryTransactionOptions = boolean | { maxWait?: number; timeout?: number; idempotent?: boolean };

export async function treasuryTransaction<T>(prisma: PrismaService, work: (tx: Prisma.TransactionClient) => Promise<T>, options: TreasuryTransactionOptions = false): Promise<T> {
  // `true` (F03) = idempotent write; an object may carry limits and `idempotent` (F04.4b.2).
  const idempotent = options === true || (typeof options === 'object' && options.idempotent === true);
  const limits = typeof options === 'object' ? { ...(options.maxWait !== undefined ? { maxWait: options.maxWait } : {}), ...(options.timeout !== undefined ? { timeout: options.timeout } : {}) } : {};
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await prisma.$transaction(work, { isolationLevel: 'Serializable', maxWait: 10_000, timeout: 20_000, ...limits });
    } catch (error) {
      // An expired transaction is not retried (it would only multiply the wait): explicit 503.
      if (isTransactionTimeout(error)) throw transactionTimeoutError('write');
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (!isTreasuryConflict(error) && !(idempotent && code === 'P2002')) throw error;
      if (attempt === 2) throw new ConflictException({ message: 'Opération concurrente non finalisée. Vérifiez les opérations enregistrées avant de réessayer.', code: CONCURRENCY_CONFLICT_CODE });
    }
  }
  throw new ConflictException({ message: 'Veuillez réessayer cette opération.', code: CONCURRENCY_CONFLICT_CODE });
}

// All treasury writers and account mutations lock the same rows before reading them.
// Transfers acquire both locks in one stable order. Values are bound, never interpolated SQL.
export async function lockTreasuryAccounts(tx: Prisma.TransactionClient, ids: readonly string[]) {
  const ordered = [...new Set(ids)].sort();
  if (!ordered.length || ordered.some(id => typeof id !== 'string' || !id.trim())) throw new BadRequestException('Compte financier requis.');
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Caisse" WHERE "id" IN (${Prisma.join(ordered)}) ORDER BY "id" FOR UPDATE`);
}

/** DEV-04.3 — XOF (displayed « FCFA ») is the ONLY accounting currency of the firm (SQL: caisse_devise_xof_check). */
export const ACCOUNTING_CURRENCY = 'XOF';

export function treasuryCurrency(value: string): string {
  const currency = value.trim().toUpperCase();
  if (currency !== ACCOUNTING_CURRENCY) throw new BadRequestException('Les comptes financiers sont exclusivement en XOF (franc CFA, affiché FCFA). Aucune autre devise n’est acceptée.');
  return currency;
}

export function treasuryAmount(value: number, allowZero = false) {
  if (!Number.isFinite(value)) throw new BadRequestException('Montant invalide.');
  const amount = new Prisma.Decimal(value.toString());
  if (amount.decimalPlaces() > 2 || amount.greaterThan('9999999999999.99') || (allowZero ? amount.isNegative() : !amount.greaterThan(0))) {
    throw new BadRequestException('Montant invalide : respectez la précision de deux décimales et un montant positif.');
  }
  return amount;
}

export async function readTreasuryAccounts(db: Prisma.TransactionClient, ids?: readonly string[]) {
  const readAccounts = () => db.caisse.findMany({ where: ids ? { id: { in: [...ids] } } : undefined, orderBy: { createdAt: 'asc' } });
  const readSource = () => db.mouvementFinance.groupBy({ by: ['caisseId', 'type'], where: ids ? { caisseId: { in: [...ids] } } : undefined, _sum: { montant: true }, _count: { _all: true } });
  const readDestination = () => db.mouvementFinance.groupBy({ by: ['caisseDestinationId', 'type'], where: { caisseDestinationId: ids ? { in: [...ids] } : { not: null } }, _sum: { montant: true }, _count: { _all: true } });
  // FINANCE F04.4b.2 — a transaction client owns ONE connection: concurrent queries on it are only
  // queued by node-postgres (deprecated, removed in pg@9) and gain nothing. Read sequentially there;
  // the pooled client (no transaction) keeps its three parallel reads on separate connections.
  const inTransaction = !('$transaction' in db);
  const [accounts, source, destination] = inTransaction
    ? [await readAccounts(), await readSource(), await readDestination()]
    : await Promise.all([readAccounts(), readSource(), readDestination()]);
  const totals = new Map(accounts.map(account => [account.id, { incoming: new Prisma.Decimal(0), outgoing: new Prisma.Decimal(0), history: false }]));
  for (const row of source) {
    const total = totals.get(row.caisseId);
    if (!total) continue;
    total.history ||= row._count._all > 0;
    if (row.type === 'ENTREE') total.incoming = total.incoming.plus(row._sum.montant ?? 0);
    if (row.type === 'SORTIE' || row.type === 'TRANSFERT') total.outgoing = total.outgoing.plus(row._sum.montant ?? 0);
  }
  for (const row of destination) {
    const total = row.caisseDestinationId ? totals.get(row.caisseDestinationId) : undefined;
    if (!total) continue;
    total.history ||= row._count._all > 0;
    if (row.type === 'TRANSFERT') total.incoming = total.incoming.plus(row._sum.montant ?? 0);
  }
  return accounts.map(account => {
    const total = totals.get(account.id)!;
    if (!account.soldeInitial.isFinite() || !total.incoming.isFinite() || !total.outgoing.isFinite()) {
      throw new ConflictException('Solde financier indisponible ou invalide. Une vérification des données est nécessaire.');
    }
    return { ...account, totalEntrees: total.incoming, totalSorties: total.outgoing,
      solde: account.soldeInitial.plus(total.incoming).minus(total.outgoing), hasHistory: total.history };
  });
}

export function serializeTreasuryAccount(row: Awaited<ReturnType<typeof readTreasuryAccounts>>[number]) {
  return { ...row, moyensAutorises: allowedPaymentMethods(row), soldeInitial: row.soldeInitial.toNumber(), totalEntrees: row.totalEntrees.toNumber(),
    totalSorties: row.totalSorties.toNumber(), solde: row.solde.toNumber(),
    soldeInitialExact: row.soldeInitial.toFixed(2), totalEntreesExact: row.totalEntrees.toFixed(2),
    totalSortiesExact: row.totalSorties.toFixed(2), soldeExact: row.solde.toFixed(2) };
}
