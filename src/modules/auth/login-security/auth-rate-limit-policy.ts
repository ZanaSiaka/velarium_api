import { AuthRateLimitScope } from '../../../../generated/prisma/client';

/**
 * DEV-01.4 — single source of the persistent rate-limit thresholds (D-03 per account, D-08 per IP).
 * Validated decisions: persistent sliding windows (AuthRateLimitHit); password failures counted per
 * (identity × attested IP) with a per-identity ceiling, so that knowing an e-mail address is not
 * enough to block its owner. Per-challenge limits (5 attempts, 3 resends, 60 s) stay in
 * LOGIN_OTP_POLICY and are enforced by the challenge service.
 *
 * Adjustable without code change through `AUTH_RATE_LIMIT_<SCOPE>=<limit>/<windowSeconds>`
 * (e.g. AUTH_RATE_LIMIT_LOGIN_ATTEMPT_IP=100/300). An invalid value is a configuration error
 * (startup refused in 2FA mode), never a silent fallback.
 */
export type RateLimitRule = Readonly<{ limit: number; windowMs: number }>;
export type RateLimitTable = Readonly<Record<AuthRateLimitScope, RateLimitRule>>;

const MIN = 60_000;
export const DEFAULT_AUTH_RATE_LIMITS: RateLimitTable = Object.freeze({
  // D-03 — per account
  PASSWORD_FAILURE_ACCOUNT_IP: { limit: 5, windowMs: 15 * MIN },   // 5 password failures / 15 min per (identity, IP)
  PASSWORD_FAILURE_ACCOUNT: { limit: 30, windowMs: 15 * MIN },     // ceiling per identity, all IPs
  CHALLENGE_CREATION_ACCOUNT: { limit: 3, windowMs: 15 * MIN },
  OTP_SEND_ACCOUNT: { limit: 6, windowMs: 60 * MIN },              // resends included
  OTP_FAILURE_ACCOUNT: { limit: 10, windowMs: 15 * MIN },          // wrong codes, all challenges
  // D-08 — per attested client IP
  LOGIN_ATTEMPT_IP: { limit: 100, windowMs: 5 * MIN },
  CHALLENGE_CREATION_IP: { limit: 60, windowMs: 15 * MIN },
  OTP_VERIFY_IP: { limit: 150, windowMs: 15 * MIN },               // also counts status / abandon reads
  OTP_RESEND_IP: { limit: 60, windowMs: 15 * MIN },
  // RESET-02 — password recovery
  PASSWORD_RESET_REQUEST_ACCOUNT: { limit: 3, windowMs: 15 * MIN }, // per submitted identity, known or not
  PASSWORD_RESET_REQUEST_IP: { limit: 10, windowMs: 15 * MIN },
  PASSWORD_RESET_CONFIRM_IP: { limit: 20, windowMs: 15 * MIN },
  // PERM-05.1 — sanctions search (name lookup into sensitive data): persistent, shared by every instance of the API
  SANCTION_SEARCH_ACCOUNT: { limit: 30, windowMs: MIN },
  SANCTION_SEARCH_IP: { limit: 60, windowMs: MIN },
});

export class AuthRateLimitConfigurationError extends Error {
  constructor(readonly variable: string) { super(`Invalid rate-limit configuration (${variable}).`); this.name = 'AuthRateLimitConfigurationError'; }
}

export function readAuthRateLimits(env: Readonly<Record<string, string | undefined>>): RateLimitTable {
  const table: Record<string, RateLimitRule> = {};
  for (const [scope, rule] of Object.entries(DEFAULT_AUTH_RATE_LIMITS)) {
    const name = `AUTH_RATE_LIMIT_${scope}`;
    const raw = env[name];
    if (raw === undefined || raw === '') { table[scope] = rule; continue; }
    const match = /^(\d{1,5})\/(\d{2,6})$/.exec(raw.trim());
    const limit = match ? Number(match[1]) : NaN, seconds = match ? Number(match[2]) : NaN;
    if (!match || limit < 1 || limit > 10_000 || seconds < 60 || seconds > 86_400) throw new AuthRateLimitConfigurationError(name);
    table[scope] = Object.freeze({ limit, windowMs: seconds * 1000 });
  }
  return Object.freeze(table);
}

/** Longest window: retention bound of the technical table. */
export const maxRateLimitWindowMs = (table: RateLimitTable) => Math.max(...Object.values(table).map(rule => rule.windowMs));
