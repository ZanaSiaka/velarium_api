import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AuthSessionRevocationReason, Prisma, Role } from '../../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { recordAuthSecurityEvent } from './auth-security-events';
import { Clock, LOGIN_SECURITY_CLOCK, sessionExpiry } from './login-otp-policy';
import { LOGIN_SECURITY_TRANSACTION, lockSession, lockUserExclusive, lockUserForShare } from './login-security-locks';

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type CreatedAuthSession = Readonly<{ id: string; userId: string; createdAt: Date; expiresAt: Date }>;

/** Account state returned for an active session: what JwtStrategy needs, in ONE query. */
export type ActiveSessionAccount = Readonly<{
  sessionId: string; userId: string; email: string; role: Role; passwordHash: string; expiresAt: Date;
}>;

export type SessionInspection =
  | Readonly<{ kind: 'ACTIVE'; account: ActiveSessionAccount }>
  | Readonly<{ kind: 'INVALID' | 'REVOKED' | 'EXPIRED' | 'ACCOUNT_INACTIVE' }>;

/**
 * DEV-01.2 — server-side revocable sessions (future JWT claim "sid"). PREPARED, NOT WIRED:
 * JwtStrategy and the active login do not use this service yet.
 * No JWT is stored. A session row can only be created from a CONSUMED challenge of the same user
 * (composite foreign key + trigger). After creation only a single revocation can change it.
 */
@Injectable()
export class AuthSessionService {
  constructor(private readonly prisma: PrismaService, @Inject(LOGIN_SECURITY_CLOCK) private readonly clock: Clock) {}

  /**
   * Called ONLY inside the verification transaction, after the challenge was consumed and while
   * the user row is locked. Writes the session and its SESSION_CREATED event atomically.
   */
  async createInTransaction(tx: Prisma.TransactionClient, input: Readonly<{ userId: string; challengeId: string; otpVerifiedAt: Date }>): Promise<CreatedAuthSession> {
    const id = randomUUID();
    const createdAt = input.otpVerifiedAt;
    const expiresAt = sessionExpiry(createdAt);
    await tx.authSession.create({
      data: { id, userId: input.userId, challengeId: input.challengeId, otpVerifiedAt: input.otpVerifiedAt, createdAt, expiresAt },
      select: { id: true },
    });
    await recordAuthSecurityEvent(tx, { type: 'SESSION_CREATED', userId: input.userId, challengeId: input.challengeId, sessionId: id });
    return { id, userId: input.userId, createdAt, expiresAt };
  }

  /**
   * Strategy for the future JwtStrategy: ONE indexed read (session by primary key + its user) replaces
   * today's user read, so revocation is effective on every request without an extra query.
   * Returns null unless the session exists, belongs to `userId`, is neither revoked nor expired and
   * the account is active. The credentialTag check stays in JwtStrategy (passwordHash is returned for it).
   */
  async resolveActive(sessionId: unknown, userId: unknown, now: Date = this.clock.now()): Promise<ActiveSessionAccount | null> {
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof userId !== 'string' || !userId) return null;
    const row = await this.prisma.authSession.findUnique({
      where: { id: sessionId },
      select: { userId: true, expiresAt: true, revokedAt: true,
        user: { select: { id: true, email: true, role: true, active: true, passwordHash: true } } },
    });
    if (!row || row.userId !== userId || row.revokedAt !== null || row.expiresAt <= now || !row.user.active) return null;
    return { sessionId, userId: row.user.id, email: row.user.email, role: row.user.role, passwordHash: row.user.passwordHash, expiresAt: row.expiresAt };
  }

  /**
   * DEV-01.4 — same single indexed read as resolveActive, with the REASON of a refusal, for
   * JwtStrategy's error codes. No cache: every protected request reads the current state.
   */
  async inspect(sessionId: unknown, userId: unknown, now: Date = this.clock.now()): Promise<SessionInspection> {
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof userId !== 'string' || !userId) return { kind: 'INVALID' };
    const row = await this.prisma.authSession.findUnique({
      where: { id: sessionId },
      select: { userId: true, expiresAt: true, revokedAt: true,
        user: { select: { id: true, email: true, role: true, active: true, passwordHash: true } } },
    });
    if (!row || row.userId !== userId) return { kind: 'INVALID' };
    if (row.revokedAt !== null) return { kind: 'REVOKED' };
    if (row.expiresAt <= now) return { kind: 'EXPIRED' };
    if (!row.user.active) return { kind: 'ACCOUNT_INACTIVE' };
    return { kind: 'ACTIVE', account: { sessionId, userId: row.user.id, email: row.user.email, role: row.user.role,
      passwordHash: row.user.passwordHash, expiresAt: row.expiresAt } };
  }

  /**
   * DEV-01.4 — server-side logout of ONE session (other sessions untouched). Idempotent: a repeated
   * call (or an unknown/foreign session) has no effect and returns false. Journals SESSION_REVOKED
   * (reason LOGOUT) and LOGOUT in the revocation transaction.
   */
  async logout(sessionId: string, userId: string): Promise<boolean> {
    if (!SESSION_ID.test(sessionId)) return false;
    return this.prisma.$transaction(async tx => {
      const head = await tx.authSession.findUnique({ where: { id: sessionId }, select: { userId: true } });
      if (!head || head.userId !== userId) return false;
      await lockUserForShare(tx, head.userId);
      await lockSession(tx, sessionId);
      const done = await tx.authSession.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: this.clock.now(), revokedReason: 'LOGOUT' } });
      if (done.count !== 1) return false;
      await recordAuthSecurityEvent(tx, { type: 'SESSION_REVOKED', userId, sessionId, reason: 'LOGOUT' });
      await recordAuthSecurityEvent(tx, { type: 'LOGOUT', userId, sessionId });
      return true;
    }, LOGIN_SECURITY_TRANSACTION);
  }

  /** Individual revocation (idempotent). Returns true only for the call that actually revoked it. */
  async revoke(sessionId: string, reason: AuthSessionRevocationReason): Promise<boolean> {
    if (!SESSION_ID.test(sessionId)) return false;
    return this.prisma.$transaction(async tx => {
      const head = await tx.authSession.findUnique({ where: { id: sessionId }, select: { userId: true } });
      if (!head) return false;
      await lockUserForShare(tx, head.userId);
      await lockSession(tx, sessionId);
      const now = this.clock.now();
      const done = await tx.authSession.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: now, revokedReason: reason } });
      if (done.count !== 1) return false;
      await recordAuthSecurityEvent(tx, { type: 'SESSION_REVOKED', userId: head.userId, sessionId, reason });
      return true;
    }, LOGIN_SECURITY_TRANSACTION);
  }

  /**
   * Global revocation of a user's sessions. With `tx`, the caller MUST already hold the user row lock
   * (e.g. a future deactivation or password change transaction). Returns the number of sessions revoked.
   */
  async revokeAllForUser(userId: string, reason: AuthSessionRevocationReason, tx?: Prisma.TransactionClient): Promise<number> {
    const work = async (db: Prisma.TransactionClient) => {
      const now = this.clock.now();
      const done = await db.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now, revokedReason: reason } });
      await recordAuthSecurityEvent(db, { type: 'SESSIONS_REVOKED_ALL', userId, reason });
      return done.count;
    };
    if (tx) return work(tx);
    return this.prisma.$transaction(async own => {
      if (!(await lockUserExclusive(own, userId))) return 0;
      return work(own);
    }, LOGIN_SECURITY_TRANSACTION);
  }
}
