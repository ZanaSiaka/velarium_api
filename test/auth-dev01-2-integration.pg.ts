// DEV-01.2 — mandatory e-mail 2FA foundations on a REAL PostgreSQL (disposable local cluster). NEVER Neon.
// Lifecycle of challenges and sessions, security journal, SQL integrity, and concurrency with deterministic
// interleavings (instrumented pool barriers + lock waits observed in pg_stat_activity, no sleeps as ordering).
// No Brevo, no network, local random OTP keys generated per run.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-dev01-2-integration.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { AUTH_OTP_ENV, LoginOtpCrypto, LoginOtpKeyring } from '../src/modules/auth/login-security/login-otp-crypto';
import { AuthSessionService } from '../src/modules/auth/login-security/auth-session.service';
import { LoginChallengeService, IssuedLoginChallenge } from '../src/modules/auth/login-security/login-challenge.service';
import { LoginChallengeError, LoginChallengeErrorCode } from '../src/modules/auth/login-security/login-security-errors';
import { createInstrumentedPool } from './helpers/instrumented-pool';

const instrumented = createInstrumentedPool(process.env.DATABASE_URL, 16);
const prisma = new PrismaClient({ adapter: new PrismaPg(instrumented.pool) });
const db = prisma as unknown as PrismaService;
const T0 = new Date('2026-11-30T10:00:00.000Z');
const clock = { t: T0, now() { return new Date(this.t.getTime()); }, set(ms: number) { this.t = new Date(T0.getTime() + ms); } };
const keyring = new LoginOtpKeyring({ [AUTH_OTP_ENV.keyring]: `1:${randomBytes(32).toString('hex')}`, [AUTH_OTP_ENV.activeVersion]: '1' });
const crypto = new LoginOtpCrypto(keyring);
const sessions = new AuthSessionService(db, clock);
const challenges = new LoginChallengeService(db, crypto, sessions, clock);
let sql: Client;

const MIN = 60_000;
const UPDATE_CHALLENGE = (text: string) => /^UPDATE "public"\."LoginChallenge"/.test(text);

before(async () => { sql = new Client({ connectionString: process.env.DATABASE_URL }); await sql.connect(); });
after(async () => { await sql.end(); await prisma.$disconnect(); await instrumented.pool.end(); });

async function newUser() {
  const tag = randomUUID().slice(0, 8);
  return prisma.user.create({ data: { name: `Test ${tag}`, email: `otp-${tag}@cabinet.test`, passwordHash: `$2b$10$test-${tag}` }, select: { id: true, email: true } });
}
async function issue() {
  clock.set(0);
  const user = await newUser();
  return { user, issued: await challenges.create(user.id) };
}
async function rejectsWith(promise: Promise<unknown>, code: LoginChallengeErrorCode) {
  try { await promise; } catch (error) {
    assert.ok(error instanceof LoginChallengeError, String(error));
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected ${code}`);
}
const wrongCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
const row = (id: string) => prisma.loginChallenge.findUniqueOrThrow({ where: { id } });
const events = (challengeId: string) => prisma.authSecurityEvent.findMany({ where: { challengeId }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] });
async function pgError(text: string, values: unknown[] = []) {
  try { await sql.query(text, values); } catch (error) { return error as { code?: string; message: string }; }
  assert.fail(`statement should have failed: ${text.slice(0, 60)}`);
}
async function waitForLockWaiters(n: number, timeoutMs = 5000) {
  const start = Date.now();
  for (;;) {
    const { rows } = await sql.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (rows[0].n >= n) return;
    if (Date.now() - start > timeoutMs) throw new Error(`no lock wait observed (${rows[0].n}/${n})`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// ----------------------------------------------------------------------------- creation & secrets

test('Création : challenge PENDING, dates serveur, aucun secret en clair, événement CHALLENGE_CREATED', async () => {
  const { user, issued } = await issue();
  assert.match(issued.code, /^\d{6}$/);
  assert.ok(LoginOtpCrypto.isReference(issued.reference));
  const stored = await row(issued.challengeId);
  assert.equal(stored.status, 'PENDING');
  assert.equal(stored.userId, user.id);
  assert.equal(stored.createdAt.toISOString(), T0.toISOString());
  assert.equal(stored.codeExpiresAt.getTime() - T0.getTime(), 5 * MIN);
  assert.equal(stored.expiresAt.getTime() - T0.getTime(), 15 * MIN);
  const dump = JSON.stringify(stored);
  assert.ok(!dump.includes(issued.reference), 'reference never stored');
  assert.ok(!new RegExp(`"${issued.code}"`).test(dump), 'code never stored');
  assert.equal(stored.referenceHash, crypto.referenceHash(issued.reference));
  const journal = await events(issued.challengeId);
  assert.deepEqual(journal.map(e => e.type), ['CHALLENGE_CREATED']);
  assert.ok(!JSON.stringify(journal).includes(issued.code) && !JSON.stringify(journal).includes(issued.reference));
});

test('Compte inactif ou inconnu : aucun challenge créé', async () => {
  clock.set(0);
  const user = await newUser();
  await prisma.user.update({ where: { id: user.id }, data: { active: false } });
  await rejectsWith(challenges.create(user.id), 'ACCOUNT_UNAVAILABLE');
  await rejectsWith(challenges.create('absent-user'), 'ACCOUNT_UNAVAILABLE');
  assert.equal(await prisma.loginChallenge.count({ where: { userId: user.id } }), 0);
});

test('Nouvelle connexion : le challenge PENDING précédent est révoqué (SUPERSEDED) et inutilisable', async () => {
  const { user, issued: first } = await issue();
  clock.set(10_000);
  const second = await challenges.create(user.id);
  assert.equal((await row(first.challengeId)).status, 'REVOKED');
  assert.equal((await row(first.challengeId)).endReason, 'SUPERSEDED');
  await rejectsWith(challenges.verify(first.reference, first.code), 'CHALLENGE_CLOSED');
  const ok = await challenges.verify(second.reference, second.code);
  assert.equal(ok.userId, user.id);
});

// ----------------------------------------------------------------------------- verification

test('Vérification réussie : consommation unique + session créée atomiquement', async () => {
  const { user, issued } = await issue();
  clock.set(30_000);
  const result = await challenges.verify(issued.reference, issued.code);
  const stored = await row(issued.challengeId);
  assert.equal(stored.status, 'CONSUMED');
  assert.equal(stored.endReason, 'VERIFIED');
  assert.equal(stored.consumedAt?.getTime(), T0.getTime() + 30_000);
  const session = await prisma.authSession.findUniqueOrThrow({ where: { id: result.session.id } });
  assert.equal(session.userId, user.id);
  assert.equal(session.challengeId, issued.challengeId);
  assert.equal(session.otpVerifiedAt.getTime(), stored.consumedAt?.getTime());
  assert.equal(session.expiresAt.getTime() - session.createdAt.getTime(), 7 * 24 * 60 * MIN);
  assert.deepEqual((await events(issued.challengeId)).map(e => e.type), ['CHALLENGE_CREATED', 'OTP_VERIFIED', 'SESSION_CREATED']);
  await rejectsWith(challenges.verify(issued.reference, issued.code), 'CHALLENGE_CLOSED');
  assert.equal(await prisma.authSession.count({ where: { challengeId: issued.challengeId } }), 1);
});

test('Code mal formé ou référence invalide : refus sans recherche ni comptage', async () => {
  const { issued } = await issue();
  await rejectsWith(challenges.verify(issued.reference, '12345'), 'INVALID_CODE_FORMAT');
  await rejectsWith(challenges.verify(issued.reference, '12345a'), 'INVALID_CODE_FORMAT');
  await rejectsWith(challenges.verify('not-a-reference', issued.code), 'CHALLENGE_CLOSED');
  await rejectsWith(challenges.verify(randomBytes(32).toString('base64url'), issued.code), 'CHALLENGE_CLOSED');
  assert.equal((await row(issued.challengeId)).failedAttempts, 0);
});

test('Isolation : le code d’un challenge ne valide pas celui d’un autre utilisateur', async () => {
  const a = await issue(), b = await issue();
  if (a.issued.code !== b.issued.code) {
    const error = await rejectsWith(challenges.verify(b.issued.reference, a.issued.code), 'INVALID_CODE');
    assert.equal(error.details.attemptsRemaining, 4);
  }
  // Same code value forced into another challenge's digest: still rejected (HMAC bound to challenge+user).
  const foreignDigest = crypto.codeHmac({ challengeId: a.issued.challengeId, userId: a.user.id, codeVersion: 1, keyVersion: 1, code: '111111' });
  assert.notEqual(foreignDigest, crypto.codeHmac({ challengeId: b.issued.challengeId, userId: b.user.id, codeVersion: 1, keyVersion: 1, code: '111111' }));
  const okA = await challenges.verify(a.issued.reference, a.issued.code);
  assert.equal(okA.userId, a.user.id);
});

test('Tentatives : chaque échec est compté et conservé malgré l’erreur ; 5e échec → LOCKED', async () => {
  const { issued } = await issue();
  const bad = wrongCode(issued.code);
  for (let i = 1; i <= 4; i++) {
    const error = await rejectsWith(challenges.verify(issued.reference, bad), 'INVALID_CODE');
    assert.equal(error.details.attemptsRemaining, 5 - i);
    assert.equal((await row(issued.challengeId)).failedAttempts, i, 'committed before the business error');
  }
  await rejectsWith(challenges.verify(issued.reference, bad), 'ATTEMPTS_EXHAUSTED');
  const locked = await row(issued.challengeId);
  assert.equal(locked.status, 'LOCKED');
  assert.equal(locked.failedAttempts, 5);
  await rejectsWith(challenges.verify(issued.reference, issued.code), 'ATTEMPTS_EXHAUSTED');
  await rejectsWith(challenges.reissue(issued.reference), 'ATTEMPTS_EXHAUSTED');
  const types = (await events(issued.challengeId)).map(e => e.type);
  assert.equal(types.filter(t => t === 'OTP_VERIFICATION_FAILED').length, 5);
  assert.equal(types.filter(t => t === 'CHALLENGE_LOCKED').length, 1);
  assert.equal(await prisma.authSession.count({ where: { challengeId: issued.challengeId } }), 0);
});

test('Expiration du code (5 min) : CODE_EXPIRED sans comptage ; un renvoi rétablit un code valide', async () => {
  const { issued } = await issue();
  clock.set(5 * MIN);
  await rejectsWith(challenges.verify(issued.reference, issued.code), 'CODE_EXPIRED');
  assert.equal((await row(issued.challengeId)).failedAttempts, 0);
  const again = await challenges.reissue(issued.reference);
  assert.equal(again.codeExpiresAt.getTime(), T0.getTime() + 10 * MIN);
  clock.set(9 * MIN);
  assert.ok((await challenges.verify(issued.reference, again.code)).session.id);
});

test('Expiration absolue (15 min) : CHALLENGE_EXPIRED matérialisé, renvoi impossible', async () => {
  const { issued } = await issue();
  clock.set(4 * MIN);
  const resent = await challenges.reissue(issued.reference);
  assert.equal(resent.codeExpiresAt.getTime(), T0.getTime() + 9 * MIN);
  clock.set(15 * MIN);
  await rejectsWith(challenges.verify(issued.reference, resent.code), 'CHALLENGE_EXPIRED');
  const stored = await row(issued.challengeId);
  assert.equal(stored.status, 'EXPIRED');
  assert.equal(stored.endReason, 'EXPIRED');
  await rejectsWith(challenges.reissue(issued.reference), 'CHALLENGE_EXPIRED');
  assert.ok((await events(issued.challengeId)).some(e => e.type === 'CHALLENGE_EXPIRED' && e.reason === 'EXPIRED'));
});

test('Un code renvoyé près de la fin ne dépasse jamais l’expiration absolue', async () => {
  const { issued } = await issue();
  clock.set(13 * MIN);
  const late = await challenges.reissue(issued.reference);
  assert.equal(late.codeExpiresAt.getTime(), T0.getTime() + 15 * MIN);
});

// ----------------------------------------------------------------------------- resend

test('Renvoi : délai de 60 s, ancien code invalidé, tentatives conservées, 3 renvois maximum', async () => {
  const { issued } = await issue();
  const bad = wrongCode(issued.code);
  await rejectsWith(challenges.verify(issued.reference, bad), 'INVALID_CODE');
  await rejectsWith(challenges.verify(issued.reference, bad), 'INVALID_CODE');
  clock.set(59_000);
  const early = await rejectsWith(challenges.reissue(issued.reference), 'RESEND_TOO_EARLY');
  assert.equal(early.details.retryAfterSeconds, 1);
  clock.set(60_000);
  const r1 = await challenges.reissue(issued.reference);
  assert.equal(r1.codeVersion, 2);
  assert.equal(r1.attemptsRemaining, 3, 'failed attempts are NOT reset by a resend');
  assert.equal(r1.resendsRemaining, 2);
  assert.equal((await row(issued.challengeId)).failedAttempts, 2);
  if (issued.code !== r1.code) {
    await rejectsWith(challenges.verify(issued.reference, issued.code), 'INVALID_CODE'); // previous code invalid
    assert.equal((await row(issued.challengeId)).failedAttempts, 3);
  }
  clock.set(2 * MIN); const r2 = await challenges.reissue(issued.reference);
  clock.set(3 * MIN); const r3 = await challenges.reissue(issued.reference);
  assert.equal(r3.resendsRemaining, 0);
  assert.equal(r3.codeVersion, 4);
  clock.set(4 * MIN);
  await rejectsWith(challenges.reissue(issued.reference), 'RESEND_LIMIT');
  if (r2.code !== r3.code) await rejectsWith(challenges.verify(issued.reference, r2.code), 'INVALID_CODE');
  assert.ok((await challenges.verify(issued.reference, r3.code)).session.id);
  assert.equal((await events(issued.challengeId)).filter(e => e.type === 'OTP_CODE_REISSUED').length, 3);
});

// ----------------------------------------------------------------------------- account changes

test('Mot de passe modifié pendant le challenge : refus et révocation (CREDENTIALS_CHANGED)', async () => {
  const { user, issued } = await issue();
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: '$2b$10$changed' } });
  await rejectsWith(challenges.verify(issued.reference, issued.code), 'ACCOUNT_UNAVAILABLE');
  const stored = await row(issued.challengeId);
  assert.equal(stored.status, 'REVOKED');
  assert.equal(stored.endReason, 'CREDENTIALS_CHANGED');
  assert.equal(await prisma.authSession.count({ where: { userId: user.id } }), 0);
});

test('Adresse e-mail modifiée pendant le challenge : renvoi refusé et challenge révoqué', async () => {
  const { user, issued } = await issue();
  await prisma.user.update({ where: { id: user.id }, data: { email: `moved-${randomUUID().slice(0, 8)}@cabinet.test` } });
  clock.set(MIN);
  await rejectsWith(challenges.reissue(issued.reference), 'ACCOUNT_UNAVAILABLE');
  assert.equal((await row(issued.challengeId)).endReason, 'CREDENTIALS_CHANGED');
});

test('Compte désactivé : refus et révocation (ACCOUNT_INACTIVE)', async () => {
  const { user, issued } = await issue();
  await prisma.user.update({ where: { id: user.id }, data: { active: false } });
  await rejectsWith(challenges.verify(issued.reference, issued.code), 'ACCOUNT_UNAVAILABLE');
  assert.equal((await row(issued.challengeId)).endReason, 'ACCOUNT_INACTIVE');
});

test('Révocation explicite : abandon idempotent, révocation de tous les challenges d’un utilisateur', async () => {
  const { user, issued } = await issue();
  await challenges.abandon(issued.reference);
  await challenges.abandon(issued.reference);
  await challenges.abandon('garbage');
  assert.equal((await row(issued.challengeId)).endReason, 'ABANDONED');
  await rejectsWith(challenges.verify(issued.reference, issued.code), 'CHALLENGE_CLOSED');
  const next = await challenges.create(user.id);
  assert.equal(await challenges.revokeAllForUser(user.id, 'CREDENTIALS_CHANGED'), 1);
  assert.equal((await row(next.challengeId)).status, 'REVOKED');
  assert.equal(await challenges.revokeAllForUser(user.id, 'CREDENTIALS_CHANGED'), 0);
});

test('Purge logique : expireOverdue marque EXPIRED sans rien supprimer', async () => {
  const a = await issue(), b = await issue();
  clock.set(16 * MIN);
  const expired = await challenges.expireOverdue(1000);
  assert.ok(expired >= 2);
  for (const id of [a.issued.challengeId, b.issued.challengeId]) assert.equal((await row(id)).status, 'EXPIRED');
  assert.equal(await challenges.expireOverdue(1000), 0);
});

// ----------------------------------------------------------------------------- sessions

test('Sessions : état actif, expiration, mauvais utilisateur, compte inactif', async () => {
  const { user, issued } = await issue();
  const { session } = await challenges.verify(issued.reference, issued.code);
  const active = await sessions.resolveActive(session.id, user.id, clock.now());
  assert.equal(active?.userId, user.id);
  assert.equal(active?.email, user.email);
  assert.equal(await sessions.resolveActive(session.id, 'other-user', clock.now()), null);
  assert.equal(await sessions.resolveActive('not-a-uuid', user.id, clock.now()), null);
  assert.equal(await sessions.resolveActive(randomUUID(), user.id, clock.now()), null);
  assert.equal(await sessions.resolveActive(session.id, user.id, new Date(session.expiresAt.getTime() - 1)) !== null, true);
  assert.equal(await sessions.resolveActive(session.id, user.id, session.expiresAt), null, 'expired at expiresAt');
  await prisma.user.update({ where: { id: user.id }, data: { active: false } });
  assert.equal(await sessions.resolveActive(session.id, user.id, clock.now()), null);
});

test('Sessions : révocation individuelle (idempotente) et globale', async () => {
  const { user, issued } = await issue();
  const s1 = (await challenges.verify(issued.reference, issued.code)).session;
  const second = await challenges.create(user.id);
  const s2 = (await challenges.verify(second.reference, second.code)).session;
  const third = await challenges.create(user.id);
  const s3 = (await challenges.verify(third.reference, third.code)).session;
  assert.equal(await sessions.revoke(s1.id, 'LOGOUT'), true);
  assert.equal(await sessions.revoke(s1.id, 'LOGOUT'), false);
  assert.equal(await sessions.resolveActive(s1.id, user.id, clock.now()), null);
  assert.ok(await sessions.resolveActive(s2.id, user.id, clock.now()));
  assert.equal(await sessions.revokeAllForUser(user.id, 'PASSWORD_CHANGED'), 2);
  for (const s of [s2, s3]) {
    assert.equal(await sessions.resolveActive(s.id, user.id, clock.now()), null);
    assert.equal((await prisma.authSession.findUniqueOrThrow({ where: { id: s.id } })).revokedReason, 'PASSWORD_CHANGED');
  }
  const journal = await prisma.authSecurityEvent.findMany({ where: { userId: user.id, type: { in: ['SESSION_REVOKED', 'SESSIONS_REVOKED_ALL'] } } });
  assert.deepEqual(journal.map(e => `${e.type}:${e.reason}`).sort(), ['SESSIONS_REVOKED_ALL:PASSWORD_CHANGED', 'SESSION_REVOKED:LOGOUT']);
});

// ----------------------------------------------------------------------------- concurrency

test('Concurrence : deux consommations simultanées (entrelacement forcé) → une seule session', async () => {
  const { issued } = await issue();
  const hold = instrumented.hold(s => UPDATE_CHALLENGE(s.text));
  const first = challenges.verify(issued.reference, issued.code);
  await hold.reached;                                   // A holds the challenge lock, before consuming
  const second = challenges.verify(issued.reference, issued.code).then(v => v, e => e);
  await waitForLockWaiters(1);                          // B is blocked on the lock
  hold.release();
  const a = await first, b = await second;
  assert.ok(a.session.id);
  assert.ok(b instanceof LoginChallengeError && b.code === 'CHALLENGE_CLOSED');
  assert.equal(await prisma.authSession.count({ where: { challengeId: issued.challengeId } }), 1);
});

test('Concurrence : six vérifications correctes en parallèle → exactement une réussite', async () => {
  const { issued } = await issue();
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => challenges.verify(issued.reference, issued.code)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  for (const r of results) if (r.status === 'rejected') assert.equal((r.reason as LoginChallengeError).code, 'CHALLENGE_CLOSED');
  assert.equal(await prisma.authSession.count({ where: { challengeId: issued.challengeId } }), 1);
});

test('Concurrence : huit tentatives incorrectes simultanées → exactement 5 comptées, challenge LOCKED', async () => {
  const { issued } = await issue();
  const bad = wrongCode(issued.code);
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => challenges.verify(issued.reference, bad)));
  const codes = results.map(r => (r.status === 'rejected' ? (r.reason as LoginChallengeError).code : 'OK'));
  assert.equal(codes.filter(c => c === 'INVALID_CODE').length, 4);
  assert.equal(codes.filter(c => c === 'ATTEMPTS_EXHAUSTED').length, 4);
  const stored = await row(issued.challengeId);
  assert.equal(stored.failedAttempts, 5);
  assert.equal(stored.status, 'LOCKED');
  assert.equal((await events(issued.challengeId)).filter(e => e.type === 'OTP_VERIFICATION_FAILED').length, 5);
});

test('Concurrence : deux renvois simultanés → un seul renvoi', async () => {
  const { issued } = await issue();
  clock.set(MIN);
  const results = await Promise.allSettled([challenges.reissue(issued.reference), challenges.reissue(issued.reference)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
  assert.equal((rejected.reason as LoginChallengeError).code, 'RESEND_TOO_EARLY');
  const stored = await row(issued.challengeId);
  assert.equal(stored.resendCount, 1);
  assert.equal(stored.codeVersion, 2);
});

test('Concurrence : vérification de l’ancien code pendant un renvoi → refusée après le renvoi', async () => {
  const { issued } = await issue();
  clock.set(MIN);
  const hold = instrumented.hold(s => UPDATE_CHALLENGE(s.text));
  const resend = challenges.reissue(issued.reference);
  await hold.reached;                                   // resend holds the lock, new code not yet written
  const verify = challenges.verify(issued.reference, issued.code).then(v => v, e => e);
  await waitForLockWaiters(1);
  hold.release();
  const fresh = await resend;
  const outcome = await verify;
  if (fresh.code !== issued.code) {
    assert.ok(outcome instanceof LoginChallengeError && outcome.code === 'INVALID_CODE', 'old code checked against the NEW version');
  }
  assert.ok((await challenges.verify(issued.reference, fresh.code)).session.id, 'the new code is the valid one');
});

test('Concurrence : révocation pendant une vérification → consommé OU révoqué, jamais les deux', async () => {
  // Verification first, abandon waits.
  const a = await issue();
  let hold = instrumented.hold(s => UPDATE_CHALLENGE(s.text));
  const verify = challenges.verify(a.issued.reference, a.issued.code);
  await hold.reached;
  const abandon = challenges.abandon(a.issued.reference);
  await waitForLockWaiters(1);
  hold.release();
  await verify; await abandon;
  assert.equal((await row(a.issued.challengeId)).status, 'CONSUMED');
  assert.equal(await prisma.authSession.count({ where: { challengeId: a.issued.challengeId } }), 1);
  // Abandon first, verification waits.
  const b = await issue();
  hold = instrumented.hold(s => UPDATE_CHALLENGE(s.text));
  const abandonFirst = challenges.abandon(b.issued.reference);
  await hold.reached;
  const late = challenges.verify(b.issued.reference, b.issued.code).then(v => v, e => e);
  await waitForLockWaiters(1);
  hold.release();
  await abandonFirst;
  const outcome = await late;
  assert.ok(outcome instanceof LoginChallengeError && outcome.code === 'CHALLENGE_CLOSED');
  assert.equal((await row(b.issued.challengeId)).status, 'REVOKED');
  assert.equal(await prisma.authSession.count({ where: { challengeId: b.issued.challengeId } }), 0);
});

test('Concurrence : désactivation du compte pendant la validation → aucune session', async () => {
  const { user, issued } = await issue();
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  try {
    await admin.query('BEGIN');
    // Same lock as UserAdministrationService (lockUsersForUpdate), then the deactivation itself.
    await admin.query('SELECT "id" FROM "User" WHERE "id" = $1 FOR UPDATE', [user.id]);
    await admin.query('UPDATE "User" SET "active" = false WHERE "id" = $1', [user.id]);
    const verify = challenges.verify(issued.reference, issued.code).then(v => v, e => e);
    await waitForLockWaiters(1);                        // verification blocked on the user row
    await admin.query('COMMIT');
    const outcome = await verify;
    assert.ok(outcome instanceof LoginChallengeError && outcome.code === 'ACCOUNT_UNAVAILABLE');
  } finally { await admin.end(); }
  assert.equal((await row(issued.challengeId)).endReason, 'ACCOUNT_INACTIVE');
  assert.equal(await prisma.authSession.count({ where: { userId: user.id } }), 0);
});

test('Concurrence : deux créations simultanées pour un même compte → un seul PENDING', async () => {
  clock.set(0);
  const user = await newUser();
  const results = await Promise.allSettled([challenges.create(user.id), challenges.create(user.id), challenges.create(user.id)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 3, 'serialized on the user lock, each supersedes the previous');
  assert.equal(await prisma.loginChallenge.count({ where: { userId: user.id, status: 'PENDING' } }), 1);
  assert.equal(await prisma.loginChallenge.count({ where: { userId: user.id, status: 'REVOKED', endReason: 'SUPERSEDED' } }), 2);
});

// ----------------------------------------------------------------------------- SQL integrity

test('Intégrité SQL : compteurs, dates, formats et unicité du PENDING', async () => {
  const { user, issued } = await issue();
  const id = issued.challengeId;
  assert.equal((await pgError('UPDATE "LoginChallenge" SET "failedAttempts" = 6 WHERE "id" = $1', [id])).code, '23514');
  assert.equal((await pgError('UPDATE "LoginChallenge" SET "resendCount" = 1 WHERE "id" = $1', [id])).code, '23514', 'codeVersion must follow');
  assert.equal((await pgError('UPDATE "LoginChallenge" SET "failedAttempts" = 5 WHERE "id" = $1', [id])).code, '23514', 'LOCKED <=> 5');
  assert.equal((await pgError(`UPDATE "LoginChallenge" SET "codeExpiresAt" = "lastSentAt" + INTERVAL '6 minutes' WHERE "id" = $1`, [id])).code, '23514');
  assert.equal((await pgError(`UPDATE "LoginChallenge" SET "codeHmac" = 'ZZ' WHERE "id" = $1`, [id])).code, '23514');
  assert.equal((await pgError(`UPDATE "LoginChallenge" SET "status" = 'CONSUMED' WHERE "id" = $1`, [id])).code, '23514', 'CONSUMED needs consumedAt');
  const insert = (newId: string, userId: string, expiresOffset = '15 minutes') => sql.query(
    `INSERT INTO "LoginChallenge" ("id","userId","referenceHash","codeHmac","codeVersion","keyVersion","bindingTag","createdAt","lastSentAt","codeExpiresAt","expiresAt","updatedAt")
     SELECT $1, $2, md5($1) || md5($1 || 'x'), "codeHmac", 1, 1, "bindingTag", "createdAt", "createdAt", "createdAt" + INTERVAL '5 minutes', "createdAt" + $3::interval, now()
     FROM "LoginChallenge" WHERE "id" = $4`, [newId, userId, expiresOffset, id]);
  assert.equal(await insert(randomUUID(), user.id).catch(e => e.code), '23505', 'one PENDING per user');
  const other = await newUser();
  assert.equal(await insert(randomUUID(), other.id, '16 minutes').catch(e => e.code), '23514', 'absolute lifetime ≤ 15 min');
  await insert(randomUUID(), other.id); // a valid second user's challenge is accepted
});

test('Intégrité SQL : challenge terminal figé, compteurs non décroissants, aucune suppression', async () => {
  const { user, issued } = await issue();
  await rejectsWith(challenges.verify(issued.reference, wrongCode(issued.code)), 'INVALID_CODE');
  assert.match((await pgError('UPDATE "LoginChallenge" SET "failedAttempts" = 0 WHERE "id" = $1', [issued.challengeId])).message, /cannot decrease/);
  assert.match((await pgError(`UPDATE "LoginChallenge" SET "expiresAt" = "expiresAt" - INTERVAL '1 minute' WHERE "id" = $1`, [issued.challengeId])).message, /immutable/);
  await challenges.verify(issued.reference, issued.code);
  assert.match((await pgError(`UPDATE "LoginChallenge" SET "status" = 'PENDING', "endReason" = NULL, "endedAt" = NULL, "consumedAt" = NULL WHERE "id" = $1`, [issued.challengeId])).message, /terminal/);
  assert.match((await pgError('DELETE FROM "LoginChallenge" WHERE "id" = $1', [issued.challengeId])).message, /cannot be deleted/);
  assert.match((await pgError('TRUNCATE "LoginChallenge" CASCADE')).message, /cannot be deleted|append-only/);
  // ON DELETE RESTRICT → 23001 restrict_violation: no cascade, the user cannot be deleted under its evidence.
  assert.equal((await pgError('DELETE FROM "User" WHERE "id" = $1', [user.id])).code, '23001');
});

test('Intégrité SQL : sessions nées uniquement d’un challenge consommé du même utilisateur ; seule la révocation change', async () => {
  const { user, issued } = await issue();
  const pending = await pgError(
    `INSERT INTO "AuthSession" ("id","userId","challengeId","otpVerifiedAt","createdAt","expiresAt") VALUES ($1,$2,$3,$4,$4,$5)`,
    [randomUUID(), user.id, issued.challengeId, T0, new Date(T0.getTime() + MIN)]);
  assert.match(pending.message, /consumed login challenge/);
  const { session } = await challenges.verify(issued.reference, issued.code);
  const intruder = await newUser();
  const stolen = await pgError(
    `INSERT INTO "AuthSession" ("id","userId","challengeId","otpVerifiedAt","createdAt","expiresAt") SELECT $1, $2, "challengeId", "otpVerifiedAt", "createdAt", "expiresAt" FROM "AuthSession" WHERE "id" = $3`,
    [randomUUID(), intruder.id, session.id]);
  assert.ok(/consumed login challenge/.test(stolen.message) || stolen.code === '23505');
  assert.match((await pgError(`UPDATE "AuthSession" SET "expiresAt" = "expiresAt" + INTERVAL '1 day' WHERE "id" = $1`, [session.id])).message, /only revocation/);
  assert.equal((await pgError(`UPDATE "AuthSession" SET "revokedAt" = "createdAt" WHERE "id" = $1`, [session.id])).code, '23514', 'reason required');
  await sessions.revoke(session.id, 'ADMIN_REVOKED');
  assert.match((await pgError(`UPDATE "AuthSession" SET "revokedReason" = 'LOGOUT' WHERE "id" = $1`, [session.id])).message, /already revoked/);
  assert.match((await pgError('DELETE FROM "AuthSession" WHERE "id" = $1', [session.id])).message, /cannot be deleted/);
  assert.equal((await pgError(`INSERT INTO "AuthSession" ("id","userId","challengeId","otpVerifiedAt","createdAt","expiresAt") VALUES ('sid',$1,'x',now(),now(),now())`, [user.id])).code !== undefined, true);
});

test('Intégrité SQL : journal append-only, horodatage serveur imposé, références et motifs contrôlés', async () => {
  const { user, issued } = await issue();
  const forged = await sql.query(
    `INSERT INTO "AuthSecurityEvent" ("id","type","occurredAt","userId","challengeId") VALUES ($1,'CHALLENGE_CREATED','2000-01-01',$2,$3) RETURNING "occurredAt"`,
    [randomUUID(), user.id, issued.challengeId]);
  assert.ok(new Date(forged.rows[0].occurredAt).getUTCFullYear() >= 2026, 'client timestamp ignored, server time imposed');
  const any = (await events(issued.challengeId))[0];
  assert.match((await pgError(`UPDATE "AuthSecurityEvent" SET "reason" = 'X' WHERE "id" = $1`, [any.id])).message, /append-only/);
  assert.match((await pgError('DELETE FROM "AuthSecurityEvent" WHERE "id" = $1', [any.id])).message, /append-only/);
  assert.match((await pgError('TRUNCATE "AuthSecurityEvent"')).message, /append-only/);
  assert.equal((await pgError(`INSERT INTO "AuthSecurityEvent" ("id","type","userId","challengeId") VALUES ($1,'CHALLENGE_LOCKED',$2,$3)`, [randomUUID(), user.id, issued.challengeId])).code, '23514', 'reason required');
  assert.equal((await pgError(`INSERT INTO "AuthSecurityEvent" ("id","type","userId") VALUES ($1,'OTP_VERIFIED',$2)`, [randomUUID(), user.id])).code, '23514', 'challenge required');
  assert.equal((await pgError(`INSERT INTO "AuthSecurityEvent" ("id","type","reason") VALUES ($1,'LOGIN_REJECTED','free text with spaces')`, [randomUUID()])).code, '23514');
  const columns = (await sql.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'AuthSecurityEvent' ORDER BY ordinal_position`)).rows.map(r => r.column_name);
  assert.deepEqual(columns, ['id', 'type', 'occurredAt', 'userId', 'challengeId', 'sessionId', 'reason'], 'no column able to carry a secret');
});

test('Compatibilité : la table "User" est inchangée et les comptes existants restent modifiables', async () => {
  const { rows } = await sql.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'User' ORDER BY column_name`);
  assert.deepEqual(rows.map(r => r.column_name), ['active', 'createdAt', 'email', 'id', 'image', 'name', 'passwordHash', 'role', 'twoFactorEnabled', 'twoFactorSecret', 'updatedAt']);
  const user = await newUser();
  await prisma.user.update({ where: { id: user.id }, data: { name: 'Renamed' } });
  assert.equal(await prisma.loginChallenge.count({ where: { userId: user.id } }), 0);
});
