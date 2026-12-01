// DEV-01.4 — LOCAL test environment of the 2FA HTTP suites. Must be imported FIRST: AuthModule reads
// JWT_SECRET when it is loaded. Every secret is random per run and distinct (never a real key, never .env).
import { randomBytes } from 'node:crypto';

const distinctHex = () => randomBytes(32).toString('hex');
export const E2E_ENV = Object.freeze({
  JWT_SECRET: randomBytes(48).toString('base64url'),
  AUTH_OTP_KEY: distinctHex(),
  ATTESTATION_SECRET: randomBytes(32).toString('base64url'),
  BREVO_API_KEY: 'xkeysib-local-test-key-0123456789abcdef',
});

Object.assign(process.env, {
  JWT_SECRET: E2E_ENV.JWT_SECRET,
  AUTH_OTP_KEYRING: `1:${E2E_ENV.AUTH_OTP_KEY}`,
  AUTH_OTP_ACTIVE_KEY_VERSION: '1',
  TRUSTED_CLIENT_IP_ATTESTATION_SECRET: E2E_ENV.ATTESTATION_SECRET,
  BREVO_API_KEY: E2E_ENV.BREVO_API_KEY,
  BREVO_SENDER_EMAIL: 'securite@cabinet.test',
  BREVO_SENDER_NAME: 'Cabinet Test',
  BREVO_HTTP_TIMEOUT_MS: '10000',
  INVITATION_EMAIL_TIMEZONE: 'Africa/Abidjan',
});
// DEV-01.6d.2: compatibility variable ABSENT by default (accepted, 2FA mandatory by construction).
delete process.env.AUTH_2FA_REQUIRED;
for (const name of Object.keys(process.env)) if (name.startsWith('AUTH_RATE_LIMIT_')) delete process.env[name];
