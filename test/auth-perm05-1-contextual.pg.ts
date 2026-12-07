// PERM-05.1 — capacités contextuelles, sélecteurs, confidentialité, journal (métadonnées, immutabilité), pièces, limitation de
// débit : VRAIE base PostgreSQL jetable, stockage simulé (aucun accès R2). NE JAMAIS pointer vers Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-perm05-1-contextual.pg.ts
import 'reflect-metadata';
import './helpers/auth-e2e-env';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { ActivityJournalService } from '../src/modules/activity-log/activity-journal.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { ClientsService } from '../src/modules/clients/clients.service';
import { DocumentsService } from '../src/modules/documents/documents.service';
import { EvenementsService } from '../src/modules/evenements/evenements.service';
import { TasksService } from '../src/modules/tasks/tasks.service';
import { SanctionsService } from '../src/modules/sanctions/sanctions.service';
import { UsersService } from '../src/modules/users/users.service';
import { UserPiecesService, purgeAbandonedUserPieces } from '../src/modules/users/user-pieces.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { InvitationDelegationsService } from '../src/modules/auth/invitations/invitation-delegations.service';
import { AuthRateLimiter } from '../src/modules/auth/login-security/auth-rate-limiter.service';
import { LoginOtpCrypto, LoginOtpKeyring } from '../src/modules/auth/login-security/login-otp-crypto';
import { readAuthRateLimits } from '../src/modules/auth/login-security/auth-rate-limit-policy';
import { systemClock } from '../src/modules/auth/login-security/login-otp-policy';
import { SanctionSearchRateLimitGuard } from '../src/modules/sanctions/sanction-search-rate-limit.guard';
import { authzFor } from './helpers/authz';
import { PERMISSIONS } from '../src/common/authorization/permissions';
import { UsersController } from '../src/modules/users/users.controller';

const prisma = new PrismaService();
const authorization = authzFor(prisma);
const activityLog = new ActivityLogService(prisma);
const journal = new ActivityJournalService(prisma, authzFor(prisma), activityLog);
const dossiers = new DossiersService(prisma, activityLog, authorization);
const clients = new ClientsService(prisma, activityLog, authorization);
const fakeS3 = {
  async getDocumentUploadUrl(key: string) { return `https://signed.test/put/${key}`; },
  async getDocumentReadUrl(key: string) { return `https://signed.test/get/${key}`; },
  async getDocumentObjectInfo() { return { taille: 10, type: 'application/pdf' }; },
  async deleteObject() { throw new Error('aucune suppression R2 attendue'); },
};
const documents = new DocumentsService(prisma, fakeS3 as never, activityLog, authorization);
const events = new EvenementsService(prisma, activityLog, authorization);
const tasks = new TasksService(prisma, authorization);
const sanctions = new SanctionsService(prisma, {} as never, authorization);
const users = new UsersService(prisma, authorization);

const ROLES = ['COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'COMPTABLE', 'ARCHIVISTE', 'SECRETARIAT'] as const;
const id: Record<string, string> = {};
let clientA = '', clientB = '', dossierA = '', dossierB = '', dossierClosed = '';
const mk = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@perm051.test`, passwordHash: 'x', role: role as never } });
const dossier = (reference: string, clientId: string, responsable: string, extra: Record<string, unknown> = {}) =>
  prisma.dossier.create({ data: { reference, clientId, avocatResponsableId: responsable, natureAffaire: 'Conseil', typeDossier: 'CIVIL', statut: 'EN_COURS', ...extra } as never });
const assign = (dossierId: string, userId: string) => prisma.dossierCollaborateur.create({ data: { dossierId, userId } as never });
const code = async (promise: Promise<unknown>) => { try { await promise; return 'ok'; } catch (e: any) { return e?.getStatus?.() ?? String(e); } };
const keys = (value: unknown) => Object.keys(value as object).sort();

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  id.principal = (await mk('AVOCAT', 'principal')).id;
  id.avocat = (await mk('AVOCAT', 'avocat-responsable')).id;
  id.avocatCollab = (await mk('AVOCAT', 'avocat-collaborateur')).id;
  id.avocat2 = (await mk('AVOCAT', 'avocat-etranger')).id;
  id.delegue = (await mk('AVOCAT', 'avocat-delegue')).id;
  id.inactif = (await mk('JURISTE', 'inactif')).id;
  await prisma.user.update({ where: { id: id.inactif }, data: { active: false } });
  for (const role of ROLES) id[role] = (await mk(role, role.toLowerCase())).id;
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: id.principal, version: 1, designationReference: 'PERM-05-1-TEST' } });
  await new InvitationDelegationsService(prisma, new InvitationAuthorizationService(prisma)).grant(id.principal, { delegateUserId: id.delegue, assignableRoles: ['JURISTE', 'SECRETARIAT'] } as never);
  clientA = (await prisma.client.create({ data: { type: 'PARTICULIER', nom: 'Client A' } as never })).id;
  clientB = (await prisma.client.create({ data: { type: 'PARTICULIER', nom: 'Client B' } as never })).id;
  dossierA = (await dossier('P051-A', clientA, id.avocat)).id;
  dossierB = (await dossier('P051-B', clientB, id.principal)).id;
  dossierClosed = (await dossier('P051-C', clientA, id.avocat, { statut: 'CLOTURE', dateCloture: new Date(), archive: true, archivedAt: new Date() })).id;
  for (const user of [id.JURISTE, id.ARCHIVISTE, id.avocatCollab, id.COLLABORATEUR_ASSOCIE]) await assign(dossierA, user);
  await assign(dossierClosed, id.ARCHIVISTE);
});
after(async () => { await prisma.$disconnect(); });

// ------------------------------------------------------------------------------------------------ dossiers
test('PG — dossiers : capacités de la liste décidées par le registre, aucune relation confidentielle exposée', async () => {
  const caps = async (user: string, dossierId = dossierA) => ((await dossiers.findAll(user)) as any[]).find(d => d.id === dossierId)?.capabilities;
  const principal = await caps(id.principal);
  assert.ok(Object.values(principal).every(v => v === true), 'principal : tout, sur n’importe quel dossier');
  const responsable = await caps(id.avocat);
  assert.ok(Object.values(responsable).every(v => v === true), 'avocat responsable : toutes les actions de son dossier');
  const collaboratorLawyer = await caps(id.avocatCollab);
  assert.equal(collaboratorLawyer.read, true);
  assert.equal(collaboratorLawyer.updateLegal, true);
  assert.equal(collaboratorLawyer.history, true);
  assert.equal(collaboratorLawyer.archive, true);
  for (const denied of ['close', 'assign', 'suspicionRead', 'suspicionWrite', 'manageEvents', 'assignTasks', 'invoiceCreate', 'sanctionAlertValidate']) assert.equal(collaboratorLawyer[denied], false, `avocat collaborateur : ${denied}`);
  const jurist = await caps(id.JURISTE);
  assert.deepEqual(Object.entries(jurist).filter(([, v]) => v).map(([k]) => k).sort(), ['createEvent', 'documentUpload', 'read', 'updateOperational'].sort());
  const associate = await caps(id.COLLABORATEUR_ASSOCIE);
  assert.equal(associate.updateOperational, true);
  assert.equal(associate.updateLegal, false);
  assert.equal(await caps(id.avocat2), undefined, 'non affecté : le dossier n’est pas listé');
  assert.equal(await caps(id.COMPTABLE), undefined, 'le comptable n’a aucun accès juridique');
  assert.equal(await caps(id.SECRETARIAT), undefined);
  for (const row of (await dossiers.findAll(id.avocat)) as any[]) assert.ok(!('collaborateurs' in row), 'les collaborateurs ne sont pas exposés par la liste');
});

test('PG — désarchivage depuis la liste des archives : l’archiviste habilité le voit et peut agir, le juriste non', async () => {
  const archived = (await dossiers.findArchived(id.ARCHIVISTE)) as any[];
  const row = archived.find(d => d.id === dossierClosed);
  assert.ok(row, 'archive visible pour l’archiviste affecté');
  assert.equal(row.capabilities.archive, true);
  assert.ok(!('collaborateurs' in row));
  assert.deepEqual(((await dossiers.findArchived(id.JURISTE)) as any[]).map(d => d.id), [], 'le juriste non affecté à cette archive ne la voit pas');
  assert.equal(await code(dossiers.unarchive(dossierClosed, id.JURISTE)), 404);
  assert.equal(await code(dossiers.unarchive(dossierClosed, id.ARCHIVISTE)), 'ok', 'le contrôle serveur de la mutation reste identique');
  assert.equal(await code(dossiers.archive(dossierClosed, id.ARCHIVISTE)), 'ok');
});

test('PG — fiche dossier : capacités du détail, révocation immédiate de l’affectation', async () => {
  const detail = (await dossiers.findOne(dossierA, id.JURISTE)) as any;
  assert.equal(detail.capabilities.updateOperational, true);
  assert.equal(detail.capabilities.close, false);
  await prisma.dossierCollaborateur.deleteMany({ where: { dossierId: dossierA, userId: id.JURISTE } });
  assert.equal(await code(dossiers.findOne(dossierA, id.JURISTE)), 404, 'affectation révoquée : le dossier disparaît à l’instant');
  assert.equal(((await dossiers.findAll(id.JURISTE)) as any[]).length, 0);
  await assign(dossierA, id.JURISTE);
});

// ------------------------------------------------------------------------------------------------ clients
test('PG — clients : capacités par profil et relation (affecté, créateur non rattaché, global)', async () => {
  const caps = async (user: string, clientId = clientA) => ((await clients.findAll(user)) as any[]).find(c => c.id === clientId)?.capabilities;
  assert.deepEqual(await caps(id.avocat), { update: true, export: true, ledger: true });
  assert.deepEqual(await caps(id.JURISTE), { update: false, export: false, ledger: false }, 'affecté sans droit de modification');
  assert.deepEqual(await caps(id.SECRETARIAT), { update: true, export: true, ledger: false });
  assert.deepEqual(await caps(id.COMPTABLE), { update: true, export: true, ledger: true });
  assert.deepEqual(await caps(id.principal, clientB), { update: true, export: true, ledger: true });
  assert.equal(await caps(id.avocat, clientB), undefined, 'client d’un dossier non affecté : introuvable');
  const created = (await clients.create({ type: 'PARTICULIER', nom: 'Créé par avocat2' } as never, id.avocat2)) as any;
  assert.deepEqual(((await clients.findOne(created.id, id.avocat2)) as any).capabilities, { update: true, export: true, ledger: false }, 'créateur non rattaché');
  await dossier('P051-LINK', created.id, id.avocat);
  assert.equal(await code(clients.findOne(created.id, id.avocat2)), 404, 'rattaché au dossier d’un autre : plus visible pour le créateur');
  assert.deepEqual(((await clients.findOne(created.id, id.avocat)) as any).capabilities, { update: true, export: true, ledger: true });
  assert.equal(((await clients.findOne(clientA, id.avocat)) as any).capabilities.update, true);
});

// ------------------------------------------------------------------------------------------------ documents, événements
test('PG — documents : capacités de la liste et de la corbeille', async () => {
  const doc = await prisma.document.create({ data: { nom: 'a.pdf', dossierId: dossierA, storageKey: `dossiers/${dossierA}/${randomUUID()}`, taille: 10, type: 'application/pdf', visibilite: 'INTERNE', uploadedById: id.avocat } as never });
  const row = async (user: string) => ((await documents.findAll(dossierA, user)) as any[]).find(d => d.id === doc.id);
  assert.deepEqual({ ...(await row(id.avocat)).capabilities }, { read: true, download: true, delete: true, restore: true, folderManage: true });
  assert.equal((await row(id.JURISTE)).capabilities.download, true);
  assert.equal((await row(id.JURISTE)).capabilities.delete, false);
  assert.equal((await row(id.JURISTE)).canDelete, false);
  assert.equal((await row(id.ARCHIVISTE)).capabilities.folderManage, true);
  assert.equal(await documents.remove(doc.id, id.avocat).then(() => 'ok'), 'ok');
  const trash = ((await documents.findTrash(dossierA, id.avocat)) as any[]).find(d => d.id === doc.id);
  assert.equal(trash.capabilities.restore, true);
  assert.equal(await code(documents.findTrash(dossierA, id.JURISTE)), 403);
});

test('PG — événements : capacités général (participant / créateur) et dossier (responsable)', async () => {
  const general = (await events.create({ title: 'Réunion', start: new Date().toISOString(), eventType: 'AUTRE', participantIds: [id.JURISTE] } as never, id.avocat)) as any;
  const mine = async (user: string) => ((await events.findAll(user)) as any[]).find(e => e.id === general.id)?.capabilities;
  assert.deepEqual(await mine(id.avocat), { read: true, manage: true });
  assert.deepEqual(await mine(id.JURISTE), { read: true, manage: false });
  assert.equal(await mine(id.COMPTABLE), undefined, 'non participant : non listé');
  const audience = (await events.create({ title: 'Audience', start: new Date().toISOString(), eventType: 'AUDIENCE', dossierId: dossierA } as never, id.JURISTE)) as any;
  const forDossier = async (user: string) => ((await events.findAll(user)) as any[]).find(e => e.id === audience.id)?.capabilities;
  assert.deepEqual(await forDossier(id.avocat), { read: true, manage: true });
  assert.deepEqual(await forDossier(id.JURISTE), { read: true, manage: false });
  assert.deepEqual(((await events.findOne(audience.id, id.principal)) as any).capabilities, { read: true, manage: true });
});

// ------------------------------------------------------------------------------------------------ tâches, confidentialité
test('PG — tâches : aucun e-mail des assignés ni des créateurs, capacités de gestion, réaffectation signalée', async () => {
  const task = (await tasks.create({ titre: 'T', assigneAId: id.JURISTE, dossierId: dossierA, priorite: 'NORMALE' } as never, id.avocat)) as any;
  assert.deepEqual(keys(task.assigneA), ['id', 'name']);
  assert.deepEqual(keys(task.createur), ['id', 'name']);
  const seenByAssignee = ((await tasks.findAll(id.JURISTE)) as any[]).find(t => t.id === task.id);
  assert.deepEqual(seenByAssignee.capabilities, { manage: false, reassign: false });
  assert.deepEqual(keys(seenByAssignee.assigneA), ['id', 'name']);
  const seenBySupervisor = ((await tasks.findAll(id.avocat)) as any[]).find(t => t.id === task.id);
  assert.deepEqual(seenBySupervisor.capabilities, { manage: true, reassign: true });
  const personal = (await tasks.create({ titre: 'Perso', assigneAId: id.COMPTABLE, priorite: 'NORMALE' } as never, id.COMPTABLE)) as any;
  assert.deepEqual(((await tasks.findOne(personal.id, id.COMPTABLE)) as any).capabilities, { manage: true, reassign: false });
  assert.deepEqual(((await tasks.findOne(task.id, id.principal)) as any).capabilities, { manage: true, reassign: true });
  await prisma.dossierCollaborateur.deleteMany({ where: { dossierId: dossierA, userId: id.JURISTE } });
  assert.equal(((await tasks.findAll(id.avocat)) as any[]).find(t => t.id === task.id).reaffectationRequise, true);
  await assign(dossierA, id.JURISTE);
});

test('PG — sanctions : capacités sur la personne et l’alerte, selon le lien avec un dossier affecté', async () => {
  const person = (await sanctions.createPersonne(id.avocat, { nature: 'PHYSIQUE', nom: 'Personne Test', identifiantType: 'AUTRE', identifiantValeur: 'P051-ID', identiteEtablie: true, justificationIdentite: 'Pièce vérifiée lors du test' } as never)) as any;
  await sanctions.linkDossier(id.avocat, person.id, { version: 1, dossierId: dossierA, qualite: 'PARTIE_ADVERSE', motif: 'Rattachement de test PERM-05.1' } as never);
  const asResponsible = (await sanctions.getPersonne(id.avocat, person.id)) as any;
  assert.deepEqual(asResponsible.capabilities, { alertRead: true, alertValidate: true, pieceUpload: true });
  const asCollaborator = (await sanctions.getPersonne(id.avocatCollab, person.id)) as any;
  assert.deepEqual(asCollaborator.capabilities, { alertRead: true, alertValidate: false, pieceUpload: true });
  assert.equal(await code(sanctions.getPersonne(id.avocat2, person.id)), 404, 'avocat non affecté : introuvable');
  assert.equal(await code(sanctions.getPersonne(id.JURISTE, person.id)), 403, 'profil sans droit sur les sanctions');
  assert.deepEqual(((await sanctions.getPersonne(id.principal, person.id)) as any).capabilities, { alertRead: true, alertValidate: true, pieceUpload: true });
});

// ------------------------------------------------------------------------------------------------ sélecteurs
test('PG — sélecteurs contextuels : seulement id/nom/rôle, comptes actifs, liés au droit de l’action', async () => {
  const minimal = (rows: any[]) => rows.every(r => keys(r).join() === 'id,name,role');
  // Création de dossier (le comptable peut créer un dossier mais n’a pas l’annuaire).
  assert.equal(await code(users.directory(id.COMPTABLE)), 403, 'l’annuaire reste fermé au comptable');
  const forCreation = (await users.selection(id.COMPTABLE, 'dossier-create')) as any[];
  assert.ok(forCreation.length >= 5 && minimal(forCreation));
  assert.ok(!forCreation.some(r => r.id === id.inactif), 'comptes inactifs exclus');
  for (const profile of ['JURISTE', 'ARCHIVISTE', 'COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE']) assert.equal(await code(users.selection(id[profile], 'dossier-create')), 403, profile);
  // Affectations d'un dossier : responsable ou principal ; non affecté = 404.
  assert.equal(await code(users.selection(id.avocat, 'dossier-assign', dossierA)), 'ok');
  assert.equal(await code(users.selection(id.principal, 'dossier-assign', dossierA)), 'ok');
  assert.equal(await code(users.selection(id.avocatCollab, 'dossier-assign', dossierA)), 403);
  assert.equal(await code(users.selection(id.avocat2, 'dossier-assign', dossierA)), 404);
  assert.equal(await code(users.selection(id.avocat, 'dossier-assign')), 400);
  // Destinataires de tâche : un dossier = son équipe seulement ; sans dossier = avocats et principal.
  const team = (await users.selection(id.avocat, 'task-assignee', dossierA)) as any[];
  assert.ok(minimal(team));
  const teamIds = team.map(r => r.id);
  assert.ok(teamIds.includes(id.avocat) && teamIds.includes(id.JURISTE) && teamIds.includes(id.principal));
  assert.ok(!teamIds.includes(id.avocat2) && !teamIds.includes(id.COMPTABLE) && !teamIds.includes(id.SECRETARIAT), 'jamais hors équipe');
  assert.equal(await code(users.selection(id.JURISTE, 'task-assignee', dossierA)), 403);
  assert.equal(await code(users.selection(id.JURISTE, 'task-assignee')), 403);
  assert.equal(await code(users.selection(id.avocat, 'task-assignee')), 'ok');
  assert.equal(await code(users.selection(id.SECRETARIAT, 'event-participants')), 'ok');
  assert.equal(await code(users.selection(id.COMPTABLE, 'event-participants')), 403);
  assert.equal(await code(users.selection(id.avocat, 'inconnu')), 400);
  // Annuaire inchangé pour les profils autorisés.
  for (const profile of ['principal', 'avocat', 'delegue', 'SECRETARIAT']) assert.equal(await code(users.directory(id[profile])), 'ok', profile);
  for (const profile of ['COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'COMPTABLE', 'ARCHIVISTE']) assert.equal(await code(users.directory(id[profile])), 403, profile);
});

test('PG — l’avocat délégué : mêmes capacités que l’avocat ordinaire, délégation reconnue seulement pour les invitations', async () => {
  assert.equal(await authorization.invitationKind(id.delegue), 'DELEGATE');
  assert.equal(await authorization.invitationKind(id.avocat), 'NONE');
  const a = authorization.scopesOf(await authorization.actor(id.delegue), 'DOSSIER_CREATE' as never);
  const b = authorization.scopesOf(await authorization.actor(id.avocat), 'DOSSIER_CREATE' as never);
  assert.deepEqual(a, b);
  assert.equal(await code(users.selection(id.delegue, 'task-assignee')), 'ok');
  assert.equal(await code(users.selection(id.delegue, 'dossier-assign', dossierA)), 404, 'non affecté : aucun droit d’affectation');
});

// ------------------------------------------------------------------------------------------------ journal
test('PG — journal : métadonnées autorisées seulement, jamais brutes ; secrets, clés R2 et preuves d’idempotence exclus', async () => {
  const log = (action: string, metadata: unknown, extra: Record<string, unknown> = {}) =>
    activityLog.log({ userId: id.principal, action, entityType: 'Dossier', entityId: dossierA, dossierId: dossierA, metadata: metadata as never, ...extra });
  await log('DOSSIER_ARCHIVE', { reference: 'P051-A', storageKey: 'users/x/pieces/secret.pdf', password: 'x', otp: '123456', declarationSoupcon: 'confidentiel' });
  await log('CAISSE_CREEE', { nom: 'Caisse', type: 'BANQUE', devise: 'XOF', identifiant: 'IBAN-CONFIDENTIEL', titulaire: 'T', idempotence: { version: 1, resultat: { x: 1 } } }, { entityType: 'Caisse', dossierId: undefined });
  await log('ACTION_INCONNUE', { reference: 'ne-doit-pas-sortir' });
  await log('DOSSIER_CREE', { reference: 'x'.repeat(500) });
  const page = (await journal.findAll(id.principal, { limit: '50' })) as any;
  const byAction = (action: string) => page.items.find((r: any) => r.action === action);
  assert.deepEqual(byAction('DOSSIER_ARCHIVE').metadata, { reference: 'P051-A' });
  assert.equal(byAction('ACTION_INCONNUE').metadata, null, 'action hors liste : aucune métadonnée');
  assert.equal(byAction('DOSSIER_CREE').metadata, null, 'valeur trop longue écartée');
  const serialized = JSON.stringify(page);
  for (const forbidden of ['storageKey', 'secret.pdf', 'password', '123456', 'confidentiel', 'IBAN-CONFIDENTIEL', 'idempotence', 'ne-doit-pas-sortir']) assert.ok(!serialized.includes(forbidden), forbidden);
  const finance = (await journal.findFinance(id.principal, { limit: '50' })) as any;
  assert.deepEqual(finance.items.find((r: any) => r.action === 'CAISSE_CREEE').metadata, { nom: 'Caisse', type: 'BANQUE', devise: 'XOF' });
  const personal = (await journal.findPersonal(id.principal, { limit: '50' })) as any;
  assert.deepEqual(personal.items.find((r: any) => r.action === 'DOSSIER_ARCHIVE').metadata, { reference: 'P051-A' });
  const exported = (await journal.exportGeneral(id.principal)) as any;
  assert.ok(!/storageKey|password|IBAN/.test(exported.csv), 'export sans métadonnées');
  assert.ok(page.pagination && 'hasMore' in page.pagination, 'pagination préservée');
});

test('PG — journal : UPDATE, DELETE et TRUNCATE refusés au niveau de la base ; l’insertion reste possible', async () => {
  const entry = await activityLog.log({ userId: id.principal, action: 'DOSSIER_MODIFIE', entityType: 'Dossier', entityId: dossierA, dossierId: dossierA, metadata: { reference: 'P051-A' } });
  const refused = async (sql: string, ...params: unknown[]) => assert.rejects(prisma.$executeRawUnsafe(sql, ...params), /append-only/, sql);
  await refused('UPDATE "ActivityLog" SET "action" = \'X\' WHERE "userId" = $1', id.principal);
  await refused('UPDATE "ActivityLog" SET metadata = NULL');
  await refused('DELETE FROM "ActivityLog" WHERE "userId" = $1', id.principal);
  await refused('TRUNCATE "ActivityLog"');
  await refused('TRUNCATE "Dossier" CASCADE');
  await refused('DELETE FROM "Dossier" WHERE "id" = $1', dossierA);
  await assert.rejects(prisma.user.delete({ where: { id: id.principal } }), /./, 'un utilisateur ayant écrit au journal reste non supprimable');
  assert.equal(await prisma.activityLog.count({ where: { userId: id.principal } }) > 0, true);
  const after = await activityLog.log({ userId: id.principal, action: 'DOSSIER_MODIFIE', entityType: 'Dossier', entityId: dossierA, dossierId: dossierA });
  assert.ok(after || entry, 'les écritures légitimes continuent de fonctionner');
  await prisma.activityLog.createMany({ data: [{ userId: id.principal, action: 'CLIENT_CREE', entityType: 'Client', entityId: clientA, metadata: { importId: 'x' } }] });
});

// ------------------------------------------------------------------------------------------------ pièces et stockage
test('PG — pièces administratives : taille obligatoire et signée, propriété, aucune suppression d’objet historique', async () => {
  const signed: { key: string; type: string; size: number }[] = [];
  const s3 = {
    getUserPieceUploadUrl: async (key: string, type: string, size: number) => { signed.push({ key, type, size }); return `https://signed.test/${key}`; },
    getDocumentObjectInfo: async () => ({ taille: 100, type: 'application/pdf' }),
    deleteObject: async () => { throw new Error('jamais'); },
  };
  const pieces = new UserPiecesService(prisma, s3 as never, activityLog, authorization);
  const body = (extra: Record<string, unknown> = {}) => ({ filename: 'a.pdf', contentType: 'application/pdf', taille: 100, ...extra }) as never;
  const result = (await pieces.presignUpload(id.JURISTE, id.JURISTE, body())) as any;
  assert.match(result.storageKey, new RegExp(`^users/${id.JURISTE}/pieces/[0-9a-f-]{36}\\.pdf$`));
  assert.deepEqual(signed.at(-1), { key: result.storageKey, type: 'application/pdf', size: 100 }, 'la taille annoncée est celle qui est signée');
  assert.equal(await code(pieces.presignUpload(id.JURISTE, id.JURISTE, body({ taille: undefined }))), 400, 'taille obligatoire');
  assert.equal(await code(pieces.presignUpload(id.JURISTE, id.JURISTE, body({ taille: 10 * 1024 * 1024 + 1 }))), 400);
  assert.equal(await code(pieces.presignUpload(id.JURISTE, id.JURISTE, body({ taille: 0 }))), 400);
  assert.equal(await code(pieces.presignUpload(id.JURISTE, id.JURISTE, body({ contentType: 'text/html' }))), 400);
  assert.equal(await code(pieces.presignUpload(id.JURISTE, id.SECRETARIAT, body())), 403, 'jamais pour autrui');
  assert.equal(signed.length, 1);
  // Référence arbitraire ou d’un autre propriétaire : refusée ; enregistrement unique.
  assert.equal(await code(pieces.create(id.JURISTE, id.JURISTE, { url: 'users/autre/pieces/x.pdf', type: 'AUTRE', nom: 'n' } as never)), 400);
  assert.equal(await code(pieces.create(id.JURISTE, id.JURISTE, { url: result.storageKey.replace(id.JURISTE, id.SECRETARIAT), type: 'AUTRE', nom: 'n' } as never)), 400);
  assert.equal(await code(pieces.create(id.JURISTE, id.JURISTE, { url: result.storageKey, type: 'AUTRE', nom: 'n' } as never)), 'ok');
  assert.equal(await code(pieces.create(id.JURISTE, id.JURISTE, { url: result.storageKey, type: 'AUTRE', nom: 'n' } as never)), 409, 'doublon');
});

test('PG — purge des envois abandonnés : clés générées, anciennes, non référencées — jamais un fichier historique ou référencé', async () => {
  const uuid = () => randomUUID();
  const old = new Date(Date.now() - 48 * 3_600_000), recent = new Date();
  const referenced = `users/${id.JURISTE}/pieces/${uuid()}.pdf`;
  await prisma.pieceUtilisateur.create({ data: { userId: id.JURISTE, type: 'AUTRE', nom: 'ref', url: referenced } as never });
  const abandoned = `users/${id.JURISTE}/pieces/${uuid()}.pdf`;
  const objects = [
    { Key: abandoned, LastModified: old },
    { Key: referenced, LastModified: old },
    { Key: `users/${id.JURISTE}/pieces/${uuid()}.pdf`, LastModified: recent },
    { Key: `users/${id.JURISTE}/pieces/${uuid()}-historique.pdf`, LastModified: old },
    { Key: `users/${id.JURISTE}/autre/${uuid()}.pdf`, LastModified: old },
    { Key: `user-contracts/v1/abc/${uuid()}.pdf`, LastModified: old },
  ];
  const deleted: string[] = [];
  const { S3Service } = await import('../src/common/s3/s3.service');
  const s3 = new S3Service() as any;
  s3.client = { send: async (command: any) => command.constructor.name === 'ListObjectsV2Command' ? { Contents: objects, IsTruncated: false } : (deleted.push(command.input.Key), {}) };
  const removed = await purgeAbandonedUserPieces(s3, prisma);
  assert.equal(removed, 1);
  assert.deepEqual(deleted, [abandoned]);
});

// ------------------------------------------------------------------------------------------------ limitation de débit persistante
test('PG — recherche de sanctions : limite persistante (429 + Retry-After), par utilisateur et par adresse, partagée entre instances', async () => {
  const limits = readAuthRateLimits({ AUTH_RATE_LIMIT_SANCTION_SEARCH_ACCOUNT: '3/60', AUTH_RATE_LIMIT_SANCTION_SEARCH_IP: '100/60' });
  const crypto = new LoginOtpCrypto(new LoginOtpKeyring(process.env as never));
  const make = () => new SanctionSearchRateLimitGuard(new AuthRateLimiter(prisma, crypto, limits, systemClock));
  const headers: Record<string, string> = {};
  const context = (userId: string, address = '10.0.0.7') => ({
    switchToHttp: () => ({
      getRequest: () => ({ user: { id: userId }, headers: {}, socket: { remoteAddress: address }, method: 'GET', originalUrl: '/personnes-suivies' }),
      getResponse: () => ({ setHeader: (name: string, value: string) => { headers[name] = value; } }),
    }),
  }) as never;
  const first = make(), second = make();   // deux « instances » : l'état est en base
  for (let i = 0; i < 3; i += 1) assert.equal(await (i % 2 ? second : first).canActivate(context(id.avocat)), true);
  const blocked: any = await first.canActivate(context(id.avocat)).catch(e => e);
  assert.ok(blocked instanceof HttpException && blocked.getStatus() === 429);
  assert.ok(Number(headers['Retry-After']) >= 1);
  assert.equal((await second.canActivate(context(id.avocat)).catch(e => e) as any).getStatus?.(), 429, 'une autre instance applique la même limite');
  assert.equal(await first.canActivate(context(id.avocat2)), true, 'un autre utilisateur n’est pas bloqué');
});

// ------------------------------------------------------------------------------------------------ PERM-05.2
test('PG — purge et enregistrement simultanés d’un même envoi : jamais un enregistrement sans fichier', async () => {
  const { S3Service } = await import('../src/common/s3/s3.service');
  const old = new Date(Date.now() - 48 * 3600_000);
  for (let round = 0; round < 10; round += 1) {
    const key = `users/${id.JURISTE}/pieces/${randomUUID()}.pdf`;
    const stored = new Set([key]);
    const s3 = new S3Service() as any;
    s3.client = { send: async (command: any) => command.constructor.name === 'ListObjectsV2Command'
      ? { Contents: [{ Key: key, LastModified: old }], IsTruncated: false }
      : (stored.delete(command.input.Key), {}) };
    const pieces = new UserPiecesService(prisma, {
      getDocumentObjectInfo: async (k: string) => { if (!stored.has(k)) throw new Error('absent'); return { taille: 10, type: 'application/pdf' }; },
      deleteObject: async (k: string) => { stored.delete(k); },
    } as never, activityLog, authorization);
    const register = pieces.create(id.JURISTE, id.JURISTE, { type: 'CNI' as never, nom: 'x.pdf', url: key });
    const purge = purgeAbandonedUserPieces(s3, prisma);
    const [registered] = await Promise.allSettled([round % 2 ? register : new Promise(r => setTimeout(r, 5)).then(() => register), purge]);
    const recorded = !!await prisma.pieceUtilisateur.findFirst({ where: { url: key }, select: { id: true } });
    assert.equal(recorded, registered.status === 'fulfilled', `tour ${round}`);
    assert.equal(stored.has(key), recorded, `tour ${round} : le fichier existe exactement quand il est enregistré`);
  }
});

test('PG — références historiques en doublon : conservées, et l’objet partagé n’est supprimé qu’avec la dernière référence', async () => {
  const key = `users/${id.JURISTE}/pieces/${randomUUID()}-ancien.pdf`;
  const before = new Date('2026-01-10T00:00:00Z');                       // avant l'index partiel : doublons tolérés
  const rows: { id: string }[] = [];
  for (let i = 0; i < 2; i += 1) rows.push(await prisma.pieceUtilisateur.create({ data: { userId: id.JURISTE, type: 'CNI' as never, nom: 'ancien.pdf', url: key, createdAt: before } }));
  const deleted: string[] = [];
  const pieces = new UserPiecesService(prisma, { deleteObject: async (k: string) => { deleted.push(k); } } as never, activityLog, authorization);
  await pieces.remove(id.JURISTE, id.JURISTE, rows[0].id);
  assert.deepEqual(deleted, [], 'une autre fiche référence encore le fichier');
  assert.equal(await prisma.pieceUtilisateur.count({ where: { url: key } }), 1, 'l’autre fiche est intacte');
  await pieces.remove(id.JURISTE, id.JURISTE, rows[1].id);
  assert.deepEqual(deleted, [key]);
});

test('PG — capacités financières : identiques à ce que le serveur applique, profil par profil', async () => {
  const actions = {
    financeLedger: PERMISSIONS.FINANCE_DOSSIER_LEDGER_READ, invoiceCreate: PERMISSIONS.INVOICE_CREATE,
    paymentCreate: PERMISSIONS.INVOICE_PAYMENT_CREATE, provisionCreate: PERMISSIONS.PROVISION_CREATE,
    expenseCreate: PERMISSIONS.FINANCE_DOSSIER_EXPENSE_CREATE,
  } as const;
  for (const profile of ['principal', 'avocat', 'avocatCollab', 'avocat2', 'delegue', ...ROLES]) {
    const actor = await authorization.actor(id[profile]);
    const capabilities = authorization.dossierCapabilities(actor, await authorization.dossierContext(dossierA));
    for (const [name, permission] of Object.entries(actions)) {
      const enforced = await authorization.assertFinanceOnDossier(actor, permission, dossierA).then(() => true, () => false);
      assert.equal((capabilities as Record<string, boolean>)[name], enforced, `${profile} ${name}`);
    }
  }
});

test('PG — sélecteurs : un dossierId mal formé est refusé, jamais ignoré', async () => {
  const controller = new UsersController(users, {} as never, {} as never, authorization);
  for (const bad of ['', 'x'.repeat(65), ['a', 'b'] as unknown as string]) {
    assert.throws(() => controller.selection({ id: id.avocat } as never, 'task-assignee', bad), /Dossier invalide/);
  }
  assert.equal(await code(controller.selection({ id: id.avocat } as never, 'task-assignee', dossierA)), 'ok');
});
