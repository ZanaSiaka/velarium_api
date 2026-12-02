// DEV-02 — notifications: e-mail template, deterministic keys, retry policy (no database).
// Run: node --import tsx --test test/finance-dev02-notifications.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderNotificationEmail } from '../src/modules/notifications/notification-email.templates';
import { NOTIFICATION_EMAIL_POLICY, dedupeKeyOf, nextAttemptDelayMinutes, notificationDeliveryKey } from '../src/modules/notifications/notification.contracts';
import { applicationOrigin } from '../src/modules/notifications/notification-email.service';
import { NotificationsController } from '../src/modules/notifications/notifications.controller';

const context = { firmName: 'Cabinet Bah-Leroux', recipientName: 'Me Awa Koné', linkUrl: 'https://cabinet.test/tasks?tache=t1', timeZone: 'Africa/Abidjan' };
const variables = { assigneurNom: 'Me Bah', priorite: 'HAUTE', dateEcheance: '2026-12-15T00:00:00.000Z', reassignation: false };

test('E-mail d’assignation : identité Bah-Leroux, priorité, échéance, lien ; aucun titre, dossier ni client', () => {
  const mail = renderNotificationEmail('TACHE_ASSIGNEE', variables, context);
  assert.equal(mail.subject, 'Nouvelle tâche assignée');
  assert.equal(mail.tag, 'velarium-notification-tache');
  for (const part of [mail.htmlContent, mail.textContent]) {
    assert.match(part, /Cabinet Bah-Leroux/);
    assert.match(part, /Bonjour Me Awa Koné,/);
    assert.match(part, /Me Bah vous a assigné une nouvelle tâche/);
    assert.match(part, /Haute/);
    assert.match(part, /15 décembre 2026/);
    assert.match(part, /https:\/\/cabinet\.test\/tasks\?tache=t1/);
    assert.match(part, /ne pas répondre/);
  }
  assert.match(mail.htmlContent, /#051B6D/);
  assert.match(mail.htmlContent, /#ED9724/);
  assert.match(mail.htmlContent, /Consulter la tâche/);
  // Confidentiality by construction: the template has no access to a title, a dossier or a client.
  assert.match(mail.textContent, /le détail de la tâche n’est pas repris dans cet e-mail/);
  assert.ok(!/<img|<script|src=|pixel|tracking/i.test(mail.htmlContent), 'no remote resource');
});

test('Réassignation : sujet et formulation dédiés ; valeurs sans échéance ni priorité connues omises', () => {
  const mail = renderNotificationEmail('TACHE_ASSIGNEE', { assigneurNom: 'Me Bah', priorite: 'INCONNUE', dateEcheance: null, reassignation: true }, context);
  assert.equal(mail.subject, 'Tâche réassignée');
  assert.match(mail.textContent, /vous a réassigné une tâche/);
  assert.ok(!/Priorité|Échéance/.test(mail.textContent));
});

test('Valeurs dynamiques : HTML échappé, retours à la ligne et contrôles retirés, sans lien si l’origine est inconnue', () => {
  const mail = renderNotificationEmail('TACHE_ASSIGNEE', { ...variables, assigneurNom: 'Me <script>alert(1)</script>\r\nBcc: x@y.z' }, { ...context, recipientName: 'A"><b>', linkUrl: null });
  assert.ok(!mail.htmlContent.includes('<script>') && !mail.htmlContent.includes('<b>'));
  assert.match(mail.htmlContent, /&lt;script&gt;/);
  assert.ok(!/[\r]/.test(mail.subject) && !mail.subject.includes('\n'));
  assert.ok(!/Consulter la tâche/.test(mail.htmlContent) && !mail.htmlContent.includes('<a href'), 'no button without an application origin');
  assert.ok(!mail.textContent.split('\n').some(line => line.startsWith('Bcc:')), 'a line break cannot forge a header-like line');
});

test('Origine de l’application : origine http(s) seule, jamais de chemin ni d’identifiants', () => {
  assert.equal(applicationOrigin('https://cabinet.test/auth/activate?x=1'), 'https://cabinet.test');
  assert.equal(applicationOrigin('http://localhost:3000'), 'http://localhost:3000');
  for (const bad of [undefined, '', 'not a url', 'javascript:alert(1)', 'ftp://x.test', 'https://user:pw@cabinet.test']) assert.equal(applicationOrigin(bad as string), null, String(bad));
});

test('Clés : déduplication stable par événement, clé Brevo UUID v4 déterministe par notification', () => {
  assert.equal(dedupeKeyOf('TACHE_ASSIGNEE', 'tache-1', 2), 'TACHE_ASSIGNEE:tache-1:2');
  assert.notEqual(dedupeKeyOf('TACHE_ASSIGNEE', 'tache-1', 2), dedupeKeyOf('TACHE_ASSIGNEE', 'tache-1', 3));
  const key = notificationDeliveryKey('ntf-1');
  assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(key, notificationDeliveryKey('ntf-1'), 'same notification → same key on every retry');
  assert.notEqual(key, notificationDeliveryKey('ntf-2'));
});

test('Reprise : délais croissants bornés, bail plus long que le délai HTTP, nombre d’essais limité', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 99].map(nextAttemptDelayMinutes), [1, 2, 5, 15, 60, 240, 240, 240]);
  assert.equal(NOTIFICATION_EMAIL_POLICY.maxAttempts, 6);
  assert.ok(NOTIFICATION_EMAIL_POLICY.leaseSeconds * 1000 > NOTIFICATION_EMAIL_POLICY.timeoutCapMs * 3, 'lease ≫ HTTP timeout');
  assert.ok(Object.isFrozen(NOTIFICATION_EMAIL_POLICY));
});

test('Contrôleur : l’identité vient du jeton, jamais de la requête ; routes statiques avant :id', async () => {
  const calls: unknown[][] = [];
  const service = {
    list: async (...args: unknown[]) => { calls.push(['list', ...args]); return { items: [], nonLues: 0 }; },
    countUnread: async (...args: unknown[]) => { calls.push(['count', ...args]); return 3; },
    markAllRead: async (...args: unknown[]) => { calls.push(['all', ...args]); return { marquees: 0, nonLues: 0 }; },
    markRead: async (...args: unknown[]) => { calls.push(['one', ...args]); return { id: 'x' }; },
  };
  const controller = new NotificationsController(service as never);
  const me = { id: 'user-1' } as never;
  await controller.list(me, '15', 'true');
  await controller.list(me, '1e9', undefined);
  assert.deepEqual(await controller.unreadCount(me), { nonLues: 3 });
  await controller.markAllRead(me);
  await controller.markRead(me, 'notif-9');
  assert.deepEqual(calls, [
    ['list', 'user-1', { limit: 15, nonLuesSeulement: true }], ['list', 'user-1', { limit: undefined, nonLuesSeulement: false }],
    ['count', 'user-1'], ['all', 'user-1'], ['one', 'user-1', 'notif-9'],
  ]);
  const routes = Object.getOwnPropertyNames(NotificationsController.prototype).filter(name => name !== 'constructor');
  assert.ok(routes.indexOf('unreadCount') < routes.indexOf('markRead') && routes.indexOf('markAllRead') < routes.indexOf('markRead'));
});
