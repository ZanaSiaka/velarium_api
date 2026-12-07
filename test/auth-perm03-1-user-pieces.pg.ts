// PERM-03.1 — pièces administratives des utilisateurs sur une VRAIE base PostgreSQL jetable ; stockage simulé (aucun accès R2).
// NEVER point it at Neon. Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-perm03-1-user-pieces.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { AuthorizationService } from '../src/common/authorization/authorization.service';
import { S3Service } from '../src/common/s3/s3.service';
import { UserPiecesService, USER_PIECE_MAX_BYTES, userPiecePrefix } from '../src/modules/users/user-pieces.service';
import { UsersService } from '../src/modules/users/users.service';
import { UsersController } from '../src/modules/users/users.controller';

const prisma = new PrismaService();
const authorization = new AuthorizationService(prisma, new InvitationAuthorizationService(prisma));

/** Storage double: records every call, never reaches R2. */
const objects = new Map<string, { taille: number; type: string }>();
const signedDownloads: string[] = [];
const signedUploads: { key: string; type: string }[] = [];
const deleted: string[] = [];
const fakeS3 = {
  async getUploadUrl(key: string, type: string) { signedUploads.push({ key, type }); return `https://signed.test/put/${key}`; },
  async getUserPieceUploadUrl(key: string, type: string, _size: number) { signedUploads.push({ key, type }); return `https://signed.test/put/${key}`; },
  async getDownloadUrl(key: string) { signedDownloads.push(key); return `https://signed.test/get/${key}`; },
  async getDocumentObjectInfo(key: string) { const object = objects.get(key); if (!object) throw new Error('NotFound'); return object; },
  async deleteObject(key: string) { deleted.push(key); objects.delete(key); },
};
const pieces = new UserPiecesService(prisma, fakeS3 as unknown as S3Service, new ActivityLogService(prisma), authorization);

const ROLES = ['COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'COMPTABLE', 'ARCHIVISTE', 'SECRETARIAT'] as const;
const id: Record<string, string> = {};
const mk = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@perm031.test`, passwordHash: 'x', role: role as any } });
const code = async (promise: Promise<unknown>) => { try { await promise; return 'ok'; } catch (e: any) { return e?.getStatus?.() ?? String(e); } };
const reset = () => { signedDownloads.length = 0; signedUploads.length = 0; deleted.length = 0; };
/** Full legitimate cycle: presign → (browser upload) → register. */
async function deposit(actor: string, owner: string, type = 'application/pdf', taille = 1234) {
  const { storageKey } = await pieces.presignUpload(actor, owner, { filename: 'passeport.pdf', contentType: type, taille });
  objects.set(storageKey, { taille, type });
  return pieces.create(actor, owner, { type: 'CNI' as any, nom: 'passeport.pdf', url: storageKey });
}

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  id.principal = (await mk('AVOCAT', 'principal')).id;
  id.avocat = (await mk('AVOCAT', 'avocat-ordinaire')).id;
  for (const role of ROLES) id[role] = (await mk(role, role.toLowerCase())).id;
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: id.principal, version: 1, designationReference: 'PERM-03-1-TEST' } });
});
after(async () => { await prisma.$disconnect(); });

const EIGHT = () => ['principal', 'avocat', ...ROLES];

test('PG — huit profils : chacun dépose, liste, télécharge et supprime SA pièce ; clé générée par le serveur sous son préfixe', async () => {
  for (const profile of EIGHT()) {
    reset();
    const piece = await deposit(id[profile], id[profile]);
    assert.ok(new RegExp(`^users/${id[profile]}/pieces/[0-9a-f-]{36}\\.pdf$`).test(piece.url), profile);
    assert.equal((await pieces.findAll(id[profile], id[profile])).length, 1, profile);
    const { url } = await pieces.getDownloadUrl(id[profile], id[profile], piece.id);
    assert.ok(url.startsWith('https://signed.test/get/' + userPiecePrefix(id[profile])), profile);
    assert.deepEqual(await pieces.remove(id[profile], id[profile], piece.id), { success: true });
    assert.deepEqual(deleted, [piece.url], profile + ' : objet propre supprimé');
    assert.equal(await prisma.pieceUtilisateur.count({ where: { userId: id[profile] } }), 0);
  }
});

test('PG — avocat ordinaire et six autres rôles : aucune opération sur la pièce d’un tiers, y compris le principal (403 avant toute lecture)', async () => {
  const victimPiece = await deposit(id.principal, id.principal);
  for (const profile of EIGHT().filter(name => name !== 'principal')) {
    reset();
    const actor = id[profile];
    assert.equal(await code(pieces.presignUpload(actor, id.principal, { filename: 'x.pdf', contentType: 'application/pdf', taille: 1000 })), 403, profile + ' presign');
    assert.equal(await code(pieces.create(actor, id.principal, { type: 'AUTRE' as any, nom: 'x', url: victimPiece.url })), 403, profile + ' create');
    assert.equal(await code(pieces.findAll(actor, id.principal)), 403, profile + ' list');
    assert.equal(await code(pieces.getDownloadUrl(actor, id.principal, victimPiece.id)), 403, profile + ' download');
    assert.equal(await code(pieces.remove(actor, id.principal, victimPiece.id)), 403, profile + ' delete');
    // Same refusal whether or not the target exists: no probing of ids.
    assert.equal(await code(pieces.findAll(actor, 'identifiant-inexistant')), 403, profile + ' cible inexistante');
    assert.deepEqual([signedDownloads.length, signedUploads.length, deleted.length], [0, 0, 0], profile + ' : rien signé, rien supprimé');
  }
  assert.equal(await prisma.pieceUtilisateur.count({ where: { id: victimPiece.id } }), 1);
});

test('PG — le principal gère les pièces de tous ; cible inexistante = 404 ; les opérations sont journalisées', async () => {
  reset();
  const before = await prisma.activityLog.count({ where: { entityType: 'PieceUtilisateur' } });
  const piece = await deposit(id.principal, id.JURISTE);
  assert.equal((await pieces.findAll(id.principal, id.JURISTE)).length, 1);
  await pieces.getDownloadUrl(id.principal, id.JURISTE, piece.id);
  await pieces.remove(id.principal, id.JURISTE, piece.id);
  assert.equal(await code(pieces.findAll(id.principal, 'identifiant-inexistant')), 404);
  const logs = await prisma.activityLog.findMany({ where: { entityType: 'PieceUtilisateur', entityId: piece.id }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(logs.map(row => row.action), ['PIECE_UTILISATEUR_DEPOSEE', 'PIECE_UTILISATEUR_TELECHARGEE', 'PIECE_UTILISATEUR_SUPPRIMEE']);
  assert.ok(logs.every(row => row.userId === id.principal && (row.metadata as any).cible === id.JURISTE && (row.metadata as any).parPrincipal === true));
  assert.equal(await prisma.activityLog.count({ where: { entityType: 'PieceUtilisateur' } }) - before, 3);
  // The journal never holds the storage key nor the file name.
  assert.ok(!JSON.stringify(logs).includes(piece.url) && !JSON.stringify(logs).includes('passeport'));
});

test('PG — références arbitraires R2 refusées : autre utilisateur, documents, finance, contrats, sanctions, traversée, format non généré', async () => {
  reset();
  const rows = await prisma.pieceUtilisateur.count();
  const mine = id.COMPTABLE, other = id.SECRETARIAT, uuid = randomUUID();
  const foreign = [
    `users/${other}/pieces/${uuid}.pdf`, // another user's prefix
    `users/${other}/pieces/${uuid}-passeport.pdf`,
    `dossiers/abc/${uuid}.pdf`, `documents/${uuid}.pdf`, // dossier documents
    `finance/mouvements/${uuid}.pdf`, // finance
    `user-contracts/v1/${mine}/${uuid}.pdf`, `user-contracts-tmp/v1/${mine}/${uuid}.pdf`, // contracts
    `sanctions-private/${uuid}.pdf`, // sanctions
    `users/${mine}/pieces/../${other}/pieces/${uuid}.pdf`, `users/${mine}/pieces/${uuid}.pdf/../../x`, // traversal
    `users/${mine}/pieces/${uuid}-historique.pdf`, // legacy format cannot be (re)registered
    `users/${mine}/pieces/fichier.exe`, '', 'x'.repeat(700),
  ];
  for (const url of foreign) {
    objects.set(url, { taille: 100, type: 'application/pdf' });
    assert.equal(await code(pieces.create(mine, mine, { type: 'AUTRE' as any, nom: 'x', url })), 400, url.slice(0, 80));
  }
  assert.equal(await prisma.pieceUtilisateur.count(), rows, 'aucune ligne créée');
  assert.deepEqual(deleted, [], 'aucun objet supprimé');
  // Principal depositing for a target: the key must still belong to THAT target, not to the principal.
  const own = `users/${id.principal}/pieces/${uuid}.pdf`;
  objects.set(own, { taille: 100, type: 'application/pdf' });
  assert.equal(await code(pieces.create(id.principal, mine, { type: 'AUTRE' as any, nom: 'x', url: own })), 400);
});

test('PG — dépôt : objet absent, type non autorisé, taille excessive, doublon, contrat d’un tiers', async () => {
  reset();
  const mine = id.ARCHIVISTE;
  assert.equal(await code(pieces.presignUpload(mine, mine, { filename: 'a.html', contentType: 'text/html', taille: 1000 })), 400);
  assert.equal(await code(pieces.presignUpload(mine, mine, { filename: 'a.svg', contentType: 'image/svg+xml', taille: 1000 })), 400);
  assert.equal(await code(pieces.presignUpload(mine, mine, { filename: 'a', contentType: 'application/octet-stream', taille: 1000 })), 400);
  const missing = (await pieces.presignUpload(mine, mine, { filename: 'a.pdf', contentType: 'application/pdf', taille: 1000 })).storageKey;
  assert.equal(await code(pieces.create(mine, mine, { type: 'AUTRE' as any, nom: 'x', url: missing })), 400, 'téléversement non effectué');
  // Uploaded object whose real type differs from the presigned extension → refused and discarded (fresh key, no row).
  const lying = (await pieces.presignUpload(mine, mine, { filename: 'a.pdf', contentType: 'application/pdf', taille: 1000 })).storageKey;
  objects.set(lying, { taille: 100, type: 'text/html' });
  assert.equal(await code(pieces.create(mine, mine, { type: 'AUTRE' as any, nom: 'x', url: lying })), 400);
  const big = (await pieces.presignUpload(mine, mine, { filename: 'a.pdf', contentType: 'application/pdf', taille: 1000 })).storageKey;
  objects.set(big, { taille: USER_PIECE_MAX_BYTES + 1, type: 'application/pdf' });
  assert.equal(await code(pieces.create(mine, mine, { type: 'AUTRE' as any, nom: 'x', url: big })), 400);
  assert.deepEqual(deleted.sort(), [lying, big].sort(), 'seuls les objets rejetés, fraîchement téléversés, sont écartés');
  // Duplicate reference to an already registered file.
  const ok = await deposit(mine, mine);
  assert.equal(await code(pieces.create(mine, mine, { type: 'AUTRE' as any, nom: 'x', url: ok.url })), 409);
  // A contract of someone else cannot be attached.
  const foreignContract = await prisma.contratUtilisateur.create({ data: { userId: id.JURISTE, type: 'CDI' as any, dateDebut: new Date() } });
  const key2 = (await pieces.presignUpload(mine, mine, { filename: 'a.pdf', contentType: 'application/pdf', taille: 1000 })).storageKey;
  objects.set(key2, { taille: 10, type: 'application/pdf' });
  assert.equal(await code(pieces.create(mine, mine, { type: 'AUTRE' as any, nom: 'x', url: key2, contratId: foreignContract.id })), 400);
  await pieces.remove(mine, mine, ok.id);
});

test('PG — accès horizontal : identifiant de pièce d’un tiers ou chemin modifié ne contourne rien', async () => {
  reset();
  const a = id.JURISTE, b = id.COMPTABLE;
  const pieceA = await deposit(a, a), pieceB = await deposit(b, b);
  // Own path, foreign piece id → 404 (never signed, never deleted).
  assert.equal(await code(pieces.getDownloadUrl(a, a, pieceB.id)), 404);
  assert.equal(await code(pieces.remove(a, a, pieceB.id)), 404);
  // Foreign path → 403 even with a valid piece id of that user.
  assert.equal(await code(pieces.getDownloadUrl(a, b, pieceB.id)), 403);
  assert.equal(await code(pieces.remove(a, b, pieceB.id)), 403);
  // Principal on a path that does not match the piece owner → 404 (the piece must belong to the path user).
  assert.equal(await code(pieces.getDownloadUrl(id.principal, a, pieceB.id)), 404);
  assert.equal(await code(pieces.remove(id.principal, a, pieceB.id)), 404);
  assert.deepEqual([signedDownloads, deleted], [[], []]);
  assert.equal(await prisma.pieceUtilisateur.count({ where: { id: { in: [pieceA.id, pieceB.id] } } }), 2);
  await pieces.remove(a, a, pieceA.id); await pieces.remove(b, b, pieceB.id);
});

test('PG — comptes désactivés : toute opération refusée (401), même sur ses propres pièces ; réactivation immédiate', async () => {
  const u = await mk('JURISTE', 'desactive');
  const piece = await deposit(u.id, u.id);
  await prisma.user.update({ where: { id: u.id }, data: { active: false } });
  for (const run of [
    () => pieces.presignUpload(u.id, u.id, { filename: 'a.pdf', contentType: 'application/pdf', taille: 1000 }),
    () => pieces.findAll(u.id, u.id), () => pieces.getDownloadUrl(u.id, u.id, piece.id), () => pieces.remove(u.id, u.id, piece.id),
  ]) await assert.rejects(run(), UnauthorizedException);
  // A deactivated principal loses the principal rights at once (and cannot act at all).
  await prisma.user.update({ where: { id: id.principal }, data: { active: false } });
  await assert.rejects(pieces.findAll(id.principal, id.JURISTE), UnauthorizedException);
  assert.equal(await authorization.activePrincipalId(), null);
  await prisma.user.update({ where: { id: id.principal }, data: { active: true } });
  assert.equal(await authorization.activePrincipalId(), id.principal);
  await prisma.user.update({ where: { id: u.id }, data: { active: true } });
  await pieces.remove(u.id, u.id, piece.id);
});

test('PG — l’avocat ordinaire n’hérite pas du principal ; le rôle est lu en base (changement de rôle ou de principal appliqué à la requête suivante)', async () => {
  const lawyer = (await mk('AVOCAT', 'futur-principal')).id;
  assert.equal(await code(pieces.findAll(lawyer, id.JURISTE)), 403);
  await prisma.invitationAuthority.update({ where: { id: 'cabinet' }, data: { principalUserId: lawyer, version: { increment: 1 } } });
  assert.equal(await code(pieces.findAll(lawyer, id.JURISTE)), 'ok');
  assert.equal(await code(pieces.findAll(id.principal, id.JURISTE)), 403, 'l’ancien principal perd ses droits');
  // The new principal stops being a lawyer: rights vanish even though he stays designated.
  await prisma.user.update({ where: { id: lawyer }, data: { role: 'JURISTE' } });
  assert.equal(await code(pieces.findAll(lawyer, id.JURISTE)), 403);
  await prisma.invitationAuthority.update({ where: { id: 'cabinet' }, data: { principalUserId: id.principal, version: { increment: 1 } } });
  assert.equal(await code(pieces.findAll(id.principal, id.JURISTE)), 'ok');
});

test('PG — fichiers historiques : conformes conservés et lisibles, références non conformes jamais signées ni supprimées du stockage', async () => {
  reset();
  const owner = id.SECRETARIAT;
  const before = await prisma.pieceUtilisateur.count();
  // Historical presigned key (users/<owner>/pieces/<uuid>-<filename>): still legitimate.
  const legacyKey = `${userPiecePrefix(owner)}${randomUUID()}-scan identité.pdf`;
  const legacy = await prisma.pieceUtilisateur.create({ data: { userId: owner, type: 'AUTRE' as any, nom: 'ancien', url: legacyKey } });
  assert.equal((await pieces.getDownloadUrl(owner, owner, legacy.id)).url, 'https://signed.test/get/' + legacyKey);
  // Historical arbitrary references planted before the fix.
  const planted = [`dossiers/x/${randomUUID()}.pdf`, `users/${id.JURISTE}/pieces/${randomUUID()}.pdf`, `user-contracts/v1/${owner}/${randomUUID()}.pdf`, 'https://exemple.test/fichier.pdf'];
  const rows: { id: string; url: string }[] = [];
  for (const url of planted) rows.push(await prisma.pieceUtilisateur.create({ data: { userId: owner, type: 'AUTRE' as any, nom: 'piège', url } }));
  reset();
  for (const row of rows) {
    assert.equal(await code(pieces.getDownloadUrl(owner, owner, row.id)), 403, row.url);
    assert.equal(await code(pieces.getDownloadUrl(id.principal, owner, row.id)), 403, row.url + ' (principal)');
  }
  assert.deepEqual(signedDownloads, []);
  // Removing a planted record deletes the record only.
  for (const row of rows) await pieces.remove(owner, owner, row.id);
  assert.deepEqual(deleted, [], 'aucun objet de stockage touché');
  // Shared reference: the object stays while another record still points at it.
  const sharedKey = `${userPiecePrefix(owner)}${randomUUID()}.pdf`;
  const one = await prisma.pieceUtilisateur.create({ data: { userId: owner, type: 'AUTRE' as any, nom: 'a', url: sharedKey } });
  // A HISTORICAL duplicate (older than the unique-index cutoff of the PERM-03.4 migration) is tolerated and never touched.
  await prisma.pieceUtilisateur.create({ data: { userId: owner, type: 'AUTRE' as any, nom: 'b', url: sharedKey, createdAt: new Date('2026-01-01T00:00:00Z') } });
  await pieces.remove(owner, owner, one.id);
  assert.deepEqual(deleted, [], 'objet conservé tant qu’une autre ligne le référence');
  assert.equal(await prisma.pieceUtilisateur.count(), before + 2, 'ancien fichier conforme et ligne partagée toujours présents');
});

test('PG — GET /users/:id : fiche, contrats historiques et pièces réservés au principal et au propriétaire ; tout autre profil refusé (PERM-03.4)', async () => {
  const owner = id.AVOCAT_STAGIAIRE;
  await deposit(owner, owner);
  const users = new UsersService(prisma, authorization);
  assert.equal(((await users.findOne(id.principal, owner)) as any).pieces.length >= 1, true);
  assert.equal(((await users.findOne(owner, owner)) as any).pieces.length >= 1, true);
  for (const who of ['avocat', ...ROLES.filter(r => r !== 'AVOCAT_STAGIAIRE')]) {
    assert.equal(await code(users.findOne(id[who], owner)), 403, `${who} : aucune pièce ni clé de stockage, aucune fiche`);
  }
});

