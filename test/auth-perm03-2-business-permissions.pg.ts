// PERM-03.2 — permissions juridiques et opérationnelles sur une VRAIE base PostgreSQL jetable ; stockage simulé (aucun accès R2).
// NEVER point it at Neon. Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-perm03-2-business-permissions.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { ActivityJournalService } from '../src/modules/activity-log/activity-journal.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { ClientsService } from '../src/modules/clients/clients.service';
import { DocumentsService } from '../src/modules/documents/documents.service';
import { EvenementsService } from '../src/modules/evenements/evenements.service';
import { TasksService } from '../src/modules/tasks/tasks.service';
import { SanctionsService } from '../src/modules/sanctions/sanctions.service';
import { authzFor } from './helpers/authz';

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
  async deleteObject() { throw new Error('PERM-03.2 : aucune suppression R2 attendue'); },
};
const documents = new DocumentsService(prisma, fakeS3 as any, activityLog, authorization);
const events = new EvenementsService(prisma, activityLog, authorization);
const tasks = new TasksService(prisma, authorization);
const sanctions = new SanctionsService(prisma, {} as any, authorization);

const ROLES = ['COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'COMPTABLE', 'ARCHIVISTE', 'SECRETARIAT'] as const;
const id: Record<string, string> = {};
let clientA = '', clientB = '', dossierA = '', dossierB = '', docA = '';
const mk = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@perm032.test`, passwordHash: 'x', role: role as any } });
const code = async (promise: Promise<unknown>) => { try { await promise; return 'ok'; } catch (e: any) { return e?.getStatus?.() ?? String(e); } };
const dossier = (reference: string, clientId: string, responsable: string) =>
  prisma.dossier.create({ data: { reference, clientId, avocatResponsableId: responsable, natureAffaire: 'Conseil', typeDossier: 'CIVIL', statut: 'EN_COURS' } as any });
const assign = (dossierId: string, userId: string) => prisma.dossierCollaborateur.create({ data: { dossierId, userId } as any });

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  id.principal = (await mk('AVOCAT', 'principal')).id;
  id.avocat = (await mk('AVOCAT', 'avocat-ordinaire')).id;       // responsable du dossier A
  id.avocat2 = (await mk('AVOCAT', 'avocat-etranger')).id;        // affecté à aucun dossier
  for (const role of ROLES) id[role] = (await mk(role, role.toLowerCase())).id;
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: id.principal, version: 1, designationReference: 'PERM-03-2-TEST' } });
  clientA = (await prisma.client.create({ data: { type: 'PARTICULIER', nom: 'Client A' } as any })).id;
  clientB = (await prisma.client.create({ data: { type: 'PARTICULIER', nom: 'Client B' } as any })).id;
  dossierA = (await dossier('P032-A', clientA, id.avocat)).id;
  dossierB = (await dossier('P032-B', clientB, id.principal)).id;
  await assign(dossierA, id.JURISTE);
  docA = (await prisma.document.create({ data: { nom: 'a.pdf', dossierId: dossierA, storageKey: `dossiers/${dossierA}/${randomUUID()}`, taille: 10, type: 'application/pdf', visibilite: 'INTERNE', uploadedById: id.avocat } as any })).id;
});
after(async () => { await prisma.$disconnect(); });

test('PG — dossiers : lecture globale du principal, les autres uniquement leurs dossiers affectés', async () => {
  const visible = async (user: string) => (await dossiers.findAll(user) as any[]).map(d => d.id).sort();
  assert.deepEqual(await visible(id.principal), [dossierA, dossierB].sort());
  assert.deepEqual(await visible(id.avocat), [dossierA]);
  assert.deepEqual(await visible(id.JURISTE), [dossierA]);
  for (const profile of ['avocat2', 'COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'COMPTABLE', 'ARCHIVISTE', 'SECRETARIAT']) assert.deepEqual(await visible(id[profile]), [], profile);
  // Accès horizontal par identifiant : dossier non affecté = 404 (existence non révélée).
  assert.equal(await code(dossiers.findOne(dossierB, id.avocat)), 404);
  assert.equal(await code(dossiers.findOne(dossierA, id.avocat2)), 404);
  assert.equal(await code(dossiers.findOne(dossierA, id.avocat)), 'ok');
});

test('PG — dossiers : champs limités du juriste affecté, clôture et affectations réservées', async () => {
  // Le juriste affecté peut modifier un champ opérationnel mais ni le responsable, ni les affectations, ni la clôture.
  assert.equal(await code(dossiers.update(dossierA, { natureAffaire: 'Conseil juridique' } as any, id.JURISTE)), 'ok');
  assert.equal(await code(dossiers.update(dossierA, { avocatResponsableId: id.avocat2 } as any, id.JURISTE)), 403);
  assert.equal(await code(dossiers.update(dossierA, { statut: 'CLOTURE' } as any, id.JURISTE)), 403);
  assert.equal(await code(dossiers.update(dossierA, { clientId: clientB } as any, id.JURISTE)), 403);
  // Non affecté : 404 ; le comptable et le secrétariat n’ont aucun droit de modification.
  assert.equal(await code(dossiers.update(dossierA, { natureAffaire: 'X' } as any, id.avocat2)), 404);
  assert.equal(await code(dossiers.update(dossierA, { natureAffaire: 'X' } as any, id.SECRETARIAT)), 404);
  // Le responsable pilote les affectations ; le responsable doit rester un avocat actif.
  assert.equal(await code(dossiers.update(dossierA, { avocatResponsableId: id.COMPTABLE } as any, id.avocat)), 400);
  const stillAvocat = await prisma.dossier.findUniqueOrThrow({ where: { id: dossierA }, select: { avocatResponsableId: true } });
  assert.equal(stillAvocat.avocatResponsableId, id.avocat);
});

test('PG — dossiers : archivage réservé au principal, aux avocats et archivistes dans leur périmètre', async () => {
  assert.equal(await code(dossiers.archive(dossierA, id.SECRETARIAT)), 404);
  assert.equal(await code(dossiers.archive(dossierA, id.avocat2)), 404);
  assert.equal(await code(dossiers.archive(dossierA, id.JURISTE)), 403);
});

test('PG — historique d’un dossier : principal et avocats affectés seulement', async () => {
  assert.equal(await code(dossiers.assertHistoryAccess(dossierA, id.principal)), 'ok');
  assert.equal(await code(dossiers.assertHistoryAccess(dossierA, id.avocat)), 'ok');
  assert.equal(await code(dossiers.assertHistoryAccess(dossierA, id.JURISTE)), 403);
  assert.equal(await code(dossiers.assertHistoryAccess(dossierA, id.avocat2)), 404);
});

test('PG — clients : lecture globale (principal, comptable, secrétariat), avocat = clients de ses dossiers, relations filtrées', async () => {
  const names = async (user: string) => (await clients.findAll(user) as any[]).map(c => c.id).sort();
  for (const profile of ['principal', 'COMPTABLE', 'SECRETARIAT']) assert.deepEqual(await names(id[profile]), [clientA, clientB].sort(), profile);
  assert.deepEqual(await names(id.avocat), [clientA]);
  assert.deepEqual(await names(id.avocat2), []);
  assert.equal(await code(clients.findOne(clientB, id.avocat)), 404);
  const own = await clients.findOne(clientA, id.avocat) as any;
  assert.ok((own.dossiers ?? []).every((d: any) => d.id === dossierA), 'relation dossiers filtrée');
});

test('PG — clients : créateur avant rattachement, règle d’affectation ensuite', async () => {
  const created = await clients.create({ type: 'PARTICULIER', nom: 'Créé par avocat2' } as any, id.avocat2) as any;
  const row = await prisma.client.findUniqueOrThrow({ where: { id: created.id }, select: { createdById: true } });
  assert.equal(row.createdById, id.avocat2);
  assert.equal(await code(clients.findOne(created.id, id.avocat2)), 'ok', 'créateur non rattaché : accès');
  assert.equal(await code(clients.findOne(created.id, id.avocat)), 404, 'autre avocat : aucun accès');
  await dossier('P032-C', created.id, id.avocat);
  assert.equal(await code(clients.findOne(created.id, id.avocat2)), 404, 'rattaché à un dossier d’autrui : le créateur perd l’accès');
  assert.equal(await code(clients.findOne(created.id, id.avocat)), 'ok');
});

test('PG — livre des paiements : principal et comptable global, avocat affecté, jamais le secrétariat', async () => {
  assert.equal(await code(clients.getLivrePaiements(clientA, {}, id.principal)), 'ok');
  assert.equal(await code(clients.getLivrePaiements(clientA, {}, id.COMPTABLE)), 'ok');
  assert.equal(await code(clients.getLivrePaiements(clientA, {}, id.avocat)), 'ok');
  assert.equal(await code(clients.getLivrePaiements(clientB, {}, id.avocat)), 404);
  assert.equal(await code(clients.getLivrePaiements(clientA, {}, id.SECRETARIAT)), 403);
  assert.equal(await code(clients.getLivrePaiements(clientA, {}, id.JURISTE)), 403);
});

test('PG — documents : lecture/dépôt selon l’affectation, corbeille et restauration réservées principal + responsable, objet R2 conservé', async () => {
  assert.equal(await code(documents.getDownloadUrl(docA, id.principal)), 'ok');
  assert.equal(await code(documents.getDownloadUrl(docA, id.JURISTE)), 'ok');
  assert.equal(await code(documents.getDownloadUrl(docA, id.avocat2)), 404);
  assert.equal(await code(documents.getViewUrl(docA, id.SECRETARIAT)), 404);
  // Suppression logique : l’avocat affecté non responsable (juriste) est refusé.
  assert.equal(await code(documents.remove(docA, id.JURISTE)), 403);
  assert.equal(await code(documents.remove(docA, id.avocat2)), 404);
  assert.equal(await code(documents.remove(docA, id.avocat)), 'ok');            // responsable ; deleteObject jamais appelé
  const live = await documents.findAll(dossierA, id.principal) as any[];
  assert.ok(!live.some(d => d.id === docA), 'exclu des listes');
  assert.equal(await code(documents.getDownloadUrl(docA, id.principal)), 404, 'exclu des téléchargements');
  const trash = await documents.findTrash(dossierA, id.principal) as any[];
  assert.ok(trash.some(d => d.id === docA));
  assert.equal(await code(documents.findTrash(dossierA, id.JURISTE)), 403);
  assert.equal(await code(documents.restore(docA, id.JURISTE)), 403);
  assert.equal(await code(documents.restore(docA, id.principal)), 'ok');
  assert.equal(await code(documents.getDownloadUrl(docA, id.JURISTE)), 'ok');
  const actions = (await prisma.activityLog.findMany({ where: { entityId: docA }, select: { action: true } })).map(r => r.action);
  for (const a of ['DOCUMENT_TELECHARGE', 'DOCUMENT_MIS_A_LA_CORBEILLE', 'DOCUMENT_RESTAURE']) assert.ok(actions.includes(a), a);
  assert.equal(await prisma.document.count({ where: { id: docA } }), 1, 'aucune purge');
});

test('PG — événements : lecture par participation, modification séparée, dossier = affectation / responsable', async () => {
  const general = await events.create({ title: 'Réunion', start: new Date().toISOString(), eventType: 'AUTRE', participantIds: [id.JURISTE] } as any, id.avocat) as any;
  assert.equal(await code(events.findOne(general.id, id.avocat)), 'ok', 'créateur participant');
  assert.equal(await code(events.findOne(general.id, id.JURISTE)), 'ok', 'participant');
  assert.equal(await code(events.findOne(general.id, id.COMPTABLE)), 404, 'non participant');
  assert.equal(await code(events.findOne(general.id, id.principal)), 'ok', 'le principal lit les événements généraux');
  assert.equal(await code(events.findOne(general.id, id.avocat2)), 404, 'un avocat non participant ne les lit pas');
  // Modification sans participation : avocats et secrétariat, pas le comptable ni le juriste.
  assert.equal(await code(events.update(general.id, { title: 'Réunion 2' } as any, id.SECRETARIAT)), 'ok');
  assert.equal(await code(events.update(general.id, { title: 'X' } as any, id.COMPTABLE)), 404);
  assert.equal(await code(events.update(general.id, { title: 'X' } as any, id.JURISTE)), 403);
  // Événement de dossier : créer = affecté, modifier = principal ou responsable.
  assert.equal(await code(events.create({ title: 'Audience', start: new Date().toISOString(), eventType: 'AUDIENCE', dossierId: dossierA } as any, id.avocat2)), 404);
  const audience = await events.create({ title: 'Audience', start: new Date().toISOString(), eventType: 'AUDIENCE', dossierId: dossierA } as any, id.JURISTE) as any;
  assert.equal(await code(events.update(audience.id, { title: 'Audience 2' } as any, id.JURISTE)), 403);
  assert.equal(await code(events.update(audience.id, { title: 'Audience 2' } as any, id.avocat)), 'ok');
  // Déplacement vers un dossier non autorisé interdit.
  assert.notEqual(await code(events.update(audience.id, { dossierId: dossierB } as any, id.avocat)), 'ok');
  assert.equal(await code(events.remove(audience.id, id.JURISTE)), 403);
  assert.equal(await code(events.remove(audience.id, id.principal)), 'ok');
});

test('PG — tâches : l’attribution n’ouvre jamais le dossier ; retrait d’affectation = tâche à réaffecter', async () => {
  // Attribution d’une tâche de dossier à quelqu’un sans accès au dossier : refusée.
  assert.notEqual(await code(tasks.create({ titre: 'T1', assigneAId: id.avocat2, dossierId: dossierA, priorite: 'NORMALE' } as any, id.avocat)), 'ok');
  // Tâche personnelle pour soi : toujours permise.
  assert.equal(await code(tasks.create({ titre: 'Perso', assigneAId: id.COMPTABLE, priorite: 'NORMALE' } as any, id.COMPTABLE)), 'ok');
  // Responsable → juriste affecté.
  const task = await tasks.create({ titre: 'T2', assigneAId: id.JURISTE, dossierId: dossierA, priorite: 'NORMALE' } as any, id.avocat) as any;
  assert.equal(((await tasks.findAll(id.JURISTE)) as any[]).some(t => t.id === task.id), true);
  // Statut seul pour le destinataire.
  assert.equal(await code(tasks.updateStatus(task.id, 'EN_COURS', id.JURISTE)), 'ok');
  assert.equal(await code(tasks.update(task.id, { titre: 'Renommée' } as any, id.JURISTE)), 403);
  // Retrait d’affectation : le juriste perd la tâche immédiatement, le responsable la voit signalée.
  await prisma.dossierCollaborateur.deleteMany({ where: { dossierId: dossierA, userId: id.JURISTE } });
  assert.equal(((await tasks.findAll(id.JURISTE)) as any[]).some(t => t.id === task.id), false);
  assert.equal(await code(tasks.findOne(task.id, id.JURISTE)), 404);
  const seen = ((await tasks.findAll(id.avocat)) as any[]).find(t => t.id === task.id);
  assert.equal(seen?.reaffectationRequise, true);
  // Lecture globale : principal seulement.
  assert.ok(((await tasks.findAll(id.principal)) as any[]).some(t => t.id === task.id));
  assert.equal(((await tasks.findAll(id.avocat2)) as any[]).some(t => t.id === task.id), false);
});

test('PG — journal d’activité : un avocat ordinaire ne lit pas l’historique d’un dossier non affecté', async () => {
  assert.notEqual(await code(journal.findAll(id.avocat, { dossierId: dossierB })), 'ok');
});

test('PG — sanctions : registre au principal, recherche exacte pour les avocats, alerte sans dossier réservée au principal, jamais d’accès aux autres rôles', async () => {
  const person = await prisma.personneSuivie.create({ data: { nature: 'PHYSIQUE', nom: 'Jean Registre Test', createdById: id.principal } });
  const linked = await prisma.personneSuivie.create({ data: { nature: 'PHYSIQUE', nom: 'Marie Liee Test', createdById: id.principal } });
  await prisma.dossierPersonne.create({ data: { dossierId: dossierA, personneId: linked.id, qualite: 'CLIENT', createdById: id.principal } });
  const list = (user: string, recherche?: string) => sanctions.listPersonnes(user, { recherche, page: 1, limit: 20 } as any);
  assert.equal(await code(list(id.principal)), 'ok', 'registre complet');
  assert.ok(((await list(id.principal)) as any).items.length >= 2);
  // Un avocat ne peut pas reconstituer le registre : terme partiel / vide refusé, exact accepté sans détails.
  assert.equal(await code(list(id.avocat2)), 400);
  assert.equal(((await list(id.avocat2, 'Jean')) as any).items.length, 0, 'terme partiel : aucun résultat (correspondance exacte seulement)');
  const exact = await list(id.avocat2, 'Jean Registre Test') as any;
  assert.equal(exact.items.length, 1);
  assert.equal(exact.items[0].consultable, false, 'personne sans dossier : consultable par le principal seulement');
  const exactLinked = await list(id.avocat, 'Marie Liee Test') as any;
  assert.equal(exactLinked.items[0].consultable, true, 'avocat affecté au dossier lié');
  assert.equal(((await list(id.avocat2, 'Marie Liee Test')) as any).items[0].consultable, false);
  // Détail : non lié = principal seulement ; lié = principal + avocats affectés.
  assert.notEqual(await code(sanctions.getPersonne(id.avocat2, person.id)), 'ok');
  assert.notEqual(await code(sanctions.getPersonne(id.avocat, person.id)), 'ok');
  assert.equal(await code(sanctions.getPersonne(id.principal, person.id)), 'ok');
  assert.equal(await code(sanctions.getPersonne(id.avocat, linked.id)), 'ok');
  assert.notEqual(await code(sanctions.getPersonne(id.avocat2, linked.id)), 'ok');
  // Autres rôles : aucune recherche ni lecture.
  for (const role of ROLES) assert.notEqual(await code(list(id[role], 'Jean Registre Test')), 'ok', role);
});

test('PG — soupçon / déclaration : champs masqués hors principal et avocat responsable, jamais dans le journal', async () => {
  await assign(dossierA, id.JURISTE).catch(() => undefined); // réaffecté (retiré par le test des tâches)
  await prisma.dossier.update({ where: { id: dossierA }, data: { kycSoupcon: true, declarationSoupcon: 'SECRET-DECLARATION-XYZ' } as any });
  const seen = async (user: string) => JSON.stringify(await dossiers.findOne(dossierA, user));
  assert.ok((await seen(id.principal)).includes('SECRET-DECLARATION-XYZ'));
  assert.ok((await seen(id.avocat)).includes('SECRET-DECLARATION-XYZ'), 'avocat responsable');
  assert.ok(!(await seen(id.JURISTE)).includes('SECRET-DECLARATION-XYZ'), 'juriste affecté : masqué');
  const logs = JSON.stringify(await prisma.activityLog.findMany({ select: { metadata: true, action: true } }));
  assert.ok(!logs.includes('SECRET-DECLARATION-XYZ'), 'jamais dans le journal général');
  assert.notEqual(await code(dossiers.update(dossierA, { declarationSoupcon: 'autre' } as any, id.JURISTE)), 'ok');
});

test('PG — Google Agenda strictement personnel : aucune lecture de l’agenda d’un tiers, même par le principal (code source)', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const dir = 'src/modules/google-calendar';
  const text = readdirSync(dir).filter(f => f.endsWith('.ts') && !f.includes('spec')).map(f => readFileSync(`${dir}/${f}`, 'utf8')).join(' ');
  assert.ok(!/userId\s*:\s*(dto|query|params)\./.test(text), 'aucun userId fourni par le client');
});
