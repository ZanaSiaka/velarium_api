import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { LoginChallenge, LoginChallengeEndReason, Prisma } from '../../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { recordAuthSecurityEvent } from './auth-security-events';
import { AuthSessionService, CreatedAuthSession } from './auth-session.service';
import { LoginOtpCrypto } from './login-otp-crypto';
import { Clock, LOGIN_OTP_POLICY, LOGIN_SECURITY_CLOCK, challengeExpiry, codeExpiry, resendAvailableAt } from './login-otp-policy';
import { LoginChallengeError, LoginChallengeErrorCode, LoginChallengeErrorDetails } from './login-security-errors';
import { LOGIN_SECURITY_TRANSACTION, lockChallenge, lockUserExclusive, lockUserForShare } from './login-security-locks';

type Tx = Prisma.TransactionClient;

/**
 * Result of an emission (creation or resend). `code` and `reference` are secrets held in memory
 * ONLY long enough to hand them to the mailer (code) and to the client (reference). Never log,
 * persist or return the code through HTTP.
 */
export type IssuedLoginChallenge = Readonly<{
  challengeId: string; userId: string; reference: string; code: string; codeVersion: number;
  codeExpiresAt: Date; expiresAt: Date; resendAvailableAt: Date; resendsRemaining: number; attemptsRemaining: number;
  /** DEV-01.3 — destination read from the ACCOUNT under the user lock (never from the browser). */
  recipient: Readonly<{ email: string; name: string }>;
}>;
/** DEV-01.4 — read-only state for POST /auth/login/status (recipientEmail is masked by the caller). */
export type ChallengeDescription =
  | Readonly<{ state: 'CONSUMED' | 'LOCKED' | 'EXPIRED' | 'REVOKED' }>
  | Readonly<{ state: 'PENDING'; recipientEmail: string; codeExpiresAt: Date; codeExpired: boolean; expiresAt: Date;
      resendAvailableAt: Date; canResend: boolean; resendsRemaining: number; attemptsRemaining: number }>;
/** DEV-01.3 — `deliveryRequested` journals OTP_SEND_REQUESTED in the SAME transaction as the emission. */
export type EmissionOptions = Readonly<{ deliveryRequested?: boolean }>;
export type DeliverySettlement = Readonly<{
  challengeId: string; userId: string; codeVersion: number;
  outcome: 'ACCEPTED' | 'FAILED' | 'UNCERTAIN';
  /** Controlled provider code (e.g. TIMEOUT, PROVIDER_RATE_LIMITED); never a provider body. */
  reason?: string;
  /** Initial emission only: a certain failure means no code can have been received → revoke. */
  revokeOnFailure: boolean;
}>;
export type VerifiedLoginChallenge = Readonly<{ challengeId: string; userId: string; session: CreatedAuthSession }>;
export type RevocableChallengeReason = Extract<LoginChallengeEndReason, 'SUPERSEDED' | 'ABANDONED' | 'ACCOUNT_INACTIVE' | 'CREDENTIALS_CHANGED' | 'DELIVERY_FAILED'>;

type Outcome<T> = { ok: true; value: T } | { ok: false; code: LoginChallengeErrorCode; details?: LoginChallengeErrorDetails };
const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const fail = <T>(code: LoginChallengeErrorCode, details?: LoginChallengeErrorDetails): Outcome<T> => ({ ok: false, code, details });
/** Business errors are thrown AFTER commit, so a counted attempt or a terminal transition is never rolled back. */
const unwrap = <T>(outcome: Outcome<T>): T => {
  if (outcome.ok) return outcome.value;
  throw new LoginChallengeError(outcome.code, outcome.details ?? {});
};

const attemptsRemaining = (row: Pick<LoginChallenge, 'failedAttempts'>) => Math.max(0, LOGIN_OTP_POLICY.maxFailedAttempts - row.failedAttempts);

/**
 * DEV-01.2 — lifecycle of the login OTP challenges. PREPARED, NOT WIRED to the active login
 * (POST /auth/login still issues its JWT unchanged; no e-mail is sent by this service).
 *
 * Guarantees (READ COMMITTED + explicit row locks, global order User → LoginChallenge → AuthSession):
 * - at most one PENDING challenge per user (partial unique index + supersession under the user lock);
 * - every failed attempt is committed before the business error is thrown; the limit is enforced
 *   under the challenge row lock and by a CHECK constraint;
 * - a resend increments the code version (old code invalid), never resets the failed attempts;
 * - a successful verification consumes the challenge exactly once (conditional update on the locked
 *   row, terminal-state trigger, unique session per challenge) and creates the session atomically;
 * - the account (active flag, e-mail, password hash) is re-checked under the user lock at verify and resend.
 */
@Injectable()
export class LoginChallengeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: LoginOtpCrypto,
    private readonly sessions: AuthSessionService,
    @Inject(LOGIN_SECURITY_CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Opens a challenge for a user whose password was ALREADY verified by the caller. Supersedes any
   * previous PENDING challenge of that user. Fails closed (no write) if the OTP keyring is not ready.
   */
  async create(userId: string, options: EmissionOptions = {}): Promise<IssuedLoginChallenge> {
    this.crypto.assertReady();
    return unwrap(await this.prisma.$transaction(async tx => {
      if (!(await lockUserExclusive(tx, userId))) return fail<IssuedLoginChallenge>('ACCOUNT_UNAVAILABLE');
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, name: true, email: true, passwordHash: true, active: true } });
      if (!user.active) return fail<IssuedLoginChallenge>('ACCOUNT_UNAVAILABLE');
      const now = this.clock.now();
      const previous = await tx.loginChallenge.findMany({ where: { userId, status: 'PENDING' }, select: { id: true, expiresAt: true }, orderBy: { id: 'asc' } });
      for (const row of previous) {
        await lockChallenge(tx, row.id);
        if (row.expiresAt <= now) await this.end(tx, row.id, userId, now, 'EXPIRED', 'EXPIRED');
        else await this.end(tx, row.id, userId, now, 'REVOKED', 'SUPERSEDED');
      }
      const id = randomUUID(), reference = this.crypto.generateReference(), code = this.crypto.generateCode();
      const keyVersion = this.crypto.activeKeyVersion(), expiresAt = challengeExpiry(now), codeExpiresAt = codeExpiry(now, expiresAt);
      await tx.loginChallenge.create({ data: {
        id, userId, referenceHash: this.crypto.referenceHash(reference), keyVersion, codeVersion: 1,
        codeHmac: this.crypto.codeHmac({ challengeId: id, userId, codeVersion: 1, keyVersion, code }),
        bindingTag: this.crypto.bindingTag({ userId, email: user.email, passwordHash: user.passwordHash, keyVersion }),
        createdAt: now, lastSentAt: now, codeExpiresAt, expiresAt,
      }, select: { id: true } });
      await recordAuthSecurityEvent(tx, { type: 'CHALLENGE_CREATED', userId, challengeId: id });
      if (options.deliveryRequested) await recordAuthSecurityEvent(tx, { type: 'OTP_SEND_REQUESTED', userId, challengeId: id });
      return ok<IssuedLoginChallenge>({ challengeId: id, userId, reference, code, codeVersion: 1, codeExpiresAt, expiresAt,
        resendAvailableAt: resendAvailableAt(now), resendsRemaining: LOGIN_OTP_POLICY.maxResends, attemptsRemaining: LOGIN_OTP_POLICY.maxFailedAttempts,
        recipient: { email: user.email, name: user.name } });
    }, LOGIN_SECURITY_TRANSACTION));
  }

  /** Resend: new code and code version; failed attempts are kept; 60 s cooldown; at most 3 resends. */
  async reissue(reference: string, options: EmissionOptions = {}): Promise<IssuedLoginChallenge> {
    const referenceHash = this.hashOrNull(reference);
    if (!referenceHash) throw new LoginChallengeError('CHALLENGE_CLOSED', { state: 'UNKNOWN' });
    this.crypto.assertReady();
    return unwrap(await this.prisma.$transaction(async tx => {
      const locked = await this.lockByReference(tx, referenceHash);
      if (!locked.ok) return locked;
      const { row, now } = locked.value;
      // DEV-01.3 — refused resends are journaled (committed with the failure outcome).
      if (row.resendCount >= LOGIN_OTP_POLICY.maxResends) {
        await recordAuthSecurityEvent(tx, { type: 'OTP_RESEND_REJECTED', userId: row.userId, challengeId: row.id, reason: 'RESEND_LIMIT' });
        return fail<IssuedLoginChallenge>('RESEND_LIMIT');
      }
      const availableAt = resendAvailableAt(row.lastSentAt);
      if (now < availableAt) {
        await recordAuthSecurityEvent(tx, { type: 'OTP_RESEND_REJECTED', userId: row.userId, challengeId: row.id, reason: 'RESEND_TOO_EARLY' });
        return fail<IssuedLoginChallenge>('RESEND_TOO_EARLY', { retryAfterSeconds: Math.max(1, Math.ceil((availableAt.getTime() - now.getTime()) / 1000)) });
      }
      const user = await tx.user.findUniqueOrThrow({ where: { id: row.userId }, select: { name: true, email: true, passwordHash: true } });
      const code = this.crypto.generateCode(), keyVersion = this.crypto.activeKeyVersion(), codeVersion = row.codeVersion + 1;
      const codeExpiresAt = codeExpiry(now, row.expiresAt);
      const done = await tx.loginChallenge.updateMany({
        where: { id: row.id, status: 'PENDING', codeVersion: row.codeVersion },
        data: { codeVersion, keyVersion, resendCount: row.resendCount + 1, lastSentAt: now, codeExpiresAt,
          codeHmac: this.crypto.codeHmac({ challengeId: row.id, userId: row.userId, codeVersion, keyVersion, code }),
          bindingTag: this.crypto.bindingTag({ userId: row.userId, email: user.email, passwordHash: user.passwordHash, keyVersion }) },
      });
      if (done.count !== 1) throw new Error('Login challenge changed while locked.');
      await recordAuthSecurityEvent(tx, { type: 'OTP_CODE_REISSUED', userId: row.userId, challengeId: row.id });
      if (options.deliveryRequested) await recordAuthSecurityEvent(tx, { type: 'OTP_SEND_REQUESTED', userId: row.userId, challengeId: row.id });
      return ok<IssuedLoginChallenge>({ challengeId: row.id, userId: row.userId, reference, code, codeVersion, codeExpiresAt, expiresAt: row.expiresAt,
        resendAvailableAt: resendAvailableAt(now), resendsRemaining: LOGIN_OTP_POLICY.maxResends - row.resendCount - 1, attemptsRemaining: attemptsRemaining(row),
        recipient: { email: user.email, name: user.name } });
    }, LOGIN_SECURITY_TRANSACTION));
  }

  /**
   * DEV-01.3 — records the result of ONE send attempt, AFTER the HTTP call (no lock or transaction is
   * held during the call). Journals OTP_SEND_ACCEPTED / OTP_SEND_FAILED / OTP_SEND_UNCERTAIN. On a
   * CERTAIN failure of the INITIAL emission, revokes the challenge (DELIVERY_FAILED) if it is still
   * PENDING with the same code version; a resend failure never revokes (validated decision: explicit
   * invalidation, the caller reports it). Returns whether the challenge was revoked by this call.
   */
  async settleDelivery(input: DeliverySettlement): Promise<{ revoked: boolean }> {
    if (input.reason != null && !/^[A-Z][A-Z_]{0,63}$/.test(input.reason)) throw new TypeError('Invalid delivery reason.');
    return this.prisma.$transaction(async tx => {
      await lockUserForShare(tx, input.userId);
      await lockChallenge(tx, input.challengeId);
      const type = input.outcome === 'ACCEPTED' ? 'OTP_SEND_ACCEPTED' : input.outcome === 'FAILED' ? 'OTP_SEND_FAILED' : 'OTP_SEND_UNCERTAIN';
      await recordAuthSecurityEvent(tx, { type, userId: input.userId, challengeId: input.challengeId,
        reason: input.outcome === 'ACCEPTED' ? null : (input.reason ?? 'UNSPECIFIED') });
      if (input.outcome !== 'FAILED' || !input.revokeOnFailure) return { revoked: false };
      const row = await tx.loginChallenge.findUnique({ where: { id: input.challengeId }, select: { status: true, codeVersion: true, userId: true } });
      if (!row || row.userId !== input.userId || row.status !== 'PENDING' || row.codeVersion !== input.codeVersion) return { revoked: false };
      await this.end(tx, input.challengeId, input.userId, this.clock.now(), 'REVOKED', 'DELIVERY_FAILED');
      return { revoked: true };
    }, LOGIN_SECURITY_TRANSACTION);
  }

  /**
   * Verifies a code. Wrong code → attempt counted and COMMITTED, then INVALID_CODE (or
   * ATTEMPTS_EXHAUSTED at the 5th). Right code → challenge CONSUMED once + session created, atomically.
   */
  async verify(reference: string, code: string): Promise<VerifiedLoginChallenge> {
    if (!LoginOtpCrypto.isCodeFormat(code)) throw new LoginChallengeError('INVALID_CODE_FORMAT');
    const referenceHash = this.hashOrNull(reference);
    if (!referenceHash) throw new LoginChallengeError('CHALLENGE_CLOSED', { state: 'UNKNOWN' });
    return unwrap(await this.prisma.$transaction(async tx => {
      const locked = await this.lockByReference(tx, referenceHash);
      if (!locked.ok) return locked;
      const { row, now } = locked.value;
      if (now >= row.codeExpiresAt) return fail<VerifiedLoginChallenge>('CODE_EXPIRED', { attemptsRemaining: attemptsRemaining(row) });
      const valid = this.crypto.verifyCode({ challengeId: row.id, userId: row.userId, codeVersion: row.codeVersion, keyVersion: row.keyVersion, code, expectedHmac: row.codeHmac });
      if (!valid) {
        const failedAttempts = row.failedAttempts + 1, exhausted = failedAttempts >= LOGIN_OTP_POLICY.maxFailedAttempts;
        const done = await tx.loginChallenge.updateMany({
          where: { id: row.id, status: 'PENDING', failedAttempts: row.failedAttempts },
          data: exhausted ? { failedAttempts, status: 'LOCKED', endReason: 'ATTEMPTS_EXHAUSTED', endedAt: now } : { failedAttempts },
        });
        if (done.count !== 1) throw new Error('Login challenge changed while locked.');
        await recordAuthSecurityEvent(tx, { type: 'OTP_VERIFICATION_FAILED', userId: row.userId, challengeId: row.id });
        if (exhausted) await recordAuthSecurityEvent(tx, { type: 'CHALLENGE_LOCKED', userId: row.userId, challengeId: row.id, reason: 'ATTEMPTS_EXHAUSTED' });
        return exhausted ? fail<VerifiedLoginChallenge>('ATTEMPTS_EXHAUSTED', { attemptsRemaining: 0, attemptCounted: true })
          : fail<VerifiedLoginChallenge>('INVALID_CODE', { attemptsRemaining: LOGIN_OTP_POLICY.maxFailedAttempts - failedAttempts, attemptCounted: true });
      }
      const consumed = await tx.loginChallenge.updateMany({
        where: { id: row.id, status: 'PENDING', codeVersion: row.codeVersion, failedAttempts: row.failedAttempts },
        data: { status: 'CONSUMED', endReason: 'VERIFIED', consumedAt: now, endedAt: now },
      });
      if (consumed.count !== 1) throw new Error('Login challenge changed while locked.');
      await recordAuthSecurityEvent(tx, { type: 'OTP_VERIFIED', userId: row.userId, challengeId: row.id });
      const session = await this.sessions.createInTransaction(tx, { userId: row.userId, challengeId: row.id, otpVerifiedAt: now });
      return ok<VerifiedLoginChallenge>({ challengeId: row.id, userId: row.userId, session });
    }, LOGIN_SECURITY_TRANSACTION));
  }

  /** Abandon ("back to login"). Idempotent; reveals nothing about the reference. */
  async abandon(reference: string): Promise<void> {
    const referenceHash = this.hashOrNull(reference);
    if (!referenceHash) return;
    await this.prisma.$transaction(async tx => {
      const head = await tx.loginChallenge.findUnique({ where: { referenceHash }, select: { id: true, userId: true } });
      if (!head) return;
      await lockUserForShare(tx, head.userId);
      await lockChallenge(tx, head.id);
      const row = await tx.loginChallenge.findUniqueOrThrow({ where: { id: head.id }, select: { status: true, expiresAt: true } });
      if (row.status !== 'PENDING') return;
      const now = this.clock.now();
      if (row.expiresAt <= now) await this.end(tx, head.id, head.userId, now, 'EXPIRED', 'EXPIRED');
      else await this.end(tx, head.id, head.userId, now, 'REVOKED', 'ABANDONED');
    }, LOGIN_SECURITY_TRANSACTION);
  }

  /**
   * Revokes every PENDING challenge of a user (future hooks: password change, e-mail change,
   * deactivation). With `tx`, the caller MUST already hold the user row lock. Even without this hook,
   * verify/resend refuse a challenge whose account binding no longer matches.
   */
  async revokeAllForUser(userId: string, reason: RevocableChallengeReason, tx?: Tx): Promise<number> {
    const work = async (db: Tx) => {
      const now = this.clock.now();
      const rows = await db.loginChallenge.findMany({ where: { userId, status: 'PENDING' }, select: { id: true, expiresAt: true }, orderBy: { id: 'asc' } });
      for (const row of rows) {
        await lockChallenge(db, row.id);
        if (row.expiresAt <= now) await this.end(db, row.id, userId, now, 'EXPIRED', 'EXPIRED');
        else await this.end(db, row.id, userId, now, 'REVOKED', reason);
      }
      return rows.length;
    };
    if (tx) return work(tx);
    return this.prisma.$transaction(async own => (await lockUserExclusive(own, userId)) ? work(own) : 0, LOGIN_SECURITY_TRANSACTION);
  }

  /**
   * Materializes absolute expiry (status EXPIRED + event) for overdue PENDING challenges, one short
   * transaction per row in the global lock order. Never deletes anything. Returns the count.
   */
  async expireOverdue(limit = 100): Promise<number> {
    const now = this.clock.now();
    const candidates = await this.prisma.loginChallenge.findMany({ where: { status: 'PENDING', expiresAt: { lte: now } },
      select: { id: true, userId: true }, orderBy: { expiresAt: 'asc' }, take: Math.min(Math.max(1, limit), 1000) });
    let expired = 0;
    for (const candidate of candidates) {
      expired += await this.prisma.$transaction(async tx => {
        await lockUserForShare(tx, candidate.userId);
        await lockChallenge(tx, candidate.id);
        const row = await tx.loginChallenge.findUnique({ where: { id: candidate.id }, select: { status: true, expiresAt: true } });
        const at = this.clock.now();
        if (!row || row.status !== 'PENDING' || row.expiresAt > at) return 0;
        await this.end(tx, candidate.id, candidate.userId, at, 'EXPIRED', 'EXPIRED');
        return 1;
      }, LOGIN_SECURITY_TRANSACTION);
    }
    return expired;
  }

  /**
   * DEV-01.4 — owner of a reference, for the per-account limits applied BEFORE verify/resend.
   * Plain read, no lock, no write; null for an unknown or malformed reference.
   */
  async ownerOf(reference: string): Promise<{ userId: string } | null> {
    const referenceHash = this.hashOrNull(reference);
    if (!referenceHash) return null;
    return this.prisma.loginChallenge.findUnique({ where: { referenceHash }, select: { userId: true } });
  }

  /**
   * DEV-01.4 — read-only description for the OTP page after a refresh. Never writes, never extends
   * anything: an overdue PENDING challenge is REPORTED as EXPIRED without being materialized.
   * The masked address is returned only for a usable (PENDING, not expired) challenge.
   */
  async describe(reference: string): Promise<ChallengeDescription | null> {
    const referenceHash = this.hashOrNull(reference);
    if (!referenceHash) return null;
    const row = await this.prisma.loginChallenge.findUnique({ where: { referenceHash }, select: {
      status: true, failedAttempts: true, resendCount: true, lastSentAt: true, codeExpiresAt: true, expiresAt: true, user: { select: { email: true } } } });
    if (!row) return null;
    const now = this.clock.now();
    const state = row.status === 'PENDING' && now >= row.expiresAt ? 'EXPIRED' : row.status;
    if (state !== 'PENDING') return { state };
    const availableAt = resendAvailableAt(row.lastSentAt);
    const resendsRemaining = LOGIN_OTP_POLICY.maxResends - row.resendCount;
    return { state, recipientEmail: row.user.email, codeExpiresAt: row.codeExpiresAt, codeExpired: now >= row.codeExpiresAt, expiresAt: row.expiresAt,
      resendAvailableAt: availableAt, canResend: resendsRemaining > 0 && now >= availableAt, resendsRemaining, attemptsRemaining: attemptsRemaining(row) };
  }

  private hashOrNull(reference: string): string | null {
    return LoginOtpCrypto.isReference(reference) ? this.crypto.referenceHash(reference) : null;
  }

  /**
   * Common prologue of verify/resend: user lock (FOR SHARE) then challenge lock, re-read, state
   * checks, absolute expiry and account binding. Terminal transitions decided here are WRITTEN and
   * reported as a failure outcome, so they survive the business error thrown after commit.
   */
  private async lockByReference(tx: Tx, referenceHash: string): Promise<Outcome<{ row: LoginChallenge; now: Date }>> {
    const head = await tx.loginChallenge.findUnique({ where: { referenceHash }, select: { id: true, userId: true } });
    if (!head) return fail('CHALLENGE_CLOSED', { state: 'UNKNOWN' });
    await lockUserForShare(tx, head.userId);
    await lockChallenge(tx, head.id);
    const row = await tx.loginChallenge.findUniqueOrThrow({ where: { id: head.id } });
    if (row.status === 'LOCKED') return fail('ATTEMPTS_EXHAUSTED', { attemptsRemaining: 0 });
    if (row.status === 'EXPIRED') return fail('CHALLENGE_EXPIRED');
    if (row.status !== 'PENDING') return fail('CHALLENGE_CLOSED', { state: row.status === 'CONSUMED' ? 'CONSUMED' : 'REVOKED' });
    const now = this.clock.now();
    if (now >= row.expiresAt) {
      await this.end(tx, row.id, row.userId, now, 'EXPIRED', 'EXPIRED');
      return fail('CHALLENGE_EXPIRED');
    }
    const user = await tx.user.findUnique({ where: { id: row.userId }, select: { email: true, passwordHash: true, active: true } });
    if (!user?.active) {
      await this.end(tx, row.id, row.userId, now, 'REVOKED', 'ACCOUNT_INACTIVE');
      return fail('ACCOUNT_UNAVAILABLE');
    }
    if (!this.crypto.verifyBinding({ userId: row.userId, email: user.email, passwordHash: user.passwordHash, keyVersion: row.keyVersion, expectedTag: row.bindingTag })) {
      await this.end(tx, row.id, row.userId, now, 'REVOKED', 'CREDENTIALS_CHANGED');
      return fail('ACCOUNT_UNAVAILABLE');
    }
    return ok({ row, now });
  }

  /** Terminal transition of a LOCKED (by the caller) PENDING challenge + its event, in the caller's transaction. */
  private async end(tx: Tx, challengeId: string, userId: string, now: Date, status: 'EXPIRED' | 'REVOKED', reason: LoginChallengeEndReason) {
    const done = await tx.loginChallenge.updateMany({
      where: { id: challengeId, status: 'PENDING' },
      data: { status, endReason: reason, endedAt: now, ...(status === 'REVOKED' ? { revokedAt: now } : {}) },
    });
    if (done.count !== 1) return;
    await recordAuthSecurityEvent(tx, { type: status === 'EXPIRED' ? 'CHALLENGE_EXPIRED' : 'CHALLENGE_REVOKED', userId, challengeId, reason });
  }
}
