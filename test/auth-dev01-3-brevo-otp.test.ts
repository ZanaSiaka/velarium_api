// DEV-01.3 — unit tests of the shared Brevo client, the OTP e-mail template and the OTP mailer.
// fetch is stubbed (no network, no Brevo). Local placeholder configuration only.
// Run: node --import tsx --test test/auth-dev01-3-brevo-otp.test.ts
import 'reflect-metadata';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BrevoSettings, BREVO_SEND_ENDPOINT } from '../src/common/mail/brevo-settings';
import { BrevoTransactionalClient, BrevoSendOutcome, BrevoTransactionalMessage, brevoOutcomeCategory, classifyBrevoFetchError, classifyBrevoHttpResponse } from '../src/common/mail/brevo-transactional.client';
import { LOGIN_OTP_EMAIL, remainingValidityMinutes, renderLoginOtpEmail } from '../src/modules/auth/login-security/login-otp-email.template';
import { LoginOtpMailer, LoginOtpEmailTransport, loginOtpDeliveryKey } from '../src/modules/auth/login-security/login-otp-mailer';
import { maskEmail } from '../src/modules/auth/login-security/login-otp-delivery.service';

const FAKE_KEY = 'xkeysib-local-test-key-0123456789abcdef';
const ENV: Record<string, string> = { BREVO_API_KEY: FAKE_KEY, BREVO_SENDER_EMAIL: 'securite@cabinet.test', BREVO_SENDER_NAME: 'Nom Configuré',
  BREVO_HTTP_TIMEOUT_MS: '30000', INVITATION_EMAIL_TIMEZONE: 'Africa/Abidjan' };
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;
let calls: { url: string; init: RequestInit }[] = [];
let timeouts: number[] = [];
let respond: () => Promise<Response>;
const accepted = () => new Response('{"messageId":"<otp-1@smtp-relay.mailin.fr>"}', { status: 201 });
const consoleNames = ['log', 'info', 'warn', 'error', 'debug'] as const;
let consoleCalls: unknown[][] = [];
const realConsole = Object.fromEntries(consoleNames.map(n => [n, console[n]]));

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
  calls = []; timeouts = []; consoleCalls = [];
  respond = async () => accepted();
  globalThis.fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return respond(); }) as typeof fetch;
  (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = (ms: number) => { timeouts.push(ms); return realTimeout.call(AbortSignal, ms); };
  for (const n of consoleNames) (console as unknown as Record<string, unknown>)[n] = (...args: unknown[]) => { consoleCalls.push(args); };
});
afterEach(() => {
  for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  globalThis.fetch = realFetch;
  (AbortSignal as unknown as { timeout: typeof realTimeout }).timeout = realTimeout;
  for (const n of consoleNames) (console as unknown as Record<string, unknown>)[n] = realConsole[n];
});

const NOW = new Date('2026-11-30T10:00:00.000Z');
const clock = { now: () => NOW };
const client = () => new BrevoTransactionalClient(new BrevoSettings());
const KEY = loginOtpDeliveryKey('challenge-1', 1);
const message = (over: Partial<BrevoTransactionalMessage> = {}): BrevoTransactionalMessage => ({
  recipientEmail: 'awa@cabinet.test', subject: 'Sujet', htmlContent: '<p>x</p>', textContent: 'x', tags: ['velarium-login-otp'],
  idempotencyKey: KEY, senderName: 'Cabinet Bah-Leroux', ...over,
});
const mailer = () => new LoginOtpMailer(client(), new BrevoSettings(), clock);
const mail = { challengeId: 'challenge-1', codeVersion: 1, recipientEmail: 'awa@cabinet.test', recipientName: 'Me Prénom Exemple',
  code: '004207', codeExpiresAt: new Date(NOW.getTime() + 5 * 60_000) };

// ---------------------------------------------------------------- shared client

test('Client : requête transactionnelle (endpoint fixe, POST, en-têtes, corps, aucune redirection)', async () => {
  const outcome = await client().send(message({ correlation: 'velarium-login-otp:c1' }));
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, BREVO_SEND_ENDPOINT);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.deepEqual(init.headers, { 'api-key': FAKE_KEY, 'content-type': 'application/json', accept: 'application/json' });
  assert.deepEqual(JSON.parse(String(init.body)), {
    sender: { name: 'Cabinet Bah-Leroux', email: 'securite@cabinet.test' }, to: [{ email: 'awa@cabinet.test' }],
    subject: 'Sujet', htmlContent: '<p>x</p>', textContent: 'x', tags: ['velarium-login-otp'],
    headers: { idempotencyKey: KEY, 'X-Mailin-custom': 'velarium-login-otp:c1' },
  });
  assert.deepEqual(outcome, { kind: 'ACCEPTED', messageId: '<otp-1@smtp-relay.mailin.fr>', acceptedAt: (outcome as { acceptedAt: Date }).acceptedAt });
  assert.ok(!String(init.body).includes(FAKE_KEY), 'API key only in the header');
});

test('Client : sans nom d’expéditeur explicite, BREVO_SENDER_NAME est utilisé (comportement des invitations)', async () => {
  await client().send(message({ senderName: undefined }));
  assert.equal(JSON.parse(String(calls[0].init.body)).sender.name, 'Nom Configuré');
});

test('Client : timeout = min(BREVO_HTTP_TIMEOUT_MS, plafond) ; plafond OTP 10 s', async () => {
  await client().send(message(), { timeoutCapMs: 10_000 });
  process.env.BREVO_HTTP_TIMEOUT_MS = '5000';
  await client().send(message(), { timeoutCapMs: 10_000 });
  await client().send(message());
  assert.deepEqual(timeouts, [10_000, 5000, 5000]);
  assert.ok(calls.every(c => c.init.signal instanceof AbortSignal));
});

test('Client : configuration ou message invalide → REJECTED CONFIGURATION_UNAVAILABLE, aucun appel réseau', async () => {
  const invalid: [Partial<BrevoTransactionalMessage>, string?][] = [
    [{ recipientEmail: 'pas une adresse' }], [{ idempotencyKey: 'x' }], [{ subject: 'a\r\nBcc: x@y.z' }], [{ tags: [] }],
    [{ tags: ['Bad Tag'] }], [{ senderName: 'x'.repeat(71) }], [{ correlation: 'a\nb' }], [{ htmlContent: '' }],
  ];
  for (const [over] of invalid) assert.deepEqual(await client().send(message(over)), { kind: 'REJECTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' });
  for (const name of ['BREVO_API_KEY', 'BREVO_SENDER_EMAIL']) {
    const value = process.env[name]; delete process.env[name];
    assert.deepEqual(await client().send(message()), { kind: 'REJECTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' });
    process.env[name] = value;
  }
  assert.deepEqual(await client().send(message(), { timeoutCapMs: 10 }), { kind: 'REJECTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' });
  assert.equal(calls.length, 0);
});

test('Client : classification 201/400/401/403/429/5xx/inattendu et catégories', async () => {
  const table: [number, string, string, string][] = [
    [201, '{"messageId":"<id@x>"}', 'ACCEPTED', 'ACCEPTED'],
    [201, '{"messageId":"has space"}', 'UNCERTAIN', 'UNCERTAIN'],
    [201, 'not json', 'UNCERTAIN', 'UNCERTAIN'],
    [400, '{"code":"invalid_parameter","message":"secret detail"}', 'REJECTED', 'PERMANENT_FAILURE'],
    [400, '{"code":"duplicate_parameter"}', 'UNCERTAIN', 'UNCERTAIN'],
    [401, '{"message":"Key not found"}', 'REJECTED', 'CONFIGURATION_ERROR'],
    [403, '', 'REJECTED', 'CONFIGURATION_ERROR'],
    [402, '', 'REJECTED', 'CONFIGURATION_ERROR'],
    [429, '', 'REJECTED', 'RATE_LIMITED'],
    [500, '', 'UNCERTAIN', 'PROVIDER_TEMPORARY_ERROR'],
    [502, '<html>gateway</html>', 'UNCERTAIN', 'PROVIDER_TEMPORARY_ERROR'],
    [503, '', 'UNCERTAIN', 'PROVIDER_TEMPORARY_ERROR'],
    [202, '', 'UNCERTAIN', 'UNCERTAIN'],
    [302, '', 'UNCERTAIN', 'UNCERTAIN'],
  ];
  for (const [status, body, kind, category] of table) {
    calls = [];
    respond = async () => new Response(body || null, { status });
    const outcome = await client().send(message());
    assert.equal(outcome.kind, kind, `${status} ${body}`);
    assert.equal(brevoOutcomeCategory(outcome), category, `${status} category`);
    assert.equal(calls.length, 1, `${status}: one attempt, no automatic retry`);
    assert.ok(!JSON.stringify(outcome).includes('secret detail') && !JSON.stringify(outcome).includes('Key not found'), 'provider body never returned');
    assert.deepEqual(outcome.kind === 'ACCEPTED' ? 'ACCEPTED' : outcome, outcome.kind === 'ACCEPTED' ? 'ACCEPTED' : classifyBrevoHttpResponse(status, body));
  }
});

test('Client : interruption réseau et timeout → incertain (sauf échec certain avant connexion), jamais de retry', async () => {
  const cases: [unknown, string, string][] = [
    [Object.assign(new Error('t'), { name: 'TimeoutError' }), 'UNCERTAIN', 'TIMEOUT'],
    [Object.assign(new Error('a'), { name: 'AbortError' }), 'UNCERTAIN', 'TIMEOUT'],
    [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }), 'UNCERTAIN', 'AMBIGUOUS_RESPONSE'],
    [Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } }), 'UNCERTAIN', 'AMBIGUOUS_RESPONSE'],
    [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), 'REJECTED', 'NETWORK_BEFORE_SEND'],
    [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }), 'REJECTED', 'NETWORK_BEFORE_SEND'],
  ];
  for (const [error, kind, code] of cases) {
    calls = [];
    respond = async () => { throw error; };
    const outcome = await client().send(message());
    assert.equal(outcome.kind, kind);
    assert.equal((outcome as { code: string }).code, code);
    assert.deepEqual(outcome, classifyBrevoFetchError(error));
    assert.equal(calls.length, 1);
  }
  // Status received but body lost while reading: a 201 stays uncertain.
  respond = async () => ({ status: 201, text: async () => { throw new Error('reset'); } }) as unknown as Response;
  assert.deepEqual(await client().send(message()), { kind: 'UNCERTAIN', code: 'AMBIGUOUS_RESPONSE' });
});

test('Client : un vrai délai dépassé produit UNCERTAIN/TIMEOUT', async () => {
  process.env.BREVO_HTTP_TIMEOUT_MS = '1000';
  globalThis.fetch = ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  })) as typeof fetch;
  assert.deepEqual(await client().send(message(), { timeoutCapMs: 10_000 }), { kind: 'UNCERTAIN', code: 'TIMEOUT' });
});

// ---------------------------------------------------------------- template

test('Template : objet, titre, salutation, contenu D-14, version texte et HTML', () => {
  const email = renderLoginOtpEmail({ recipientName: 'Me Prénom Exemple', code: '004207', codeExpiresAt: mail.codeExpiresAt, now: NOW, timeZone: 'Africa/Abidjan' });
  assert.equal(email.subject, 'Votre code de vérification de connexion');
  assert.equal(LOGIN_OTP_EMAIL.senderName, 'Cabinet Bah-Leroux');
  for (const content of [email.textContent, email.htmlContent.replace(/&#39;/g, '\'')]) {
    for (const expected of ['Vérification de sécurité', 'Bonjour Me Prénom Exemple,',
      'Une demande de connexion à votre espace professionnel a été effectuée.',
      'Veuillez utiliser le code ci-dessous pour confirmer votre connexion.', '004207',
      'Ce code est valable pendant 5 minutes', 'dans la limite de la durée restante du challenge',
      'Pour votre sécurité, ne communiquez ce code à personne, y compris aux administrateurs de l’application.',
      'Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail et contactez le responsable habilité du cabinet.',
      'Cordialement,', 'Cabinet Bah-Leroux', 'Message automatique de sécurité. Merci de ne pas répondre à cet e-mail.']) {
      assert.ok(content.includes(expected), `missing: ${expected}`);
    }
  }
  assert.ok(!email.subject.includes('004207'), 'no code in the subject (lock-screen previews)');
  assert.equal(email.validityMinutes, 5);
});

test('Template : zéros initiaux conservés, code isolé et copiable', () => {
  for (const code of ['000000', '000042', '099999']) {
    const email = renderLoginOtpEmail({ recipientName: '', code, codeExpiresAt: mail.codeExpiresAt, now: NOW, timeZone: 'UTC' });
    assert.ok(email.textContent.includes(`    ${code}\n`));
    assert.match(email.htmlContent, new RegExp(`user-select:all;">${code}</p>`));
    assert.ok(email.textContent.includes('Bonjour,'), 'neutral greeting without name');
  }
  assert.throws(() => renderLoginOtpEmail({ recipientName: '', code: '42', codeExpiresAt: mail.codeExpiresAt, now: NOW, timeZone: 'UTC' }), TypeError);
});

test('Template : échappement HTML et suppression des sauts de ligne du nom', () => {
  const email = renderLoginOtpEmail({ recipientName: '<script>alert("x")</script> & \'Me\'\r\nBcc: x', code: '123456', codeExpiresAt: mail.codeExpiresAt, now: NOW, timeZone: 'UTC' });
  assert.ok(!email.htmlContent.includes('<script>'));
  assert.ok(email.htmlContent.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;Me&#39; Bcc: x'));
  assert.ok(!/Bonjour[^\n]*\r?\n[^\n]*Bcc/.test(email.textContent), 'name kept on one line');
});

test('Template : durée réelle lors des derniers renvois (plafonnée par le challenge)', () => {
  const twoMinutes = renderLoginOtpEmail({ recipientName: 'X', code: '123456', codeExpiresAt: new Date(NOW.getTime() + 90_000), now: NOW, timeZone: 'Africa/Abidjan' });
  assert.equal(twoMinutes.validityMinutes, 2);
  assert.ok(twoMinutes.textContent.includes('Ce code est valable pendant 2 minutes'));
  assert.ok(twoMinutes.textContent.includes('durée restante de votre demande de connexion'));
  assert.equal(remainingValidityMinutes(new Date(NOW.getTime() + 30_000), NOW), 1);
  assert.ok(renderLoginOtpEmail({ recipientName: 'X', code: '123456', codeExpiresAt: new Date(NOW.getTime() + 30_000), now: NOW, timeZone: 'UTC' }).textContent.includes('pendant 1 minute ('));
  assert.equal(remainingValidityMinutes(new Date(NOW.getTime() + 60 * 60_000), NOW), 5, 'never more than the policy');
});

test('Template : identité graphique, compatibilité, aucun lien, image, tracking ni donnée métier', () => {
  const { htmlContent } = renderLoginOtpEmail({ recipientName: 'X', code: '123456', codeExpiresAt: mail.codeExpiresAt, now: NOW, timeZone: 'UTC' });
  for (const color of ['#051B6D', '#ED9724', '#F4F6FB', '#FFFFFF', '#0F172A', '#475569']) assert.ok(htmlContent.includes(color), color);
  assert.match(htmlContent, /role="presentation" width="560"/);
  assert.match(htmlContent, /max-width:560px/);
  assert.match(htmlContent, /<meta name="viewport"/);
  assert.ok(!/<a[\s>]|href=|<img|src=|https?:|url\(|<script|<form|<link|@import/i.test(htmlContent), 'no link, image, remote resource or script');
  assert.ok(!/dossier|client|factur|finance|caisse/i.test(htmlContent), 'no business data');
});

// ---------------------------------------------------------------- mailer

test('Mailer : destinataire, expéditeur, tag, clé d’idempotence déterministe, plafond 10 s', async () => {
  const outcome = await mailer().send(mail);
  assert.equal(outcome.kind, 'ACCEPTED');
  const body = JSON.parse(String(calls[0].init.body));
  assert.deepEqual(body.to, [{ email: 'awa@cabinet.test' }]);
  assert.deepEqual(body.sender, { name: 'Cabinet Bah-Leroux', email: 'securite@cabinet.test' });
  assert.deepEqual(body.tags, ['velarium-login-otp']);
  assert.equal(body.subject, 'Votre code de vérification de connexion');
  assert.ok(body.textContent.includes('004207') && body.htmlContent.includes('004207'));
  assert.equal(body.headers.idempotencyKey, loginOtpDeliveryKey('challenge-1', 1));
  assert.match(body.headers.idempotencyKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(loginOtpDeliveryKey('challenge-1', 2), loginOtpDeliveryKey('challenge-1', 1), 'one key per code version');
  assert.deepEqual(timeouts, [10_000], 'BREVO_HTTP_TIMEOUT_MS=30000 is capped to 10 s for OTP');
});

test('Mailer : une exception du transport est incertaine (jamais un échec certain), un seul appel', async () => {
  let sends = 0;
  const throwing: LoginOtpEmailTransport = { assertReady() {}, async send() { sends++; throw new Error('boom'); } };
  const outcome = await new LoginOtpMailer(throwing, new BrevoSettings(), clock).send(mail);
  assert.deepEqual(outcome, { kind: 'UNCERTAIN', code: 'AMBIGUOUS_RESPONSE' });
  assert.equal(sends, 1);
});

test('Mailer : configuration absente → assertReady échoue sans valeur ni appel', () => {
  delete process.env.BREVO_API_KEY;
  assert.throws(() => mailer().assertReady(), (e: unknown) => e instanceof Error && e.message === 'Brevo configuration unavailable.');
  assert.equal(calls.length, 0);
});

test('Masquage de l’adresse affichée', () => {
  assert.equal(maskEmail('prenom.nom@exemple.ci'), 'p•••••••••@e••••••.ci');
  assert.equal(maskEmail('a@b.ci'), 'a••@b••.ci');
  assert.ok(!maskEmail('prenom.nom@exemple.ci').includes('prenom'));
});

test('Aucun journal applicatif : ni console ni Logger dans le client, le mailer, le template et l’orchestration', async () => {
  respond = async () => new Response('{"code":"invalid_parameter"}', { status: 400 });
  await mailer().send(mail);
  respond = async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); };
  await mailer().send(mail);
  assert.equal(consoleCalls.length, 0);
  const files = ['src/common/mail/brevo-transactional.client.ts', 'src/common/mail/email-text.ts', 'src/modules/auth/login-security/login-otp-mailer.ts',
    'src/modules/auth/login-security/login-otp-email.template.ts', 'src/modules/auth/login-security/login-otp-delivery.service.ts',
    'src/modules/auth/login-security/login-challenge.service.ts', 'src/modules/auth/invitations/brevo-invitation.transport.ts'];
  for (const file of files) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.ok(!/console\.|Logger|process\.std(out|err)/.test(source), file);
  }
});

test('Le type de résultat accepté ne prétend jamais à une livraison', () => {
  const outcome: BrevoSendOutcome = classifyBrevoHttpResponse(201, '{"messageId":"<a@b>"}');
  assert.equal(outcome.kind, 'ACCEPTED');
  assert.ok(!('delivered' in outcome));
});
