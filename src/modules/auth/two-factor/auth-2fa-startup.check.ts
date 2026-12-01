import { Injectable, OnModuleInit } from '@nestjs/common';
import { assertAuth2faCompatibility, Auth2faConfigurationError } from '../login-security/auth-2fa-mode';
import { LoginOtpCrypto } from '../login-security/login-otp-crypto';
import { LoginOtpMailer } from '../login-security/login-otp-mailer';
import { ATTESTATION_SECRET_FORMAT } from './two-factor-guards';

/** D-3 — minimum size of the JWT signing secret, in BYTES (UTF-8), not characters. */
export const JWT_SECRET_MIN_BYTES = 32;

/**
 * DEV-01.6d.2 — UNCONDITIONAL startup check of every indispensable security setting: a missing or
 * invalid value refuses to START the API (never a degraded or password-only mode). Values are never
 * printed: errors carry only the name of the failing element.
 *   - AUTH_2FA_REQUIRED: absent or "true" only (D-1, compatibility check, never a flow switch);
 *   - JWT_SECRET: present, ≥ 32 bytes (D-3);
 *   - AUTH_OTP_KEYRING / AUTH_OTP_ACTIVE_KEY_VERSION: format, active version, refusal of foreign secrets
 *     (JWT, AUTH_SECRET, attestation, Brevo…) — LoginOtpKeyring.assertReady;
 *   - Brevo: API key, sender, timeout (LoginOtpMailer.assertReady);
 *   - TRUSTED_CLIENT_IP_ATTESTATION_SECRET: format, and distinct from JWT_SECRET.
 */
@Injectable()
export class Auth2faStartupCheck implements OnModuleInit {
  constructor(private readonly crypto: LoginOtpCrypto, private readonly mailer: LoginOtpMailer) {}

  onModuleInit() {
    assertAuth2faSecurityConfiguration(process.env);
    try { this.crypto.assertReady(); } catch { throw new Auth2faConfigurationError('AUTH_OTP_KEYRING'); }
    try { this.mailer.assertReady(); } catch { throw new Auth2faConfigurationError('BREVO'); }
  }
}

/**
 * D-3 — JWT signing secret, validated wherever it is read (JwtStrategy is constructed BEFORE the startup
 * check runs: a missing or short secret must fail explicitly there too, never with a library error).
 */
export function requireJwtSecret(env: Readonly<Record<string, string | undefined>>): string {
  const jwtSecret = env.JWT_SECRET;
  if (!jwtSecret || Buffer.byteLength(jwtSecret, 'utf8') < JWT_SECRET_MIN_BYTES) throw new Auth2faConfigurationError('JWT_SECRET');
  return jwtSecret;
}

/** Pure part of the startup check (unit-testable without Nest). */
export function assertAuth2faSecurityConfiguration(env: Readonly<Record<string, string | undefined>>): void {
  assertAuth2faCompatibility(env);
  const jwtSecret = requireJwtSecret(env);
  const attestation = env.TRUSTED_CLIENT_IP_ATTESTATION_SECRET;
  if (!attestation || !ATTESTATION_SECRET_FORMAT.test(attestation)) throw new Auth2faConfigurationError('TRUSTED_CLIENT_IP_ATTESTATION_SECRET');
  if (attestation === jwtSecret) throw new Auth2faConfigurationError('TRUSTED_CLIENT_IP_ATTESTATION_SECRET');
}
