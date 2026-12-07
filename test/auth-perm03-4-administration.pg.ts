// PERM-03.4 — administration, supervision et finalisation Backend, sur une VRAIE base PostgreSQL jetable ; stockage simulé (aucun accès R2).
// NEVER point it at Neon. Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-perm03-4-administration.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { ActivityJournalService } from '../src/modules/activity-log/activity-journal.service';
import { AuthorizationService } from '../src/common/authorization/authorization.service';
import { ABSOLUTE_PROHIBITIONS, PERMISSIONS } from '../src/common/authorization/permissions';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { UsersService } from '../src/modules/users/users.service';
import { UserAdministrationService } from '../src/modules/users/user-administration.service';
import { UserContractsService } from '../src/modules/users/user-contracts.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { PaiementsService } from '../src/modules/paiements/paiements.service';
import { RecusService } from '../src/modules/recus/recus.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';
import { TasksService } from '../src/modules/tasks/tasks.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { PermissionsContractService } from '../src/modules/permissions/permissions.service';
import { GoogleCalendarService } from '../src/modules/google-calendar/google-calendar.service';
import { ClientImportService } from '../src/modules/clients/import/client-import.service';
import { OPERATIONAL_DOSSIER_FIELDS, GOVERNED_DOSSIER_FIELDS, KYC_DOSSIER_FIELDS, uncoveredUpdateFields } from '../src/modules/dossiers/dossier-field-policy';
import { S3Service } from '../src/common/s3/s3.service';
import { FinancialDataGuard } from '../src/common/guards/financial-data.guard';
import { authzFor } from './helpers/authz';

const prisma = new PrismaService();
const authz: AuthorizationService = authzFor(prisma);
const invitationAuthz = new InvitationAuthorizationService(prisma);
const activityLog = new ActivityLogService(prisma);
const journal = new ActivityJournalService(prisma, authz, activityLog);
const users = new UsersService(prisma, authz);
const notifications = new NotificationsService(prisma);
const dossiers = new DossiersService(prisma, activityLog, authz, notifications);
const tasks = new TasksService(prisma, authz, notifications);
const dashboard = new DashboardService(prisma, authz);
const finance = new FinanceService(prisma, activityLog, authz);
const permissionsContract = new PermissionsContractService(authz, invitationAuthz);
const calendar = new GoogleCalendarService(prisma);
const importer = new ClientImportService(prisma, authz);

const revocations: { userId: string; reason: string }[] = [];
const spy = { async revokeAllForUser(userId: string, reason: string) { revocations.push({ userId, reason }); return 1; } };
const administration = new UserAdministrationService(prisma, invitationAuthz, spy as never, spy as never, activityLog);

const objects = new Map<string, Buffer>();
const fakeS3 = {
  async putUserContract(key: string, body: Buffer) { objects.set(key, body); },
  async getUserContractReadUrl(key: string, filename: string, preview: boolean) { return `https://signed.test/${key}?preview=${preview}`; },
  async discardUncommittedUserContract(key: string) { objects.delete(key); },
};
const contracts = new UserContractsService(prisma, fakeS3 as unknown as S3Service, activityLog, authz);
const pdf = (marker = randomUUID()) => Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Marker (${marker}) >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, 'latin1');
const file = (buffer: Buffer) => ({ buffer, size: buffer.length, mimetype: 'application/pdf', originalname: 'contrat.pdf' });

const PROFILES = ['principal', 'avocat', 'COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'COMPTABLE', 'ARCHIVISTE', 'SECRETARIAT'] as const;
const id: Record<string, string> = {};
let clientA = '', clientB = '', dossierA = '', dossierB = '';
const mk = (role: string, name: string, extra: object = {}) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@perm034.test`, passwordHash: 'x', role: role as any, ...extra } });
const code = async (promise: Promise<unknown>) => { try { await promise; return 'ok'; } catch (e: any) { return e?.getStatus?.() ?? String(e); } };
const dossier = (reference: string, clientId: string, responsable: string) =>
  prisma.dossier.create({ data: { reference, clientId, avocatResponsableId: responsable, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } as any });

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  id.principal = (await mk('AVOCAT', 'principal')).id;
  id.avocat = (await mk('AVOCAT', 'avocat-ordinaire')).id;
  id.avocatOther = (await mk('AVOCAT', 'avocat-etranger')).id;
  for (const role of PROFILES.slice(2)) id[role] = (await mk(role, role.toLowerCase())).id;
  id.inactif = (await mk('JURISTE', 'ancien-collaborateur', { active: false })).id;
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: id.principal, version: 1, designationReference: 'PERM-03-4-TEST' } });
  clientA = (await prisma.client.create({ data: { type: 'PARTICULIER', nom: 'Client A' } as any })).id;
  clientB = (await prisma.client.create({ data: { type: 'PARTICULIER', nom: 'Client B' } as any })).id;
  dossierA = (await dossier('P034-A', clientA, id.avocat)).id;
  dossierB = (await dossier('P034-B', clientB, id.principal)).id;
  await prisma.dossierCollaborateur.create({ data: { dossierId: dossierA, userId: id.JURISTE } as any });
});
after(async () => { await prisma.$disconnect(); });

// ------------------------------------------------------------------------------------------------ 1. aucun repli
test('PG — autorisation obligatoire : démarrage impossible sans AuthorizationService, aucun repli sur les rôles, permission inconnue refusée', async () => {
  // Tests run through tsx (no emitted decorator metadata): the boot guarantee is verified on the source — the constructor
  // dependency is REQUIRED (no `?`, no @Optional) — and on the modules, which must import the authorization module.
  const SERVICES: Record<string, string> = {
    'finance/finance.service': 'finance/finance.module', 'finance/finance-attachments.service': 'finance/finance.module', 'factures/factures.service': 'factures/factures.module',
    'paiements/paiements.service': 'paiements/paiements.module', 'recus/recus.service': 'recus/recus.module', 'provisions/provisions.service': 'provisions/provisions.module',
    'dossiers/dossiers.service': 'dossiers/dossiers.module', 'dashboard/dashboard.service': 'dashboard/dashboard.module', 'users/users.service': 'users/users.module',
    'users/user-contracts.service': 'users/users.module', 'activity-log/activity-journal.service': 'activity-log/activity-log.module', 'tasks/tasks.service': 'tasks/tasks.module',
    'clients/import/client-import.service': 'clients/clients.module', 'permissions/permissions.service': 'permissions/permissions.module',
  };
  for (const [service, module] of Object.entries(SERVICES)) {
    const source = readFileSync(`src/modules/${service}.ts`, 'utf8');
    assert.match(source, /private readonly authorization: (Invitation)?AuthorizationService/, `${service} : AuthorizationService requis`);
    assert.ok(!/authorization\?\s*:/.test(source), `${service} : injection facultative`);
    assert.ok(!/@Optional\(\)\s*private readonly authorization/.test(source), `${service} : @Optional authorization`);
    assert.ok(!/FinancePermissionService/.test(source.replace(/\/\/.*$/gm, '')), `${service} : ancien service de permissions`);
    assert.match(readFileSync(`src/modules/${module}.ts`, 'utf8'), /AuthorizationModule/, `${module} : importe le module d’autorisation (démarrage impossible sans lui)`);
  }
  // A service built without it never bypasses: the read fails instead of granting access.
  const unwired = new FinanceService(prisma, activityLog, undefined as never);
  await assert.rejects(unwired.findCaisses('COMPTABLE' as any, id.COMPTABLE), () => true);
  await assert.rejects(new DashboardService(prisma, undefined as never).getSummary(id.principal), () => true);
  const actor = await authz.actor(id.avocat);
  assert.equal(authz.can(actor, 'PERMISSION_INCONNUE' as never), false);
  assert.throws(() => authz.assert(actor, 'PERMISSION_INCONNUE' as never), (e: any) => e.getStatus() === 403);
  // No implicit privilege for AVOCAT; no bypass through a missing or forged context.
  assert.equal(await code(finance.getDashboard('AVOCAT' as any, id.avocat)), 403);
  assert.equal(await code(finance.findCaisses('AVOCAT' as any, id.avocat)), 403);
  assert.equal(await code(journal.findAll(id.avocat)), 403);
  assert.equal(await code(finance.findCaisses('COMPTABLE' as any)), 401);
  assert.equal(await code(finance.findCaisses('COMPTABLE' as any, 'utilisateur-forge')), 401);
  assert.equal(await code(finance.findCaisses('COMPTABLE' as any, id.inactif)), 401);
  // Financial route guards decide with the central authorization only.
  const guard = new FinancialDataGuard(authz);
  const ctx = (user: unknown) => ({ switchToHttp: () => ({ getRequest: () => ({ user }), getResponse: () => ({ setHeader() {} }) }) }) as never;
  assert.equal(await guard.canActivate(ctx({ id: id.COMPTABLE, role: 'JURISTE' })), true, 'le rôle du jeton ne compte pas : seule la base décide');
  assert.equal(await code(Promise.resolve(guard.canActivate(ctx({ id: id.JURISTE, role: 'COMPTABLE' }))).then(ok => { if (!ok) throw new HttpException('x', 403); })), 403);
});

// ------------------------------------------------------------------------------------------------ 2. annuaire et sélecteurs
test('PG — annuaire : principal, avocats et secrétariat seulement ; id, nom, rôle ; aucun compte inactif ; autres profils refusés', async () => {
  for (const who of ['principal', 'avocat', 'SECRETARIAT']) {
    const rows = (await users.directory(id[who])) as any[];
    assert.ok(rows.length >= 8, who);
    for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ['id', 'name', 'role'], who);
    assert.ok(!rows.some(row => row.id === id.inactif), 'aucun compte inactif dans les sélecteurs');
    assert.ok(!JSON.stringify(rows).includes('@perm034.test'), 'aucun e-mail');
  }
  for (const who of ['COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'COMPTABLE', 'ARCHIVISTE']) assert.equal(await code(users.directory(id[who])), 403, who);
  assert.equal(await code(users.directory(undefined)), 401);
  assert.equal(await code(users.directory(id.inactif)), 401);
});

test('PG — fiches administratives : principal seulement ; chacun lit et modifie SON profil (nom) sans toucher rôle ni statut', async () => {
  const admin = (await users.findAllAdmin(id.principal)) as any[];
  assert.ok(admin.some(row => row.id === id.inactif), 'le principal voit aussi les comptes inactifs');
  for (const who of PROFILES.slice(1)) {
    assert.equal(await code(users.findAllAdmin(id[who])), 403, who);
    assert.equal(await code(users.findOne(id[who], id.principal)), 403, `${who} ne lit pas la fiche du principal`);
    assert.equal(await code(users.findOne(id[who], id[who === 'avocat' ? 'JURISTE' : 'avocat'])), 403, `${who} ne lit pas la fiche d’un tiers`);
    assert.equal(await code(users.findOne(id[who], id[who])), 'ok', `${who} lit son propre profil`);
    assert.equal(await code(users.updateProfile(id[who], id[who === 'avocat' ? 'JURISTE' : 'avocat'], { name: 'Pirate' })), 403, `${who} ne modifie pas un tiers`);
    assert.equal(await code(users.updateProfile(id[who], id[who], { name: `Nom ${who}` })), 'ok');
    assert.equal(await code(users.update(id[who], id[who], { role: 'AVOCAT' } as never)), 403, 'pas de changement de rôle par le profil');
    assert.equal(await code(users.update(id[who], id[who], { active: false } as never)), 403);
  }
  assert.equal(await code(users.updateProfile(id.principal, id.JURISTE, { name: 'Nom administré' })), 'ok');
  const row = await prisma.user.findUniqueOrThrow({ where: { id: id.JURISTE } });
  assert.deepEqual([row.role, row.active], ['JURISTE', true]);
  assert.equal(await prisma.user.count({ where: { name: 'Pirate' } }), 0);
});

// ------------------------------------------------------------------------------------------------ 3. rôles, désactivation
test('PG — rôles et activation : principal seul ; le principal ne se modifie pas lui-même ; sessions révoquées ; aucune suppression d’utilisateur', async () => {
  const target = (await mk('JURISTE', 'cible-admin')).id;
  const before = await prisma.activityLog.count({ where: { action: 'ACCES_REFUSE' } });
  for (const who of PROFILES.slice(1)) {
    assert.equal(await code(administration.changeRole(id[who], target, 'COMPTABLE' as any)), 403, who);
    assert.equal(await code(administration.deactivate(id[who], target)), 403, who);
    assert.equal(await code(administration.reactivate(id[who], target)), 403, who);
  }
  assert.ok(await prisma.activityLog.count({ where: { action: 'ACCES_REFUSE' } }) > before, 'refus journalisés');
  const refusal = await prisma.activityLog.findFirstOrThrow({ where: { action: 'ACCES_REFUSE', entityId: target }, orderBy: { createdAt: 'desc' } });
  assert.ok(!JSON.stringify(refusal).match(/passwordHash|token|secret/i));
  // The principal cannot act on himself through the ordinary features.
  assert.notEqual(await code(administration.changeRole(id.principal, id.principal, 'COMPTABLE' as any)), 'ok');
  assert.notEqual(await code(administration.deactivate(id.principal, id.principal)), 'ok');
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: id.principal } })).role, 'AVOCAT');
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: id.principal } })).active, true);
  // Principal: role change, deactivation (sessions and challenges revoked), reactivation (nothing restored).
  assert.equal(await code(administration.changeRole(id.principal, target, 'COMPTABLE' as any)), 'ok');
  revocations.length = 0;
  assert.equal(await code(administration.deactivate(id.principal, target)), 'ok');
  assert.equal(revocations.filter(r => r.userId === target).length, 2, 'défis OTP et sessions révoqués');
  assert.equal(await code(users.directory(target)), 401, 'compte désactivé : plus aucun accès');
  assert.ok(!((await users.directory(id.principal)) as any[]).some(row => row.id === target), 'retiré des sélecteurs');
  assert.equal(await code(administration.reactivate(id.principal, target)), 'ok');
  assert.equal(await prisma.user.count({ where: { id: target } }), 1, 'jamais supprimé');
  // No permanent-deletion feature exists.
  for (const path of ['users.service', 'user-administration.service', 'users.controller']) {
    const source = readFileSync(`src/modules/users/${path}.ts`, 'utf8');
    assert.ok(!/user\.delete\(|user\.deleteMany\(|@Delete\(\s*(':id')?\s*\)/.test(source), `${path} : suppression d’utilisateur`);
  }
});

// ------------------------------------------------------------------------------------------------ 4. contrats
test('PG — contrats : ajout par le principal seul ; lecture par le principal et la personne concernée ; modification et suppression impossibles', async () => {
  const owner = id.AVOCAT_STAGIAIRE, other = id.ARCHIVISTE;
  const first = await contracts.upload(id.principal, owner, { intitule: 'Contrat de travail' }, file(pdf()));
  // Add: principal only (the person concerned and every other profile are refused, and the refusal is journalised).
  for (const who of PROFILES.slice(1)) assert.equal(await code(contracts.upload(id[who], owner, { intitule: 'Contrat X' }, file(pdf()))), 403, who);
  assert.equal(await code(contracts.prepareUpload(owner, owner, { intitule: 'Contrat X', taille: 1000 })), 403);
  assert.equal(await prisma.contratUtilisateurDocument.count({ where: { userId: owner } }), 1);
  // Read: principal and the person concerned only (personal consultation = the person as both actor and target).
  assert.deepEqual((await contracts.list(id.principal, owner)).map(c => c.id), [first.id]);
  assert.deepEqual((await contracts.list(owner, owner)).map(c => c.id), [first.id], 'consultation personnelle');
  const link: any = await contracts.access(owner, owner, first.id, 'view');
  assert.match(JSON.stringify(link), /signed\.test/);
  assert.ok(!JSON.stringify(await contracts.list(owner, owner)).includes('user-contracts/v1'), 'clé de stockage jamais exposée');
  for (const who of PROFILES.filter(p => p !== 'principal' && id[p] !== owner)) {
    assert.equal(await code(contracts.list(id[who], owner)), 403, `${who} liste`);
    assert.equal(await code(contracts.access(id[who], owner, first.id, 'view')), 403, `${who} accès`);
  }
  assert.equal(await code(contracts.access(other, other, first.id, 'view')), 404, 'contrat d’un tiers : introuvable par son identifiant');
  // Immutability, even for the principal: absolute prohibitions and no mutation method / route.
  const principal = await authz.actor(id.principal);
  for (const permission of [PERMISSIONS.USER_CONTRACT_UPDATE, PERMISSIONS.USER_CONTRACT_DELETE]) {
    assert.ok(ABSOLUTE_PROHIBITIONS.has(permission));
    assert.equal(authz.can(principal, permission), false);
  }
  const methods = Object.getOwnPropertyNames(UserContractsService.prototype);
  assert.ok(!methods.some(name => /^(update|delete|remove|replace|patch|rename)/i.test(name)), methods.join());
  const controller = readFileSync('src/modules/users/user-contracts.controller.ts', 'utf8');
  assert.ok(!/@(Delete|Patch|Put)\(/.test(controller));
  assert.match(controller, /@Get\('me\/contrats'\)/);
  assert.match(controller, /@Get\('me\/contrats\/:contratId\/acces'\)/);
  // Historical (legacy) contracts and pieces: GET /users/:id is the principal's and the person's only.
  const legacy = await prisma.contratUtilisateur.create({ data: { userId: owner, titre: 'Ancien contrat', dateDebut: new Date('2024-01-01') } as any }).catch(() => null);
  const view: any = await users.findOne(owner, owner);
  assert.ok(Array.isArray(view.contrats));
  if (legacy) assert.ok(view.contrats.some((c: any) => c.id === legacy.id), 'contrats historiques conservés pour la personne concernée');
  for (const who of PROFILES.filter(p => p !== 'principal' && id[p] !== owner)) assert.equal(await code(users.findOne(id[who], owner)), 403, who);
});

// ------------------------------------------------------------------------------------------------ 5. journal
test('PG — journal : général et sécurité au principal ; historique de dossier au principal et aux avocats affectés ; financier selon portée ; export principal ; immuable ; sans suspicion ni secrets', async () => {
  await prisma.activityLog.createMany({ data: [
    { id: 'p034-general', userId: id.avocat, action: 'CLIENT_CREE', entityType: 'Client', entityId: clientA, createdAt: new Date('2026-12-01T00:00:00Z') },
    { id: 'p034-dossier-a', userId: id.avocat, action: 'DOSSIER_MODIFIE', entityType: 'Dossier', entityId: dossierA, dossierId: dossierA, createdAt: new Date('2026-12-01T00:00:01Z') },
    { id: 'p034-dossier-b', userId: id.principal, action: 'DOSSIER_MODIFIE', entityType: 'Dossier', entityId: dossierB, dossierId: dossierB, createdAt: new Date('2026-12-01T00:00:02Z') },
    { id: 'p034-fin-a', userId: id.COMPTABLE, action: 'PAIEMENT_ENREGISTRE', entityType: 'Paiement', entityId: 'x1', dossierId: dossierA, createdAt: new Date('2026-12-01T00:00:03Z') },
    { id: 'p034-fin-b', userId: id.COMPTABLE, action: 'PAIEMENT_ENREGISTRE', entityType: 'Paiement', entityId: 'x2', dossierId: dossierB, createdAt: new Date('2026-12-01T00:00:04Z') },
    { id: 'p034-secu', userId: id.principal, action: 'USER_ROLE_CHANGED', entityType: 'User', entityId: id.JURISTE, createdAt: new Date('2026-12-01T00:00:05Z') },
    { id: 'p034-kyc', userId: id.avocat, action: 'KYC_MODIFIE', entityType: 'KycDossier', entityId: dossierA, dossierId: dossierA, createdAt: new Date('2026-12-01T00:00:06Z') },
    { id: 'p034-soupcon', userId: id.avocat, action: 'DECLARATION_SOUPCON_AJOUTEE', entityType: 'Dossier', entityId: dossierA, dossierId: dossierA, metadata: { secret: 'S3CR3T' }, createdAt: new Date('2026-12-01T00:00:07Z') },
  ] as any });
  const ids = (page: any) => page.items.map((row: any) => row.id);
  const general = ids(await journal.findAll(id.principal, {}));
  assert.ok(general.includes('p034-general') && general.includes('p034-dossier-b'));
  assert.ok(!general.includes('p034-kyc') && !general.includes('p034-soupcon'), 'suspicion, déclaration et KYC exclus des journaux ordinaires');
  for (const who of PROFILES.slice(1)) {
    assert.equal(await code(journal.findAll(id[who], {})), 403, `${who} journal général`);
    assert.equal(await code(journal.findSecurity(id[who], {})), 403, `${who} journal sécurité`);
    assert.equal(await code(journal.exportGeneral(id[who])), 403, `${who} export`);
    assert.equal(await code(journal.findAll(id[who], { userId: id.avocat })), 403, `${who} filtre utilisateur`);
  }
  assert.ok(ids(await journal.findSecurity(id.principal, { limit: '50' })).includes('p034-secu'));
  // Dossier history: principal and lawyers currently assigned.
  const historyA = ids(await journal.findDossierHistory(dossierA, id.principal, {} as any));
  assert.ok(historyA.includes('p034-dossier-a') && !historyA.includes('p034-dossier-b'));
  assert.ok(!historyA.includes('p034-kyc') && !historyA.includes('p034-soupcon'), 'historique de dossier : sans suspicion ni KYC')
  assert.equal(await code(journal.findDossierHistory(dossierA, id.avocat, {} as any)), 'ok');
  assert.equal(await code(journal.findDossierHistory(dossierA, id.avocatOther, {} as any)), 404, 'avocat non affecté : le dossier n’existe pas pour lui');
  for (const who of ['COMPTABLE', 'ARCHIVISTE', 'SECRETARIAT']) assert.ok([403, 404].includes(await code(journal.findDossierHistory(dossierA, id[who], {} as any)) as number), who);
  // Financial journal: principal and accountant globally, lawyers on their assigned dossiers only.
  assert.deepEqual(ids(await journal.findFinance(id.COMPTABLE, {})).sort(), ['p034-fin-a', 'p034-fin-b']);
  assert.deepEqual(ids(await journal.findFinance(id.principal, {})).sort(), ['p034-fin-a', 'p034-fin-b']);
  assert.deepEqual(ids(await journal.findFinance(id.avocat, {})), ['p034-fin-a']);
  assert.deepEqual(ids(await journal.findFinance(id.avocatOther, {})), []);
  for (const who of ['JURISTE', 'SECRETARIAT', 'ARCHIVISTE']) assert.equal(await code(journal.findFinance(id[who], {})), 403, who);
  assert.equal(await code(journal.findFinance(id.avocat, { userId: id.COMPTABLE })), 403, 'filtre utilisateur : principal seul');
  // Personal history never bypasses an assignment revocation.
  assert.ok(ids(await journal.findPersonal(id.avocat, {})).includes('p034-dossier-a'));
  await prisma.dossier.update({ where: { id: dossierA }, data: { avocatResponsableId: id.principal } });
  assert.ok(!ids(await journal.findPersonal(id.avocat, {})).includes('p034-dossier-a'), 'affectation perdue : l’entrée disparaît de l’historique personnel');
  assert.ok(ids(await journal.findPersonal(id.avocat, {})).includes('p034-general'), 'les entrées non liées à un dossier restent visibles');
  assert.ok(!ids(await journal.findPersonal(id.avocat, {})).some(x => x === 'p034-kyc' || x === 'p034-soupcon'));
  await prisma.dossier.update({ where: { id: dossierA }, data: { avocatResponsableId: id.avocat } });
  // No raw metadata, no secret anywhere in the answers or in the export; the export is journalised.
  const exported = await journal.exportGeneral(id.principal);
  assert.ok(!exported.csv.includes('S3CR3T') && !exported.csv.includes('p034-kyc'));
  assert.equal(await prisma.activityLog.count({ where: { action: 'JOURNAL_EXPORTE', userId: id.principal } }), 1);
  assert.ok(!JSON.stringify(await journal.findAll(id.principal, {})).includes('S3CR3T'));
  for (const row of (await journal.findAll(id.principal, {}) as any).items) assert.equal(row.metadata, null);
  // Immutability: absolute prohibitions, no update/delete method, no mutation route.
  const principal = await authz.actor(id.principal);
  for (const permission of [PERMISSIONS.ACTIVITY_LOG_UPDATE, PERMISSIONS.ACTIVITY_LOG_DELETE]) assert.equal(authz.can(principal, permission), false);
  for (const service of [ActivityJournalService, ActivityLogService]) {
    assert.ok(!Object.getOwnPropertyNames(service.prototype).some(name => /^(update|delete|remove|edit|patch)/i.test(name)), service.name);
  }
  assert.ok(!/@(Delete|Patch|Put)\(/.test(readFileSync('src/modules/activity-log/activity-log.controller.ts', 'utf8')));
});

// ------------------------------------------------------------------------------------------------ 6. tableau de bord
test('PG — tableau de bord : statistiques globales selon le profil, indicateurs financiers principal/comptable seulement, jamais zéro à la place d’une donnée indisponible', async () => {
  const summary = async (who: string) => (await dashboard.getSummary(id[who])) as any;
  const p = await summary('principal'), c = await summary('COMPTABLE'), a = await summary('avocat'), s = await summary('SECRETARIAT'), j = await summary('JURISTE'), o = await summary('avocatOther');
  assert.equal(p.dossiersActifs, 2); assert.equal(c.dossiersActifs, 2); assert.equal(a.dossiersActifs, 2, 'avocats : statistiques globales de dossiers');
  assert.equal(p.clients.total, 2); assert.equal(c.clients.total, 2); assert.equal(s.clients.total, 2, 'secrétariat : statistiques globales de clients');
  assert.equal(s.dossiersActifs, 0, 'secrétariat : dossiers limités à ses affectations');
  assert.equal(j.dossiersActifs, 1, 'juriste affecté : son dossier seulement');
  assert.equal(o.clients.total, 0, 'avocat non affecté : aucun client hors portée');
  assert.ok('soldeGlobal' in p && 'soldeGlobal' in c, 'solde global : principal et comptable');
  for (const view of [a, s, j, o]) {
    assert.ok(!('soldeGlobal' in view) && !('totalEntrees' in view) && !('totalSorties' in view), 'aucun solde ni flux du cabinet');
  }
  assert.ok(!('impayes' in s) && !('impayes' in j), 'aucun indicateur financier sans droit financier');
  assert.equal(a.permissions.canViewCaisses, false);
  // Annual chart: principal and accountant only.
  assert.equal(await code(dashboard.getAnnualFlows(id.principal)), 'ok');
  assert.equal(await code(dashboard.getAnnualFlows(id.COMPTABLE)), 'ok');
  for (const who of ['avocat', 'COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'ARCHIVISTE', 'SECRETARIAT']) assert.equal(await code(dashboard.getAnnualFlows(id[who])), 403, who);
  assert.equal(await code(dashboard.getSummary(undefined)), 401);
  // A global statistic never opens an individual resource.
  assert.equal(await code(dossiers.findOne(dossierB, id.avocat)), 404);
  assert.equal(await code(dossiers.findOne(dossierB, id.SECRETARIAT)), 404);
});

// ------------------------------------------------------------------------------------------------ 7. contrat frontend
test('PG — GET /permissions/me : modules, capacités par action, portées globales ou contextuelles, jamais une permission contextuelle présentée comme globale', async () => {
  const principal: any = await permissionsContract.describe(id.principal);
  assert.deepEqual(principal.actor, { id: id.principal, role: 'AVOCAT', isPrincipal: true });
  assert.equal(principal.capabilities.USER_ADMIN_READ.global, true);
  assert.deepEqual(principal.capabilities.USER_CONTRACT_UPDATE.scopes, [], 'prohibition absolue, même pour le principal');
  assert.deepEqual(principal.capabilities.ACTIVITY_LOG_DELETE.scopes, []);
  const lawyer: any = await permissionsContract.describe(id.avocat);
  assert.equal(lawyer.capabilities.USER_ADMIN_READ.scopes.length, 0);
  assert.equal(lawyer.capabilities.USER_DIRECTORY_READ.global, true);
  assert.equal(lawyer.capabilities.ACTIVITY_LOG_FINANCE_READ.global, false);
  assert.equal(lawyer.capabilities.ACTIVITY_LOG_FINANCE_READ.contextual, true, 'finance d’un avocat : portée contextuelle (dossiers affectés)');
  const accountant: any = await permissionsContract.describe(id.COMPTABLE);
  assert.equal(accountant.capabilities.ACTIVITY_LOG_FINANCE_READ.global, true);
  assert.equal(accountant.capabilities.DASHBOARD_FINANCE_CHART.global, true);
  const jur: any = await permissionsContract.describe(id.JURISTE);
  assert.equal(jur.capabilities.USER_DIRECTORY_READ.scopes.length, 0);
  assert.equal(jur.capabilities.USER_CONTRACT_READ.contextual, true, 'contrat : lecture limitée à soi-même');
  assert.equal(jur.capabilities.USER_CONTRACT_READ.global, false);
  assert.equal(jur.modules.finance.global, false);
  for (const contract of [principal, lawyer, accountant, jur]) {
    assert.equal(contract.version, 1);
    assert.ok(!JSON.stringify(contract).match(/passwordHash|@perm034|token/i));
  }
  assert.equal(await code(permissionsContract.describe(undefined)), 401);
  assert.equal(await code(permissionsContract.describe(id.inactif)), 401);
});

// ------------------------------------------------------------------------------------------------ 8. corrections résiduelles
test('PG — dossiers : liste blanche des champs opérationnels ; champs gouvernés et KYC réservés ; aucune affectation à un compte inactif, historique conservé', async () => {
  assert.deepEqual([...OPERATIONAL_DOSSIER_FIELDS].sort(), ['avocatClientEmail', 'avocatClientNom', 'avocatClientTelephone', 'juridiction', 'natureAffaire', 'partieAdverse', 'statut', 'typeDossier']);
  assert.ok(KYC_DOSSIER_FIELDS.every(field => GOVERNED_DOSSIER_FIELDS.includes(field as never)), 'KYC/déclaration : jamais dans la liste opérationnelle');
  assert.deepEqual(uncoveredUpdateFields({ natureAffaire: 'X', juridiction: 'Y' } as never), []);
  assert.deepEqual(uncoveredUpdateFields({ natureAffaire: 'X', kycSoupcon: true, clientId: 'c', inconnu: 1 } as never), ['inconnu'], 'champs gouvernés : règle propre ; champ inconnu : refusé');
  for (const role of ['COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE']) {
    const dossierRole = (await dossier(`P034-${role}`, clientA, id.avocat)).id;
    await prisma.dossierCollaborateur.create({ data: { dossierId: dossierRole, userId: id[role] } as any });
    assert.equal(await code(dossiers.update(dossierRole, { natureAffaire: 'Conseil juridique', partieAdverse: 'Société X' } as any, id[role])), 'ok', `${role} : champs opérationnels`);
    for (const forbidden of [{ kycSoupcon: true }, { declarationSoupcon: 'Déclaration transmise' }, { clientId: clientB }, { avocatResponsableId: id.principal }, { collaborateurIds: [] }]) {
      assert.equal(await code(dossiers.update(dossierRole, forbidden as any, id[role])), 403, `${role} : ${Object.keys(forbidden)[0]}`);
    }
  }
  // No new assignment or reassignment to an inactive account.
  const target = (await dossier('P034-INACTIF', clientA, id.avocat)).id;
  assert.equal(await code(dossiers.update(target, { collaborateurIds: [id.inactif] } as any, id.principal)), 400);
  assert.equal(await code(dossiers.update(target, { avocatResponsableId: id.inactif } as any, id.principal)), 400);
  assert.equal(await code(tasks.create({ titre: 'Tâche', priorite: 'HAUTE', dateEcheance: '2026-12-31T00:00:00.000Z', assigneAId: id.inactif, dossierId: target } as never, id.principal, 'AVOCAT')), 400);
  // A historical assignment of a user deactivated afterwards is kept (never deleted by an unrelated update).
  await prisma.dossierCollaborateur.create({ data: { dossierId: target, userId: id.ARCHIVISTE } as any });
  await prisma.user.update({ where: { id: id.ARCHIVISTE }, data: { active: false } });
  assert.equal(await code(dossiers.update(target, { natureAffaire: 'Conseil renforcé', collaborateurIds: [id.ARCHIVISTE] } as any, id.principal)), 'ok', 'historique conservé');
  assert.equal(await prisma.dossierCollaborateur.count({ where: { dossierId: target, userId: id.ARCHIVISTE } }), 1);
  await prisma.user.update({ where: { id: id.ARCHIVISTE }, data: { active: true } });
});

test('PG — retrait d’un collaborateur : notification interne idempotente au responsable pour chaque tâche à réaffecter, aucune réaffectation automatique', async () => {
  const target = (await dossier('P034-REAFF', clientA, id.avocat)).id;
  await prisma.dossierCollaborateur.create({ data: { dossierId: target, userId: id.JURISTE } as any });
  const task: any = await tasks.create({ titre: 'Conclusions', priorite: 'HAUTE', dateEcheance: '2026-12-31T00:00:00.000Z', assigneAId: id.JURISTE, dossierId: target } as never, id.avocat, 'AVOCAT');
  const count = () => prisma.notification.count({ where: { entiteId: task.id, type: 'TACHE_REAFFECTATION_REQUISE' as any, destinataireId: id.avocat } });
  await dossiers.update(target, { collaborateurIds: [] } as any, id.principal);
  assert.equal(await count(), 1);
  assert.equal((await prisma.tache.findUniqueOrThrow({ where: { id: task.id } })).assigneAId, id.JURISTE, 'aucune réaffectation automatique');
  await dossiers.update(target, { collaborateurIds: [] } as any, id.principal); // replay: nobody removed → nothing
  await dossiers.update(target, { collaborateurIds: [id.JURISTE] } as any, id.principal);
  await dossiers.update(target, { collaborateurIds: [] } as any, id.principal); // same task, same assignation version → same key
  assert.equal(await count(), 1, 'idempotent');
  assert.equal(await prisma.notification.count({ where: { entiteId: task.id, destinataireId: id.JURISTE, type: 'TACHE_REAFFECTATION_REQUISE' as any } }), 0, 'la personne retirée n’est pas notifiée');
});

test('PG — recherche de sanctions : limitation de débit 429 par utilisateur ; import de clients : aucune divulgation hors portée', async () => {
  // PERM-05.1 : la limite de la recherche est désormais persistante (voir auth-perm05-1-contextual.pg.ts) ; ici, on vérifie le câblage.
  const controller = readFileSync('src/modules/sanctions/sanctions.controller.ts', 'utf8');
  assert.match(controller, /@UseGuards\(SanctionSearchRateLimitGuard\)/, 'la liste est limitée par le limiteur persistant');
  assert.doesNotMatch(controller, /AuthRateLimit\(/, 'plus de limiteur en mémoire');
  // Import: a collision with a client the importer cannot read is not confirmed.
  const hidden = await prisma.client.create({ data: { type: 'PARTICULIER', nom: 'Client Confidentiel Hors Portee' } as any });
  const rows = [{ line: 2, cells: { type: 'PARTICULIER', nom: 'Client Confidentiel Hors Portee' }, issues: [] }, { line: 3, cells: { type: 'PARTICULIER', nom: 'Client A' }, issues: [] }];
  const asOther: any[] = await (importer as any).classify(rows, prisma, id.avocatOther);
  assert.equal(asOther[0].status, 'skipped');
  assert.ok(!asOther[0].errors.join(' ').match(/déjà|présent|existe|doublon/i), 'message neutre');
  assert.equal(asOther[1].status, 'skipped', 'même règle pour tout client hors portée');
  const asPrincipal: any[] = await (importer as any).classify(rows, prisma, id.principal);
  assert.deepEqual(asPrincipal.map(r => r.status), ['duplicate', 'duplicate'], 'le principal voit le doublon explicite');
  assert.ok(hidden.id);
});

test('PG — Google Calendar personnel : chaque utilisateur ne lit que sa connexion et ses événements, aucun identifiant d’autrui acceptable', async () => {
  const connect = async (userId: string, title: string) => {
    const connection = await prisma.googleCalendarConnection.create({ data: { userId, refreshTokenEncrypted: 'chiffre', googleEmail: `${title}@example.test` } as any });
    await prisma.googleCalendarEvent.create({ data: { connectionId: connection.id, googleEventId: `evt-${title}`, googleCalendarId: 'primary', title, startAt: new Date('2026-12-10T09:00:00Z'), endAt: new Date('2026-12-10T10:00:00Z'), status: 'confirmed' } as any });
  };
  await connect(id.avocat, 'agenda-avocat');
  await connect(id.COMPTABLE, 'agenda-comptable');
  const query = { page: 1, limit: 50 } as any;
  const mine: any = await calendar.getEvents(id.avocat, query);
  assert.deepEqual(mine.items.map((event: any) => event.title), ['agenda-avocat']);
  const theirs: any = await calendar.getEvents(id.COMPTABLE, query);
  assert.deepEqual(theirs.items.map((event: any) => event.title), ['agenda-comptable']);
  assert.equal(((await calendar.getStatus(id.avocat)) as any).googleEmail, 'agenda-avocat@example.test');
  assert.deepEqual(await calendar.getStatus(id.JURISTE), { connected: false });
  assert.equal(await code(calendar.getEvents(id.JURISTE, query)), 409, 'sans connexion : rien, pas l’agenda d’un autre');
  // The principal does not read somebody else's calendar either (absolute prohibition), and no route takes a user id.
  assert.equal(authz.can(await authz.actor(id.principal), PERMISSIONS.GOOGLE_CALENDAR_READ_OTHER), false);
  const controller = readFileSync('src/modules/google-calendar/google-calendar.controller.ts', 'utf8');
  assert.ok(!/@Param\(\s*'(userId|id)'/.test(controller) && !/@Query\(\s*'userId'/.test(controller), 'aucun paramètre d’utilisateur');
});
