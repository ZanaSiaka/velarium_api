import { Inject, Injectable } from '@nestjs/common';
import { AuthRateLimitScope, Prisma } from '../../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AUTH_RATE_LIMITS, AuthRateLimitTableToken } from './auth-rate-limit.tokens';
import { RateLimitTable } from './auth-rate-limit-policy';
import { LoginOtpCrypto } from './login-otp-crypto';
import { Clock, LOGIN_SECURITY_CLOCK } from './login-otp-policy';

export type RateLimitKey = Readonly<{ scope: AuthRateLimitScope; value: string | readonly string[] }>;
/** Hits recorded by a successful `consume`; may be released (refund) when the action did not count. */
export type RateLimitReservation = Readonly<{ ids: readonly bigint[] }>;
export const EMPTY_RESERVATION: RateLimitReservation = Object.freeze({ ids: [] });

export class RateLimitExceededError extends Error {
  constructor(readonly scope: AuthRateLimitScope, readonly retryAfterSeconds: number) {
    super(`Rate limit exceeded (${scope}).`);
    this.name = 'RateLimitExceededError';
  }
  get perIp(): boolean { return this.scope.endsWith('_IP') && this.scope !== 'PASSWORD_FAILURE_ACCOUNT_IP'; }
}

/**
 * DEV-01.4 — persistent sliding-window limiter (table AuthRateLimitHit).
 *
 * `consume(keys)` is ATOMIC and all-or-nothing, in ONE short transaction:
 *   advisory transaction locks per (scope, keyTag) taken in a stable order (no deadlock between
 *   multi-key callers) → expired hits of these keys purged → count per key in its window →
 *   if any key is full: nothing is written, RateLimitExceededError(retryAfter of the blocking key)
 *   else one hit per key is inserted and returned as a reservation.
 * Concurrent callers on the same key are serialized by the advisory lock: the limit can never be
 * exceeded. "Failure-only" limits (password, wrong OTP) use RESERVATION: the hit is taken BEFORE the
 * check and released afterwards if the action succeeded — atomic, with no lock held during bcrypt,
 * PostgreSQL challenge work or the Brevo call. A crash between reserve and release counts as a failure
 * (conservative). Restrictions expire by themselves (sliding window); nothing locks an account permanently.
 * Keys are stored as keyed HMAC tags only.
 */
@Injectable()
export class AuthRateLimiter {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: LoginOtpCrypto,
    @Inject(AUTH_RATE_LIMITS) private readonly limits: AuthRateLimitTableToken,
    @Inject(LOGIN_SECURITY_CLOCK) private readonly clock: Clock,
  ) {}

  rules(): RateLimitTable { return this.limits; }

  async consume(keys: readonly RateLimitKey[]): Promise<RateLimitReservation> {
    if (!keys.length) return EMPTY_RESERVATION;
    const tagged = keys.map(key => ({ scope: key.scope, rule: this.limits[key.scope], tag: this.crypto.rateLimitTag(key.scope, key.value) }))
      .sort((a, b) => (a.scope + a.tag < b.scope + b.tag ? -1 : 1));
    return this.prisma.$transaction(async tx => {
      const now = this.clock.now();
      for (const key of tagged) {
        await tx.$queryRaw(Prisma.sql`SELECT 1 AS locked FROM pg_advisory_xact_lock(726521::int, hashtext(${key.scope + ':' + key.tag})::int)`);
      }
      let blocked: RateLimitExceededError | null = null; // decided under the locks, thrown after the transaction
      for (const key of tagged) {
        const since = new Date(now.getTime() - key.rule.windowMs);
        await tx.authRateLimitHit.deleteMany({ where: { scope: key.scope, keyTag: key.tag, occurredAt: { lte: since } } });
        const hits = await tx.authRateLimitHit.findMany({ where: { scope: key.scope, keyTag: key.tag, occurredAt: { gt: since } },
          select: { occurredAt: true }, orderBy: { occurredAt: 'asc' }, take: key.rule.limit });
        if (hits.length >= key.rule.limit) {
          // The window frees one slot when its OLDEST counted hit leaves it.
          const retry = Math.max(1, Math.ceil((hits[0].occurredAt.getTime() + key.rule.windowMs - now.getTime()) / 1000));
          if (!blocked || retry > blocked.retryAfterSeconds) blocked = new RateLimitExceededError(key.scope, retry);
        }
      }
      if (blocked) return { blocked, ids: [] as bigint[] };
      const ids: bigint[] = [];
      for (const key of tagged) {
        const hit = await tx.authRateLimitHit.create({ data: { scope: key.scope, keyTag: key.tag, occurredAt: now }, select: { id: true } });
        ids.push(hit.id);
      }
      return { blocked: null, ids };
    }, { maxWait: 5000, timeout: 10000 }).then(result => {
      if (result.blocked instanceof RateLimitExceededError) throw result.blocked;
      return { ids: result.ids };
    });
  }

  /** Refund of a reservation whose action did not count (e.g. correct password). Idempotent. */
  async release(reservation: RateLimitReservation | null | undefined): Promise<void> {
    if (!reservation?.ids.length) return;
    await this.prisma.authRateLimitHit.deleteMany({ where: { id: { in: [...reservation.ids] } } });
  }

  /** Global purge of hits older than the longest window (technical table; the journal is never purged). */
  async purgeExpired(): Promise<number> {
    const longest = Math.max(...Object.values(this.limits).map(rule => rule.windowMs));
    const { count } = await this.prisma.authRateLimitHit.deleteMany({ where: { occurredAt: { lte: new Date(this.clock.now().getTime() - longest) } } });
    return count;
  }
}
