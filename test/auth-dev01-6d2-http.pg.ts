// DEV-01.6d.2 — mandatory e-mail 2FA BY CONSTRUCTION, on the FULL application (AppModule):
// user-response contracts (allow-list), startup configuration (D-1, D-3), historical TOTP routes absent,
// OTP sessions created before the deployment, invitations / reset / Google Calendar never open a session.
// DISPOSABLE local PostgreSQL only (never Neon), SIMULATED Brevo transport, random local secrets.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-dev01-6d2-http.pg.ts
import 'reflect-metadata';
import { E2E_ENV } from './helpers/auth-e2e-env'; // FIRST: environment before any Nest module is loaded

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
if (!new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`).test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as bcrypt from 'bcryptjs';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Role } from '../generated/prisma/client';
import { clientIpAttestationPayload } from '../src/modules/auth/auth-rate-limit.guard';
import { LOGIN_OTP_EMAIL_TRANSPORT } from '../src/modules/auth/login-security/login-otp-mailer';
import { BrevoSendOutcome, BrevoTransactionalMessage } from '../src/common/mail/brevo-transactional.client';
import { FORBIDDEN_USER_RESPONSE_FIELDS, USER_ADMIN_SELECT } from '../src/modules/users/user-response.contract';

// ------------------------------------------------------------------------------------------ harness

const transport = {
  sent: [] as BrevoTransactionalMessage[],
  assertReady() {},
  async send(message: BrevoTransactionalMessage): Promise<BrevoSendOutcome> {
    this.sent.push(message);
    return { kind: 'ACCEPTED', messageId: `<${randomUUID()}@relay.test>`, acceptedAt: new Date() };
  },
};
const codeFor = (email: string) => {
  const mail = [...transport.sent].reverse().find(m => m.recipientEmail === email);
  assert.ok(mail, `no OTP e-mail for ${email}`);
  return /\n {4}(\d{6})\n/.exec(mail.textContent)![1];
};

type App = { app: INestApplication; base: string };
/** Full AppModule (every controller, global guards), real configuration checks. */
async function startFull(env: Record<string, string | undefined> = {}): Promise<App> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try {
    const { AppModule } = await import('../src/app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(LOGIN_OTP_EMAIL_TRANSPORT).useValue(transport).compile();
    const app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    try { await app.listen(0, '127.0.0.1'); } catch (error) { await app.close().catch(() => undefined); throw error; }
    return { app, base: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}` };
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

let ipCounter = 20;
const newIp = () => `198.51.100.${ipCounter++ % 250 + 1}`;
function attestation(method: string, path: string, ip: string): Record<string, string> {
  const ts = String(Date.now());
  const sig = createHmac('sha256', E2E_ENV.ATTESTATION_SECRET).update(clientIpAttestationPayload(method, path, ip, ts)).digest('base64url');
  return { 'x-velarium-client-ip': ip, 'x-velarium-client-ip-ts': ts, 'x-velarium-client-ip-sig': sig };
}
type Reply = { status: number; body: any; text: string; headers: Headers };
async function call(target: App, path: string, init: { method?: string; body?: unknown; token?: string; ip?: string; attest?: boolean; redirect?: RequestRedirect } = {}): Promise<Reply> {
  const method = init.method ?? 'POST';
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.attest) Object.assign(headers, attestation(method, `/api${path.split('?')[0]}`, init.ip ?? newIp()));
  const response = await fetch(target.base + '/api' + path, { method, headers, redirect: init.redirect ?? 'manual', body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  const text = await response.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: response.status, body, text, headers: response.headers };
}

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 4 }) });
const PASSWORD = 'Mot-de-passe-solide-6d2';
let hashed: string;
async function newUser(role: Role = Role.COLLABORATEUR_ASSOCIE, data: Record<string, unknown> = {}) {
  const tag = randomUUID().slice(0, 8);
  return db.user.create({ data: { name: `Me Exemple ${tag}`, email: `exemple-${tag}@cabinet.test`, passwordHash: hashed, role, ...data }, select: { id: true, email: true } });
}
async function sessionFor(target: App, user: { email: string }) {
  const ip = newIp();
  const login = await call(target, '/auth/login', { body: { email: user.email, password: PASSWORD }, attest: true, ip });
  assert.equal(login.status, 200, login.text);
  assert.ok(!('accessToken' in login.body), 'no JWT before the OTP');
  const verify = await call(target, '/auth/login/verify', { body: { challenge: login.body.challenge, code: codeFor(user.email) }, attest: true, ip });
  assert.equal(verify.status, 200, verify.text);
  return { token: verify.body.accessToken as string, verify };
}

/** Recursive scan: forbidden field names anywhere in a JSON response. */
function forbiddenFields(value: unknown, at = '$', found: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v, i) => forbiddenFields(v, `${at}[${i}]`, found));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if ((FORBIDDEN_USER_RESPONSE_FIELDS as readonly string[]).includes(k)) found.push(`${at}.${k}`);
      forbiddenFields(v, `${at}.${k}`, found);
    }
  }
  return found;
}
const ADMIN_KEYS = Object.keys(USER_ADMIN_SELECT).sort();
const keysOf = (o: object) => Object.keys(o).sort();

let full: App;
const markers = { hash: '' };
before(async () => {
  hashed = await bcrypt.hash(PASSWORD, 4);
  process.env.AUTH_2FA_REQUIRED = 'true';
});
after(async () => { await full?.app.close(); await db.$disconnect(); });

// ------------------------------------------------------------------------------------------ sessions of the previous version

/**
 * Sources of the previous version = the last commit (`git archive HEAD`), extracted OUTSIDE the repository with the generated
 * Prisma client linked (the schema changes since then are additive). VELARIUM_HEAD_SRC still overrides it with another tree.
 */
let extractedHead: string | undefined;
function extractHeadSources(): string {
  const dir = mkdtempSync(join(tmpdir(), 'velarium-head-'));
  const apiRoot = resolve(__dirname, '..');
  execFileSync('git', ['archive', '--format=tar', '-o', join(dir, 'head.tar'), 'HEAD', 'src', 'tsconfig.json', 'package.json'], { cwd: apiRoot });
  execFileSync('tar', ['-xf', 'head.tar'], { cwd: dir }); // relative name: no drive letter for tar to misread
  symlinkSync(join(apiRoot, 'generated'), join(dir, 'generated'), 'junction');
  return (extractedHead = dir);
}
after(() => {
  if (!extractedHead) return;
  rmdirSync(join(extractedHead, 'generated')); // removes the link only, never the generated client itself
  rmSync(extractedHead, { recursive: true, force: true });
});

/**
 * Sessions created by the PREVIOUS version (the last commit) must stay valid with the new
 * code until their normal expiry. HEAD's sources are extracted by `git archive` (see above)
 * and loaded by ts-node: the session and its JWT
 * are created by HEAD's real code, on this disposable database, then checked by the new code.
 * Passport keeps ONE 'jwt' strategy per process (last created wins): the HEAD app is closed and the
 * new full app is started AFTERWARDS, so every later test runs the new strategy.
 */
test('Compatibilité : sessions OTP créées par la version précédente (HEAD) valides ; révoquées et historiques refusées', async () => {
  const headRoot = process.env.VELARIUM_HEAD_SRC || extractHeadSources();
  assert.ok(existsSync(`${headRoot}/src/modules/auth/auth.module.ts`), 'the previous version sources are required');
  // Package imports from the HEAD tree resolve to THIS repository's node_modules (same @nestjs/core,
  // passport, prisma runtime instances: a Windows junction is not real-pathed by the module loader).
  const nodePath = require('node:path'), NodeModule = require('node:module');
  const headPrefix = nodePath.resolve(headRoot).toLowerCase() + nodePath.sep;
  const apiRoot = nodePath.resolve(__dirname, '..');
  const originalResolve = NodeModule._resolveFilename;
  NodeModule._resolveFilename = function (request: string, parent: { filename?: string } | undefined, ...rest: unknown[]) {
    const bare = !request.startsWith('.') && !nodePath.isAbsolute(request) && !request.startsWith('node:');
    if (bare && parent?.filename && nodePath.resolve(parent.filename).toLowerCase().startsWith(headPrefix)) {
      try { return require.resolve(request, { paths: [apiRoot] }); } catch { /* not in this repository: below */ }
      // Packages removed by DEV-01.6d.2 (otplib, qrcode) but still imported by HEAD's code: isolated
      // install of HEAD's exact versions (VELARIUM_HEAD_DEPS), never in this repository.
      if (process.env.VELARIUM_HEAD_DEPS) { try { return require.resolve(request, { paths: [process.env.VELARIUM_HEAD_DEPS] }); } catch { /* default */ } }
    }
    return originalResolve.call(this, request, parent, ...rest);
  };
  const head = (p: string) => require(`${headRoot}/${p}`);
  const { PrismaModule: HeadPrisma } = head('src/prisma/prisma.module');
  const { AuthModule: HeadAuth } = head('src/modules/auth/auth.module');
  const { UsersModule: HeadUsers } = head('src/modules/users/users.module');
  const { JwtAuthGuard: HeadJwtGuard } = head('src/common/guards/jwt-auth.guard');
  const { RolesGuard: HeadRolesGuard } = head('src/common/guards/roles.guard');
  const { LOGIN_OTP_EMAIL_TRANSPORT: HEAD_TRANSPORT } = head('src/modules/auth/login-security/login-otp-mailer');
  // Current mandatory-authentication contract of the previous version: no mode switch exists any more; the legacy
  // variable is only a compatibility check (absent or "true" accepted, anything else refuses to start).
  const { assertAuth2faCompatibility, Auth2faConfigurationError } = head('src/modules/auth/login-security/auth-2fa-mode');
  assert.doesNotThrow(() => assertAuth2faCompatibility({}));
  assert.doesNotThrow(() => assertAuth2faCompatibility({ AUTH_2FA_REQUIRED: 'true' }));
  for (const value of ['false', '', 'TRUE', '0']) assert.throws(() => assertAuth2faCompatibility({ AUTH_2FA_REQUIRED: value }), Auth2faConfigurationError, `AUTH_2FA_REQUIRED=${JSON.stringify(value)}`);
  assert.equal(typeof head('src/modules/auth/login-security/auth-2fa-mode').readAuth2faMode, 'undefined', 'really the mandatory-OTP version (no mode switch)');
  const { APP_GUARD } = require('@nestjs/core');
  const moduleRef = await Test.createTestingModule({ imports: [HeadPrisma, HeadAuth, HeadUsers],
    providers: [{ provide: APP_GUARD, useClass: HeadJwtGuard }, { provide: APP_GUARD, useClass: HeadRolesGuard }] })
    .overrideProvider(HEAD_TRANSPORT).useValue(transport).compile();
  const headApp = moduleRef.createNestApplication({ logger: false });
  headApp.setGlobalPrefix('api');
  headApp.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await headApp.listen(0, '127.0.0.1');
  const previous: App = { app: headApp, base: `http://127.0.0.1:${(headApp.getHttpServer().address() as AddressInfo).port}` };
  const user = await newUser();
  let kept: string, revoked: string;
  try {
    kept = (await sessionFor(previous, user)).token;
    revoked = (await sessionFor(previous, user)).token;
    assert.equal((await call(previous, '/auth/logout', { token: revoked })).status, 204);
  } finally { await headApp.close(); }
  const sessions = await db.authSession.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } });
  assert.equal(sessions.length, 2, 'two sessions created by the previous version');

  // New code (strategy registered last).
  full = await startFull();
  const me = await call(full, '/auth/me', { method: 'GET', token: kept });
  assert.equal(me.status, 200, 'session created before the deployment still valid');
  assert.equal(me.body.id, user.id);
  const r = await call(full, '/auth/me', { method: 'GET', token: revoked });
  assert.deepEqual([r.status, r.body.code], [401, 'SESSION_REVOKED']);
  const stillValid = await db.authSession.findFirstOrThrow({ where: { userId: user.id, revokedAt: null } });
  assert.ok(stillValid.expiresAt.getTime() > Date.now(), 'normal expiry unchanged (no revocation by the deployment)');
  // Historical password-only JWT (no sid / amr / typ), even correctly signed: refused.
  const fullUser = await db.user.findUniqueOrThrow({ where: { id: user.id } });
  const jwt = require('jsonwebtoken');
  const { credentialTag } = require('../src/modules/auth/auth-credentials');
  const legacy = jwt.sign({ sub: user.id, email: user.email, role: fullUser.role, credentialTag: credentialTag(fullUser) }, E2E_ENV.JWT_SECRET, { expiresIn: '1h' });
  const refused = await call(full, '/auth/me', { method: 'GET', token: legacy });
  assert.deepEqual([refused.status, refused.body.code], [401, 'OTP_AUTHENTICATION_REQUIRED']);
  // Logout with the new code of a session created by the previous one.
  assert.equal((await call(full, '/auth/logout', { token: kept })).status, 204);
  assert.equal((await call(full, '/auth/me', { method: 'GET', token: kept })).body.code, 'SESSION_REVOKED');
});

// ------------------------------------------------------------------------------------------ user-response contracts

test('Contrat : aucune réponse utilisateur ne contient mot de passe, hash, secret TOTP, jeton ou donnée interne', async () => {
  if (!full) full = await startFull();
  const principal = await newUser(Role.AVOCAT);
  await db.invitationAuthority.upsert({ where: { id: 'cabinet' }, create: { principalUserId: principal.id, designationReference: 'TEST-DEV-01-6D2' }, update: { principalUserId: principal.id } });
  // DEV-01.6d.3: the historical TOTP columns no longer exist; the password hash stays the sensitive marker.
  const target = await newUser(Role.SECRETARIAT);
  markers.hash = (await db.user.findUniqueOrThrow({ where: { id: target.id }, select: { passwordHash: true } })).passwordHash;
  const contrat = await db.contratUtilisateur.create({ data: { userId: target.id, type: 'CDI', dateDebut: new Date('2026-01-05'), poste: 'Assistante' } });
  await db.pieceUtilisateur.create({ data: { userId: target.id, contratId: contrat.id, type: 'CNI', nom: 'piece.pdf', url: 'users/x/piece.pdf' } });
  const { token, verify } = await sessionFor(full, principal);

  const replies: [string, Reply][] = [
    ['POST /auth/login/verify', verify],
    ['GET /auth/me', await call(full, '/auth/me', { method: 'GET', token })],
    ['GET /users', await call(full, '/users', { method: 'GET', token })],
    ['GET /users/admin', await call(full, '/users/admin', { method: 'GET', token })],
    ['GET /users/:id', await call(full, `/users/${target.id}`, { method: 'GET', token })],
    ['PATCH /users/:id/profile', await call(full, `/users/${target.id}/profile`, { method: 'PATCH', token, body: { name: 'Me Prénom Exemple' } })],
    ['PATCH /users/:id (obsolète, nom seul)', await call(full, `/users/${target.id}`, { method: 'PATCH', token, body: { name: 'Me Prénom Exemple' } })],
    ['POST /users/:id/role', await call(full, `/users/${target.id}/role`, { token, body: { role: 'COMPTABLE' } })],
    ['POST /users/:id/deactivate', await call(full, `/users/${target.id}/deactivate`, { token })],
    ['POST /users/:id/reactivate', await call(full, `/users/${target.id}/reactivate`, { token })],
    ['GET /invitations', await call(full, '/invitations', { method: 'GET', token })],
    ['GET /invitations/capabilities', await call(full, '/invitations/capabilities', { method: 'GET', token })],
  ];
  for (const [label, r] of replies) {
    assert.ok(r.status >= 200 && r.status < 300, `${label}: ${r.status} ${r.text.slice(0, 200)}`);
    // The verification answer is the server-to-BFF reply: its accessToken is legitimate (never in the browser
    // session, see the front suite); the user object it carries follows the same contract as every other.
    const scanned = label === 'POST /auth/login/verify' ? { user: r.body.user, expiresAt: r.body.expiresAt } : r.body;
    assert.deepEqual(forbiddenFields(scanned), [], `${label}: forbidden field`);
    if (label === 'POST /auth/login/verify') assert.deepEqual(keysOf(r.body), ['accessToken', 'expiresAt', 'user']);
    for (const value of [markers.hash, PASSWORD, E2E_ENV.JWT_SECRET, E2E_ENV.ATTESTATION_SECRET, E2E_ENV.AUTH_OTP_KEY]) {
      assert.ok(!r.text.includes(value), `${label}: sensitive value in the response`);
    }
  }
  const byLabel = Object.fromEntries(replies);
  for (const row of byLabel['GET /users/admin'].body) assert.deepEqual(keysOf(row), ADMIN_KEYS, 'admin list = allow-list exactly');
  const detail = byLabel['GET /users/:id'].body;
  assert.deepEqual(keysOf(detail), [...ADMIN_KEYS, 'contrats', 'pieces'].sort());
  assert.equal(detail.contrats.length, 1);
  assert.equal(detail.contrats[0].pieces.length, 1, 'contracts and documents still provided');
  assert.equal(detail.pieces[0].contrat.id, contrat.id);
  for (const label of ['PATCH /users/:id/profile', 'PATCH /users/:id (obsolète, nom seul)']) assert.deepEqual(keysOf(byLabel[label].body), ADMIN_KEYS, label);
  assert.equal(byLabel['PATCH /users/:id/profile'].body.name, 'Me Prénom Exemple');
  assert.deepEqual(keysOf(byLabel['GET /auth/me'].body), ['email', 'id', 'image', 'name', 'role']);
  assert.deepEqual(keysOf(byLabel['POST /auth/login/verify'].body.user), ['email', 'id', 'image', 'name', 'role']);
  for (const row of byLabel['GET /users'].body) assert.deepEqual(keysOf(row), ['id', 'name', 'role']);
  for (const label of ['POST /users/:id/role', 'POST /users/:id/deactivate', 'POST /users/:id/reactivate']) {
    assert.deepEqual(keysOf(byLabel[label].body.user), ['active', 'email', 'id', 'name', 'role', 'updatedAt'], label);
  }
  // Permissions unchanged: a non-AVOCAT account cannot read the administration endpoints.
  const collab = await newUser();
  const tc = (await sessionFor(full, collab)).token;
  assert.equal((await call(full, '/users/admin', { method: 'GET', token: tc })).status, 403);
  assert.equal((await call(full, `/users/${target.id}`, { method: 'GET', token: tc })).status, 403);
});

// ------------------------------------------------------------------------------------------ no other way to a session

test('Invitation : activation réelle sans session (ni jeton ni cookie) ; la première connexion passe par l’OTP', async () => {
  const { invitationTokenFingerprint } = require('../src/modules/auth/invitations/invitation-policy');
  const authority = await db.invitationAuthority.findUniqueOrThrow({ where: { id: 'cabinet' } });
  const token = randomBytes(32).toString('hex'), provisional = 'Provisoire-' + randomBytes(6).toString('hex');
  const email = `invite-${randomUUID().slice(0, 8)}@cabinet.test`;
  await db.userInvitation.create({ data: { email, emailCanonical: email, role: Role.COLLABORATEUR_ASSOCIE, createdById: authority.principalUserId,
    authorityVersion: authority.version, tokenHash: invitationTokenFingerprint(token), provisionalPasswordHash: await bcrypt.hash(provisional, 4),
    expiresAt: new Date(Date.now() + 86_400_000), provisionalExpiresAt: new Date(Date.now() + 86_400_000) } });
  const r = await call(full, '/invitations/activation/complete', { body: { token, email, provisionalPassword: provisional, name: 'Me Prénom Exemple', newPassword: PASSWORD, confirmPassword: PASSWORD } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body, { activated: true, sessionIssued: false, activationSessionAvailable: false });
  assert.equal(r.headers.get('set-cookie'), null);
  const created = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
  assert.equal(await db.authSession.count({ where: { userId: created.id } }), 0, 'no server session created by the activation');
  const login = await call(full, '/auth/login', { body: { email, password: PASSWORD }, attest: true });
  assert.deepEqual([login.status, login.body.status, 'accessToken' in login.body], [200, 'OTP_REQUIRED', false]);
});

test('Mot de passe oublié (RESET-02) : réponse générique attestée ; la demande et la réinitialisation n’ouvrent aucune session', async () => {
  const { PasswordResetDispatcher } = require('../src/modules/auth/password-reset/password-reset-dispatcher');
  const user = await newUser();
  const savedWeb = process.env.WEB_URL;
  process.env.WEB_URL = 'https://app.cabinet.test';
  try {
    assert.equal((await call(full, '/auth/forgot-password', { body: { email: user.email } })).status, 403, 'attestation required');
    const forgot = await call(full, '/auth/forgot-password', { body: { email: user.email }, attest: true });
    assert.equal(forgot.status, 200, forgot.text);
    assert.ok(!('accessToken' in forgot.body));
    await full.app.get(PasswordResetDispatcher).idle();
    const mail = transport.sent.filter(m => m.recipientEmail === user.email).at(-1)!;
    const token = /#token=([a-f0-9]{64})/.exec(mail.textContent)![1];
    const done = await call(full, '/auth/reset-password', { body: { token, password: 'Nouveau-secret-9' }, attest: true });
    assert.equal(done.status, 200, done.text);
    assert.equal(done.headers.get('set-cookie'), null);
    const invalid = await call(full, '/auth/reset-password', { body: { token: randomBytes(32).toString('hex'), password: 'Nouveau-secret-9' }, attest: true });
    assert.equal(invalid.status, 400);
    await full.app.get(PasswordResetDispatcher).idle();
    assert.equal(await db.authSession.count({ where: { userId: user.id } }), 0);
  } finally { if (savedWeb === undefined) delete process.env.WEB_URL; else process.env.WEB_URL = savedWeb; }
});

test('Google Calendar : le retour OAuth public ne crée jamais de session ni de cookie', async () => {
  const sessionsBefore = await db.authSession.count();
  const savedWeb = process.env.WEB_URL;
  // DEPLOY-02 — without a configured return address nothing is redirected (and nothing is created).
  delete process.env.WEB_URL;
  const unconfigured = await call(full, '/google-calendar/callback?code=abc', { method: 'GET' });
  assert.deepEqual([unconfigured.status, unconfigured.headers.get('location'), unconfigured.headers.get('set-cookie')], [503, null, null]);
  process.env.WEB_URL = 'https://app.cabinet.test';
  for (const query of ['', '?code=abc', '?code=abc&state=forged.state.value', `?code=abc&state=${randomBytes(48).toString('base64url')}`]) {
    const r = await call(full, `/google-calendar/callback${query}`, { method: 'GET' });
    assert.equal(r.status, 302, query);
    const location = r.headers.get('location') ?? '';
    assert.match(location, /^https:\/\/app\.cabinet\.test\/settings\/integrations\?googleCalendar=/);
    assert.doesNotMatch(location + r.text, /accessToken|eyJ/);
    assert.equal(r.headers.get('set-cookie'), null);
  }
  if (savedWeb === undefined) delete process.env.WEB_URL; else process.env.WEB_URL = savedWeb;
  assert.equal(await db.authSession.count(), sessionsBefore);
});

test('Routes historiques TOTP inexistantes (D-2) sur l’application complète ; désactivation révoque les sessions', async () => {
  const user = await newUser();
  const { token } = await sessionFor(full, user);
  for (const path of ['/auth/2fa/setup', '/auth/2fa/enable', '/auth/2fa/disable']) {
    assert.equal((await call(full, path, { token, body: path.endsWith('enable') ? { code: '123456' } : {} })).status, 404, path);
    assert.equal((await call(full, path, { body: {} })).status, 404, `${path} anonymous`);
  }
  const authority = await db.invitationAuthority.findUniqueOrThrow({ where: { id: 'cabinet' } });
  const principalToken = (await sessionFor(full, await db.user.findUniqueOrThrow({ where: { id: authority.principalUserId }, select: { email: true } }))).token;
  assert.equal((await call(full, `/users/${user.id}/deactivate`, { token: principalToken })).status, 200);
  const after = await call(full, '/auth/me', { method: 'GET', token });
  assert.equal(after.status, 401, 'deactivation revokes the sessions immediately');
  assert.equal((await db.authSession.findFirstOrThrow({ where: { userId: user.id } })).revokedReason, 'ACCOUNT_DEACTIVATED');
});
