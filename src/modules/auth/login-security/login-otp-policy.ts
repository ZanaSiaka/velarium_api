/**
 * DEV-01.2 — single source of the mandatory e-mail 2FA security parameters.
 * Mirrored as defence in depth by the CHECK constraints of migration
 * 20261130000000_add_login_otp_foundations (any change here requires a migration there).
 * Per-challenge limits do NOT replace the future global limits per account and per IP.
 */
export const LOGIN_OTP_POLICY = Object.freeze({
  codeDigits: 6,
  codeTtlMs: 5 * 60_000,
  maxFailedAttempts: 5,
  resendCooldownMs: 60_000,
  maxResends: 3,
  challengeTtlMs: 15 * 60_000,
  // DEV-01.3 (D-09): upper bound of the single, synchronous Brevo HTTP attempt (no retry, no queue).
  // BREVO_HTTP_TIMEOUT_MS can only LOWER it for OTP e-mails.
  deliveryTimeoutMs: 10_000,
});

/**
 * Provisional reference: identical to the current bearer lifetime (JwtModule `expiresIn: '7d'`,
 * Auth.js `maxAge` 7 days). No refresh token.
 */
export const AUTH_SESSION_POLICY = Object.freeze({
  ttlMs: 7 * 24 * 60 * 60_000,
});

/** Server clock abstraction: every date of the 2FA lifecycle comes from here (controllable in tests). */
export interface Clock {
  now(): Date;
}
export const systemClock: Clock = Object.freeze({ now: () => new Date() });
export const LOGIN_SECURITY_CLOCK = Symbol('LOGIN_SECURITY_CLOCK');

const plus = (date: Date, ms: number) => new Date(date.getTime() + ms);

/** A code is valid 5 minutes after its emission, never beyond the absolute challenge expiry. */
export function codeExpiry(sentAt: Date, challengeExpiresAt: Date): Date {
  return new Date(Math.min(sentAt.getTime() + LOGIN_OTP_POLICY.codeTtlMs, challengeExpiresAt.getTime()));
}
export function challengeExpiry(createdAt: Date): Date {
  return plus(createdAt, LOGIN_OTP_POLICY.challengeTtlMs);
}
export function resendAvailableAt(lastSentAt: Date): Date {
  return plus(lastSentAt, LOGIN_OTP_POLICY.resendCooldownMs);
}
export function sessionExpiry(createdAt: Date): Date {
  return plus(createdAt, AUTH_SESSION_POLICY.ttlMs);
}
