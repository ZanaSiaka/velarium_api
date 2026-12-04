// DEV-01.4 — REAL HTTP routes of the two-step login, sessions and limits (NestJS app on 127.0.0.1:<random>),
// on a DISPOSABLE local PostgreSQL. NEVER Neon, no Brevo (simulated transport), local random secrets.
// Loaded with ts-node (transpile-only) by the runner: Nest DI needs decorator metadata.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-dev01-4-http.pg.ts
import 'reflect-metadata';
import { E2E_ENV } from './helpers/auth-e2e-env'; // FIRST: environment before any Nest module is loaded

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import * as bcrypt from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import { Controller, Get, INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient, Role } from '../generated/prisma/client';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { AuthModule } from '../src/modules/auth/auth.module';
import { UsersModule } from '../src/modules/users/users.module';
import { UserAdministrationService } from '../src/modules/users/user-administration.service';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { Roles } from '../src/common/decorators/roles.decorator';
import { CurrentUser, CurrentUserPayload } from '../src/common/decorators/current-user.decorator';
import { clientIpAttestationPayload } from '../src/modules/auth/auth-rate-limit.guard';
import { credentialTag, resetTokenFingerprint } from '../src/modules/auth/auth-credentials';
import { LOGIN_OTP_EMAIL_TRANSPORT } from '../src/modules/auth/login-security/login-otp-mailer';
import { LOGIN_SECURITY_CLOCK } from '../src/modules/auth/login-security/login-otp-policy';
import { BrevoSendOutcome, BrevoTransactionalMessage } from '../src/common/mail/brevo-transactional.client';
import { createInstrumentedPool } from './helpers/instrumented-pool';

// ------------------------------------------------------------------------------------------ harness

@Controller('probe')
class ProbeController {
  @Get() me(@CurrentUser() user: CurrentUserPayload) { return user; }
  @Roles(Role.AVOCAT) @Get('avocat') avocat() { return { ok: true }; }
}

/** Server clock of the 2FA services: only moves FORWARD (rate-limit windows, expiries). */
const clock = { t: Date.now(), now() { return new Date(this.t); }, advance(ms: number) { this.t += ms; } };
const MIN = 60_000;

const transport = {
  sent: [] as BrevoTransactionalMessage[],
  outcome: (): BrevoSendOutcome => ({ kind: 'ACCEPTED', messageId: `<${randomUUID()}@relay.test>`, acceptedAt: new Date() }),
  assertReady() {},
  async send(message: BrevoTransactionalMessage) { this.sent.push(message); return this.outcome(); },
};
const accept = () => { transport.outcome = () => ({ kind: 'ACCEPTED', messageId: `<${randomUUID()}@relay.test>`, acceptedAt: new Date() }); };
const codeFor = (email: string) => {
  const mail = [...transport.sent].reverse().find(m => m.recipientEmail === email);
  assert.ok(mail, `no OTP e-mail for ${email}`);
  return /\n {4}(\d{6})\n/.exec(mail.textContent)![1];
};

type App = { app: INestApplication; base: string };
/**
 * DEV-01.6d.2 — no mode any more: every instance runs the mandatory e-mail 2FA. `env` temporarily sets
 * (or, with `undefined`, removes) variables for the startup configuration tests.
 */
async function startApp(options: { prisma?: unknown; env?: Record<string, string | undefined> } = {}): Promise<App> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(options.env ?? {})) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try {
    let builder = Test.createTestingModule({
      imports: [PrismaModule, AuthModule, UsersModule], controllers: [ProbeController],
      providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }, { provide: APP_GUARD, useClass: RolesGuard }],
    }).overrideProvider(LOGIN_OTP_EMAIL_TRANSPORT).useValue(transport).overrideProvider(LOGIN_SECURITY_CLOCK).useValue(clock);
    if (options.prisma) builder = builder.overrideProvider(PrismaService).useValue(options.prisma);
    const moduleRef = await builder.compile();
    const app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    try { await app.listen(0, '127.0.0.1'); } catch (error) { await app.close().catch(() => undefined); throw error; }
    const { port } = app.getHttpServer().address() as AddressInfo;
    return { app, base: `http://127.0.0.1:${port}` };
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

let ipCounter = 10;
const newIp = () => `198.51.100.${ipCounter++ % 250 + 1}`;
function attestation(method: string, path: string, ip: string, ts = Date.now(), secret = E2E_ENV.ATTESTATION_SECRET): Record<string, string> {
  const sig = createHmac('sha256', secret).update(clientIpAttestationPayload(method, path, ip, String(ts))).digest('base64url');
  return { 'x-velarium-client-ip': ip, 'x-velarium-client-ip-ts': String(ts), 'x-velarium-client-ip-sig': sig };
}
type Reply = { status: number; body: any; headers: Headers };
async function call(target: App, path: string, init: { method?: string; body?: unknown; token?: string; ip?: string; attest?: boolean | Record<string, string>; headers?: Record<string, string> } = {}): Promise<Reply> {
  const method = init.method ?? 'POST';
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(init.headers ?? {}) };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.attest !== false) Object.assign(headers, typeof init.attest === 'object' ? init.attest : attestation(method, `/api${path}`, init.ip ?? '198.51.100.250'));
  const response = await fetch(target.base + '/api' + path, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 6 }) });
const PASSWORD = 'Mot-de-passe-solide-1';
let hashed: string;
async function newUser(role: Role = Role.COLLABORATEUR_ASSOCIE) {
  const tag = randomUUID().slice(0, 8);
  return db.user.create({ data: { name: `Me Test ${tag}`, email: `user-${tag}@cabinet.test`, passwordHash: hashed, role }, select: { id: true, email: true } });
}
let required: App;

async function loginFor(user: { email: string }, ip = newIp()) {
  const r = await call(required, '/auth/login', { body: { email: user.email, password: PASSWORD }, ip });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { challenge: r.body.challenge as string, code: codeFor(user.email), ip, body: r.body };
}
async function sessionFor(user: { email: string }) {
  const { challenge, code, ip } = await loginFor(user);
  const r = await call(required, '/auth/login/verify', { body: { challenge, code }, ip });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.accessToken as string;
}
const probe = (token: string, path = '/probe') => call(required, path, { method: 'GET', token, attest: false });

before(async () => {
  hashed = await bcrypt.hash(PASSWORD, 4);
});
after(async () => { await required?.app.close(); await db.$disconnect(); });

// ------------------------------------------------------------------------------------------ no historical mode (DEV-01.6d.2)

test('Plus de mode historique : variable absente → OTP obligatoire, aucun JWT après le mot de passe, aucune route de repli', async () => {
  const instrumented = createInstrumentedPool(process.env.DATABASE_URL, 4);
  const prisma = new PrismaClient({ adapter: new PrismaPg(instrumented.pool) });
  const app = await startApp({ prisma, env: { AUTH_2FA_REQUIRED: undefined } });   // variable ABSENT
  try {
    const user = await newUser();
    // Without attestation (the former historical client): refused, never a password-only JWT.
    const unattested = await call(app, '/auth/login', { body: { email: user.email, password: PASSWORD }, attest: false });
    assert.deepEqual([unattested.status, unattested.body.code], [403, 'CLIENT_IP_ATTESTATION_INVALID']);
    assert.ok(!('accessToken' in unattested.body));
    // Attested: the two-step login is the only one, the OTP tables ARE used.
    instrumented.reset();
    const login = await call(app, '/auth/login', { body: { email: user.email, password: PASSWORD }, ip: newIp() });
    assert.equal(login.status, 200);
    assert.equal(login.body.status, 'OTP_REQUIRED');
    assert.ok(!('accessToken' in login.body), 'no JWT after the password alone');
    assert.ok(instrumented.counter.statements.some(s => /LoginChallenge/.test(s.text)), 'challenge created');
    // The OTP routes exist unconditionally (no 404 mode).
    for (const path of ['/auth/login/verify', '/auth/login/resend', '/auth/login/abandon', '/auth/login/status']) {
      assert.equal((await call(app, path, { body: { challenge: 'a'.repeat(43), code: '123456' }, attest: false })).status, 403, path);
    }
  } finally { await app.app.close(); await prisma.$disconnect(); await instrumented.pool.end(); }
});

test('Non-régression : AppModule complet (variable "true") ; invitations et activation joignables, connexion en deux étapes', async () => {
  process.env.AUTH_2FA_REQUIRED = 'true';
  const { AppModule } = await import('../src/app.module');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(LOGIN_OTP_EMAIL_TRANSPORT).useValue(transport).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  const full: App = { app, base: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}` };
  try {
    const activation = await call(full, '/invitations/activation/validate', { attest: false,
      body: { token: 'a'.repeat(64), email: 'personne@cabinet.test', provisionalPassword: 'x'.repeat(20) } });
    assert.ok([400, 503].includes(activation.status), `activation route reachable (${activation.status})`);
    const user = await newUser();
    const login = await call(full, '/auth/login', { body: { email: user.email, password: PASSWORD }, ip: newIp() });
    assert.equal(login.status, 200);
    assert.equal(login.body.status, 'OTP_REQUIRED');
    assert.ok(!('accessToken' in login.body));
    assert.equal((await call(full, '/dossiers', { method: 'GET', attest: false })).status, 401, 'protected resources still require a JWT');
  } finally { await app.close(); delete process.env.AUTH_2FA_REQUIRED; }
});

test('Configuration (D-1, D-3) : false, vide, valeur invalide, secret court ou politique incomplète → démarrage refusé', async () => {
  for (const value of ['false', '', 'yes', 'FALSE', 'legacy']) {
    await assert.rejects(startApp({ env: { AUTH_2FA_REQUIRED: value } }), (e: Error) => e.name === 'Auth2faConfigurationError' && /AUTH_2FA_REQUIRED/.test(e.message), JSON.stringify(value));
  }
  for (const missing of ['AUTH_OTP_KEYRING', 'TRUSTED_CLIENT_IP_ATTESTATION_SECRET', 'BREVO_SENDER_EMAIL', 'JWT_SECRET']) {
    await assert.rejects(startApp({ env: { [missing]: undefined } }), (e: Error) => e.name === 'Auth2faConfigurationError', missing);
  }
  await assert.rejects(startApp({ env: { JWT_SECRET: 'x'.repeat(31) } }), (e: Error) => e.name === 'Auth2faConfigurationError' && /JWT_SECRET/.test(e.message), 'JWT_SECRET < 32 bytes');
  await assert.rejects(startApp({ env: { AUTH_OTP_ACTIVE_KEY_VERSION: '2' } }), (e: Error) => /AUTH_OTP_KEYRING/.test(e.message), 'inactive key version');
  await assert.rejects(startApp({ env: { AUTH_OTP_KEYRING: `1:${E2E_ENV.AUTH_OTP_KEY.slice(0, 32)}` } }), (e: Error) => /AUTH_OTP_KEYRING/.test(e.message), 'malformed keyring');
  await assert.rejects(startApp({ env: { TRUSTED_CLIENT_IP_ATTESTATION_SECRET: E2E_ENV.JWT_SECRET } }), (e: Error) => /TRUSTED_CLIENT_IP_ATTESTATION_SECRET/.test(e.message), 'attestation = JWT secret');
  await assert.rejects(startApp({ env: { AUTH_RATE_LIMIT_OTP_VERIFY_IP: 'beaucoup' } }), /AUTH_RATE_LIMIT_OTP_VERIFY_IP/);
  // Accepted: variable absent (above) and "true".
  const accepted = await startApp({ env: { AUTH_2FA_REQUIRED: 'true' } });
  await accepted.app.close();
});

// ------------------------------------------------------------------------------------------ login

// DEV-01.5 (harness hardening): Passport keeps ONE global 'jwt' strategy per process and the instance
// created LAST wins. Every instance now has the same strategy (DEV-01.6d.2), but the shared app is still
// started after the configuration tests so that the registered strategy belongs to a running app.
test('Démarrage de l’instance partagée (2FA obligatoire, variable absente)', async () => {
  required = await startApp();
  const probeLegacyToken = await call(required, '/probe', { method: 'GET', token: 'a.b.c', attest: false });
  assert.equal(probeLegacyToken.status, 401);
});

test('Connexion : identifiants valides → challenge, AUCUN jeton, adresse masquée, e-mail vers le compte', async () => {
  const user = await newUser();
  const { body } = await loginFor(user);
  assert.equal(body.status, 'OTP_REQUIRED');
  assert.match(body.challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(body.maskedEmail, /^u•+@c•+\.test$/);
  assert.equal(body.delivery, 'ACCEPTED');
  for (const forbidden of ['accessToken', 'refreshToken', 'token', 'user', 'code', 'codeHmac', 'session']) assert.ok(!(forbidden in body), forbidden);
  assert.ok(!JSON.stringify(body).includes(codeFor(user.email)));
  assert.equal(body.resendsRemaining, 3);
  assert.equal(body.attemptsRemaining, 5);
});

test('Connexion : mot de passe faux, identité inconnue, compte désactivé → même 401 générique', async () => {
  const user = await newUser(), inactive = await newUser();
  await db.user.update({ where: { id: inactive.id }, data: { active: false } });
  const replies = [
    await call(required, '/auth/login', { body: { email: user.email, password: 'faux-mot-de-passe' }, ip: newIp() }),
    await call(required, '/auth/login', { body: { email: `inconnu-${randomUUID()}@cabinet.test`, password: PASSWORD }, ip: newIp() }),
    await call(required, '/auth/login', { body: { email: inactive.email, password: PASSWORD }, ip: newIp() }),
  ];
  for (const r of replies) {
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { statusCode: 401, code: 'INVALID_CREDENTIALS', message: 'Email ou mot de passe incorrect.' });
  }
  const journal = await db.authSecurityEvent.findMany({ where: { type: 'LOGIN_REJECTED', userId: { in: [user.id, inactive.id] } } });
  assert.deepEqual(journal.map(e => e.reason).sort(), ['ACCOUNT_INACTIVE', 'INVALID_PASSWORD']);
});

test('Connexion : échec Brevo certain → 503 OTP_DELIVERY_FAILED ; résultat incertain → 200 avec avertissement', async () => {
  const user = await newUser();
  transport.outcome = () => ({ kind: 'REJECTED', retryable: false, code: 'PROVIDER_REJECTED' });
  const failed = await call(required, '/auth/login', { body: { email: user.email, password: PASSWORD }, ip: newIp() });
  assert.equal(failed.status, 503);
  assert.equal(failed.body.code, 'OTP_DELIVERY_FAILED');
  assert.equal(failed.body.challengeRevoked, true);
  assert.ok(!('accessToken' in failed.body));
  transport.outcome = () => ({ kind: 'UNCERTAIN', code: 'TIMEOUT' });
  const uncertain = await call(required, '/auth/login', { body: { email: user.email, password: PASSWORD }, ip: newIp() });
  accept();
  assert.equal(uncertain.status, 200);
  assert.equal(uncertain.body.delivery, 'UNCERTAIN');
  assert.equal(uncertain.body.notice, 'OTP_DELIVERY_UNCERTAIN');
});

// ------------------------------------------------------------------------------------------ verification

test('Vérification : JWT délivré seulement après l’OTP, claims serveur, exp ≤ session, accès protégé', async () => {
  const user = await newUser();
  const { challenge, code, ip } = await loginFor(user);
  const r = await call(required, '/auth/login/verify', { body: { challenge, code }, ip });
  assert.equal(r.status, 200);
  const claims = jwt.decode(r.body.accessToken) as Record<string, unknown>;
  assert.equal(claims.sub, user.id);
  assert.deepEqual(claims.amr, ['pwd', 'otp']);
  assert.equal(claims.typ, 'access');
  const session = await db.authSession.findUniqueOrThrow({ where: { id: claims.sid as string } });
  assert.equal(session.userId, user.id);
  assert.ok((claims.exp as number) * 1000 <= Date.now() + (session.expiresAt.getTime() - clock.now().getTime()) + 1000, 'exp never beyond the session');
  assert.ok((claims.exp as number) - (claims.iat as number) <= 7 * 24 * 3600);
  assert.equal(new Date(r.body.expiresAt).getTime(), session.expiresAt.getTime());
  const me = await probe(r.body.accessToken);
  assert.equal(me.status, 200);
  assert.equal(me.body.id, user.id);
  assert.equal(me.body.sessionId, session.id);
});

test('Vérification : code faux, expiré, consommé, révoqué, inconnu, format invalide, challenge expiré', async () => {
  const user = await newUser();
  let { challenge, code, ip } = await loginFor(user);
  const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  let r = await call(required, '/auth/login/verify', { body: { challenge, code: wrong }, ip });
  assert.deepEqual([r.status, r.body.code, r.body.attemptsRemaining], [400, 'OTP_INVALID', 4]);
  r = await call(required, '/auth/login/verify', { body: { challenge, code: '12a456' }, ip });
  assert.equal(r.status, 400);
  clock.advance(5 * MIN);
  r = await call(required, '/auth/login/verify', { body: { challenge, code }, ip });
  assert.deepEqual([r.status, r.body.code], [400, 'OTP_EXPIRED']);
  r = await call(required, '/auth/login/resend', { body: { challenge }, ip });
  assert.equal(r.status, 200);
  r = await call(required, '/auth/login/verify', { body: { challenge, code: codeFor(user.email) }, ip });
  assert.equal(r.status, 200);
  r = await call(required, '/auth/login/verify', { body: { challenge, code: codeFor(user.email) }, ip });
  assert.deepEqual([r.status, r.body.code], [410, 'CHALLENGE_CONSUMED']);
  ({ challenge, code, ip } = await loginFor(user));
  assert.equal((await call(required, '/auth/login/abandon', { body: { challenge }, ip })).status, 204);
  assert.equal((await call(required, '/auth/login/abandon', { body: { challenge }, ip })).status, 204, 'idempotent');
  r = await call(required, '/auth/login/verify', { body: { challenge, code }, ip });
  assert.deepEqual([r.status, r.body.code], [410, 'CHALLENGE_REVOKED']);
  r = await call(required, '/auth/login/verify', { body: { challenge: randomBytes(32).toString('base64url'), code }, ip });
  assert.deepEqual([r.status, r.body.code], [410, 'CHALLENGE_INVALID']);
  ({ challenge, code, ip } = await loginFor(user));
  clock.advance(15 * MIN);
  r = await call(required, '/auth/login/verify', { body: { challenge, code }, ip });
  assert.deepEqual([r.status, r.body.code], [410, 'CHALLENGE_EXPIRED']);
});

test('Renvoi : ancien code refusé, délai (Retry-After), limite de 3, état restauré par /status', async () => {
  const user = await newUser();
  const { challenge, code, ip } = await loginFor(user);
  let r = await call(required, '/auth/login/resend', { body: { challenge }, ip });
  assert.deepEqual([r.status, r.body.code], [429, 'OTP_RESEND_TOO_EARLY']);
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  let status = await call(required, '/auth/login/status', { body: { challenge }, ip });
  assert.equal(status.status, 200);
  assert.deepEqual([status.body.status, status.body.canResend, status.body.resendsRemaining], ['PENDING', false, 3]);
  assert.ok(!('challenge' in status.body) && !('code' in status.body));
  for (let i = 0; i < 3; i++) { clock.advance(MIN); assert.equal((await call(required, '/auth/login/resend', { body: { challenge }, ip })).status, 200); }
  clock.advance(MIN);
  r = await call(required, '/auth/login/resend', { body: { challenge }, ip });
  assert.deepEqual([r.status, r.body.code], [409, 'OTP_RESEND_LIMIT']);
  const latest = codeFor(user.email);
  if (latest !== code) {
    r = await call(required, '/auth/login/verify', { body: { challenge, code }, ip });
    assert.deepEqual([r.status, r.body.code], [400, 'OTP_INVALID'], 'old code refused after resend');
  }
  status = await call(required, '/auth/login/status', { body: { challenge }, ip });
  assert.equal(status.body.resendsRemaining, 0);
  const before = (await db.loginChallenge.findFirstOrThrow({ where: { userId: user.id, status: 'PENDING' } })).expiresAt;
  await call(required, '/auth/login/status', { body: { challenge }, ip });
  assert.equal((await db.loginChallenge.findFirstOrThrow({ where: { userId: user.id, status: 'PENDING' } })).expiresAt.getTime(), before.getTime(), 'status never extends');
  assert.equal((await call(required, '/auth/login/verify', { body: { challenge, code: latest }, ip })).status, 200);
});

test('Concurrence : deux vérifications simultanées → une seule session', async () => {
  const user = await newUser();
  const { challenge, code, ip } = await loginFor(user);
  const replies = await Promise.all([1, 2].map(() => call(required, '/auth/login/verify', { body: { challenge, code }, ip })));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 410]);
  assert.equal(await db.authSession.count({ where: { userId: user.id } }), 1);
});

test('Mot de passe modifié ou compte désactivé pendant le challenge → 401 CHALLENGE_REJECTED', async () => {
  for (const change of ['password', 'deactivate'] as const) {
    const user = await newUser();
    const { challenge, code, ip } = await loginFor(user);
    await db.user.update({ where: { id: user.id }, data: change === 'password' ? { passwordHash: await bcrypt.hash('autre-secret', 4) } : { active: false } });
    const r = await call(required, '/auth/login/verify', { body: { challenge, code }, ip });
    assert.deepEqual([r.status, r.body.code], [401, 'CHALLENGE_REJECTED'], change);
  }
});

// ------------------------------------------------------------------------------------------ sessions

test('Sessions : ancien JWT sans preuve OTP, session inexistante, utilisateur incohérent → refusés', async () => {
  const user = await newUser(), other = await newUser();
  const full = await db.user.findUniqueOrThrow({ where: { id: user.id } });
  const legacyToken = jwt.sign({ sub: user.id, email: user.email, role: full.role, credentialTag: credentialTag(full) }, E2E_ENV.JWT_SECRET, { expiresIn: '1h' });
  let r = await probe(legacyToken);
  assert.deepEqual([r.status, r.body.code], [401, 'OTP_AUTHENTICATION_REQUIRED']);
  const ghost = jwt.sign({ sub: user.id, email: user.email, role: full.role, credentialTag: credentialTag(full), sid: randomUUID(), amr: ['pwd', 'otp'], typ: 'access' }, E2E_ENV.JWT_SECRET, { expiresIn: '1h' });
  r = await probe(ghost);
  assert.deepEqual([r.status, r.body.code], [401, 'SESSION_INVALID']);
  const token = await sessionFor(user);
  const sid = (jwt.decode(token) as { sid: string }).sid;
  const otherFull = await db.user.findUniqueOrThrow({ where: { id: other.id } });
  const swapped = jwt.sign({ sub: other.id, email: other.email, role: otherFull.role, credentialTag: credentialTag(otherFull), sid, amr: ['pwd', 'otp'], typ: 'access' }, E2E_ENV.JWT_SECRET, { expiresIn: '1h' });
  r = await probe(swapped);
  assert.deepEqual([r.status, r.body.code], [401, 'SESSION_INVALID']);
  const forgedSecret = jwt.sign({ sub: user.id, sid, amr: ['pwd', 'otp'], typ: 'access' }, 'secret-du-navigateur', { expiresIn: '1h' });
  assert.equal((await probe(forgedSecret)).status, 401, 'an OTP proof cannot be forged by the client');
});

test('Sessions : expiration serveur, déconnexion effective et idempotente, autres sessions conservées', async () => {
  const user = await newUser();
  const a = await sessionFor(user), b = await sessionFor(user);
  assert.equal((await call(required, '/auth/logout', { token: a, attest: false })).status, 204);
  let r = await probe(a);
  assert.deepEqual([r.status, r.body.code], [401, 'SESSION_REVOKED']);
  assert.equal((await call(required, '/auth/logout', { token: a, attest: false })).status, 204, 'repeat: no side effect');
  assert.equal((await probe(b)).status, 200, 'other session untouched');
  const journal = await db.authSecurityEvent.findMany({ where: { userId: user.id, type: { in: ['LOGOUT', 'SESSION_REVOKED'] } } });
  assert.deepEqual(journal.map(e => e.type).sort(), ['LOGOUT', 'SESSION_REVOKED']);
  assert.equal((await call(required, '/auth/logout', { token: 'not.a.jwt', attest: false })).status, 401);
  clock.advance(7 * 24 * 60 * MIN + MIN);
  r = await probe(b);
  assert.deepEqual([r.status, r.body.code], [401, 'SESSION_EXPIRED']);
});

test('Révocation globale : changement de mot de passe, réinitialisation, désactivation', async () => {
  // change-password (HTTP): every session of the user is revoked, including the current one.
  const user = await newUser();
  const t1 = await sessionFor(user), t2 = await sessionFor(user);
  const changed = await call(required, '/auth/change-password', { token: t1, attest: false, body: { oldPassword: PASSWORD, newPassword: 'Nouveau-secret-2' } });
  assert.equal(changed.status, 200);
  for (const t of [t1, t2]) assert.equal((await probe(t)).status, 401);
  assert.equal(await db.authSession.count({ where: { userId: user.id, revokedReason: 'PASSWORD_CHANGED' } }), 2);
  // reset-password: sessions and pending challenges revoked; no session issued by the reset.
  // RESET-02: a designated principal is required (never eligible), the route is attested and expiry follows the server clock.
  const principal = await newUser(Role.AVOCAT);
  await db.invitationAuthority.upsert({ where: { id: 'cabinet' }, create: { principalUserId: principal.id, designationReference: 'TEST-DEV-01-4' }, update: { principalUserId: principal.id } });
  const reset = await newUser();
  const t3 = await sessionFor(reset);
  const pending = await loginFor(reset);
  const token = randomBytes(32).toString('hex');
  await db.passwordResetToken.create({ data: { identifier: reset.email, token: resetTokenFingerprint(token), expires: new Date(clock.t + 10 * MIN) } });
  const r = await call(required, '/auth/reset-password', { body: { token, password: 'Reinitialise-3' } });
  assert.equal(r.status, 200);
  assert.ok(!('accessToken' in r.body));
  assert.equal((await probe(t3)).status, 401);
  assert.equal((await call(required, '/auth/login/verify', { body: { challenge: pending.challenge, code: pending.code }, ip: pending.ip })).body.code, 'CHALLENGE_REVOKED');
  // deactivation by the principal (existing administration service, same transaction).
  const target = await newUser();
  const t4 = await sessionFor(target);
  const waiting = await loginFor(target);
  await required.app.get(UserAdministrationService).deactivate(principal.id, target.id);
  assert.equal((await probe(t4)).status, 401);
  assert.equal((await db.authSession.findFirstOrThrow({ where: { userId: target.id } })).revokedReason, 'ACCOUNT_DEACTIVATED');
  assert.equal((await db.loginChallenge.findFirstOrThrow({ where: { userId: target.id, id: { not: undefined } }, orderBy: { createdAt: 'desc' } })).endReason, 'ACCOUNT_INACTIVE');
  await required.app.get(UserAdministrationService).reactivate(principal.id, target.id);
  assert.equal((await probe(t4)).status, 401, 'reactivation restores no session');
  void waiting;
});

test('Permissions et TOTP : rôles inchangés, routes TOTP inexistantes (D-2), aucune écriture TOTP', async () => {
  const avocat = await newUser(Role.AVOCAT), collab = await newUser();
  const ta = await sessionFor(avocat), tc = await sessionFor(collab);
  assert.equal((await probe(ta, '/probe/avocat')).status, 200);
  assert.equal((await probe(tc, '/probe/avocat')).status, 403);
  for (const path of ['/auth/2fa/setup', '/auth/2fa/enable', '/auth/2fa/disable']) {
    for (const token of [tc, undefined]) {
      // Route absent: 404 before any guard, authenticated or not.
      const r = await call(required, path, { token, attest: false, body: path.endsWith('enable') ? { code: '123456' } : undefined });
      assert.equal(r.status, 404, `${path} ${token ? 'authenticated' : 'anonymous'}`);
    }
  }
  // DEV-01.6d.3: the historical TOTP columns no longer exist (neither in the client nor in PostgreSQL).
  assert.ok(!Object.keys(Prisma.UserScalarFieldEnum).some(f => /twoFactor/i.test(f)), 'no TOTP field in the Prisma client');
  const totpColumns = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM information_schema.columns WHERE table_name = 'User' AND column_name LIKE 'twoFactor%'`;
  assert.equal(Number(totpColumns[0].n), 0, 'no TOTP column in PostgreSQL');
  const me = await call(required, '/auth/me', { method: 'GET', token: tc, attest: false });
  assert.equal(me.status, 200);
  assert.ok(!('twoFactorEnabled' in me.body));
});

// ------------------------------------------------------------------------------------------ limits

test('D-03 : 5 échecs par (identité, IP) ; une autre IP n’est pas bloquée ; identité inconnue traitée à l’identique', async () => {
  const user = await newUser();
  const attacker = newIp(), victim = newIp();
  for (let i = 0; i < 5; i++) assert.equal((await call(required, '/auth/login', { body: { email: user.email, password: 'faux' }, ip: attacker })).status, 401);
  const blocked = await call(required, '/auth/login', { body: { email: user.email, password: PASSWORD }, ip: attacker });
  assert.deepEqual([blocked.status, blocked.body.code], [429, 'ACCOUNT_RATE_LIMITED']);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await call(required, '/auth/login', { body: { email: user.email, password: PASSWORD }, ip: victim })).status, 200, 'the owner still logs in from elsewhere');
  const ghost = `inconnu-${randomUUID()}@cabinet.test`;
  for (let i = 0; i < 5; i++) await call(required, '/auth/login', { body: { email: ghost, password: 'faux' }, ip: attacker });
  const ghostBlocked = await call(required, '/auth/login', { body: { email: ghost, password: 'faux' }, ip: attacker });
  assert.deepEqual([ghostBlocked.status, ghostBlocked.body], [blocked.status, blocked.body], 'no enumeration through limits');
});

test('D-03 : plafond de 30 échecs par identité toutes IP ; échecs concurrents comptés atomiquement', async () => {
  const user = await newUser();
  for (let n = 0; n < 6; n++) {
    const ip = newIp();
    for (let i = 0; i < 5; i++) await call(required, '/auth/login', { body: { email: user.email, password: 'faux' }, ip });
  }
  const r = await call(required, '/auth/login', { body: { email: user.email, password: PASSWORD }, ip: newIp() });
  assert.deepEqual([r.status, r.body.code], [429, 'ACCOUNT_RATE_LIMITED']);
  const target = await newUser(), ip = newIp();
  const replies = await Promise.all(Array.from({ length: 10 }, () => call(required, '/auth/login', { body: { email: target.email, password: 'faux' }, ip })));
  assert.deepEqual(replies.map(x => x.status).sort(), [401, 401, 401, 401, 401, 429, 429, 429, 429, 429]);
});

test('D-03 : 3 créations de challenges / 15 min, puis expiration automatique de la restriction', async () => {
  const user = await newUser();
  for (let i = 0; i < 3; i++) await loginFor(user);
  const r = await call(required, '/auth/login', { body: { email: user.email, password: PASSWORD }, ip: newIp() });
  assert.deepEqual([r.status, r.body.code], [429, 'ACCOUNT_RATE_LIMITED']);
  clock.advance(15 * MIN + 1000);
  await loginFor(user);
});

test('D-03 : 6 envois OTP / heure, renvois compris', async () => {
  const user = await newUser();
  const first = await loginFor(user);
  for (let i = 0; i < 3; i++) { clock.advance(MIN); assert.equal((await call(required, '/auth/login/resend', { body: { challenge: first.challenge }, ip: first.ip })).status, 200); }
  await loginFor(user); await loginFor(user);                          // sends 5 and 6 (3 creations)
  clock.advance(16 * MIN);                                               // creation window passed, send window not
  const r = await call(required, '/auth/login', { body: { email: user.email, password: PASSWORD }, ip: newIp() });
  assert.deepEqual([r.status, r.body.code], [429, 'ACCOUNT_RATE_LIMITED']);
  assert.equal(transport.sent.filter(m => m.recipientEmail === user.email).length, 6);
});

test('D-03 : 10 échecs OTP cumulés / 15 min bloquent même un code correct', async () => {
  const user = await newUser();
  for (let n = 0; n < 2; n++) {
    const { challenge, code, ip } = await loginFor(user);
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
    for (let i = 0; i < 5; i++) await call(required, '/auth/login/verify', { body: { challenge, code: wrong }, ip });
  }
  const { challenge, code, ip } = await loginFor(user);
  const r = await call(required, '/auth/login/verify', { body: { challenge, code }, ip });
  assert.deepEqual([r.status, r.body.code], [429, 'ACCOUNT_RATE_LIMITED']);
});

test('D-08 : limite par IP persistante (survit à un redémarrage), seuils ajustables', async () => {
  const ip = newIp();
  let app = await startApp({ env: { AUTH_RATE_LIMIT_LOGIN_ATTEMPT_IP: '3/300' } });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await call(app, '/auth/login', { body: { email: `x${i}@cabinet.test`, password: 'faux' }, ip })).status, 401);
    const r = await call(app, '/auth/login', { body: { email: 'y@cabinet.test', password: 'faux' }, ip });
    assert.deepEqual([r.status, r.body.code], [429, 'IP_RATE_LIMITED']);
  } finally { await app.app.close(); }
  app = await startApp({ env: { AUTH_RATE_LIMIT_LOGIN_ATTEMPT_IP: '3/300' } });   // simulated restart
  try {
    assert.equal((await call(app, '/auth/login', { body: { email: 'z@cabinet.test', password: 'faux' }, ip })).body.code, 'IP_RATE_LIMITED');
    assert.equal((await call(app, '/auth/login', { body: { email: 'z@cabinet.test', password: 'faux' }, ip: newIp() })).status, 401);
  } finally { await app.app.close(); }
  const rows = await db.authRateLimitHit.findMany({ take: 50 });
  assert.ok(rows.every(row => /^[a-f0-9]{64}$/.test(row.keyTag)) && !JSON.stringify(rows.map(x => x.keyTag)).includes(ip), 'no IP in clear');
});

test('D-08 : attestation absente, falsifiée, périmée, détournée ; X-Forwarded-For ignoré', async () => {
  const user = await newUser(), ip = newIp();
  const body = { email: user.email, password: PASSWORD };
  const cases: [string, boolean | Record<string, string>][] = [
    ['absente', false],
    ['falsifiée', attestation('POST', '/api/auth/login', ip, Date.now(), randomBytes(32).toString('base64url'))],
    ['périmée', attestation('POST', '/api/auth/login', ip, Date.now() - 60_000)],
    ['autre chemin', attestation('POST', '/api/auth/login/verify', ip)],
    ['autre méthode', attestation('GET', '/api/auth/login', ip)],
  ];
  for (const [label, attest] of cases) {
    const r = await call(required, '/auth/login', { body, attest });
    assert.deepEqual([r.status, r.body.code], [403, 'CLIENT_IP_ATTESTATION_INVALID'], label);
  }
  const tampered = { ...attestation('POST', '/api/auth/login', ip), 'x-velarium-client-ip': '203.0.113.99' };
  assert.equal((await call(required, '/auth/login', { body, attest: tampered })).status, 403, 'IP swapped after signing');
  const spoof = await call(required, '/auth/login', { body, ip, headers: { 'x-forwarded-for': '10.0.0.1', 'x-real-ip': '10.0.0.2' } });
  assert.equal(spoof.status, 200, 'forwarding headers are ignored, the attested IP is used');
  assert.equal(transport.sent.filter(m => m.recipientEmail === user.email).length, 1, 'refused requests never send anything');
});
