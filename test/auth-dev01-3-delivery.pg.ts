// DEV-01.3 — orchestration challenge ↔ OTP e-mail on a REAL PostgreSQL (disposable local cluster). NEVER Neon.
// The Brevo transport is SIMULATED (no network). Local placeholder Brevo configuration and OTP keys only.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-dev01-3-delivery.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { BrevoSettings } from '../src/common/mail/brevo-settings';
import { BrevoSendOutcome, BrevoTransactionalMessage } from '../src/common/mail/brevo-transactional.client';
import { AUTH_OTP_ENV, LoginOtpCrypto, LoginOtpKeyring } from '../src/modules/auth/login-security/login-otp-crypto';
import { AuthSessionService } from '../src/modules/auth/login-security/auth-session.service';
import { LoginChallengeService } from '../src/modules/auth/login-security/login-challenge.service';
import { LoginChallengeError, LoginChallengeErrorCode } from '../src/modules/auth/login-security/login-security-errors';
import { LoginOtpEmailTransport, LoginOtpMailer } from '../src/modules/auth/login-security/login-otp-mailer';
import { LoginOtpDeliveryService, OtpDeliveryError } from '../src/modules/auth/login-security/login-otp-delivery.service';

const FAKE_BREVO = { BREVO_API_KEY: 'xkeysib-local-test-key-0123456789abcdef', BREVO_SENDER_EMAIL: 'securite@cabinet.test',
  BREVO_SENDER_NAME: 'Cabinet Test', BREVO_HTTP_TIMEOUT_MS: '30000', INVITATION_EMAIL_TIMEZONE: 'Africa/Abidjan' };
Object.assign(process.env, FAKE_BREVO);

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 12 }) });
const db = prisma as unknown as PrismaService;
const T0 = new Date('2026-11-30T10:00:00.000Z');
const clock = { t: T0, now() { return new Date(this.t.getTime()); }, set(ms: number) { this.t = new Date(T0.getTime() + ms); } };
const OTP_KEY = randomBytes(32).toString('hex');
const crypto = new LoginOtpCrypto(new LoginOtpKeyring({ [AUTH_OTP_ENV.keyring]: `1:${OTP_KEY}`, [AUTH_OTP_ENV.activeVersion]: '1' }));
const sessions = new AuthSessionService(db, clock);
const challenges = new LoginChallengeService(db, crypto, sessions, clock);

/** Simulated Brevo transport: records messages, programmable outcome and side effects DURING the "HTTP call". */
type Sent = { message: BrevoTransactionalMessage; timeoutCapMs?: number };
const transport = {
  sent: [] as Sent[],
  ready: true,
  outcome: (): BrevoSendOutcome => ({ kind: 'ACCEPTED', messageId: `<${randomUUID()}@smtp-relay.test>`, acceptedAt: new Date() }),
  during: async (_message: BrevoTransactionalMessage) => {},
  assertReady() { if (!this.ready) throw new Error('Brevo configuration unavailable.'); },
  async send(message: BrevoTransactionalMessage, options: Readonly<{ timeoutCapMs?: number }>) {
    this.sent.push({ message, timeoutCapMs: options.timeoutCapMs });
    await this.during(message);
    return this.outcome();
  },
} satisfies LoginOtpEmailTransport & Record<string, unknown>;
const mailer = new LoginOtpMailer(transport, new BrevoSettings(), clock);
const delivery = new LoginOtpDeliveryService(challenges, mailer, clock);

const MIN = 60_000;
beforeEach(() => {
  clock.set(0);
  transport.sent = []; transport.ready = true;
  transport.outcome = () => ({ kind: 'ACCEPTED', messageId: `<${randomUUID()}@smtp-relay.test>`, acceptedAt: new Date() });
  transport.during = async () => {};
});
before(async () => { await prisma.$connect(); });
after(async () => { await prisma.$disconnect(); });

async function newUser(name = 'Me Prénom Exemple') {
  const tag = randomUUID().slice(0, 8);
  return prisma.user.create({ data: { name, email: `otp-${tag}@cabinet.test`, passwordHash: `$2b$10$test-${tag}` }, select: { id: true, email: true } });
}
const codeOf = (sent: Sent) => /\n {4}(\d{6})\n/.exec(sent.message.textContent)![1];
const lastCode = () => codeOf(transport.sent[transport.sent.length - 1]);
const types = async (userId: string) => (await prisma.authSecurityEvent.findMany({ where: { userId }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] }))
  .map(e => e.reason ? `${e.type}:${e.reason}` : e.type);
async function rejects<T extends Error>(promise: Promise<unknown>, kind: new (...args: never[]) => T, code: string): Promise<T> {
  try { await promise; } catch (error) {
    assert.ok(error instanceof kind, String(error));
    assert.equal((error as unknown as { code: string }).code, code);
    return error as T;
  }
  assert.fail(`expected ${code}`);
}
const challengeError = (p: Promise<unknown>, code: LoginChallengeErrorCode) => rejects(p, LoginChallengeError, code);
const pending = (userId: string) => prisma.loginChallenge.findFirstOrThrow({ where: { userId }, orderBy: { createdAt: 'desc' } });

// ------------------------------------------------------------------------------------------ initial send

test('Envoi initial accepté : adresse du compte, code jamais retourné, journal complet', async () => {
  const user = await newUser();
  const result = await delivery.start(user.id);
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].message.recipientEmail, user.email, 'destination read from the account');
  assert.equal(transport.sent[0].timeoutCapMs, 10_000);
  assert.ok(transport.sent[0].message.textContent.includes('Bonjour Me Prénom Exemple,'));
  assert.equal(result.delivery, 'ACCEPTED');
  assert.ok(!('code' in result) && !JSON.stringify(result).includes(lastCode()), 'the code is never returned');
  assert.match(result.maskedEmail, /^o••+@c••+\.test$/);
  assert.equal(result.resendsRemaining, 3);
  assert.deepEqual(await types(user.id), ['CHALLENGE_CREATED', 'OTP_SEND_REQUESTED', 'OTP_SEND_ACCEPTED']);
  const verified = await challenges.verify(result.reference, lastCode());
  assert.equal(verified.userId, user.id);
});

test('Configuration Brevo indisponible : refus AVANT toute écriture (aucun challenge, aucun événement)', async () => {
  const user = await newUser();
  transport.ready = false;
  const error = await rejects(delivery.start(user.id), OtpDeliveryError, 'DELIVERY_UNAVAILABLE');
  assert.equal(error.details.category, 'CONFIGURATION_ERROR');
  assert.equal(await prisma.loginChallenge.count({ where: { userId: user.id } }), 0);
  assert.deepEqual(await types(user.id), []);
  assert.equal(transport.sent.length, 0);
});

test('Échec certain du premier envoi (401) : challenge révoqué DELIVERY_FAILED, nouvelle connexion requise', async () => {
  const user = await newUser();
  transport.outcome = () => ({ kind: 'REJECTED', retryable: false, code: 'PROVIDER_AUTH_REJECTED' });
  const error = await rejects(delivery.start(user.id), OtpDeliveryError, 'DELIVERY_FAILED');
  assert.deepEqual({ ...error.details }, { category: 'CONFIGURATION_ERROR', challengeRevoked: true });
  const row = await pending(user.id);
  assert.equal(row.status, 'REVOKED');
  assert.equal(row.endReason, 'DELIVERY_FAILED');
  assert.deepEqual(await types(user.id), ['CHALLENGE_CREATED', 'OTP_SEND_REQUESTED', 'OTP_SEND_FAILED:PROVIDER_AUTH_REJECTED', 'CHALLENGE_REVOKED:DELIVERY_FAILED']);
});

test('Limitation 429 au premier envoi : échec certain, révocation, catégorie RATE_LIMITED', async () => {
  const user = await newUser();
  transport.outcome = () => ({ kind: 'REJECTED', retryable: true, code: 'PROVIDER_RATE_LIMITED' });
  const error = await rejects(delivery.start(user.id), OtpDeliveryError, 'DELIVERY_FAILED');
  assert.equal(error.details.category, 'RATE_LIMITED');
  assert.equal((await pending(user.id)).endReason, 'DELIVERY_FAILED');
});

test('Brevo accepte mais la réponse est perdue (timeout) : INCERTAIN, challenge conservé, le code reçu reste valable', async () => {
  const user = await newUser();
  transport.outcome = () => ({ kind: 'UNCERTAIN', code: 'TIMEOUT' });
  const result = await delivery.start(user.id);
  assert.equal(result.delivery, 'UNCERTAIN');
  assert.equal((await pending(user.id)).status, 'PENDING');
  assert.deepEqual(await types(user.id), ['CHALLENGE_CREATED', 'OTP_SEND_REQUESTED', 'OTP_SEND_UNCERTAIN:TIMEOUT']);
  assert.equal(await prisma.authSession.count({ where: { userId: user.id } }), 0, 'an uncertain send never creates a session');
  assert.ok((await challenges.verify(result.reference, lastCode())).session.id, 'only the correct code does');
});

test('Erreur temporaire du fournisseur (5xx) : incertaine, jamais renvoyée automatiquement', async () => {
  const user = await newUser();
  transport.outcome = () => ({ kind: 'UNCERTAIN', code: 'PROVIDER_UNAVAILABLE' });
  const result = await delivery.start(user.id);
  assert.equal(result.delivery, 'UNCERTAIN');
  assert.equal(transport.sent.length, 1, 'no automatic retry');
  assert.ok((await types(user.id)).includes('OTP_SEND_UNCERTAIN:PROVIDER_UNAVAILABLE'));
});

test('Exception du transport : traitée comme incertaine (jamais un échec certain, jamais une session)', async () => {
  const user = await newUser();
  transport.during = async () => { throw new Error('socket hang up'); };
  const result = await delivery.start(user.id);
  assert.equal(result.delivery, 'UNCERTAIN');
  assert.ok((await types(user.id)).includes('OTP_SEND_UNCERTAIN:AMBIGUOUS_RESPONSE'));
  assert.equal(await prisma.authSession.count({ where: { userId: user.id } }), 0);
});

// ------------------------------------------------------------------------------------------ resend

test('Renvoi accepté : ancien code invalidé (ancien e-mail arrivé en retard), tentatives conservées', async () => {
  const user = await newUser();
  const first = await delivery.start(user.id);
  const oldCode = lastCode();
  const wrong = String((Number(oldCode) + 1) % 1_000_000).padStart(6, '0');
  await challengeError(challenges.verify(first.reference, wrong), 'INVALID_CODE');
  clock.set(MIN);
  const second = await delivery.resend(first.reference);
  const newCode = lastCode();
  assert.equal(second.reference, first.reference);
  assert.equal(second.attemptsRemaining, 4, 'failed attempts kept across resend');
  assert.equal(second.resendsRemaining, 2);
  assert.notEqual(transport.sent[0].message.idempotencyKey, transport.sent[1].message.idempotencyKey);
  if (oldCode !== newCode) await challengeError(challenges.verify(first.reference, oldCode), 'INVALID_CODE');
  assert.ok((await challenges.verify(first.reference, newCode)).session.id);
  const journal = await types(user.id);
  assert.deepEqual(journal.slice(3, 6), ['OTP_VERIFICATION_FAILED', 'OTP_CODE_REISSUED', 'OTP_SEND_REQUESTED']);
  assert.ok(journal.includes('OTP_SEND_ACCEPTED'));
});

test('Renvoi en échec certain : invalidation explicite de l’ancien code, challenge conservé, nouveau renvoi possible après 60 s', async () => {
  const user = await newUser();
  const first = await delivery.start(user.id);
  const oldCode = lastCode();
  clock.set(MIN);
  transport.outcome = () => ({ kind: 'REJECTED', retryable: true, code: 'PROVIDER_RATE_LIMITED' });
  const error = await rejects(delivery.resend(first.reference), OtpDeliveryError, 'DELIVERY_FAILED');
  assert.deepEqual({ ...error.details }, { category: 'RATE_LIMITED', previousCodeInvalidated: true, retryAfterSeconds: 60, resendsRemaining: 2 });
  const row = await pending(user.id);
  assert.equal(row.status, 'PENDING', 'a resend failure never revokes');
  assert.equal(row.codeVersion, 2);
  const failedCode = lastCode();
  if (oldCode !== failedCode) await challengeError(challenges.verify(first.reference, oldCode), 'INVALID_CODE');
  await challengeError(delivery.resend(first.reference), 'RESEND_TOO_EARLY');
  clock.set(2 * MIN);
  transport.outcome = () => ({ kind: 'ACCEPTED', messageId: '<ok@x>', acceptedAt: new Date() });
  const again = await delivery.resend(first.reference);
  assert.equal(again.resendsRemaining, 1, 'the failed resend counted');
  assert.ok((await challenges.verify(first.reference, lastCode())).session.id);
  assert.ok((await types(user.id)).includes('OTP_SEND_FAILED:PROVIDER_RATE_LIMITED'));
});

test('Renvoi prématuré et limite : refus journalisés, aucun e-mail envoyé', async () => {
  const user = await newUser();
  const first = await delivery.start(user.id);
  clock.set(30_000);
  const early = await challengeError(delivery.resend(first.reference), 'RESEND_TOO_EARLY');
  assert.equal(early.details.retryAfterSeconds, 30);
  for (let i = 1; i <= 3; i++) { clock.set(i * MIN); await delivery.resend(first.reference); }
  clock.set(4 * MIN);
  await challengeError(delivery.resend(first.reference), 'RESEND_LIMIT');
  assert.equal(transport.sent.length, 4, '1 initial + 3 resends, refusals send nothing');
  const journal = await types(user.id);
  assert.ok(journal.includes('OTP_RESEND_REJECTED:RESEND_TOO_EARLY'));
  assert.ok(journal.includes('OTP_RESEND_REJECTED:RESEND_LIMIT'));
  assert.equal(journal.filter(t => t === 'OTP_SEND_REQUESTED').length, 4);
});

test('Concurrence : deux renvois simultanés → un seul e-mail', async () => {
  const user = await newUser();
  const first = await delivery.start(user.id);
  clock.set(MIN);
  const results = await Promise.allSettled([delivery.resend(first.reference), delivery.resend(first.reference)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
  assert.equal((rejected.reason as LoginChallengeError).code, 'RESEND_TOO_EARLY');
  assert.equal(transport.sent.length, 2, 'initial + exactly one resend');
  assert.equal((await pending(user.id)).resendCount, 1);
});

// ------------------------------------------------------------------------------------------ during the HTTP call

test('Révocation pendant l’envoi : aucun verrou tenu pendant l’appel HTTP ; le code envoyé est inutilisable', async () => {
  const user = await newUser();
  // If T1 still held the user/challenge locks, this revocation would block forever (deadlock with the caller).
  transport.during = async () => { assert.equal(await challenges.revokeAllForUser(user.id, 'ABANDONED'), 1); };
  const result = await delivery.start(user.id);
  assert.equal(result.delivery, 'ACCEPTED', 'Brevo accepted it, but the challenge is revoked');
  await challengeError(challenges.verify(result.reference, lastCode()), 'CHALLENGE_CLOSED');
  const journal = await types(user.id);
  assert.ok(journal.indexOf('CHALLENGE_REVOKED:ABANDONED') < journal.indexOf('OTP_SEND_ACCEPTED'));
  assert.equal(await prisma.authSession.count({ where: { userId: user.id } }), 0);
});

test('Échec certain pendant qu’une révocation est survenue : aucune double fin, motif d’origine conservé', async () => {
  const user = await newUser();
  transport.during = async () => { await challenges.revokeAllForUser(user.id, 'CREDENTIALS_CHANGED'); };
  transport.outcome = () => ({ kind: 'REJECTED', retryable: false, code: 'PROVIDER_REJECTED' });
  const error = await rejects(delivery.start(user.id), OtpDeliveryError, 'DELIVERY_FAILED');
  assert.equal(error.details.challengeRevoked, false);
  assert.equal((await pending(user.id)).endReason, 'CREDENTIALS_CHANGED');
});

test('Désactivation du compte pendant l’envoi : le code reçu ne crée aucune session', async () => {
  const user = await newUser();
  transport.during = async () => { await prisma.user.update({ where: { id: user.id }, data: { active: false } }); };
  const result = await delivery.start(user.id);
  await challengeError(challenges.verify(result.reference, lastCode()), 'ACCOUNT_UNAVAILABLE');
  assert.equal((await pending(user.id)).endReason, 'ACCOUNT_INACTIVE');
  assert.equal(await prisma.authSession.count({ where: { userId: user.id } }), 0);
});

test('Interruption entre la persistance et l’envoi : traçable et récupérable dans les limites de renvoi', async () => {
  const user = await newUser();
  // Simulates a crash right after T1: challenge committed + OTP_SEND_REQUESTED, no e-mail, no outcome.
  const orphan = await challenges.create(user.id, { deliveryRequested: true });
  assert.deepEqual(await types(user.id), ['CHALLENGE_CREATED', 'OTP_SEND_REQUESTED']);
  await challengeError(delivery.resend(orphan.reference), 'RESEND_TOO_EARLY');   // no shortcut around the cooldown
  clock.set(MIN);
  const recovered = await delivery.resend(orphan.reference);
  assert.equal(recovered.resendsRemaining, 2, 'recovery consumes a resend: limits respected');
  assert.ok((await challenges.verify(orphan.reference, lastCode())).session.id);
  // Alternative recovery: a new login supersedes the orphan challenge.
  const other = await newUser();
  const stale = await challenges.create(other.id, { deliveryRequested: true });
  const fresh = await delivery.start(other.id);
  await challengeError(challenges.verify(stale.reference, stale.code), 'CHALLENGE_CLOSED');
  assert.ok((await challenges.verify(fresh.reference, lastCode())).session.id);
});

test('Adresse modifiée entre l’envoi et le renvoi : aucun envoi vers l’ancienne ni vers une autre adresse', async () => {
  const user = await newUser();
  const first = await delivery.start(user.id);
  await prisma.user.update({ where: { id: user.id }, data: { email: `moved-${randomUUID().slice(0, 8)}@cabinet.test` } });
  clock.set(MIN);
  await challengeError(delivery.resend(first.reference), 'ACCOUNT_UNAVAILABLE');
  assert.equal(transport.sent.length, 1);
});

// ------------------------------------------------------------------------------------------ secrets

test('Journal et base : ni code, ni empreinte, ni clé, ni contenu d’e-mail, ni adresse', async () => {
  const user = await newUser();
  const result = await delivery.start(user.id);
  clock.set(MIN);
  await delivery.resend(result.reference);
  const codes = transport.sent.map(codeOf);
  const events = JSON.stringify(await prisma.authSecurityEvent.findMany({ where: { userId: user.id } }));
  const row = await pending(user.id);
  for (const secret of [...codes, row.codeHmac, OTP_KEY, FAKE_BREVO.BREVO_API_KEY, user.email, result.reference, 'Vérification de sécurité']) {
    assert.ok(!events.includes(secret), 'journal must not contain secrets or content');
  }
  for (const code of codes) assert.ok(!JSON.stringify(row).includes(`"${code}"`), 'no clear code in the challenge row');
});
