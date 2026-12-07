// DEV-02 — task-assignment notifications on a REAL PostgreSQL (disposable local cluster).
// Real migration (20261202000000: table, constraints, integrity trigger), real TasksService transactions,
// real outbox claiming (FOR UPDATE SKIP LOCKED + lease), simulated Brevo transport. NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-dev02-notifications.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}
process.env.NOTIFICATIONS_EMAIL_SWEEPER = 'off';
process.env.WEB_URL = 'https://cabinet.test';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { TasksService } from '../src/modules/tasks/tasks.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { NotificationEmailService, NotificationEmailTransport } from '../src/modules/notifications/notification-email.service';
import { NotificationEmailSweeper } from '../src/modules/notifications/notification-email.sweeper';
import { NOTIFICATION_EMAIL_POLICY, notificationDeliveryKey } from '../src/modules/notifications/notification.contracts';
import { CABINET_INFO } from '../src/config/cabinet.config';
import { BrevoSettings } from '../src/common/mail/brevo-settings';
import { BrevoSendOutcome, BrevoTransactionalMessage } from '../src/common/mail/brevo-transactional.client';
import { authzFor } from './helpers/authz';

const prisma = new PrismaService();

/** Simulated Brevo: records every message; outcomes are scripted (default: accepted). */
class FakeTransport implements NotificationEmailTransport {
  readonly sent: BrevoTransactionalMessage[] = [];
  readonly script: (BrevoSendOutcome | 'THROW')[] = [];
  delayMs = 0;
  async send(message: BrevoTransactionalMessage): Promise<BrevoSendOutcome> {
    this.sent.push(message);
    if (this.delayMs) await new Promise(resolve => setTimeout(resolve, this.delayMs));
    const next = this.script.shift();
    if (next === 'THROW') throw new Error('network');
    return next ?? { kind: 'ACCEPTED', messageId: `<msg-${this.sent.length}@brevo.test>`, acceptedAt: new Date() };
  }
}
class FakeSettings extends BrevoSettings {
  override read() { return { apiKey: 'k'.repeat(24), senderEmail: 'no-reply@cabinet.test', senderName: 'Cabinet', timeoutMs: 10000, timezone: 'Africa/Abidjan' }; }
}

const transport = new FakeTransport();
const email = new NotificationEmailService(prisma, new FakeSettings(), transport);
let now = new Date();
email.clock = () => now;
const notifications = new NotificationsService(prisma, email);
const tasks = new TasksService(prisma, authzFor(prisma), notifications);

const u = { avocat: '', avocat2: '', juriste: '', comptable: '', inactive: '' };
let dossierId = '';
const user = (role: string, name: string, extra: object = {}) => prisma.user.create({ data: { name, email: `${name.replace(/\W/g, '')}-${randomUUID().slice(0, 8)}@cabinet.test`, passwordHash: 'x', role: role as never, ...extra } });
const dto = (assigneAId: string, extra: object = {}) => ({ titre: 'Rédiger les conclusions', priorite: 'HAUTE', dateEcheance: '2026-12-15T00:00:00.000Z', assigneAId, ...extra }) as never;
const create = (assigneAId: string, actor = u.avocat, role = 'AVOCAT', extra: object = {}) => tasks.create(dto(assigneAId, extra), actor, role) as Promise<any>;
const reassign = (id: string, assigneAId: string, actor = u.avocat, role = 'AVOCAT') => tasks.update(id, { assigneAId } as never, actor, role) as Promise<any>;
const notifsOf = (entiteId: string) => prisma.notification.findMany({ where: { entiteId }, orderBy: { createdAt: 'asc' } });
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [avocat, avocat2, juriste, comptable, inactive] = await Promise.all([
    user('AVOCAT', 'Me Bah'), user('AVOCAT', 'Me Leroux'), user('JURISTE', 'Awa Kone'), user('COMPTABLE', 'Moussa Diallo'), user('JURISTE', 'Ancien Collaborateur', { active: false })]);
  Object.assign(u, { avocat: avocat.id, avocat2: avocat2.id, juriste: juriste.id, comptable: comptable.id, inactive: inactive.id });
  const client = await prisma.client.create({ data: { nom: 'Client CONFIDENTIEL SA' } });
  dossierId = (await prisma.dossier.create({ data: { reference: 'DOSSIER-SECRET-042', clientId: client.id, avocatResponsableId: avocat.id, natureAffaire: 'Divorce contentieux', typeDossier: 'CIVIL' } })).id;
  // PERM-03.2 — a dossier task can only go to someone who already has access to the dossier.
  await prisma.dossierCollaborateur.create({ data: { dossierId, userId: juriste.id } });
});
after(async () => { await prisma.$disconnect(); });

test('PG — création assignée à un autre : notification persistante dans la transaction, contenu, destinataire, déduplication', async () => {
  const task = await create(u.juriste, u.avocat, 'AVOCAT', { dossierId });
  const [notif] = await notifsOf(task.id);
  assert.deepEqual([notif.destinataireId, notif.auteurId, notif.type, notif.titre, notif.luLe], [u.juriste, u.avocat, 'TACHE_ASSIGNEE', 'Nouvelle tâche assignée', null]);
  assert.equal(notif.message, 'Me Bah vous a assigné la tâche « Rédiger les conclusions ».');
  assert.deepEqual([notif.lien, notif.entiteType, notif.entiteId, notif.dedupeKey], [`/tasks?tache=${task.id}`, 'Tache', task.id, `TACHE_ASSIGNEE:${task.id}:1`]);
  assert.equal((await prisma.tache.findUniqueOrThrow({ where: { id: task.id } })).assignationVersion, 1);
  assert.deepEqual(notif.emailVariables, { assigneurNom: 'Me Bah', priorite: 'HAUTE', dateEcheance: '2026-12-15T00:00:00.000Z', reassignation: false });
  assert.equal(JSON.stringify(notif.emailVariables).includes('conclusions') || JSON.stringify(notif.emailVariables).includes('SECRET'), false, 'no title or dossier in the e-mail variables');
  // Same event twice: no second notification.
  const again = await prisma.$transaction(tx => notifications.createInTransaction(tx, { destinataireId: u.juriste, auteurId: u.avocat, type: 'TACHE_ASSIGNEE', titre: 'x', message: 'x', lien: null, entiteType: null, entiteId: null, dedupeKey: notif.dedupeKey }));
  assert.deepEqual(again, { id: null, created: false });
  assert.equal((await notifsOf(task.id)).length, 1);
  // The task response keeps its previous shape.
  assert.deepEqual([task.assigneA.id, task.createur.id, task.dossier.reference], [u.juriste, u.avocat, 'DOSSIER-SECRET-042']);
  await settle();
});

test('PG — auto-assignation : aucune notification (création et réassignation)', async () => {
  const own = await create(u.avocat);
  const selfByJuriste = await create(u.juriste, u.juriste, 'JURISTE');
  assert.equal((await notifsOf(own.id)).length + (await notifsOf(selfByJuriste.id)).length, 0);
  const other = await create(u.juriste);
  await reassign(other.id, u.avocat, u.avocat);
  assert.deepEqual((await notifsOf(other.id)).map(n => n.destinataireId), [u.juriste], 'only the creation notification: the actor assigning himself is never notified');
  await settle();
});

test('PG — réassignation : seul le NOUVEL assigné est notifié ; même assigné = rien ; retour A→B→A = nouvel événement', async () => {
  const task = await create(u.juriste);
  await reassign(task.id, u.comptable);
  let list = await notifsOf(task.id);
  assert.deepEqual(list.map(n => [n.destinataireId, n.dedupeKey.split(':')[2], n.titre]), [[u.juriste, '1', 'Nouvelle tâche assignée'], [u.comptable, '2', 'Tâche réassignée']]);
  assert.match(list[1].message, /vous a réassigné la tâche/);
  assert.equal((list[1].emailVariables as { reassignation: boolean }).reassignation, true);
  await reassign(task.id, u.comptable);
  await tasks.update(task.id, { titre: 'Nouveau titre', priorite: 'BASSE' } as never, u.avocat, 'AVOCAT');
  assert.equal((await notifsOf(task.id)).length, 2, 'same assignee / other fields: no notification');
  await reassign(task.id, u.juriste);
  list = await notifsOf(task.id);
  assert.deepEqual(list.map(n => [n.destinataireId, n.dedupeKey.split(':')[2]]), [[u.juriste, '1'], [u.comptable, '2'], [u.juriste, '3']]);
  assert.equal(new Set(list.map(n => n.dedupeKey)).size, 3);
  await settle();
});

test('PG — tâche antérieure à DEV-02 (version 0) : la première réassignation notifie, sans notification rétroactive', async () => {
  const [legacy] = await prisma.$queryRaw<{ id: string }[]>`INSERT INTO "Tache" ("id","titre","priorite","createurId","assigneAId","updatedAt") VALUES (${`legacy-${randomUUID()}`},'Ancienne tâche','NORMALE',${u.avocat},${u.juriste},now()) RETURNING "id"`;
  assert.equal((await prisma.tache.findUniqueOrThrow({ where: { id: legacy.id } })).assignationVersion, 0);
  assert.equal((await notifsOf(legacy.id)).length, 0);
  await reassign(legacy.id, u.comptable);
  assert.deepEqual((await notifsOf(legacy.id)).map(n => [n.destinataireId, n.dedupeKey.split(':')[2]]), [[u.comptable, '1']]);
});

test('PG — aucune notification si l’opération échoue (permission, validation, panne dans la transaction)', async () => {
  const before = await prisma.notification.count();
  await assert.rejects(tasks.create(dto(u.comptable), u.juriste, 'JURISTE'), ForbiddenException);
  await assert.rejects(tasks.create(dto('inconnu'), u.avocat, 'AVOCAT'), NotFoundException);
  await assert.rejects(tasks.create(dto(u.juriste, { dossierId: 'inexistant' }), u.avocat, 'AVOCAT'), NotFoundException);
  const task = await create(u.juriste);
  const afterCreation = await prisma.notification.count();
  await assert.rejects(tasks.update(task.id, { assigneAId: u.comptable } as never, u.juriste, 'JURISTE'), ForbiddenException);
  await assert.rejects(tasks.update(task.id, { assigneAId: 'inconnu' } as never, u.avocat, 'AVOCAT'), NotFoundException);
  assert.equal(await prisma.notification.count(), afterCreation, 'refused operations notify nobody');
  assert.equal(afterCreation, before + 1);
  // A failure INSIDE the transaction (after the task write, while writing the notification) rolls everything back.
  const failing = new TasksService(prisma, authzFor(prisma), { createInTransaction: async () => { throw new Error('panne'); }, scheduleEmail: () => undefined } as never);
  const tasksBefore = await prisma.tache.count();
  await assert.rejects(failing.create(dto(u.comptable), u.avocat, 'AVOCAT'), /panne/);
  assert.equal(await prisma.tache.count(), tasksBefore, 'task creation rolled back with the notification');
  await assert.rejects(failing.update(task.id, { assigneAId: u.comptable, titre: 'modifié' } as never, u.avocat, 'AVOCAT'), /panne/);
  const unchanged = await prisma.tache.findUniqueOrThrow({ where: { id: task.id } });
  assert.deepEqual([unchanged.assigneAId, unchanged.titre, unchanged.assignationVersion], [u.juriste, 'Rédiger les conclusions', 1], 'update rolled back: assignee, title and version unchanged');
  await settle();
});

test('PG — concurrence : 8 réassignations simultanées vers le même assigné = UNE notification ; vers des assignés différents = une par événement', async () => {
  const task = await create(u.juriste);
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => reassign(task.id, u.comptable)));
  assert.ok(results.every(r => r.status === 'fulfilled'));
  const forComptable = (await notifsOf(task.id)).filter(n => n.destinataireId === u.comptable);
  assert.equal(forComptable.length, 1, 'one assignment event, one notification');
  assert.equal((await prisma.tache.findUniqueOrThrow({ where: { id: task.id } })).assignationVersion, 2);
  const second = await create(u.juriste);
  const targets = [u.comptable, u.avocat2, u.juriste, u.comptable, u.avocat2, u.juriste];
  await Promise.allSettled(targets.map(target => reassign(second.id, target)));
  const list = await notifsOf(second.id);
  const finalTask = await prisma.tache.findUniqueOrThrow({ where: { id: second.id } });
  assert.equal(new Set(list.map(n => n.dedupeKey)).size, list.length, 'never a duplicate dedupe key');
  assert.equal(list.length - 1, finalTask.assignationVersion - 1, 'one notification per ACTUAL change of assignee (creation excluded)');
  await settle();
});

test('PG — e-mail après commit : envoi unique, contenu confidentiel, clé Brevo déterministe, état ENVOYE', async () => {
  transport.sent.length = 0; transport.script.length = 0; now = new Date();
  const task = await create(u.juriste, u.avocat, 'AVOCAT', { dossierId });
  await email.idle(); // the post-commit attempt (asynchronous, never awaited by the HTTP request)
  const notif = (await notifsOf(task.id))[0];
  const sent = transport.sent.filter(m => m.correlation === `velarium-notification:${notif.id}`);
  assert.equal(sent.length, 1, 'sent once, right after the commit');
  const [message] = sent;
  const recipient = await prisma.user.findUniqueOrThrow({ where: { id: u.juriste } });
  assert.deepEqual([message.recipientEmail, message.subject, message.idempotencyKey, message.tags, message.senderName], [recipient.email, 'Nouvelle tâche assignée', notificationDeliveryKey(notif.id), ['velarium-notification-tache'], CABINET_INFO.nom]);
  for (const content of [message.htmlContent, message.textContent]) {
    assert.ok(!/DOSSIER-SECRET|CONFIDENTIEL|Divorce|conclusions/i.test(content), 'no dossier, client, nature or task title in the e-mail');
    assert.ok(content.includes(`https://cabinet.test/tasks?tache=${task.id}`));
    assert.match(content, /Me Bah/);
  }
  assert.deepEqual([notif.emailStatut, notif.emailTentatives, notif.emailMessageId !== null, notif.emailEnvoyeLe !== null, notif.emailVerrouJusqu, notif.emailProchaineTentativeLe, notif.emailDernierCode], ['ENVOYE', 1, true, true, null, null, null]);
  assert.equal(await email.deliver([notif.id]), 0, 'an ENVOYE row is never claimed again');
  assert.equal(await email.processDue(), 0);
  assert.equal(transport.sent.filter(m => m.correlation === `velarium-notification:${notif.id}`).length, 1);
});

test('PG — un échec Brevo ne bloque pas l’opération ; reprise avec le MÊME identifiant, délais croissants, puis envoi', async () => {
  transport.sent.length = 0; transport.script.length = 0; now = new Date('2026-12-02T10:00:00.000Z');
  transport.script.push({ kind: 'REJECTED', retryable: true, code: 'PROVIDER_RATE_LIMITED' }, 'THROW', { kind: 'UNCERTAIN', code: 'TIMEOUT' });
  const task = await create(u.comptable);
  await email.idle();
  const first = (await notifsOf(task.id))[0];
  assert.ok(task.id && first, 'the business operation succeeded and the in-app notification exists despite the Brevo failure');
  let row = await prisma.notification.findUniqueOrThrow({ where: { id: first.id } });
  assert.deepEqual([row.emailStatut, row.emailTentatives, row.emailDernierCode, row.emailVerrouJusqu, row.emailProchaineTentativeLe?.toISOString()], ['EN_ATTENTE', 1, 'PROVIDER_RATE_LIMITED', null, '2026-12-02T10:01:00.000Z']);
  assert.equal(await email.processDue(), 0, 'not due yet: no attempt before the backoff');
  now = new Date('2026-12-02T10:01:30.000Z');
  assert.equal(await email.processDue(), 1);
  row = await prisma.notification.findUniqueOrThrow({ where: { id: first.id } });
  assert.deepEqual([row.emailStatut, row.emailTentatives, row.emailDernierCode, row.emailProchaineTentativeLe?.toISOString()], ['EN_ATTENTE', 2, `U${Date.parse('2026-12-02T10:01:15.000Z') / 1000}:AMBIGUOUS_RESPONSE`, '2026-12-02T10:03:30.000Z'], 'a thrown error is an uncertain outcome (window marker kept)');
  now = new Date('2026-12-02T10:04:00.000Z');
  await email.processDue();
  row = await prisma.notification.findUniqueOrThrow({ where: { id: first.id } });
  assert.deepEqual([row.emailTentatives, row.emailDernierCode, row.emailProchaineTentativeLe?.toISOString()], [3, `U${Date.parse('2026-12-02T10:01:15.000Z') / 1000}:TIMEOUT`, '2026-12-02T10:09:00.000Z']);
  now = new Date('2026-12-02T10:10:00.000Z');
  await email.processDue();
  row = await prisma.notification.findUniqueOrThrow({ where: { id: first.id } });
  assert.deepEqual([row.emailStatut, row.emailTentatives, row.emailDernierCode, row.emailEnvoyeLe !== null], ['ENVOYE', 4, null, true]);
  const attempts = transport.sent.filter(m => m.correlation === `velarium-notification:${first.id}`);
  assert.equal(attempts.length, 4);
  assert.equal(new Set(attempts.map(m => m.idempotencyKey)).size, 1, 'every retry reuses the SAME Brevo idempotency key');
});

test('PG — échec définitif (refus du fournisseur, destinataire inactif, essais épuisés) : ECHEC, notification interne intacte', async () => {
  transport.sent.length = 0; transport.script.length = 0; now = new Date('2026-12-03T08:00:00.000Z');
  transport.script.push({ kind: 'REJECTED', retryable: false, code: 'PROVIDER_REJECTED' });
  const refused = await create(u.comptable);
  await email.idle();
  let row = (await notifsOf(refused.id))[0];
  assert.deepEqual([row.emailStatut, row.emailDernierCode, row.emailProchaineTentativeLe, row.emailVerrouJusqu, row.luLe], ['ECHEC', 'PROVIDER_REJECTED', null, null, null]);
  assert.equal(await notifications.countUnread(u.comptable) > 0, true, 'the in-app notification stays available');
  // Inactive recipient: nothing is sent.
  const sentBefore = transport.sent.length;
  // PERM-03.4: a task can no longer be assigned to an inactive user; the account is deactivated AFTER the task exists
  // (notification written without the post-commit hook, then swept) — the recipient is unavailable when the e-mail is due.
  await prisma.user.update({ where: { id: u.inactive }, data: { active: true } });
  await prisma.dossierCollaborateur.upsert({ where: { dossierId_userId: { dossierId, userId: u.inactive } }, update: {}, create: { dossierId, userId: u.inactive } });
  const toInactive = await createQuiet(u.inactive);
  await prisma.user.update({ where: { id: u.inactive }, data: { active: false } });
  await email.processDue();
  row = (await notifsOf(toInactive.id))[0];
  assert.deepEqual([row.emailStatut, row.emailDernierCode], ['ECHEC', 'DESTINATAIRE_INDISPONIBLE']);
  assert.equal(transport.sent.length, sentBefore, 'no e-mail to an inactive account');
  // Attempts exhausted.
  transport.script.push(...Array.from({ length: NOTIFICATION_EMAIL_POLICY.maxAttempts }, () => ({ kind: 'REJECTED', retryable: true, code: 'PROVIDER_UNAVAILABLE' }) as BrevoSendOutcome));
  const exhausted = await create(u.comptable);
  await email.idle();
  const id = (await notifsOf(exhausted.id))[0].id;
  for (let i = 0; i < NOTIFICATION_EMAIL_POLICY.maxAttempts + 2; i++) { now = new Date(now.getTime() + 5 * 3600_000); await email.processDue(); }
  row = await prisma.notification.findUniqueOrThrow({ where: { id } });
  assert.deepEqual([row.emailStatut, row.emailTentatives, row.emailDernierCode], ['ECHEC', NOTIFICATION_EMAIL_POLICY.maxAttempts, 'PROVIDER_UNAVAILABLE']);
  assert.equal(transport.sent.filter(m => m.correlation === `velarium-notification:${id}`).length, NOTIFICATION_EMAIL_POLICY.maxAttempts, 'bounded: never more than the retry limit');
});

test('PG — résultat incertain : doublon Brevo = envoyé ; reprises bornées à la fenêtre de déduplication (30 min) ; jamais de renvoi au-delà', async () => {
  const keyOf = (id: string) => (m: { correlation?: string }) => m.correlation === `velarium-notification:${id}`;
  // 1. Brevo answers "duplicate": the earlier request was processed → ENVOYE, no further attempt.
  transport.sent.length = 0; transport.script.length = 0; now = new Date('2026-12-05T09:00:00.000Z');
  transport.script.push({ kind: 'UNCERTAIN', code: 'TIMEOUT' }, { kind: 'UNCERTAIN', code: 'DUPLICATE_SUBMISSION' });
  const dup = await create(u.comptable); await email.idle();
  const dupId = (await notifsOf(dup.id))[0].id;
  now = new Date('2026-12-05T09:02:00.000Z'); await email.processDue();
  let row = await prisma.notification.findUniqueOrThrow({ where: { id: dupId } });
  assert.deepEqual([row.emailStatut, row.emailDernierCode, row.emailEnvoyeLe !== null, row.emailProchaineTentativeLe], ['ENVOYE', 'DEDUPLIQUE_BREVO', true, null]);
  now = new Date('2026-12-05T10:00:00.000Z'); assert.equal(await email.processDue(), 0);
  assert.equal(transport.sent.filter(keyOf(dupId)).length, 2);
  // 2. Only uncertain results: the schedule stays inside 25 min, then ECHEC without any late re-send.
  transport.sent.length = 0; transport.script.length = 0; now = new Date('2026-12-06T09:00:00.000Z');
  transport.script.push(...Array.from({ length: 8 }, () => ({ kind: 'UNCERTAIN', code: 'TIMEOUT' }) as BrevoSendOutcome));
  const unc = await create(u.comptable); await email.idle();
  const uncId = (await notifsOf(unc.id))[0].id;
  const start = now.getTime();
  for (const minutes of [1, 3, 8, 23, 90, 200]) { now = new Date(start + minutes * 60_000); await email.processDue(); }
  row = await prisma.notification.findUniqueOrThrow({ where: { id: uncId } });
  assert.deepEqual([row.emailStatut, row.emailDernierCode, row.emailProchaineTentativeLe], ['ECHEC', 'RESULTAT_INCERTAIN', null]);
  const sent = transport.sent.filter(keyOf(uncId));
  assert.equal(sent.length, 5, 'attempts at 0, 1, 3, 8 and 23 min only (all inside the 30 min Brevo window)');
  assert.equal(new Set(sent.map(m => m.idempotencyKey)).size, 1);
  // 3. Sweeper down for 40 min after an uncertain result: no re-send (the key may have been forgotten).
  transport.sent.length = 0; transport.script.length = 0; now = new Date('2026-12-07T09:00:00.000Z');
  transport.script.push({ kind: 'UNCERTAIN', code: 'TIMEOUT' }, { kind: 'ACCEPTED', messageId: '<late@brevo>', acceptedAt: new Date() });
  const late = await create(u.comptable); await email.idle();
  const lateId = (await notifsOf(late.id))[0].id;
  now = new Date(now.getTime() + 40 * 60_000); await email.processDue();
  row = await prisma.notification.findUniqueOrThrow({ where: { id: lateId } });
  assert.deepEqual([row.emailStatut, row.emailDernierCode], ['ECHEC', 'RESULTAT_INCERTAIN']);
  assert.equal(transport.sent.filter(keyOf(lateId)).length, 1, 'no second e-mail after the deduplication window');
});

// Notifications written WITHOUT the post-commit hook: isolates the claiming (lease) from the immediate attempt.
const quiet = new NotificationsService(prisma);
quiet.clock = () => now;
const quietTasks = new TasksService(prisma, authzFor(prisma), quiet);
const createQuiet = (assigneAId: string) => quietTasks.create(dto(assigneAId), u.avocat, 'AVOCAT') as Promise<any>;

test('PG — envoyeurs concurrents : une seule réservation (bail), reprise après expiration du bail avec la même clé', async () => {
  transport.sent.length = 0; transport.script.length = 0; now = new Date('2026-12-04T09:00:00.000Z');
  transport.delayMs = 150;
  const task = await createQuiet(u.comptable);
  const id = (await notifsOf(task.id))[0].id;
  const processed = await Promise.all(Array.from({ length: 8 }, () => email.deliver([id])));
  assert.equal(processed.reduce((a, b) => a + b, 0), 1, 'exactly one sender claims the row');
  assert.equal(transport.sent.filter(m => m.correlation === `velarium-notification:${id}`).length, 1);
  transport.delayMs = 0;
  // A sender that crashed after claiming: the lease blocks others, then expires and the row is taken over.
  const crashed = await createQuiet(u.comptable);
  const crashedId = (await notifsOf(crashed.id))[0].id;
  await prisma.notification.update({ where: { id: crashedId }, data: { emailVerrouJusqu: new Date(now.getTime() + 60_000), emailTentatives: 1 } });
  transport.sent.length = 0;
  assert.equal(await email.deliver([crashedId]), 0, 'leased row is skipped');
  assert.equal(await email.processDue(), 0, 'the sweeper respects the lease too');
  now = new Date(now.getTime() + 120_000);
  assert.equal(await email.deliver([crashedId]), 1, 'lease expired: taken over');
  assert.equal(transport.sent[0].idempotencyKey, notificationDeliveryKey(crashedId), 'same deterministic key: Brevo deduplicates a possible earlier acceptance');
  const final = await prisma.notification.findUniqueOrThrow({ where: { id: crashedId } });
  assert.deepEqual([final.emailStatut, final.emailTentatives], ['ENVOYE', 2]);
});

test('PG — sweeper : reprend ce qui est dû (panne, redémarrage), sans chevauchement', async () => {
  transport.sent.length = 0; transport.script.length = 0; now = new Date('2026-12-05T09:00:00.000Z');
  const task = await createQuiet(u.comptable); // simulated outage of the process: no post-commit attempt happened
  const id = (await notifsOf(task.id))[0].id;
  const sweeper = new NotificationEmailSweeper(email);
  sweeper.onModuleInit();
  sweeper.onModuleDestroy();
  const [a, b] = await Promise.all([sweeper.tick(), sweeper.tick()]);
  assert.equal(a + b >= 1, true);
  assert.equal(transport.sent.filter(m => m.correlation === `velarium-notification:${id}`).length, 1);
  assert.equal((await prisma.notification.findUniqueOrThrow({ where: { id } })).emailStatut, 'ENVOYE');
});

test('PG — confidentialité : chacun ne voit, ne lit et ne marque que ses propres notifications', async () => {
  const t1 = await create(u.juriste), t2 = await create(u.comptable);
  const mine = (await notifsOf(t1.id))[0], theirs = (await notifsOf(t2.id))[0];
  const juristeBefore = await notifications.list(u.juriste);
  assert.ok(juristeBefore.items.some(n => n.id === mine.id) && !juristeBefore.items.some(n => n.id === theirs.id));
  assert.ok(juristeBefore.items.every(n => !('emailVariables' in n) && !('dedupeKey' in n) && !('destinataireId' in n)), 'no internals in the view');
  assert.deepEqual(juristeBefore.items.find(n => n.id === mine.id)?.auteur, { id: u.avocat, name: 'Me Bah' });
  await assert.rejects(notifications.markRead(u.juriste, theirs.id), NotFoundException, 'another user’s notification looks missing');
  await assert.rejects(notifications.markRead(u.juriste, 'inexistante'), NotFoundException);
  assert.equal((await prisma.notification.findUniqueOrThrow({ where: { id: theirs.id } })).luLe, null);
  const read = await notifications.markRead(u.juriste, mine.id);
  assert.equal(read.nonLues, juristeBefore.nonLues - 1);
  const again = await notifications.markRead(u.juriste, mine.id);
  assert.equal(again.luLe.getTime(), read.luLe.getTime(), 'idempotent: the first reading date is kept');
  const comptableUnread = await notifications.countUnread(u.comptable);
  assert.ok(comptableUnread > 0);
  const all = await notifications.markAllRead(u.juriste);
  assert.equal(all.nonLues, 0);
  assert.equal(await notifications.countUnread(u.comptable), comptableUnread, 'marking all as read never touches another user');
  assert.equal((await notifications.list(u.juriste, { nonLuesSeulement: true })).items.length, 0);
  assert.equal((await notifications.markAllRead(u.juriste)).marquees, 0);
  const limited = await notifications.list(u.comptable, { limit: 2 });
  assert.equal(limited.items.length, 2);
  assert.equal((await notifications.list(u.comptable, { limit: 9999 })).items.length <= 50, true);
  assert.deepEqual(limited.items.map(n => n.createdAt.getTime()), [...limited.items.map(n => n.createdAt.getTime())].sort((x, y) => y - x), 'newest first');
});

test('PG — intégrité en base : contenu figé, lecture irréversible, lien relatif, cohérence e-mail, clé unique', async () => {
  const task = await create(u.juriste);
  const notif = (await notifsOf(task.id))[0];
  await notifications.markRead(u.juriste, notif.id);
  const refused = (sql: Prisma.Sql, pattern: RegExp) => assert.rejects(prisma.$executeRaw(sql), (e: any) => pattern.test(String(e?.message ?? e)));
  await refused(Prisma.sql`UPDATE "Notification" SET "message" = 'réécrit' WHERE id = ${notif.id}`, /immutable/);
  await refused(Prisma.sql`UPDATE "Notification" SET "destinataireId" = ${u.comptable} WHERE id = ${notif.id}`, /immutable/);
  await refused(Prisma.sql`UPDATE "Notification" SET "dedupeKey" = 'autre' WHERE id = ${notif.id}`, /immutable/);
  await refused(Prisma.sql`UPDATE "Notification" SET "luLe" = NULL WHERE id = ${notif.id}`, /un-?read|unread/i);
  await refused(Prisma.sql`UPDATE "Notification" SET "luLe" = now() + interval '1 day' WHERE id = ${notif.id}`, /unread|changed back/i);
  const bad = (data: Record<string, unknown>) => prisma.notification.create({ data: { destinataireId: u.juriste, type: 'TACHE_ASSIGNEE', titre: 't', message: 'm', dedupeKey: `bad-${randomUUID()}`, ...data } as never });
  for (const data of [{ lien: 'https://evil.test/x' }, { lien: '//evil.test' }, { lien: 'tasks' }, { titre: '   ' }, { message: '' }, { emailStatut: 'EN_ATTENTE' }, { emailVariables: { a: 1 } }, { emailStatut: 'ENVOYE', emailVariables: { a: 1 } }])
    await assert.rejects(bad(data), JSON.stringify(data));
  await assert.rejects(bad({ dedupeKey: notif.dedupeKey }), /Unique|unique/);
  await bad({ lien: '/tasks?tache=x', emailStatut: 'EN_ATTENTE', emailVariables: { a: 1 }, emailProchaineTentativeLe: new Date() });
  const [fk] = await prisma.$queryRaw<{ dest: string; auteur: string }[]>`SELECT
    (SELECT confdeltype::text FROM pg_constraint WHERE conname = 'Notification_destinataireId_fkey') AS dest,
    (SELECT confdeltype::text FROM pg_constraint WHERE conname = 'Notification_auteurId_fkey') AS auteur`;
  assert.deepEqual([fk.dest, fk.auteur], ['c', 'n']);
});

test('PG — non-régression des tâches : droits de lecture et de réassignation inchangés', async () => {
  const task = await create(u.juriste);
  assert.ok((await tasks.findAll(u.juriste, 'JURISTE')).some((row: any) => row.id === task.id));
  assert.equal((await tasks.findAll(u.comptable, 'COMPTABLE')).some((row: any) => row.id === task.id), false, 'a non-lawyer still sees only their own tasks');
  assert.ok((await tasks.findAll(u.avocat, 'AVOCAT')).some((row: any) => row.id === task.id));
  // PERM-03.2 — a task outside the reader's scope is not revealed: 404 (was 403).
  await assert.rejects(tasks.findOne(task.id, u.comptable, 'COMPTABLE'), NotFoundException);
  const done = await tasks.updateStatus(task.id, 'EN_COURS', u.juriste, 'JURISTE') as any;
  assert.equal(done.statut, 'EN_COURS');
  assert.equal((await notifsOf(task.id)).length, 1, 'a status change never notifies');
  await settle();
});
