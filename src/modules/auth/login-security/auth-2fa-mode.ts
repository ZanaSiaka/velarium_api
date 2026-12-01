/**
 * DEV-01.6d.2 (D-1) — the e-mail 2FA is mandatory BY CONSTRUCTION: no mode, no switch, no password-only
 * path exists any more. AUTH_2FA_REQUIRED is now only a TRANSITIONAL COMPATIBILITY CHECK of existing
 * environment files; it never selects an authentication flow:
 *
 *   AUTH_2FA_REQUIRED absent  → accepted (OTP mandatory)
 *   AUTH_2FA_REQUIRED "true"  → accepted (OTP mandatory)
 *   "false", "" (explicitly empty) or any other value → configuration error: the API refuses to START,
 *     so that nobody can believe the 2FA was disabled by configuration.
 *
 * Checked at startup by Auth2faStartupCheck (with every other indispensable security setting).
 */
export const AUTH_2FA_ENV = 'AUTH_2FA_REQUIRED';

export class Auth2faConfigurationError extends Error {
  constructor(readonly reason: string) { super(`Mandatory 2FA configuration invalid (${reason}).`); this.name = 'Auth2faConfigurationError'; }
}

export function assertAuth2faCompatibility(env: Readonly<Record<string, string | undefined>>): void {
  if (!Object.prototype.hasOwnProperty.call(env, AUTH_2FA_ENV) || env[AUTH_2FA_ENV] === undefined) return;
  if (env[AUTH_2FA_ENV] === 'true') return;
  throw new Auth2faConfigurationError(AUTH_2FA_ENV);
}
