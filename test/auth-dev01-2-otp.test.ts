// DEV-01.2 — unit tests of the mandatory e-mail 2FA primitives and policy. No database, no network, no Brevo.
// Secrets are generated locally per run (randomBytes); no .env is read.
// Run: node --import tsx --test test/auth-dev01-2-otp.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AUTH_OTP_ENV, LoginOtpConfigurationError, LoginOtpCrypto, LoginOtpKeyring } from '../src/modules/auth/login-security/login-otp-crypto';
import { AUTH_SESSION_POLICY, LOGIN_OTP_POLICY, challengeExpiry, codeExpiry, resendAvailableAt, sessionExpiry } from '../src/modules/auth/login-security/login-otp-policy';
import { LoginChallengeError } from '../src/modules/auth/login-security/login-security-errors';

const hex = () => randomBytes(32).toString('hex');
const env = (extra: Record<string, string> = {}) => ({ [AUTH_OTP_ENV.keyring]: `1:${hex()}`, [AUTH_OTP_ENV.activeVersion]: '1', ...extra });
const cryptoFor = (vars: Record<string, string | undefined>, random?: (max: number) => number) => new LoginOtpCrypto(new LoginOtpKeyring(vars), random);
const base = { challengeId: 'c-1', userId: 'u-1', codeVersion: 1, keyVersion: 1 };

test('Politique : valeurs du lot, figées', () => {
  assert.deepEqual({ ...LOGIN_OTP_POLICY }, { codeDigits: 6, codeTtlMs: 300_000, maxFailedAttempts: 5, resendCooldownMs: 60_000, maxResends: 3, challengeTtlMs: 900_000, deliveryTimeoutMs: 10_000 });
  assert.equal(AUTH_SESSION_POLICY.ttlMs, 7 * 24 * 3600_000);
  assert.ok(Object.isFrozen(LOGIN_OTP_POLICY) && Object.isFrozen(AUTH_SESSION_POLICY));
  try { (LOGIN_OTP_POLICY as { maxFailedAttempts: number }).maxFailedAttempts = 99; } catch { /* strict mode */ }
  assert.equal(LOGIN_OTP_POLICY.maxFailedAttempts, 5);
});

test('Politique : dates dérivées (code ≤ challenge, renvoi, session)', () => {
  const t0 = new Date('2026-11-30T10:00:00.000Z');
  assert.equal(challengeExpiry(t0).toISOString(), '2026-11-30T10:15:00.000Z');
  assert.equal(codeExpiry(t0, challengeExpiry(t0)).toISOString(), '2026-11-30T10:05:00.000Z');
  // A code resent at 10:13 can never outlive the absolute expiry.
  assert.equal(codeExpiry(new Date('2026-11-30T10:13:00.000Z'), challengeExpiry(t0)).toISOString(), '2026-11-30T10:15:00.000Z');
  assert.equal(resendAvailableAt(t0).toISOString(), '2026-11-30T10:01:00.000Z');
  assert.equal(sessionExpiry(t0).toISOString(), '2026-12-07T10:00:00.000Z');
});

test('Génération : 6 chiffres, zéros initiaux conservés, bornes de la source aléatoire', () => {
  assert.equal(cryptoFor(env(), () => 42).generateCode(), '000042');
  assert.equal(cryptoFor(env(), () => 0).generateCode(), '000000');
  assert.equal(cryptoFor(env(), () => 999_999).generateCode(), '999999');
  for (const bad of [-1, 1_000_000, 1.5, Number.NaN]) assert.throws(() => cryptoFor(env(), () => bad).generateCode(), RangeError);
  const seen = new Set<string>();
  const real = cryptoFor(env());
  for (let i = 0; i < 2000; i++) { const code = real.generateCode(); assert.match(code, /^\d{6}$/); seen.add(code); }
  assert.ok(seen.size > 1990, 'CSPRNG output must not repeat noticeably');
});

test('Génération : la source par défaut est crypto.randomInt sur [0, 10^6[ (uniforme)', () => {
  const bounds: number[] = [];
  cryptoFor(env(), max => { bounds.push(max); return 7; }).generateCode();
  assert.deepEqual(bounds, [1_000_000]);
});

test('Référence publique : 256 bits base64url, unique, empreinte stable et séparée par domaine', () => {
  const c = cryptoFor(env());
  const refs = new Set(Array.from({ length: 500 }, () => c.generateReference()));
  assert.equal(refs.size, 500);
  for (const ref of refs) assert.ok(LoginOtpCrypto.isReference(ref));
  const ref = [...refs][0];
  assert.match(c.referenceHash(ref), /^[a-f0-9]{64}$/);
  assert.equal(c.referenceHash(ref), cryptoFor(env()).referenceHash(ref), 'lookup key does not depend on the OTP key');
  assert.notEqual(c.referenceHash(ref), require('node:crypto').createHash('sha256').update(ref).digest('hex'));
  for (const bad of ['', 'a'.repeat(42), 'a'.repeat(44), 'a'.repeat(42) + '=', 'a'.repeat(42) + '/']) assert.throws(() => c.referenceHash(bad), TypeError);
});

test('Empreinte : acceptée pour le bon code, rejetée sinon', () => {
  const c = cryptoFor(env());
  const expectedHmac = c.codeHmac({ ...base, code: '012345' });
  assert.match(expectedHmac, /^[a-f0-9]{64}$/);
  assert.equal(c.verifyCode({ ...base, code: '012345', expectedHmac }), true);
  assert.equal(c.verifyCode({ ...base, code: '12345', expectedHmac }), false, 'leading zero is significant');
  assert.equal(c.verifyCode({ ...base, code: '012346', expectedHmac }), false);
  assert.equal(c.verifyCode({ ...base, code: '01234a', expectedHmac }), false);
  assert.equal(c.verifyCode({ ...base, code: '012345', expectedHmac: expectedHmac.toUpperCase() }), false);
  assert.equal(c.verifyCode({ ...base, code: '012345', expectedHmac: 'f'.repeat(63) }), false);
});

test('Empreinte : isolation entre challenges, utilisateurs, versions de code et clés', () => {
  const vars = env();
  const c = cryptoFor(vars);
  const reference = c.codeHmac({ ...base, code: '424242' });
  assert.notEqual(c.codeHmac({ ...base, challengeId: 'c-2', code: '424242' }), reference);
  assert.notEqual(c.codeHmac({ ...base, userId: 'u-2', code: '424242' }), reference);
  assert.notEqual(c.codeHmac({ ...base, codeVersion: 2, code: '424242' }), reference, 'a resend invalidates the previous code');
  assert.equal(c.verifyCode({ ...base, challengeId: 'c-2', code: '424242', expectedHmac: reference }), false);
  assert.equal(c.verifyCode({ ...base, userId: 'u-2', code: '424242', expectedHmac: reference }), false);
  assert.equal(c.verifyCode({ ...base, codeVersion: 2, code: '424242', expectedHmac: reference }), false);
  assert.notEqual(cryptoFor(env()).codeHmac({ ...base, code: '424242' }), reference, 'another server key gives another digest');
  // Field boundaries are unambiguous (JSON encoding): ("c-1", "u-1x") ≠ ("c-1u", "-1x").
  assert.notEqual(c.codeHmac({ ...base, challengeId: 'ab', userId: 'c', code: '000001' }), c.codeHmac({ ...base, challengeId: 'a', userId: 'bc', code: '000001' }));
});

test('Séparation des usages : le HMAC du code et la liaison de compte utilisent des sous-clés distinctes', () => {
  const c = cryptoFor(env());
  const binding = c.bindingTag({ userId: 'u-1', email: 'Me@Cabinet.ci ', passwordHash: '$2b$10$x', keyVersion: 1 });
  assert.equal(binding, c.bindingTag({ userId: 'u-1', email: 'me@cabinet.ci', passwordHash: '$2b$10$x', keyVersion: 1 }), 'canonical e-mail');
  assert.equal(c.verifyBinding({ userId: 'u-1', email: 'me@cabinet.ci', passwordHash: '$2b$10$x', keyVersion: 1, expectedTag: binding }), true);
  assert.equal(c.verifyBinding({ userId: 'u-1', email: 'autre@cabinet.ci', passwordHash: '$2b$10$x', keyVersion: 1, expectedTag: binding }), false, 'e-mail change');
  assert.equal(c.verifyBinding({ userId: 'u-1', email: 'me@cabinet.ci', passwordHash: '$2b$10$y', keyVersion: 1, expectedTag: binding }), false, 'password change');
  assert.equal(c.verifyBinding({ userId: 'u-2', email: 'me@cabinet.ci', passwordHash: '$2b$10$x', keyVersion: 1, expectedTag: binding }), false);
});

test('Rotation : vérification avec la version de clé du challenge ; version retirée → refus de configuration', () => {
  const k1 = hex(), k2 = hex();
  const before = cryptoFor({ [AUTH_OTP_ENV.keyring]: `1:${k1}`, [AUTH_OTP_ENV.activeVersion]: '1' });
  const digest = before.codeHmac({ ...base, code: '555555' });
  const rotated = cryptoFor({ [AUTH_OTP_ENV.keyring]: `1:${k1},2:${k2}`, [AUTH_OTP_ENV.activeVersion]: '2' });
  assert.equal(rotated.activeKeyVersion(), 2);
  assert.equal(rotated.verifyCode({ ...base, code: '555555', expectedHmac: digest }), true);
  const retired = cryptoFor({ [AUTH_OTP_ENV.keyring]: `2:${k2}`, [AUTH_OTP_ENV.activeVersion]: '2' });
  assert.throws(() => retired.verifyCode({ ...base, code: '555555', expectedHmac: digest }), LoginOtpConfigurationError);
});

test('Configuration : absente ou invalide → erreur générique sans aucune valeur', () => {
  const key = hex();
  const cases: Record<string, string | undefined>[] = [
    {},
    { [AUTH_OTP_ENV.keyring]: `1:${key}` },                                   // active version missing
    { [AUTH_OTP_ENV.keyring]: `1:${key}`, [AUTH_OTP_ENV.activeVersion]: '2' }, // active version absent from keyring
    { [AUTH_OTP_ENV.keyring]: `1:${key}`, [AUTH_OTP_ENV.activeVersion]: '0' },
    { [AUTH_OTP_ENV.keyring]: key, [AUTH_OTP_ENV.activeVersion]: '1' },         // no version
    { [AUTH_OTP_ENV.keyring]: `1:${key.slice(2)}`, [AUTH_OTP_ENV.activeVersion]: '1' }, // short
    { [AUTH_OTP_ENV.keyring]: `1:${key},1:${hex()}`, [AUTH_OTP_ENV.activeVersion]: '1' }, // duplicate version
    { [AUTH_OTP_ENV.keyring]: `1:${key},2:${key}`, [AUTH_OTP_ENV.activeVersion]: '1' },   // duplicate key
    { [AUTH_OTP_ENV.keyring]: `1:${'0'.repeat(64)}`, [AUTH_OTP_ENV.activeVersion]: '1' }, // all zero
    { [AUTH_OTP_ENV.keyring]: `1:${'ab'.repeat(32)}`, [AUTH_OTP_ENV.activeVersion]: '1' }, // repeated byte
  ];
  for (const vars of cases) {
    const c = cryptoFor(vars);
    assert.throws(() => c.assertReady(), (error: unknown) => {
      assert.ok(error instanceof LoginOtpConfigurationError);
      assert.equal((error as Error).message, 'Login OTP configuration unavailable.');
      assert.ok(!(error as Error).message.includes(key) && !String((error as Error).stack).includes(key));
      return true;
    });
  }
  assert.doesNotThrow(() => cryptoFor(env()).assertReady());
});

test('Séparation des secrets : une clé OTP identique au secret JWT, Auth.js, Google, attestation ou invitation est refusée', () => {
  const key = hex();
  const reused: Record<string, string>[] = [
    { JWT_SECRET: key }, { AUTH_SECRET: key.toUpperCase() }, { GOOGLE_TOKEN_ENCRYPTION_KEY: key },
    { TRUSTED_CLIENT_IP_ATTESTATION_SECRET: key }, { INVITATION_DELIVERY_KEYRING: `3:${hex()},7:${key}` },
  ];
  for (const foreign of reused) {
    assert.throws(() => cryptoFor({ ...foreign, [AUTH_OTP_ENV.keyring]: `1:${key}`, [AUTH_OTP_ENV.activeVersion]: '1' }).assertReady(), LoginOtpConfigurationError);
  }
  // Same bytes given as a raw UTF-8 secret are also detected.
  const ascii = 'velarium-jwt-secret-exactly-32ch';
  const asHex = Buffer.from(ascii, 'utf8').toString('hex');
  assert.equal(asHex.length, 64);
  assert.throws(() => cryptoFor({ JWT_SECRET: ascii, [AUTH_OTP_ENV.keyring]: `1:${asHex}`, [AUTH_OTP_ENV.activeVersion]: '1' }).assertReady(), LoginOtpConfigurationError);
  assert.doesNotThrow(() => cryptoFor({ JWT_SECRET: hex(), ...env() }).assertReady());
});

test('Entrées invalides des primitives : rejet sans écho du code', () => {
  const c = cryptoFor(env());
  assert.throws(() => c.codeHmac({ ...base, code: '98765' }), (e: unknown) => e instanceof TypeError && !(e as Error).message.includes('98765'));
  assert.throws(() => c.codeHmac({ ...base, codeVersion: 0, code: '123456' }), TypeError);
  assert.throws(() => c.codeHmac({ ...base, challengeId: '', code: '123456' }), TypeError);
  assert.throws(() => c.bindingTag({ userId: 'u', email: 'e', passwordHash: '', keyVersion: 1 }), TypeError);
});

test('Erreurs métier : codes contrôlés, aucun secret dans le message', () => {
  const error = new LoginChallengeError('INVALID_CODE', { attemptsRemaining: 3 });
  assert.equal(error.code, 'INVALID_CODE');
  assert.equal(error.details.attemptsRemaining, 3);
  assert.equal(error.message, 'Login challenge rejected (INVALID_CODE).');
});

test('Aucun Math.random dans les fondations 2FA', () => {
  const fs = require('node:fs'), path = require('node:path');
  const dir = path.join(__dirname, '../src/modules/auth/login-security');
  for (const file of fs.readdirSync(dir)) assert.ok(!/Math\.random/.test(fs.readFileSync(path.join(dir, file), 'utf8')), file);
});
