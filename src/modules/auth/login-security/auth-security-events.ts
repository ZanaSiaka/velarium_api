import { AuthSecurityEventType, Prisma } from '../../../../generated/prisma/client';

/**
 * DEV-01.2 — writer of the authentication security journal (table "AuthSecurityEvent").
 *
 * Contract: only identifiers (user, challenge, session), a type and a controlled reason code.
 * NEVER a password, OTP code, digest, key, JWT, challenge reference, e-mail, IP or free text.
 * The timestamp is imposed by PostgreSQL (trigger); the table is append-only at SQL level.
 * Events are written in the SAME transaction as the state change they describe.
 *
 * Target contract (enum AuthSecurityEventType). Emitted from DEV-01.2 by the services:
 * CHALLENGE_CREATED, OTP_CODE_REISSUED, OTP_VERIFICATION_FAILED, CHALLENGE_LOCKED, CHALLENGE_EXPIRED,
 * CHALLENGE_REVOKED, OTP_VERIFIED, SESSION_CREATED, SESSION_REVOKED, SESSIONS_REVOKED_ALL.
 * Reserved for later lots (not emitted, features not implemented): LOGIN_REJECTED, OTP_SEND_REQUESTED,
 * OTP_SEND_FAILED, LOGOUT.
 */
export type AuthSecurityEventInput = Readonly<{
  type: AuthSecurityEventType;
  userId?: string | null;
  challengeId?: string | null;
  sessionId?: string | null;
  reason?: string | null;
}>;

const REASON = /^[A-Z][A-Z_]{0,63}$/;

export async function recordAuthSecurityEvent(db: Pick<Prisma.TransactionClient, 'authSecurityEvent'>, input: AuthSecurityEventInput) {
  if (input.reason != null && !REASON.test(input.reason)) throw new TypeError('Invalid security event reason.');
  await db.authSecurityEvent.create({
    data: {
      type: input.type,
      userId: input.userId ?? null,
      challengeId: input.challengeId ?? null,
      sessionId: input.sessionId ?? null,
      reason: input.reason ?? null,
    },
    select: { id: true },
  });
}
