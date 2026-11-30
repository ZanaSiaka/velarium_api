// DEV-01.5 — harness of the LIVE front BFF test: starts the REAL NestJS API (REQUIRED mode + a LEGACY
// instance) on a DISPOSABLE local PostgreSQL with a SIMULATED Brevo transport and a controllable clock,
// plus a local control channel (captured codes, clock, send outcome), then runs
// ../velarium_front/tests/live/dev-01-5-bff-live.cjs against them. NEVER Neon, no Brevo, no e-mail.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-dev01-5-bff-http.pg.ts
import 'reflect-metadata';
import { E2E_ENV } from './helpers/auth-e2e-env'; // FIRST: environment before any Nest module is loaded

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
if (!new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`).test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refused: DATABASE_URL must target the disposable local cluster.');
}

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcryptjs';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { PrismaModule } from '../src/prisma/prisma.module';
import { AuthModule } from '../src/modules/auth/auth.module';
import { UsersModule } from '../src/modules/users/users.module';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { LOGIN_OTP_EMAIL_TRANSPORT } from '../src/modules/auth/login-security/login-otp-mailer';
import { LOGIN_SECURITY_CLOCK } from '../src/modules/auth/login-security/login-otp-policy';
import { BrevoSendOutcome, BrevoTransactionalMessage } from '../src/common/mail/brevo-transactional.client';

const FRONT = resolve(__dirname, '../../velarium_front');
const clock = { t: Date.now(), now() { return new Date(this.t); } };
let outcome: BrevoSendOutcome['kind'] = 'ACCEPTED';
const sent: BrevoTransactionalMessage[] = [];
const transport = {
  assertReady() {},
  async send(message: BrevoTransactionalMessage): Promise<BrevoSendOutcome> {
    sent.push(message);
    if (outcome === 'REJECTED') return { kind: 'REJECTED', retryable: false, code: 'PROVIDER_REJECTED' };
    if (outcome === 'UNCERTAIN') return { kind: 'UNCERTAIN', code: 'TIMEOUT' };
    return { kind: 'ACCEPTED', messageId: `<${randomUUID()}@relay.test>`, acceptedAt: new Date() };
  },
};

async function start(mode: 'REQUIRED' | 'LEGACY'): Promise<{ app: INestApplication; base: string }> {
  if (mode === 'REQUIRED') process.env.AUTH_2FA_REQUIRED = 'true'; else delete process.env.AUTH_2FA_REQUIRED;
  const moduleRef = await Test.createTestingModule({
    imports: [PrismaModule, AuthModule, UsersModule],
    providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }, { provide: APP_GUARD, useClass: RolesGuard }],
  }).overrideProvider(LOGIN_OTP_EMAIL_TRANSPORT).useValue(transport).overrideProvider(LOGIN_SECURITY_CLOCK).useValue(clock).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  return { app, base: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api` };
}

function controlServer(): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const reply = (body: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
    if (url.pathname === '/code') {
      const mail = [...sent].reverse().find(m => m.recipientEmail === url.searchParams.get('email'));
      return reply({ code: mail ? /\n {4}(\d{6})\n/.exec(mail.textContent)?.[1] ?? null : null });
    }
    if (url.pathname === '/advance') { clock.t += Number(url.searchParams.get('ms') ?? 0); return reply({ ok: true }); }
    if (url.pathname === '/outcome') { outcome = (url.searchParams.get('kind') ?? 'ACCEPTED') as BrevoSendOutcome['kind']; return reply({ ok: true }); }
    res.statusCode = 404; res.end();
  });
  return new Promise(ok => server.listen(0, '127.0.0.1', () => ok({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })));
}

const closers: (() => Promise<unknown>)[] = [];
after(async () => { for (const close of closers.reverse()) await close(); });

test('LIVE BFF front ↔ API réelle (PostgreSQL jetable, Brevo simulé)', async () => {
  assert.ok(existsSync(resolve(FRONT, 'tests/live/dev-01-5-bff-live.cjs')), `front repository expected at ${FRONT}`);
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 2 }) });
  closers.push(() => db.$disconnect());
  const password = 'Mot-de-passe-live-1', hash = await bcrypt.hash(password, 4);
  const users = await Promise.all([1, 2].map(n => db.user.create({ data: { name: `Me Live ${n}`, email: `live${n}-${randomUUID().slice(0, 6)}@cabinet.test`, passwordHash: hash }, select: { email: true } })));
  // Passport keeps ONE global 'jwt' strategy per process: the instance created LAST wins. Start the
  // LEGACY instance first so that the REQUIRED instance's strategy is the registered one (test-only
  // artifact of running two apps in one process; production runs one app per process).
  const legacy = await start('LEGACY'); closers.push(() => legacy.app.close());
  const required = await start('REQUIRED'); closers.push(() => required.app.close());
  const control = await controlServer(); closers.push(() => new Promise(ok => control.server.close(ok)));
  const exitCode = await new Promise<number>((ok, fail) => {
    const child = spawn(process.execPath, ['--test', 'tests/live/dev-01-5-bff-live.cjs'], {
      cwd: FRONT, stdio: 'inherit',
      env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, BFF_LIVE_API: required.base, BFF_LIVE_LEGACY_API: legacy.base,
        BFF_LIVE_CONTROL: control.base, BFF_LIVE_ATTEST_SECRET: E2E_ENV.ATTESTATION_SECRET, BFF_LIVE_EMAIL: users[0].email,
        BFF_LIVE_EMAIL2: users[1].email, BFF_LIVE_PASSWORD: password },
    });
    child.on('error', fail);
    child.on('exit', code => ok(code ?? 1));
  });
  assert.equal(exitCode, 0, 'front live suite must pass');
});
