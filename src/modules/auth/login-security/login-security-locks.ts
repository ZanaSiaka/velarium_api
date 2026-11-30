import { Prisma } from '../../../../generated/prisma/client';

/**
 * DEV-01.2 — row locks of the 2FA lifecycle. ONE global order, everywhere:
 *   "User" → "LoginChallenge" → "AuthSession"
 * - The user row is taken FOR SHARE by readers of the account state (verify, resend, abandon,
 *   single-session revocation) and FOR NO KEY UPDATE by writers that must exclude them (new
 *   challenge, revocation of everything). NO KEY UPDATE (not FOR UPDATE) leaves the KEY SHARE locks
 *   taken by foreign-key checks compatible, so inserting an event never waits on it.
 * - The existing account administration (lockUsersForUpdate, FOR UPDATE) conflicts with both, so a
 *   deactivation and a verification are strictly serialized.
 * Default isolation (READ COMMITTED): every statement issued AFTER a lock is granted reads the latest
 * committed version, which is how the services re-read a row once it is locked.
 * Never run these helpers concurrently on one transaction (no Promise.all on a TransactionClient).
 */
export const LOGIN_SECURITY_TRANSACTION = Object.freeze({ maxWait: 5000, timeout: 10000 });

type Tx = Prisma.TransactionClient;

export async function lockUserForShare(tx: Tx, userId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR SHARE`);
  return rows.length === 1;
}

export async function lockUserExclusive(tx: Tx, userId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`);
  return rows.length === 1;
}

export async function lockChallenge(tx: Tx, challengeId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "LoginChallenge" WHERE "id" = ${challengeId} FOR NO KEY UPDATE`);
  return rows.length === 1;
}

export async function lockSession(tx: Tx, sessionId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "AuthSession" WHERE "id" = ${sessionId} FOR NO KEY UPDATE`);
  return rows.length === 1;
}
