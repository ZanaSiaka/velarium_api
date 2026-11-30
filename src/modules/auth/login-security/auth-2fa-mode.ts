/**
 * DEV-01.4 — TRANSITIONAL deployment switch of the mandatory e-mail 2FA. NOT a per-user or per-role
 * option: it applies to the whole API process, and it must be removed (or locked to REQUIRED) before
 * production (DEV-01.6).
 *
 *   AUTH_2FA_REQUIRED unset, "" or "false" → LEGACY   (current password-only login, new tables never read)
 *   AUTH_2FA_REQUIRED "true"               → REQUIRED (OTP mandatory for every human account)
 *   any other value                        → configuration error: the application refuses to start
 *
 * In REQUIRED mode a missing/invalid OTP keyring, Brevo or IP-attestation configuration also refuses
 * startup (Auth2faStartupCheck), and any runtime failure (PostgreSQL, Brevo) answers an explicit error.
 * There is NO automatic fallback to the password-only login, ever.
 */
export type Auth2faMode = 'LEGACY' | 'REQUIRED';
export const AUTH_2FA_MODE = Symbol('AUTH_2FA_MODE');
export const AUTH_2FA_ENV = 'AUTH_2FA_REQUIRED';

export class Auth2faConfigurationError extends Error {
  constructor(readonly reason: string) { super(`Mandatory 2FA configuration invalid (${reason}).`); this.name = 'Auth2faConfigurationError'; }
}

export function readAuth2faMode(env: Readonly<Record<string, string | undefined>>): Auth2faMode {
  const raw = env[AUTH_2FA_ENV];
  if (raw === undefined || raw === '' || raw === 'false') return 'LEGACY';
  if (raw === 'true') return 'REQUIRED';
  throw new Auth2faConfigurationError(AUTH_2FA_ENV);
}
