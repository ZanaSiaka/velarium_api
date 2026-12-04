// RESET-02 — password recovery by e-mail link, over real NestJS routes.
// DISPOSABLE local PostgreSQL only (never Neon), SIMULATED Brevo transport, random local secrets.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-reset02-password-reset-http.pg.ts
import 'reflect-metadata';
import { E2E_ENV } from './helpers/auth-e2e-env'; // FIRST: environment before any Nest module is loaded

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
if (!new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`).test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}
const WEB = 'https://app.cabinet.test';
process.env.WEB_URL = WEB;

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import * as bcrypt from 'bcryptjs';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Role } from '../generated/prisma/client';
import { BrevoSendOutcome, BrevoTransactionalMessage } from '../src/common/mail/brevo-transactional.client';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { clientIpAttestationPayload } from '../src/modules/auth/auth-rate-limit.guard';
import { resetTokenFingerprint } from '../src/modules/auth/auth-credentials';
import { AuthModule } from '../src/modules/auth/auth.module';
import { LOGIN_OTP_EMAIL_TRANSPORT } from '../src/modules/auth/login-security/login-otp-mailer';
import { LOGIN_SECURITY_CLOCK } from '../src/modules/auth/login-security/login-otp-policy';
import { PasswordResetDispatcher } from '../src/modules/auth/password-reset/password-reset-dispatcher';
import { PASSWORD_RESET_POLICY } from '../src/modules/auth/password-reset/password-reset-policy';
import { FORGOT_PASSWORD_RESPONSE } from '../src/modules/auth/password-reset/password-reset.service';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';

// ------------------------------------------------------------------------------------------ harness

const clock = { t: Date.now(), now() { return new Date(this.t); }, advance(ms: number) { this.t += ms; } };
const MIN = 60_000;

const accepted = (): BrevoSendOutcome => ({ kind: 'ACCEPTED', messageId: `<${randomUUID()}@relay.test>`, acceptedAt: new Date() });
const transport = {
  sent: [] as BrevoTransactionalMessage[],
  ready: true,
  outcome: accepted as () => BrevoSendOutcome,
  assertReady() { if (!this.ready) throw new Error('not configured'); },
  async send(message: BrevoTransactionalMessage) { this.sent.push(message); return this.outcome(); },
};

const logs: string[] = [];
const capture = (...parts: unknown[]) => { logs.push(parts.map(String).join(' ')); };
const logger = { log: capture, error: capture, warn: capture, debug: capture, verbose: capture, fatal: capture };

type App = { app: INestApplication; base: string };
async function startApp(): Promise<App> {
  const moduleRef = await Test.createTestingModule({ imports: [PrismaModule, AuthModule], providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }] })
    .overrideProvider(LOGIN_OTP_EMAIL_TRANSPORT).useValue(transport).overrideProvider(LOGIN_SECURITY_CLOCK).useValue(clock).compile();
  const app = moduleRef.createNestApplication({ logger });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  Logger.overrideLogger(logger);
  return { app, base: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}` };
}

let ipCounter = 0;
const newIp = () => { ipCounter++; return `203.0.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`; };
function attestation(path: string, ip: string, secret = E2E_ENV.ATTESTATION_SECRET): Record<string, string> {
  const ts = String(Date.now());
  const sig = createHmac('sha256', secret).update(clientIpAttestationPayload('POST', path, ip, ts)).digest('base64url');
  return { 'x-velarium-client-ip': ip, 'x-velarium-client-ip-ts': ts, 'x-velarium-client-ip-sig': sig };
}
type Reply = { status: number; body: any; text: string; headers: Headers };
let server: App;
async function post(path: string, body: unknown, options: { ip?: string; headers?: Record<string, string>; attest?: boolean; target?: App } = {}): Promise<Reply> {
  const headers = { 'content-type': 'application/json', ...(options.attest === false ? {} : attestation(`/api${path}`, options.ip ?? newIp())), ...(options.headers ?? {}) };
  const response = await fetch((options.target ?? server).base + '/api' + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, text, headers: response.headers };
}
const dispatcher = () => server.app.get(PasswordResetDispatcher);
const forgot = async (email: string, ip?: string) => { const r = await post('/auth/forgot-password', { email }, { ip }); await dispatcher().idle(); return r; };
const reset = async (token: string, password: string, ip?: string) => { const r = await post('/auth/reset-password', { token, password }, { ip }); await dispatcher().idle(); return r; };

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 6 }) });
const PASSWORD = 'Mot-de-passe-initial-1';
const NEXT = 'Nouveau-secret-Reset02';
let hashed: string;
let principal: { id: string; email: string };
async function newUser(data: { role?: Role; active?: boolean } = {}) {
  const tag = randomUUID().slice(0, 8);
  return db.user.create({ data: { name: `Me Test ${tag}`, email: `reset-${tag}@cabinet.test`, passwordHash: hashed, role: data.role ?? Role.COLLABORATEUR_ASSOCIE, active: data.active ?? true },
    select: { id: true, email: true } });
}
const designate = (userId: string) => db.invitationAuthority.upsert({ where: { id: 'cabinet' },
  create: { principalUserId: userId, designationReference: 'TEST-RESET-02' }, update: { principalUserId: userId } });
const mailsTo = (email: string) => transport.sent.filter(m => m.recipientEmail === email);
const tokenIn = (message: BrevoTransactionalMessage) => {
  const match = /(https:\/\/\S+?\/auth\/reset-password#token=([a-f0-9]{64}))/.exec(message.textContent);
  assert.ok(match, 'reset link in the e-mail');
  return { link: match[1], token: match[2] };
};
async function issuedToken(user: { email: string }) {
  assert.equal((await forgot(user.email)).status, 200);
  return tokenIn(mailsTo(user.email).at(-1)!).token;
}
const liveTokens = (email: string) => db.passwordResetToken.count({ where: { identifier: email, expires: { gt: clock.now() } } });
const secrets: string[] = [PASSWORD, NEXT];

async function otpSession(user: { email: string }) {
  const ip = newIp();
  const login = await post('/auth/login', { email: user.email, password: PASSWORD }, { ip });
  assert.equal(login.status, 200, login.text);
  const code = /\n {4}(\d{6})\n/.exec(mailsTo(user.email).at(-1)!.textContent)![1];
  const verify = await post('/auth/login/verify', { challenge: login.body.challenge, code }, { ip });
  assert.equal(verify.status, 200, verify.text);
  return verify.body.accessToken as string;
}
const me = async (bearer: string) => (await fetch(server.base + '/api/auth/me', { headers: { authorization: `Bearer ${bearer}` } })).status;

before(async () => {
  hashed = await bcrypt.hash(PASSWORD, 4);
  server = await startApp();
  principal = await newUser({ role: Role.AVOCAT });
  await designate(principal.id);
});
after(async () => { await server?.app.close(); await db.$disconnect(); });

// ------------------------------------------------------------------------------------------ request

test('Compte actif : réponse générique, lien dans le fragment, 30 minutes, empreinte seule en base, événement', async () => {
  const user = await newUser();
  const r = await forgot(user.email.toUpperCase());
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body, FORGOT_PASSWORD_RESPONSE);
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  assert.equal(r.headers.get('set-cookie'), null);
  const [mail] = mailsTo(user.email);
  const { link, token } = tokenIn(mail);
  secrets.push(token, link);
  assert.equal(link, `${WEB}/auth/reset-password#token=${token}`);
  assert.ok(mail.htmlContent.includes(`href="${link}"`));
  assert.doesNotMatch(mail.subject + mail.tags.join() + mail.idempotencyKey, new RegExp(token));
  assert.match(mail.textContent, /30 minutes/);
  const rows = await db.passwordResetToken.findMany({ where: { identifier: user.email } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].token, resetTokenFingerprint(token));
  assert.match(rows[0].token, /^sha256:[a-f0-9]{64}$/);
  assert.equal(rows[0].expires.getTime() - clock.t, PASSWORD_RESET_POLICY.tokenTtlMs);
  assert.deepEqual((await db.authSecurityEvent.findMany({ where: { userId: user.id } })).map(e => e.type), ['PASSWORD_RESET_REQUESTED']);
});

test('Inexistant, désactivé, principal : réponse identique au compte éligible, aucun jeton, aucun e-mail', async () => {
  const eligible = await newUser(), disabled = await newUser({ active: false });
  const reference = await forgot(eligible.email);
  for (const email of [`personne-${randomUUID()}@cabinet.test`, disabled.email, principal.email]) {
    const sent = transport.sent.length;
    const r = await forgot(email);
    assert.deepEqual([r.status, r.text, r.headers.get('cache-control')], [reference.status, reference.text, reference.headers.get('cache-control')]);
    assert.equal(transport.sent.length, sent, 'no e-mail');
    assert.equal(await db.passwordResetToken.count({ where: { identifier: email } }), 0);
  }
});

test('Énumération : la requête ne lit aucun compte (travail différé identique) et répond sans attendre Brevo', async () => {
  const eligible = await newUser(), disabled = await newUser({ active: false });
  const prisma = server.app.get(PrismaService);
  const queue = dispatcher();
  const enqueue = queue.enqueue.bind(queue);
  const jobs: (() => Promise<void>)[] = [];
  const findUnique = prisma.user.findUnique;
  queue.enqueue = job => { jobs.push(job); return true; };
  (prisma.user as any).findUnique = () => { throw new Error('account read during the request'); };
  try {
    for (const email of [eligible.email, disabled.email, principal.email, `x-${randomUUID()}@cabinet.test`]) {
      const before = jobs.length;
      const r = await post('/auth/forgot-password', { email });
      assert.deepEqual([r.status, r.body], [200, FORGOT_PASSWORD_RESPONSE]);
      assert.equal(jobs.length, before + 1, 'exactly one deferred job for every address');
    }
    assert.equal(await db.passwordResetToken.count({ where: { identifier: eligible.email } }), 0, 'nothing issued before the job');
  } finally { queue.enqueue = enqueue; (prisma.user as any).findUnique = findUnique; }

  // A Brevo call that never settles does not hold the response.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const send = transport.send;
  transport.send = async function (message) { await gate; return send.call(transport, message); };
  try {
    const r = await post('/auth/forgot-password', { email: eligible.email });
    assert.equal(r.status, 200);
  } finally { release(); await queue.idle(); transport.send = send; }
  assert.equal(mailsTo(eligible.email).length, 1);
});

test('File d’envoi bornée : 100 travaux au plus, 2 en parallèle', async () => {
  const queue = new PasswordResetDispatcher();
  let running = 0, peak = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const job = async () => { running++; peak = Math.max(peak, running); await gate; running--; };
  for (let i = 0; i < PASSWORD_RESET_POLICY.queueCapacity; i++) assert.equal(queue.enqueue(job), true);
  assert.equal(queue.enqueue(job), false, 'refused when full');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(running, PASSWORD_RESET_POLICY.queueConcurrency);
  release();
  await queue.idle();
  assert.equal(peak, PASSWORD_RESET_POLICY.queueConcurrency);
  queue.enqueue(async () => { throw new Error('secret detail'); });
  await queue.idle();
  await queue.onModuleDestroy();
  assert.equal(queue.enqueue(job), false, 'refused after shutdown');
});

// ------------------------------------------------------------------------------------------ confirmation

test('Réinitialisation : usage unique, révocation, événements, e-mail d’information, aucune session ; OTP toujours exigé', async () => {
  const user = await newUser();
  const s1 = await otpSession(user), s2 = await otpSession(user);
  const ip = newIp();
  const pending = await post('/auth/login', { email: user.email, password: PASSWORD }, { ip });
  const pendingCode = /\n {4}(\d{6})\n/.exec(mailsTo(user.email).at(-1)!.textContent)![1];
  const token = await issuedToken(user);
  secrets.push(token);
  const other = randomBytes(32).toString('hex');
  await db.passwordResetToken.create({ data: { identifier: user.email, token: resetTokenFingerprint(other), expires: new Date(clock.t + 10 * MIN) } });
  const sessions = await db.authSession.count({ where: { userId: user.id } });

  const r = await reset(token, NEXT);
  assert.deepEqual([r.status, r.body], [200, { success: true }], r.text);
  assert.equal(r.headers.get('set-cookie'), null);
  assert.equal(await db.authSession.count({ where: { userId: user.id } }), sessions, 'no session created');
  assert.equal(await db.authSession.count({ where: { userId: user.id, revokedAt: null } }), 0);
  assert.deepEqual([await me(s1), await me(s2)], [401, 401]);
  const verify = await post('/auth/login/verify', { challenge: pending.body.challenge, code: pendingCode }, { ip });
  assert.equal(verify.body.code, 'CHALLENGE_REVOKED');
  assert.equal(await liveTokens(user.email), 0);
  assert.equal((await reset(other, NEXT)).status, 400, 'every other link is dead');
  assert.equal((await reset(token, 'Encore-un-secret-9')).status, 400, 'single use');

  const events = await db.authSecurityEvent.findMany({ where: { userId: user.id, type: { in: ['PASSWORD_RESET_COMPLETED', 'SESSIONS_REVOKED_ALL', 'PASSWORD_RESET_SEND_FAILED'] } } });
  assert.deepEqual(events.map(e => e.type).sort(), ['PASSWORD_RESET_COMPLETED', 'SESSIONS_REVOKED_ALL']);
  const notice = mailsTo(user.email).at(-1)!;
  assert.equal(notice.subject, 'Votre mot de passe a été modifié');
  assert.doesNotMatch(notice.textContent + notice.htmlContent, /#token=|https?:\/\//);
  assert.doesNotMatch(notice.textContent + notice.htmlContent, new RegExp(NEXT));

  clock.advance(15 * MIN + 1000); // challenge-creation window of this account
  assert.equal((await post('/auth/login', { email: user.email, password: PASSWORD })).status, 401, 'old password refused');
  const login = await post('/auth/login', { email: user.email, password: NEXT });
  assert.deepEqual([login.status, login.body.status, 'accessToken' in login.body], [200, 'OTP_REQUIRED', false]);
});

test('Jeton invalide, expiré, remplacé ou mal formé : 400, mot de passe inchangé', async () => {
  const user = await newUser();
  const unknown = await reset(randomBytes(32).toString('hex'), NEXT);
  assert.equal(unknown.status, 400);
  for (const bad of ['abc', 'Z'.repeat(64), '']) assert.equal((await reset(bad, NEXT)).status, 400, bad);
  const first = await issuedToken(user);
  const second = await issuedToken(user);
  secrets.push(first, second);
  assert.equal(await liveTokens(user.email), 1, 'a new request expires the previous link');
  const replaced = await reset(first, NEXT);
  assert.deepEqual([replaced.status, replaced.body.message], [400, unknown.body.message]);
  assert.equal((await reset(second, 'court')).status, 400, 'password policy');
  clock.advance(PASSWORD_RESET_POLICY.tokenTtlMs);
  assert.equal((await reset(second, NEXT)).status, 400, 'expired at 30 minutes exactly');
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash, hashed);
});

test('Éligibilité revérifiée à la confirmation : compte désactivé, devenu principal, ou aucun principal désigné', async () => {
  const deactivated = await newUser(), promoted = await newUser({ role: Role.AVOCAT }), orphan = await newUser();
  const t1 = await issuedToken(deactivated), t2 = await issuedToken(promoted), t3 = await issuedToken(orphan);
  secrets.push(t1, t2, t3);
  await db.user.update({ where: { id: deactivated.id }, data: { active: false } });
  assert.equal((await reset(t1, NEXT)).status, 400);
  await designate(promoted.id);
  assert.equal((await reset(t2, NEXT)).status, 400);
  await db.invitationAuthority.delete({ where: { id: 'cabinet' } });
  try {
    assert.equal((await reset(t3, NEXT)).status, 400);
    const late = await newUser();
    const r = await forgot(late.email);
    assert.deepEqual([r.status, r.body], [200, FORGOT_PASSWORD_RESPONSE]);
    assert.equal(mailsTo(late.email).length, 0, 'fail closed without a designated principal');
  } finally { await designate(principal.id); }
  for (const u of [deactivated, promoted, orphan]) assert.equal((await db.user.findUniqueOrThrow({ where: { id: u.id } })).passwordHash, hashed);
});

test('Concurrence : demandes simultanées → un seul jeton actif ; confirmations simultanées → un seul succès', async () => {
  const user = await newUser();
  const replies = await Promise.all([1, 2, 3].map(() => post('/auth/forgot-password', { email: user.email })));
  await dispatcher().idle();
  assert.deepEqual(replies.map(r => r.status), [200, 200, 200]);
  assert.equal(await db.passwordResetToken.count({ where: { identifier: user.email } }), 3);
  assert.equal(await liveTokens(user.email), 1);
  const live = await db.passwordResetToken.findFirstOrThrow({ where: { identifier: user.email, expires: { gt: clock.now() } } });
  const token = mailsTo(user.email).map(m => tokenIn(m).token).find(t => resetTokenFingerprint(t) === live.token)!;
  secrets.push(token);
  const results = await Promise.all([1, 2, 3, 4, 5].map(i => post('/auth/reset-password', { token, password: `Concurrent-secret-${i}` })));
  await dispatcher().idle();
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400, 400, 400, 400]);
  assert.equal(await db.authSecurityEvent.count({ where: { userId: user.id, type: 'PASSWORD_RESET_COMPLETED' } }), 1);
});

// ------------------------------------------------------------------------------------------ attestation and limits

test('IP attestée obligatoire : absente, falsifiée ou signée pour une autre route → 403 sans aucune écriture', async () => {
  const user = await newUser();
  const hits = await db.authRateLimitHit.count(), tokens = await db.passwordResetToken.count();
  for (const path of ['/auth/forgot-password', '/auth/reset-password']) {
    const body = path.endsWith('forgot-password') ? { email: user.email } : { token: randomBytes(32).toString('hex'), password: NEXT };
    const other = path.endsWith('forgot-password') ? '/api/auth/reset-password' : '/api/auth/forgot-password';
    for (const options of [{ attest: false }, { attest: false, headers: { 'x-forwarded-for': '203.0.113.9' } },
      { attest: false, headers: attestation(`/api${path}`, '203.0.113.9', randomBytes(32).toString('base64url')) },
      { attest: false, headers: attestation(other, '203.0.113.9') }]) {
      const r = await post(path, body, options);
      assert.deepEqual([r.status, r.body.code], [403, 'CLIENT_IP_ATTESTATION_INVALID'], path);
    }
  }
  assert.deepEqual([await db.authRateLimitHit.count(), await db.passwordResetToken.count()], [hits, tokens]);
});

test('Limite par identité (3 / 15 min) : réponse inchangée, plus aucun envoi ; persistante après redémarrage', async () => {
  const user = await newUser(), ghost = `fantome-${randomUUID()}@cabinet.test`;
  for (const email of [user.email, ghost]) {
    for (let i = 0; i < 5; i++) {
      const r = await forgot(email);
      assert.deepEqual([r.status, r.body, r.headers.get('retry-after')], [200, FORGOT_PASSWORD_RESPONSE, null]);
    }
  }
  assert.equal(mailsTo(user.email).length, 3);
  const restarted = await startApp();
  try {
    assert.equal((await post('/auth/forgot-password', { email: ` ${user.email}`.trim().toUpperCase() }, { target: restarted })).status, 200);
    await restarted.app.get(PasswordResetDispatcher).idle();
    assert.equal(mailsTo(user.email).length, 3, 'limit stored in the database');
  } finally { await restarted.app.close(); }
  clock.advance(15 * MIN + 1000);
  await forgot(user.email);
  assert.equal(mailsTo(user.email).length, 4);
  const stored = await db.authRateLimitHit.findMany({ where: { scope: { in: ['PASSWORD_RESET_REQUEST_ACCOUNT', 'PASSWORD_RESET_REQUEST_IP'] } } });
  assert.ok(stored.length && stored.every(h => /^[a-f0-9]{64}$/.test(h.keyTag)), 'keyed tags only');
});

test('Limites par IP : demande (10 / 15 min) et confirmation (20 / 15 min) → 429 avec Retry-After', async () => {
  const ip = newIp();
  for (let i = 0; i < 10; i++) assert.equal((await forgot(`ip-${i}-${randomUUID()}@cabinet.test`, ip)).status, 200);
  const blocked = await forgot(`ip-11-${randomUUID()}@cabinet.test`, ip);
  assert.deepEqual([blocked.status, blocked.body.code], [429, 'IP_RATE_LIMITED']);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  const other = newIp();
  for (let i = 0; i < 20; i++) assert.equal((await reset(randomBytes(32).toString('hex'), NEXT, other)).status, 400);
  const refused = await reset(randomBytes(32).toString('hex'), NEXT, other);
  assert.deepEqual([refused.status, refused.body.code], [429, 'IP_RATE_LIMITED']);
});

// ------------------------------------------------------------------------------------------ failures

test('Échec Brevo : réponse inchangée ; refus certain → lien expiré ; envoi incertain → lien conservé ; événements sans secret', async () => {
  try {
    for (const [outcome, live, reason] of [
      [() => ({ kind: 'REJECTED', retryable: false, code: 'PROVIDER_REJECTED' }), 0, 'LINK_PROVIDER_REJECTED'],
      [() => ({ kind: 'UNCERTAIN', code: 'TIMEOUT' }), 1, 'LINK_TIMEOUT'],
      [() => { throw new Error('boom'); }, 1, 'LINK_AMBIGUOUS_RESPONSE'],
    ] as const) {
      transport.outcome = outcome as () => BrevoSendOutcome;
      const user = await newUser();
      const r = await forgot(user.email);
      assert.deepEqual([r.status, r.body], [200, FORGOT_PASSWORD_RESPONSE]);
      secrets.push(tokenIn(mailsTo(user.email).at(-1)!).token);
      assert.equal(await liveTokens(user.email), live, reason);
      const failure = await db.authSecurityEvent.findFirstOrThrow({ where: { userId: user.id, type: 'PASSWORD_RESET_SEND_FAILED' } });
      assert.equal(failure.reason, reason);
    }
    // Failed notice: the reset stands.
    transport.outcome = accepted;
    const user = await newUser();
    const token = await issuedToken(user);
    secrets.push(token);
    transport.outcome = () => ({ kind: 'REJECTED', retryable: true, code: 'PROVIDER_RATE_LIMITED' });
    assert.equal((await reset(token, NEXT)).status, 200);
    assert.ok(await bcrypt.compare(NEXT, (await db.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash));
    assert.equal((await db.authSecurityEvent.findFirstOrThrow({ where: { userId: user.id, type: 'PASSWORD_RESET_SEND_FAILED' } })).reason, 'NOTICE_PROVIDER_RATE_LIMITED');
  } finally { transport.outcome = accepted; }
});

test('Configuration absente (WEB_URL, Brevo) : 503 identique pour toute adresse, rien lu ni écrit', async () => {
  const user = await newUser();
  const state = async () => [await db.authRateLimitHit.count(), await db.passwordResetToken.count(), await db.authSecurityEvent.count(), transport.sent.length];
  const initial = await state();
  const check = async () => {
    const a = await forgot(user.email), b = await forgot(`absent-${randomUUID()}@cabinet.test`);
    assert.deepEqual([a.status, a.body.code], [503, 'AUTH_UNAVAILABLE']);
    assert.equal(a.text, b.text);
  };
  try {
    for (const value of [undefined, '', 'http://app.cabinet.test', 'https://app.cabinet.test/?x=1']) {
      if (value === undefined) delete process.env.WEB_URL; else process.env.WEB_URL = value;
      await check();
    }
    process.env.WEB_URL = WEB;
    transport.ready = false;
    await check();
    transport.ready = true;
    const key = process.env.BREVO_API_KEY;
    delete process.env.BREVO_API_KEY;
    try { await check(); } finally { process.env.BREVO_API_KEY = key; }
  } finally { process.env.WEB_URL = WEB; transport.ready = true; }
  assert.deepEqual(await state(), initial);
});

test('Aucun secret ni adresse dans les journaux applicatifs et le journal de sécurité', async () => {
  const journal = JSON.stringify(await db.authSecurityEvent.findMany());
  const output = logs.join('\n');
  assert.ok(logs.some(line => line.includes('Password e-mail not confirmed')), 'failures are visible');
  assert.ok(secrets.length > 8);
  for (const secret of [...secrets, ...transport.sent.map(m => m.recipientEmail), '#token=', 'secret detail']) {
    assert.ok(!output.includes(secret), 'application log');
    assert.ok(!journal.includes(secret), 'security journal');
  }
  for (const row of await db.passwordResetToken.findMany()) assert.match(row.token, /^sha256:[a-f0-9]{64}$/);
});
