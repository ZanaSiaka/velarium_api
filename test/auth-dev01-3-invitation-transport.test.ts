// DEV-01.3 — NON-REGRESSION of the invitation Brevo transport (characterization written BEFORE the extraction
// of the shared transactional client, and kept unchanged afterwards). fetch is stubbed: no network, no Brevo.
// Run: node --import tsx --test test/auth-dev01-3-invitation-transport.test.ts
import 'reflect-metadata';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Role } from '../generated/prisma/client';
import { BrevoInvitationTransport, classifyBrevoNetworkError, classifyBrevoResponse } from '../src/modules/auth/invitations/brevo-invitation.transport';
import { BrevoSettings, BREVO_SEND_ENDPOINT } from '../src/modules/auth/invitations/brevo-settings';
import { InvitationSettings } from '../src/modules/auth/invitations/invitation-settings';
import { renderInvitationEmail } from '../src/modules/auth/invitations/invitation-email.template';
import { CABINET_INFO } from '../src/config/cabinet.config';

const FAKE_KEY = 'xkeysib-local-test-key-0123456789abcdef'; // local placeholder, never a real key
const ENV = { BREVO_API_KEY: FAKE_KEY, BREVO_SENDER_EMAIL: 'securite@cabinet.test', BREVO_SENDER_NAME: 'Cabinet Test',
  BREVO_HTTP_TIMEOUT_MS: '7000', INVITATION_EMAIL_TIMEZONE: 'Africa/Abidjan', WEB_URL: 'http://localhost:3000' };
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
type Call = { url: string; init: RequestInit };
let calls: Call[] = [];
let respond: () => Promise<Response> = async () => new Response(JSON.stringify({ messageId: '<abc@smtp-relay.mailin.fr>' }), { status: 201 });

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
  calls = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return respond(); }) as typeof fetch;
});
afterEach(() => {
  for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  globalThis.fetch = realFetch;
  respond = async () => new Response(JSON.stringify({ messageId: '<abc@smtp-relay.mailin.fr>' }), { status: 201 });
});

const transport = () => new BrevoInvitationTransport(new BrevoSettings(), new InvitationSettings());
const TOKEN = 'a'.repeat(64);
const payload = {
  invitationId: 'inv-1', recipientEmail: 'nouveau@cabinet.test', role: Role.JURISTE,
  activationUrl: `http://localhost:3000/auth/activate#token=${TOKEN}`, provisionalPassword: 'prov-secret-123',
  expiresAt: new Date('2026-12-02T10:00:00.000Z'), provisionalExpiresAt: new Date('2026-12-02T10:00:00.000Z'),
};
const KEY = '7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

test('Invitation : requête Brevo identique (URL, méthode, en-têtes, corps exact, une seule tentative)', async () => {
  const outcome = await transport().sendInvitation(payload, { idempotencyKey: KEY });
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, BREVO_SEND_ENDPOINT);
  assert.equal(url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(init.headers, { 'api-key': FAKE_KEY, 'content-type': 'application/json', accept: 'application/json' });
  const email = renderInvitationEmail(payload, { firmName: CABINET_INFO.nom, timeZone: 'Africa/Abidjan' });
  assert.equal(init.body, JSON.stringify({
    sender: { name: 'Cabinet Test', email: 'securite@cabinet.test' },
    to: [{ email: 'nouveau@cabinet.test' }],
    subject: email.subject, htmlContent: email.htmlContent, textContent: email.textContent,
    tags: ['velarium-invitation'],
    headers: { idempotencyKey: KEY, 'X-Mailin-custom': `velarium-delivery:${KEY}` },
  }));
  // DEV-11 — the e-mail speaks in the firm's name: no product name, firm name in subject, header and security notice.
  for (const part of [email.subject, email.htmlContent, email.textContent]) assert.ok(!/velarium/i.test(part) && part.includes(CABINET_INFO.nom));
  assert.equal(outcome.kind, 'SUBMITTED');
  assert.ok(outcome.kind === 'SUBMITTED' && outcome.provider === 'BREVO' && outcome.messageId === '<abc@smtp-relay.mailin.fr>');
});

test('Invitation : configuration ou lien invalide → NOT_SUBMITTED retryable CONFIGURATION_UNAVAILABLE, aucun appel', async () => {
  delete process.env.BREVO_API_KEY;
  assert.deepEqual(await transport().sendInvitation(payload, { idempotencyKey: KEY }), { kind: 'NOT_SUBMITTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' });
  process.env.BREVO_API_KEY = FAKE_KEY;
  assert.deepEqual(await transport().sendInvitation({ ...payload, activationUrl: `http://localhost:3000/auth/activate?token=${TOKEN}` }, { idempotencyKey: KEY }),
    { kind: 'NOT_SUBMITTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' });
  assert.deepEqual(await transport().sendInvitation({ ...payload, recipientEmail: 'a b@x' }, { idempotencyKey: KEY }),
    { kind: 'NOT_SUBMITTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' });
  assert.deepEqual(await transport().sendInvitation(payload, { idempotencyKey: 'not-a-uuid' }),
    { kind: 'NOT_SUBMITTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' });
  assert.equal(calls.length, 0);
});

test('Invitation : classification des réponses HTTP inchangée', async () => {
  const cases: [number, string, unknown][] = [
    [201, '{"messageId":"<id@x>"}', { kind: 'SUBMITTED' }],
    [201, '{}', { kind: 'AMBIGUOUS', code: 'AMBIGUOUS_RESPONSE' }],
    [400, '{"code":"duplicate_parameter"}', { kind: 'AMBIGUOUS', code: 'DUPLICATE_SUBMISSION' }],
    [400, '{"code":"not_enough_credits"}', { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_ACCOUNT_BLOCKED' }],
    [400, '{"code":"unauthorized"}', { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_AUTH_REJECTED' }],
    [400, '{"code":"invalid_parameter"}', { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_REJECTED' }],
    [401, '', { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_AUTH_REJECTED' }],
    [403, '', { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_AUTH_REJECTED' }],
    [402, '', { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_ACCOUNT_BLOCKED' }],
    [404, '', { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_REJECTED' }],
    [429, '', { kind: 'NOT_SUBMITTED', retryable: true, code: 'PROVIDER_RATE_LIMITED' }],
    [500, '', { kind: 'AMBIGUOUS', code: 'PROVIDER_UNAVAILABLE' }],
    [503, '', { kind: 'AMBIGUOUS', code: 'PROVIDER_UNAVAILABLE' }],
    [202, '', { kind: 'AMBIGUOUS', code: 'AMBIGUOUS_RESPONSE' }],
  ];
  for (const [status, body, expected] of cases) {
    const outcome = classifyBrevoResponse(status, body, new Date(0));
    if ((expected as { kind: string }).kind === 'SUBMITTED') assert.equal(outcome.kind, 'SUBMITTED', String(status));
    else assert.deepEqual(outcome, expected, `${status} ${body}`);
    respond = async () => new Response(body, { status: status === 201 || status === 202 ? status : status });
    const sent = await transport().sendInvitation(payload, { idempotencyKey: KEY });
    assert.equal(sent.kind, outcome.kind, `transport ${status}`);
  }
});

test('Invitation : erreurs réseau inchangées (pré-connexion retryable, timeout et coupure ambigus)', async () => {
  const pre = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  const timeout = Object.assign(new Error('timeout'), { name: 'TimeoutError' });
  assert.deepEqual(classifyBrevoNetworkError(pre), { kind: 'NOT_SUBMITTED', retryable: true, code: 'NETWORK_BEFORE_SEND' });
  assert.deepEqual(classifyBrevoNetworkError(reset), { kind: 'AMBIGUOUS', code: 'AMBIGUOUS_RESPONSE' });
  assert.deepEqual(classifyBrevoNetworkError(timeout), { kind: 'AMBIGUOUS', code: 'TIMEOUT' });
  for (const error of [pre, reset, timeout]) {
    calls = [];
    respond = async () => { throw error; };
    const outcome = await transport().sendInvitation(payload, { idempotencyKey: KEY });
    assert.deepEqual(outcome, classifyBrevoNetworkError(error));
    assert.equal(calls.length, 1, 'never retried');
  }
});
