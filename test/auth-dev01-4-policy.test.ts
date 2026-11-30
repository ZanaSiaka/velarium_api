// DEV-01.4 — unit tests: transitional switch, rate-limit table, HTTP error contract. No database, no network.
// Run: node --import tsx --test test/auth-dev01-4-policy.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Auth2faConfigurationError, readAuth2faMode } from '../src/modules/auth/login-security/auth-2fa-mode';
import { AuthRateLimitConfigurationError, DEFAULT_AUTH_RATE_LIMITS, maxRateLimitWindowMs, readAuthRateLimits } from '../src/modules/auth/login-security/auth-rate-limit-policy';
import { RateLimitExceededError } from '../src/modules/auth/login-security/auth-rate-limiter.service';
import { LoginChallengeError } from '../src/modules/auth/login-security/login-security-errors';
import { OtpDeliveryError } from '../src/modules/auth/login-security/login-otp-delivery.service';
import { LoginOtpConfigurationError } from '../src/modules/auth/login-security/login-otp-crypto';
import { AUTH_ERROR, AuthHttpException, toAuthHttpError } from '../src/modules/auth/two-factor/auth-http-errors';

const MIN = 60_000;

test('Interrupteur : LEGACY par défaut, REQUIRED uniquement sur "true", toute autre valeur refusée', () => {
  assert.equal(readAuth2faMode({}), 'LEGACY');
  assert.equal(readAuth2faMode({ AUTH_2FA_REQUIRED: '' }), 'LEGACY');
  assert.equal(readAuth2faMode({ AUTH_2FA_REQUIRED: 'false' }), 'LEGACY');
  assert.equal(readAuth2faMode({ AUTH_2FA_REQUIRED: 'true' }), 'REQUIRED');
  for (const bad of ['TRUE', '1', 'yes', 'on', ' true', 'true ']) assert.throws(() => readAuth2faMode({ AUTH_2FA_REQUIRED: bad }), Auth2faConfigurationError);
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
