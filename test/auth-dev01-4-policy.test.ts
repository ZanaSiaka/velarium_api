// DEV-01.4 — unit tests: configuration (DEV-01.6d.2: D-1 compatibility check, D-3 secrets), rate-limit
// table, HTTP error contract. No database, no network.
// Run: node --import tsx --test test/auth-dev01-4-policy.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { assertAuth2faCompatibility, Auth2faConfigurationError } from '../src/modules/auth/login-security/auth-2fa-mode';
import { assertAuth2faSecurityConfiguration, JWT_SECRET_MIN_BYTES } from '../src/modules/auth/two-factor/auth-2fa-startup.check';
import { LoginOtpKeyring } from '../src/modules/auth/login-security/login-otp-crypto';
import { USER_ADMIN_SELECT, USER_DETAIL_SELECT, FORBIDDEN_USER_RESPONSE_FIELDS } from '../src/modules/users/user-response.contract';
import { AuthRateLimitConfigurationError, DEFAULT_AUTH_RATE_LIMITS, maxRateLimitWindowMs, readAuthRateLimits } from '../src/modules/auth/login-security/auth-rate-limit-policy';
import { RateLimitExceededError } from '../src/modules/auth/login-security/auth-rate-limiter.service';
import { LoginChallengeError } from '../src/modules/auth/login-security/login-security-errors';
import { OtpDeliveryError } from '../src/modules/auth/login-security/login-otp-delivery.service';
import { LoginOtpConfigurationError } from '../src/modules/auth/login-security/login-otp-crypto';
import { AUTH_ERROR, AuthHttpException, toAuthHttpError } from '../src/modules/auth/two-factor/auth-http-errors';

const MIN = 60_000;

test('D-1 : AUTH_2FA_REQUIRED absente ou "true" acceptée ; false, vide explicite ou autre valeur → refus ; aucun mode', () => {
  assert.doesNotThrow(() => assertAuth2faCompatibility({}));
  assert.doesNotThrow(() => assertAuth2faCompatibility({ AUTH_2FA_REQUIRED: undefined }));
  assert.doesNotThrow(() => assertAuth2faCompatibility({ AUTH_2FA_REQUIRED: 'true' }));
  for (const bad of ['false', '', 'FALSE', '0', 'TRUE', '1', 'yes', 'on', ' true', 'true ', 'legacy', 'LEGACY']) {
    assert.throws(() => assertAuth2faCompatibility({ AUTH_2FA_REQUIRED: bad }), (e: Error) => e instanceof Auth2faConfigurationError && (e as Auth2faConfigurationError).reason === 'AUTH_2FA_REQUIRED', JSON.stringify(bad));
  }
  // The module no longer exports any mode reader: nothing can select a password-only flow.
  const exported = Object.keys(require('../src/modules/auth/login-security/auth-2fa-mode'));
  assert.deepEqual(exported.sort(), ['AUTH_2FA_ENV', 'Auth2faConfigurationError', 'assertAuth2faCompatibility'].sort());
});

test('D-3 : JWT_SECRET ≥ 32 octets, attestation valide et distincte ; jamais de valeur dans l’erreur', () => {
  const ok = { JWT_SECRET: randomBytes(48).toString('base64url'), TRUSTED_CLIENT_IP_ATTESTATION_SECRET: randomBytes(32).toString('base64url') };
  assert.equal(JWT_SECRET_MIN_BYTES, 32);
  assert.doesNotThrow(() => assertAuth2faSecurityConfiguration(ok));
  assert.doesNotThrow(() => assertAuth2faSecurityConfiguration({ ...ok, JWT_SECRET: 'x'.repeat(32) }), 'exactly 32 bytes');
  const reason = (env: Record<string, string | undefined>) => { try { assertAuth2faSecurityConfiguration(env); return null; } catch (e) { assert.ok(e instanceof Auth2faConfigurationError); for (const v of Object.values(env)) if (v && v.length > 8) assert.ok(!(e as Error).message.includes(v), 'no value in the error'); return (e as Auth2faConfigurationError).reason; } };
  assert.equal(reason({ ...ok, JWT_SECRET: undefined }), 'JWT_SECRET');
  assert.equal(reason({ ...ok, JWT_SECRET: '' }), 'JWT_SECRET');
  assert.equal(reason({ ...ok, JWT_SECRET: 'x'.repeat(31) }), 'JWT_SECRET', '31 bytes refused');
  assert.equal(reason({ ...ok, JWT_SECRET: 'é'.repeat(15) }), 'JWT_SECRET', '30 bytes (15 characters) refused');
  assert.equal(reason({ ...ok, TRUSTED_CLIENT_IP_ATTESTATION_SECRET: undefined }), 'TRUSTED_CLIENT_IP_ATTESTATION_SECRET');
  assert.equal(reason({ ...ok, TRUSTED_CLIENT_IP_ATTESTATION_SECRET: 'court' }), 'TRUSTED_CLIENT_IP_ATTESTATION_SECRET');
  assert.equal(reason({ ...ok, TRUSTED_CLIENT_IP_ATTESTATION_SECRET: ok.JWT_SECRET }), 'TRUSTED_CLIENT_IP_ATTESTATION_SECRET', 'must differ from JWT_SECRET');
  assert.equal(reason({ ...ok, AUTH_2FA_REQUIRED: 'false' }), 'AUTH_2FA_REQUIRED');
  assert.equal(reason({ ...ok, AUTH_2FA_REQUIRED: '' }), 'AUTH_2FA_REQUIRED');
});

test('D-3 : trousseau OTP — format, version active, secret étranger (JWT, AUTH_SECRET, attestation) refusés', () => {
  const key = randomBytes(32).toString('hex');
  const ready = (env: Record<string, string>) => { try { new LoginOtpKeyring(env).assertReady(); return true; } catch { return false; } };
  assert.equal(ready({ AUTH_OTP_KEYRING: `1:${key}`, AUTH_OTP_ACTIVE_KEY_VERSION: '1' }), true);
  assert.equal(ready({ AUTH_OTP_KEYRING: `1:${key}`, AUTH_OTP_ACTIVE_KEY_VERSION: '2' }), false, 'active version absent');
  assert.equal(ready({ AUTH_OTP_KEYRING: '1:abcd', AUTH_OTP_ACTIVE_KEY_VERSION: '1' }), false, 'too short');
  assert.equal(ready({ AUTH_OTP_KEYRING: `1:${'ab'.repeat(32)}`, AUTH_OTP_ACTIVE_KEY_VERSION: '1' }), false, 'trivial key');
  assert.equal(ready({ AUTH_OTP_KEYRING: '', AUTH_OTP_ACTIVE_KEY_VERSION: '1' }), false);
  assert.equal(ready({ AUTH_OTP_KEYRING: `1:${key}`, AUTH_OTP_ACTIVE_KEY_VERSION: '1', JWT_SECRET: key }), false, 'foreign secret (JWT) reused');
  assert.equal(ready({ AUTH_OTP_KEYRING: `1:${key}`, AUTH_OTP_ACTIVE_KEY_VERSION: '1', AUTH_SECRET: key }), false, 'foreign secret (AUTH_SECRET) reused');
});

test('Contrat des réponses utilisateur : liste blanche explicite, aucun champ sensible sélectionnable', () => {
  assert.deepEqual(Object.keys(USER_ADMIN_SELECT).sort(), ['active', 'createdAt', 'email', 'id', 'image', 'name', 'role', 'updatedAt']);
  assert.deepEqual(Object.keys(USER_DETAIL_SELECT).sort(), ['active', 'contrats', 'createdAt', 'email', 'id', 'image', 'name', 'pieces', 'role', 'updatedAt']);
  for (const select of [USER_ADMIN_SELECT, USER_DETAIL_SELECT]) {
    for (const field of FORBIDDEN_USER_RESPONSE_FIELDS) assert.ok(!(field in select), field);
  }
  // Nested relations never pull a User back (no passwordHash through contrat/pieces).
  assert.ok(!JSON.stringify(USER_DETAIL_SELECT).includes('"user"'));
});

test('Seuils D-03 / D-08 par défaut (décisions validées)', () => {
  const t = DEFAULT_AUTH_RATE_LIMITS;
  assert.deepEqual(t.PASSWORD_FAILURE_ACCOUNT_IP, { limit: 5, windowMs: 15 * MIN });
  assert.deepEqual(t.PASSWORD_FAILURE_ACCOUNT, { limit: 30, windowMs: 15 * MIN });
  assert.deepEqual(t.CHALLENGE_CREATION_ACCOUNT, { limit: 3, windowMs: 15 * MIN });
  assert.deepEqual(t.OTP_SEND_ACCOUNT, { limit: 6, windowMs: 60 * MIN });
  assert.deepEqual(t.OTP_FAILURE_ACCOUNT, { limit: 10, windowMs: 15 * MIN });
  assert.deepEqual(t.LOGIN_ATTEMPT_IP, { limit: 100, windowMs: 5 * MIN });
  assert.deepEqual(t.CHALLENGE_CREATION_IP, { limit: 60, windowMs: 15 * MIN });
  assert.deepEqual(t.OTP_VERIFY_IP, { limit: 150, windowMs: 15 * MIN });
  assert.deepEqual(t.OTP_RESEND_IP, { limit: 60, windowMs: 15 * MIN });
  // RESET-02 — password recovery
  assert.deepEqual(t.PASSWORD_RESET_REQUEST_ACCOUNT, { limit: 3, windowMs: 15 * MIN });
  assert.deepEqual(t.PASSWORD_RESET_REQUEST_IP, { limit: 10, windowMs: 15 * MIN });
  assert.deepEqual(t.PASSWORD_RESET_CONFIRM_IP, { limit: 20, windowMs: 15 * MIN });
  assert.equal(maxRateLimitWindowMs(t), 60 * MIN);
  assert.ok(Object.isFrozen(t));
});

test('Seuils ajustables : AUTH_RATE_LIMIT_<SCOPE>=<limite>/<secondes>, valeur invalide refusée', () => {
  const t = readAuthRateLimits({ AUTH_RATE_LIMIT_LOGIN_ATTEMPT_IP: '200/600' });
  assert.deepEqual(t.LOGIN_ATTEMPT_IP, { limit: 200, windowMs: 600_000 });
  assert.deepEqual(t.OTP_VERIFY_IP, DEFAULT_AUTH_RATE_LIMITS.OTP_VERIFY_IP);
  for (const bad of ['0/300', '100', '100/30', '100/100000', 'abc', '-1/300', '100/300/1']) {
    assert.throws(() => readAuthRateLimits({ AUTH_RATE_LIMIT_OTP_RESEND_IP: bad }), AuthRateLimitConfigurationError);
  }
});

test('Contrat d’erreurs : codes stables, statuts, Retry-After, aucune fuite interne', () => {
  const cases: [unknown, number, string, number | undefined][] = [
    [new RateLimitExceededError('LOGIN_ATTEMPT_IP', 42), 429, AUTH_ERROR.IP_RATE_LIMITED, 42],
    [new RateLimitExceededError('PASSWORD_FAILURE_ACCOUNT_IP', 7), 429, AUTH_ERROR.ACCOUNT_RATE_LIMITED, 7],
    [new RateLimitExceededError('OTP_SEND_ACCOUNT', 9), 429, AUTH_ERROR.ACCOUNT_RATE_LIMITED, 9],
    [new LoginChallengeError('CHALLENGE_CLOSED', { state: 'UNKNOWN' }), 410, AUTH_ERROR.CHALLENGE_INVALID, undefined],
    [new LoginChallengeError('CHALLENGE_CLOSED', { state: 'CONSUMED' }), 410, AUTH_ERROR.CHALLENGE_CONSUMED, undefined],
    [new LoginChallengeError('CHALLENGE_CLOSED', { state: 'REVOKED' }), 410, AUTH_ERROR.CHALLENGE_REVOKED, undefined],
    [new LoginChallengeError('CHALLENGE_EXPIRED'), 410, AUTH_ERROR.CHALLENGE_EXPIRED, undefined],
    [new LoginChallengeError('CODE_EXPIRED'), 400, AUTH_ERROR.OTP_EXPIRED, undefined],
    [new LoginChallengeError('INVALID_CODE', { attemptsRemaining: 3 }), 400, AUTH_ERROR.OTP_INVALID, undefined],
    [new LoginChallengeError('ATTEMPTS_EXHAUSTED'), 410, AUTH_ERROR.OTP_ATTEMPTS_EXHAUSTED, undefined],
    [new LoginChallengeError('RESEND_TOO_EARLY', { retryAfterSeconds: 30 }), 429, AUTH_ERROR.OTP_RESEND_TOO_EARLY, 30],
    [new LoginChallengeError('RESEND_LIMIT'), 409, AUTH_ERROR.OTP_RESEND_LIMIT, undefined],
    [new LoginChallengeError('ACCOUNT_UNAVAILABLE'), 401, AUTH_ERROR.CHALLENGE_REJECTED, undefined],
    [new OtpDeliveryError('DELIVERY_UNAVAILABLE'), 503, AUTH_ERROR.OTP_DELIVERY_UNAVAILABLE, undefined],
    [new OtpDeliveryError('DELIVERY_FAILED', { challengeRevoked: true }), 503, AUTH_ERROR.OTP_DELIVERY_FAILED, undefined],
    [new OtpDeliveryError('DELIVERY_FAILED', { previousCodeInvalidated: true, retryAfterSeconds: 60, resendsRemaining: 2 }), 503, AUTH_ERROR.OTP_DELIVERY_FAILED, 60],
    [new LoginOtpConfigurationError(), 503, AUTH_ERROR.AUTH_2FA_MISCONFIGURED, undefined],
  ];
  for (const [error, status, code, retry] of cases) {
    const mapped = toAuthHttpError(error);
    assert.ok(mapped instanceof AuthHttpException);
    assert.equal(mapped.getStatus(), status, code);
    assert.equal((mapped.getResponse() as { code: string }).code, code);
    assert.equal(mapped.retryAfterSeconds, retry, `${code} retry`);
  }
  const resend = toAuthHttpError(new OtpDeliveryError('DELIVERY_FAILED', { previousCodeInvalidated: true, retryAfterSeconds: 60, resendsRemaining: 2 })).getResponse() as Record<string, unknown>;
  assert.equal(resend.previousCodeInvalidated, true);
  assert.equal(resend.resendsRemaining, 2);
  const prismaLike = Object.assign(new Error('Invalid `prisma.user.findUnique()` invocation: connection to db.neon.tech failed, password=…'), { name: 'PrismaClientKnownRequestError' });
  const hidden = toAuthHttpError(prismaLike);
  assert.equal(hidden.getStatus(), 503);
  assert.deepEqual(hidden.getResponse(), { statusCode: 503, code: AUTH_ERROR.AUTH_UNAVAILABLE, message: 'Authentification momentanément indisponible.' });
});
