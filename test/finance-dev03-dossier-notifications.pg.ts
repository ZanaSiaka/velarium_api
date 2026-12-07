// DEV-03 — dossier-assignment notifications on a REAL PostgreSQL (disposable local cluster).
// Reuses the DEV-02 infrastructure as is (notification table, e-mail outbox, simulated Brevo transport).
// Real migration 20261203000000, real DossiersService.create / update transactions. NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-dev03-dossier-notifications.pg.ts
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
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { NotificationEmailService, NotificationEmailTransport } from '../src/modules/notifications/notification-email.service';
import { BrevoSettings } from '../src/common/mail/brevo-settings';
import { BrevoSendOutcome, BrevoTransactionalMessage } from '../src/common/mail/brevo-transactional.client';
import { authzFor } from './helpers/authz';

const prisma = new PrismaService();

class FakeTransport implements NotificationEmailTransport {
  readonly sent: BrevoTransactionalMessage[] = [];
  async send(message: BrevoTransactionalMessage): Promise<BrevoSendOutcome> {
    this.sent.push(message);
    return { kind: 'ACCEPTED', messageId: `<msg-${this.sent.length}@brevo.test>`, acceptedAt: new Date() };
  }
}
class FakeSettings extends BrevoSettings {
  override read() { return { apiKey: 'k'.repeat(24), senderEmail: 'no-reply@cabinet.test', senderName: 'Cabinet', timeoutMs: 10000, timezone: 'Africa/Abidjan' }; }
}

const transport = new FakeTransport();
const email = new NotificationEmailService(prisma, new FakeSettings(), transport);
const notifications = new NotificationsService(prisma, email);
const dossiers = new DossiersService(prisma, new ActivityLogService(prisma), authzFor(prisma), notifications);

const u = { chef: '', comptable: '', principal: '', avocat2: '', juriste: '', stagiaire: '', inactive: '' };
const mail: Record<string, string> = {};
let clientId = '', bank = '';
const user = async (role: string, name: string, extra: object = {}) => {
  const created = await prisma.user.create({ data: { name, email: `${name.replace(/\W/g, '')}-${randomUUID().slice(0, 8)}@cabinet.test`, passwordHash: 'x', role: role as never, ...extra } });
  mail[created.id] = created.email;
  return created;
};
const dossierDto = (extra: object = {}) => ({ natureAffaire: 'Divorce contentieux', typeDossier: 'CIVIL', statut: 'EN_COURS', clientId, avocatResponsableId: u.principal,
  montantFraisOuverture: 50000, fraisOuvertureRegles: true, caisseIdFraisOuverture: bank, moyenPaiementFraisOuverture: 'VIREMENT', datePaiementFraisOuverture: '2026-11-10', ...extra }) as any;
const createDossier = (extra: object = {}, actor = u.comptable, key = randomUUID()) => dossiers.create(dossierDto(extra), actor, key) as Promise<any>;
const legacyDossier = async (responsable = u.principal) => (await prisma.dossier.create({ data: { reference: `LEG-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: responsable, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
const notifsOf = (entiteId: string) => prisma.notification.findMany({ where: { entiteId, type: 'DOSSIER_ASSIGNE' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const recipients = async (entiteId: string) => (await notifsOf(entiteId)).map(n => n.destinataireId).sort();
const versionOf = async (id: string) => (await prisma.dossier.findUniqueOrThrow({ where: { id }, select: { assignationVersion: true } })).assignationVersion;

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, avocat2, juriste, stagiaire, inactive] = await Promise.all([
    user('COMPTABLE', 'Moussa Diallo'), user('AVOCAT', 'Me Bah'), user('AVOCAT', 'Me Leroux'), user('JURISTE', 'Awa Kone'), user('JURISTE', 'Kofi Mensah'),
    user('JURISTE', 'Ancien Collaborateur', { active: false })]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, avocat2: avocat2.id, juriste: juriste.id, stagiaire: stagiaire.id, inactive: inactive.id });
  // PERM-03.2 — modifications are decided by the principal lawyer (a separate user, so the notification recipients stay unchanged).
  u.chef = (await user('AVOCAT', 'Chef Principal')).id;
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: u.chef, version: 1, designationReference: 'DEV-03-TEST' } });
  clientId = (await prisma.client.create({ data: { nom: 'Client CONFIDENTIEL SA' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque DEV-03', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '0.00', moyensOperation: ['VIREMENT'] } })).id;
});
after(async () => { await prisma.$disconnect(); });

test('PG — création : avocat responsable et collaborateurs notifiés (auteur exclu, doublon fusionné), version 1, lien et e-mail confidentiel', async () => {
  const before = await prisma.notification.count({ where: { type: 'DOSSIER_ASSIGNE' } });
  assert.equal(before, 0);
  // The author (comptable) is also listed as collaborator, and the lead lawyer also as collaborator.
  const created = await createDossier({ collaborateurIds: [u.juriste, u.comptable, u.principal] });
  await email.idle();
  assert.equal(await versionOf(created.id), 1);
  const list = await notifsOf(created.id);
  assert.deepEqual(await recipients(created.id), [u.principal, u.juriste].sort(), 'author excluded; lead lawyer who is also collaborator notified once');
  const lead = list.find(n => n.destinataireId === u.principal)!;
  const collab = list.find(n => n.destinataireId === u.juriste)!;
  assert.match(lead.message, /avocat responsable du dossier /);
  assert.match(collab.message, /collaborateur du dossier /);
  assert.equal(lead.lien, `/dossiers/${created.id}`);
  assert.deepEqual([lead.auteurId, lead.entiteType, lead.entiteId, lead.luLe], [u.comptable, 'Dossier', created.id, null]);
  assert.equal(lead.dedupeKey, `DOSSIER_ASSIGNE:${created.id}:1:${u.principal}`);
  // E-mail after the commit: one per recipient, Cabinet identity, NO confidential data.
  const sent = transport.sent.filter(m => [mail[u.principal], mail[u.juriste]].includes(m.recipientEmail));
  assert.equal(sent.length, 2);
  for (const message of sent) {
    const all = `${message.subject}\n${message.htmlContent}\n${message.textContent}`;
    assert.equal(message.subject, 'Nouveau dossier assigné');
    assert.ok(!all.includes(created.reference) && !/CONFIDENTIEL|Divorce|contentieux|CIVIL/i.test(all), 'no reference, client, nature of case in the e-mail');
    assert.ok(all.includes(`https://cabinet.test/dossiers/${created.id}`), 'link to the dossier (permissions enforced by the application)');
    assert.ok(all.includes('Cabinet de Maître Bah-Leroux') && all.includes('#051B6D'));
  }
  assert.ok(sent.find(m => m.recipientEmail === mail[u.principal])!.textContent.includes('Avocat responsable'));
  assert.ok(sent.find(m => m.recipientEmail === mail[u.juriste])!.textContent.includes('Collaborateur'));
  const states = await prisma.notification.findMany({ where: { entiteId: created.id }, select: { emailStatut: true } });
  assert.deepEqual(states.map(s => s.emailStatut), ['ENVOYE', 'ENVOYE']);
});

test('PG — auto-assignation, rejeu idempotent et échecs : aucune notification', async () => {
  // The author is the lead lawyer and the only collaborator: nobody to notify.
  const self = await createDossier({ avocatResponsableId: u.principal, collaborateurIds: [u.principal] }, u.principal);
  assert.equal((await notifsOf(self.id)).length, 0);
  assert.equal(await versionOf(self.id), 1);
  // Replay of the same request (same Idempotency-Key): the dossier is created once, notified once.
  const key = randomUUID();
  const first = await createDossier({ collaborateurIds: [u.stagiaire] }, u.comptable, key);
  const again = await createDossier({ collaborateurIds: [u.stagiaire] }, u.comptable, key);
  await email.idle();
  assert.equal(again.id, first.id);
  assert.equal((await notifsOf(first.id)).length, 2);
  // Failures before the write: unknown collaborator, forbidden author → no dossier, no notification.
  const total = await prisma.notification.count();
  const dossiersBefore = await prisma.dossier.count();
  await assert.rejects(createDossier({ collaborateurIds: ['inexistant'] }), NotFoundException);
  await assert.rejects(createDossier({}, u.juriste), ForbiddenException);
  assert.deepEqual([await prisma.notification.count(), await prisma.dossier.count()], [total, dossiersBefore]);
});

test('PG — atomicité : une panne APRÈS l’écriture des notifications annule le dossier ET les notifications', async () => {
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION dev03_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."montant" = 13.13 THEN RAISE EXCEPTION 'dev03 simulated failure'; END IF; RETURN NEW; END $$`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER dev03_fail BEFORE INSERT ON "MouvementFinance" FOR EACH ROW EXECUTE FUNCTION dev03_fail()`);
  try {
    const total = await prisma.notification.count();
    const dossiersBefore = await prisma.dossier.count();
    await assert.rejects(createDossier({ montantFraisOuverture: 13.13, collaborateurIds: [u.juriste] }), /dev03 simulated failure/);
    await email.idle();
    assert.deepEqual([await prisma.notification.count(), await prisma.dossier.count()], [total, dossiersBefore], 'no orphan dossier, no orphan notification');
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER dev03_fail ON "MouvementFinance"');
    await prisma.$executeRawUnsafe('DROP FUNCTION dev03_fail()');
  }
});

test('PG — réassignation : seuls les NOUVEAUX assignés sont notifiés ; assignation inchangée = rien ; retour A→B→A = nouvel événement', async () => {
  const created = await createDossier({ collaborateurIds: [u.juriste] });
  await email.idle();
  const baseline = (await notifsOf(created.id)).length;
  assert.equal(baseline, 2);
  // Same lead lawyer and same collaborators: nothing.
  await dossiers.update(created.id, { avocatResponsableId: u.principal, collaborateurIds: [u.juriste], juridiction: 'Tribunal' } as never, u.chef);
  assert.deepEqual([(await notifsOf(created.id)).length, await versionOf(created.id)], [baseline, 1]);
  // New lead lawyer: only him; the previous one is not notified.
  await dossiers.update(created.id, { avocatResponsableId: u.avocat2 } as never, u.chef);
  assert.deepEqual([(await notifsOf(created.id)).length, await versionOf(created.id)], [baseline + 1, 2]);
  assert.equal((await notifsOf(created.id)).pop()!.destinataireId, u.avocat2);
  // Collaborators replaced wholesale: only the really new one is notified (juriste stays, stagiaire joins).
  await dossiers.update(created.id, { collaborateurIds: [u.juriste, u.stagiaire] } as never, u.chef);
  const afterCollab = await notifsOf(created.id);
  assert.deepEqual([afterCollab.length, afterCollab.pop()!.destinataireId, await versionOf(created.id)], [baseline + 2, u.stagiaire, 3]);
  // Self-assignation by the author: nothing (and the version is still bumped only once per real addition).
  await dossiers.update(created.id, { collaborateurIds: [u.juriste, u.stagiaire, u.chef] } as never, u.chef);
  assert.equal((await notifsOf(created.id)).length, baseline + 2);
  // A → B → A: coming back to a previous lead lawyer is a NEW event, notified again.
  await dossiers.update(created.id, { avocatResponsableId: u.principal } as never, u.chef);
  await dossiers.update(created.id, { avocatResponsableId: u.avocat2 } as never, u.chef);
  const keys = (await notifsOf(created.id)).filter(n => n.destinataireId === u.avocat2).map(n => n.dedupeKey);
  assert.equal(keys.length, 2);
  assert.equal(new Set(keys).size, 2, 'distinct events, distinct deduplication keys');
  await email.idle();
  const pending = await prisma.notification.count({ where: { entiteId: created.id, emailStatut: 'EN_ATTENTE' } });
  assert.equal(pending, 0, 'every e-mail was sent after its commit');
});

test('PG — dossier antérieur à DEV-03 (version 0) : aucune notification rétroactive, la première réassignation notifie', async () => {
  const legacy = await legacyDossier();
  assert.equal(await versionOf(legacy), 0);
  assert.equal((await notifsOf(legacy)).length, 0);
  await dossiers.update(legacy, { avocatResponsableId: u.avocat2 } as never, u.chef);
  assert.deepEqual([await recipients(legacy), await versionOf(legacy)], [[u.avocat2], 1]);
});

test('PG — échec de modification (avocat inconnu ou inactif) : ni notification ni changement de version', async () => {
  const id = await legacyDossier();
  await assert.rejects(dossiers.update(id, { avocatResponsableId: 'inexistant' } as never, u.chef), NotFoundException);
  await assert.rejects(dossiers.update(id, { avocatResponsableId: u.inactive } as never, u.chef), BadRequestException);
  await assert.rejects(dossiers.update(id, { avocatResponsableId: u.avocat2, collaborateurIds: ['inexistant'] } as never, u.chef), NotFoundException);
  assert.deepEqual([(await notifsOf(id)).length, await versionOf(id)], [0, 0]);
  assert.equal((await prisma.dossier.findUniqueOrThrow({ where: { id } })).avocatResponsableId, u.principal, 'unchanged');
});

test('PG — concurrence : 6 réassignations simultanées vers la même personne = UNE notification', async () => {
  const id = await legacyDossier();
  const outcomes = await Promise.allSettled(Array.from({ length: 6 }, () => dossiers.update(id, { avocatResponsableId: u.avocat2 } as never, u.chef)));
  for (const outcome of outcomes) if (outcome.status === 'rejected') assert.ok(outcome.reason instanceof ConflictException, 'only the documented retry conflict is acceptable');
  assert.ok(outcomes.some(o => o.status === 'fulfilled'));
  await email.idle();
  assert.deepEqual([(await notifsOf(id)).length, await versionOf(id)], [1, 1]);
  assert.equal(transport.sent.filter(m => m.recipientEmail === mail[u.avocat2]).length >= 1, true);
});

test('PG — confidentialité et réutilisation : chacun ne voit que ses notifications ; un même lot de notifications sert les tâches et les dossiers', async () => {
  const created = await createDossier({ collaborateurIds: [u.juriste] });
  const mine = await notifications.list(u.juriste, {});
  assert.ok(mine.items.some(n => n.entiteId === created.id && n.type === 'DOSSIER_ASSIGNE'));
  const others = await notifications.list(u.stagiaire, {});
  assert.ok(!others.items.some(n => n.entiteId === created.id), 'a user never sees another user’s notification');
  const notification = (await notifsOf(created.id)).find(n => n.destinataireId === u.juriste)!;
  await assert.rejects(notifications.markRead(u.stagiaire, notification.id), NotFoundException);
  assert.equal((await notifications.markRead(u.juriste, notification.id)).nonLues >= 0, true);
});
