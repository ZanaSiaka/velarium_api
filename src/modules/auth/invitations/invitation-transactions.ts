import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '../../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { INVITATION_AUTHORITY_ID } from './invitation-policy';

/** PostgreSQL SQLSTATE of a Prisma 7 error: raw queries (P2010) carry it in meta.driverAdapterError. */
function sqlState(error: object): string | undefined {
  const meta = 'meta' in error && error.meta && typeof error.meta === 'object' ? error.meta as Record<string, unknown> : undefined;
  const adapter = meta?.driverAdapterError as { cause?: { originalCode?: unknown } } | undefined;
  const code = adapter?.cause?.originalCode ?? meta?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Maps the few persistence errors that have a CONTROLLED meaning; anything else is rethrown
 * untouched (programming errors and unexpected database failures stay 500).
 * - write conflicts / unique races / serialization failures → 409;
 * - schema not migrated yet (missing table, column or enum value) → 503, nothing written.
 */
export function mapInvitationPersistenceError(error: unknown): never {
  if (error && typeof error === 'object' && 'code' in error) {
    const state = sqlState(error);
    if (error.code === 'P2002' || error.code === 'P2034' || (error.code === 'P2010' && (state === '40001' || state === '40P01'))) {
      throw new ConflictException('Opération concurrente. Vérifiez l’état actuel avant de réessayer.');
    }
    if (error.code === 'P2021' || error.code === 'P2022' || error.code === 'P2007'
      || (error.code === 'P2010' && (state === '42P01' || state === '42703' || state === '22P02'))) {
      throw new ServiceUnavailableException('Autorité des comptes non initialisée : opération indisponible. Aucune modification enregistrée.');
    }
  }
  throw error;
}

/**
 * No automatic retries. Since AUTH-02.3.1 no caller performs network I/O inside this
 * transaction: email submission is deferred to the outbox worker after commit.
 * AUTH-02.3.4: a schema not yet migrated fails CLOSED with a controlled 503 and a full rollback.
 */
export async function invitationTransaction<T>(prisma: PrismaService, work: (tx: Prisma.TransactionClient) => Promise<T>) {
  try { return await prisma.$transaction(work, { isolationLevel: 'Serializable', maxWait: 5000, timeout: 20000 }); }
  catch (error) { return mapInvitationPersistenceError(error); }
}

/**
 * AUTH-02.4.1 — consistent READ (one snapshot of authority, delegation and account) without any
 * write lock, with the same controlled error mapping. For guards and consultations only.
 */
export async function invitationReadTransaction<T>(prisma: PrismaService, work: (tx: Prisma.TransactionClient) => Promise<T>) {
  try { return await prisma.$transaction(work, { isolationLevel: 'RepeatableRead', maxWait: 5000, timeout: 10000 }); }
  catch (error) { return mapInvitationPersistenceError(error); }
}
export async function lockInvitationAuthority(tx: Prisma.TransactionClient) {
  const rows = await tx.$queryRaw<{ principalUserId: string; version: number }[]>(Prisma.sql`SELECT "principalUserId", "version" FROM "InvitationAuthority" WHERE "id" = ${INVITATION_AUTHORITY_ID} FOR UPDATE`);
  if (!rows[0]) throw new ServiceUnavailableException('Responsable des invitations non désigné.');
  return rows[0];
}
export async function lockInvitationIdentity(tx: Prisma.TransactionClient, canonical: string) {
  // A hash collision only serializes two identities unnecessarily; it cannot skip a lock.
  await tx.$queryRaw(Prisma.sql`SELECT 1 AS locked FROM pg_advisory_xact_lock(726520::int, hashtext(${canonical})::int)`);
}
export async function lockInvitationActors(tx: Prisma.TransactionClient, ids: readonly string[]) {
  const ordered = [...new Set(ids)].sort();
  if (ordered.length) await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "User" WHERE "id" IN (${Prisma.join(ordered)}) ORDER BY "id" FOR SHARE`);
}
export async function existingCanonicalUser(tx: Prisma.TransactionClient, canonical: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "User" WHERE lower(btrim("email")) = ${canonical} LIMIT 2`);
  return rows.length > 0;
}
/** Exclusive row locks in stable id order (after authority and identity locks, never before). */
export async function lockUsersForUpdate(tx: Prisma.TransactionClient, ids: readonly string[]) {
  const ordered = [...new Set(ids)].sort();
  if (!ordered.length) return [];
  return tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "User" WHERE "id" IN (${Prisma.join(ordered)}) ORDER BY "id" FOR UPDATE`);
}
