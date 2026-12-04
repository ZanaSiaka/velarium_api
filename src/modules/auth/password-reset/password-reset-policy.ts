/** RESET-02 — single source of the password-recovery constants (validated decisions). */
export const PASSWORD_RESET_POLICY = Object.freeze({
  /** Link lifetime. Single use: the token is expired by the transaction that consumes it. */
  tokenTtlMs: 30 * 60_000,
  /** 32 random bytes, 64 lowercase hex characters (format checked by ResetPasswordDto). */
  tokenBytes: 32,
  /** In-process e-mail queue: jobs waiting or running, parallel jobs, Brevo timeout, shutdown drain. */
  queueCapacity: 100,
  queueConcurrency: 2,
  deliveryTimeoutMs: 10_000,
  drainTimeoutMs: 15_000,
});

/** Front-end page of the link. The token travels in the URL FRAGMENT only (never sent to any server). */
export const PASSWORD_RESET_PATH = '/auth/reset-password';

export function buildPasswordResetLink(trustedOrigin: string, token: string): string {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid reset token format.');
  const url = new URL(PASSWORD_RESET_PATH, trustedOrigin);
  url.hash = `token=${token}`;
  return url.toString();
}
