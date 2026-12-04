import { Prisma } from '../../../generated/prisma/client';
import { canonicalInvitationEmail } from './invitations/invitation-policy';

/**
 * AUTH-02.6.1 (D-08) — account designated by a submitted e-mail address (login and password recovery).
 * 1. Exact match first: unchanged behaviour for every existing account.
 * 2. Otherwise the canonical identity lower(btrim(email)) — the rule used by invitations
 *    (accounts created by invitation store the canonical address) — accepted ONLY if it designates
 *    exactly one account. Ambiguity (impossible once "User_email_canonical_key" exists) → none.
 */
export async function findAccountByEmail(db: Pick<Prisma.TransactionClient, 'user' | '$queryRaw'>, email: string) {
  const exact = await db.user.findUnique({ where: { email } });
  if (exact) return exact;
  const canonical = canonicalInvitationEmail(email);
  const matches = await db.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT "id" FROM "User" WHERE lower(btrim("email")) = ${canonical} LIMIT 2`,
  );
  return matches.length === 1 ? db.user.findUnique({ where: { id: matches[0].id } }) : null;
}
