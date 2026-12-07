// DEV-09 — contrats PDF des utilisateurs sur une VRAIE base PostgreSQL jetable ; stockage simulé (aucun accès R2).
// NEVER point it at Neon. Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-dev09-user-contracts.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { S3Service } from '../src/common/s3/s3.service';
import { UserContractsService, assertRealPdf, cleanContractTitle, displayFilename, CONTRACT_MAX_BYTES } from '../src/modules/users/user-contracts.service';

import { authzFor } from './helpers/authz';
const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const authorization = new InvitationAuthorizationService(prisma);

/** Storage double: records every call, never reaches R2. */
const objects = new Map<string, Buffer>();
const signed: { key: string; filename: string; preview: boolean }[] = [];
const fakeS3 = {
  async putUserContract(key: string, body: Buffer) { objects.set(key, body); },
  async getUserContractReadUrl(key: string, filename: string, preview: boolean) { signed.push({ key, filename, preview }); return `https://signed.test/${key}?preview=${preview}&expires=300`; },
  async discardUncommittedUserContract(key: string) { objects.delete(key); },
};
const contracts = new UserContractsService(prisma, fakeS3 as unknown as S3Service, activityLog, authzFor(prisma));

/** A minimal but structurally real PDF. */
const pdf = (marker: string = randomUUID(), pad = 0) => Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Marker (${marker}) >>\nendobj\n${'0'.repeat(pad)}\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, 'latin1');
const file = (buffer: Buffer, mimetype = 'application/pdf') => ({ buffer, size: buffer.length, mimetype, originalname: 'contrat.pdf' });

const u = { principal: '', other: '', comptable: '', member: '' };
const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@dev09.test`, passwordHash: 'x', role: role as any } });
const code = async (promise: Promise<unknown>) => { try { await promise; return 'ok'; } catch (e: any) { return e?.getStatus?.() ?? String(e); } };
const counts = async () => [await prisma.contratUtilisateurDocument.count(), await prisma.document.count(), await prisma.activityLog.count(), objects.size];

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [principal, other, comptable, member] = await Promise.all([user('AVOCAT', 'principal'), user('AVOCAT', 'autre-avocat'), user('COMPTABLE', 'comptable'), user('JURISTE', 'collaborateur')]);
  Object.assign(u, { principal: principal.id, other: other.id, comptable: comptable.id, member: member.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'DEV-09-TEST' } });
});
after(async () => { await prisma.$disconnect(); });

test('PG — import de plusieurs contrats : intitulé, date d’ajout, auteur ; stockage privé réservé, clé jamais exposée, ajout journalisé', async () => {
  const first = await contracts.upload(u.principal, u.member, { intitule: '  Contrat de travail — CDI  ' }, file(pdf('a')));
  const second = await contracts.upload(u.principal, u.member, { intitule: 'Avenant n°1' }, file(pdf('b')));
  assert.deepEqual([first.intitule, first.createdBy.id, first.createdBy.name], ['Contrat de travail — CDI', u.principal, 'principal']);
  assert.ok(first.createdAt instanceof Date && first.taille > 0);
  assert.ok(!JSON.stringify([first, second]).includes('user-contracts'), 'la clé de stockage n’est jamais exposée');
  assert.ok(!('cleStockage' in first) && !('empreinteSha256' in first));
  // Private reserved namespace, one object per contract, never a generic Document.
  const rows = await prisma.contratUtilisateurDocument.findMany({ where: { userId: u.member } });
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.match(row.cleStockage, new RegExp(`^user-contracts/v1/${u.member}/[0-9a-f-]{36}\\.pdf$`));
    assert.ok(objects.has(row.cleStockage));
    assert.equal(row.typeMime, 'application/pdf');
  }
  assert.equal(await prisma.document.count(), 0, 'aucun document ordinaire créé');
  const list = await contracts.list(u.principal, u.member);
  assert.deepEqual(list.map((row) => row.id), [second.id, first.id], 'plus récent d’abord');
  const log = await prisma.activityLog.findMany({ where: { action: 'CONTRAT_UTILISATEUR_AJOUTE', entityId: u.member }, orderBy: { createdAt: 'asc' } });
  assert.equal(log.length, 2);
  assert.deepEqual([log[0].userId, (log[0].metadata as any).contratId, (log[0].metadata as any).intitule], [u.principal, first.id, 'Contrat de travail — CDI']);
  assert.ok(!JSON.stringify(log.map((l) => l.metadata)).includes('user-contracts'));
});

test('PG — format réel, taille, intitulé et doublon vérifiés par le serveur ; un refus n’écrit rien', async () => {
  const before = await counts();
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 1)]);
  const cases: [string, any, unknown][] = [
    ['faux PDF déclaré application/pdf', file(png), 'Contrat A'],
    ['texte renommé en PDF', file(Buffer.from('Ceci est un simple texte.'.repeat(20))), 'Contrat A'],
    ['PDF tronqué (sans marqueur de fin)', file(Buffer.from('%PDF-1.7\n' + 'x'.repeat(500))), 'Contrat A'],
    ['fichier vide', file(Buffer.alloc(0)), 'Contrat A'],
    ['trop petit', file(Buffer.from('%PDF-1.4 %%EOF')), 'Contrat A'],
    ['plus de 10 Mo', file(Buffer.concat([pdf('big'), Buffer.alloc(CONTRACT_MAX_BYTES)])), 'Contrat A'],
    ['aucun fichier', undefined, 'Contrat A'],
    ['intitulé absent', file(pdf()), undefined],
    ['intitulé trop court', file(pdf()), 'ab'],
    ['intitulé trop long', file(pdf()), 'x'.repeat(151)],
    ['intitulé avec balise', file(pdf()), '<script>x</script>'],
  ];
  for (const [label, upload, title] of cases) assert.equal(await code(contracts.upload(u.principal, u.member, { intitule: title }, upload as any)), 400, label);
  assert.deepEqual(await counts(), before, 'aucun enregistrement, objet ni journal pour un refus');
  // Real content wins over the declared type: a genuine PDF declared as octet-stream is accepted.
  assert.equal(await code(contracts.upload(u.principal, u.member, { intitule: 'Type déclaré vague' }, file(pdf('c'), 'application/octet-stream'))), 'ok');
  // Exact duplicate for the same user → 409; the same file for ANOTHER user is accepted.
  const same = pdf('dup');
  await contracts.upload(u.principal, u.member, { intitule: 'Original' }, file(same));
  const afterFirst = await counts();
  assert.equal(await code(contracts.upload(u.principal, u.member, { intitule: 'Copie' }, file(same))), 409);
  assert.deepEqual(await counts(), afterFirst);
  assert.equal(await code(contracts.upload(u.principal, u.comptable, { intitule: 'Original' }, file(same))), 'ok');
  // Pure helpers.
  assert.equal(displayFilename('a/b:c*?'), 'a b c.pdf');
  assert.equal(cleanContractTitle('  Contrat   de   stage '), 'Contrat de stage');
  assert.throws(() => assertRealPdf(file(png)), BadRequestException);
  assert.throws(() => assertRealPdf(file(Buffer.alloc(CONTRACT_MAX_BYTES + 1, 1))), BadRequestException);
});

test('PG — consultation et téléchargement : lien signé temporaire de 5 minutes, PDF seulement, accès journalisé, contrat d’un autre utilisateur introuvable', async () => {
  const [mine] = await contracts.list(u.principal, u.member);
  const view = await contracts.access(u.principal, u.member, mine.id, 'view');
  const download = await contracts.access(u.principal, u.member, mine.id, 'download');
  assert.equal(view.expiresIn, 300);
  assert.match(view.url, /preview=true/);
  assert.match(download.url, /preview=false/);
  assert.deepEqual(signed.slice(-2).map((s) => s.preview), [true, false]);
  assert.ok(signed.at(-1)!.filename.endsWith('.pdf'));
  const row = await prisma.contratUtilisateurDocument.findUniqueOrThrow({ where: { id: mine.id } });
  assert.equal(signed.at(-1)!.key, row.cleStockage);
  const actions = (await prisma.activityLog.findMany({ where: { entityId: u.member, action: { in: ['CONTRAT_UTILISATEUR_CONSULTE', 'CONTRAT_UTILISATEUR_TELECHARGE'] } } })).map((l) => l.action).sort();
  assert.deepEqual(actions, ['CONTRAT_UTILISATEUR_CONSULTE', 'CONTRAT_UTILISATEUR_TELECHARGE']);
  assert.equal(await code(contracts.access(u.principal, u.member, mine.id, 'edit')), 400);
  assert.equal(await code(contracts.access(u.principal, u.member, 'inconnu', 'view')), 404);
  // The contract of user A can never be reached through user B.
  assert.equal(await code(contracts.access(u.principal, u.comptable, mine.id, 'view')), 404);
  assert.equal(await code(contracts.access(u.principal, 'utilisateur-inconnu', mine.id, 'view')), 404);
});

test('PG — permissions : seul le responsable principal (vérifié en base) ; aucun accès implicite pour les autres rôles, même AVOCAT ; refus sans rien révéler ni écrire', async () => {
  const [mine] = await contracts.list(u.principal, u.member);
  const before = await counts();
  for (const [label, actor] of [['autre avocat', u.other], ['comptable', u.comptable], ['collaborateur', u.member], ['anonyme', undefined]] as const) {
    // PERM-03.4: the person concerned reads his OWN contracts (read-only); everyone else is refused.
    const self = label === 'collaborateur';
    assert.equal(await code(contracts.list(actor, u.member)), label === 'anonyme' ? 401 : self ? 'ok' : 403, `${label} liste`);
    assert.equal(await code(contracts.upload(actor, u.member, { intitule: 'Contrat X' }, file(pdf()))), label === 'anonyme' ? 401 : 403, `${label} import`);
    assert.equal(await code(contracts.access(actor, u.member, mine.id, 'view')), label === 'anonyme' ? 401 : self ? 'ok' : 403, `${label} accès`);
    assert.equal(await code(contracts.list(actor, 'utilisateur-inconnu')), label === 'anonyme' ? 401 : 403, `${label} : aucune révélation sur l’existence de la cible`);
  }
  const after = await counts();
  // Refusals are now journalled (ACCES_REFUSE, no confidential data): the journal grows, nothing else moves.
  assert.ok(after[2] > before[2], 'les refus sont journalisés');
  assert.deepEqual(after.filter((_, i) => i !== 2), before.filter((_, i) => i !== 2));
  // PERM-03.4: no @Roles on these routes (the service decides on every call); no mutation / deletion route exists.
  const controller = readFileSync('src/modules/users/user-contracts.controller.ts', 'utf8');
  assert.equal((controller.match(/@Roles\(/g) ?? []).length, 0);
  assert.ok(!/@(Delete|Patch|Put)\(/.test(controller), 'ni suppression ni modification');
  assert.equal((controller.match(/@(Get|Post)\(/g) ?? []).length, 6); // + consultation personnelle (me/contrats, me/contrats/:id/acces)
});

test('PG — isolation des documents ordinaires : espace réservé, circuits génériques refusés, clés invalides refusées, ajout seulement en base', async () => {
  const s3 = new S3Service();
  const key = `user-contracts/v1/${u.member}/${randomUUID()}.pdf`;
  for (const call of [() => s3.getUploadUrl(key, 'application/pdf'), () => s3.getDownloadUrl(key), () => s3.getViewUrl(key), () => s3.getDocumentUploadUrl(key, 'application/pdf', 10), () => s3.getDocumentReadUrl(key, 'application/pdf', 'a.pdf', true)])
    assert.throws(call, ForbiddenException);
  await assert.rejects(s3.getDocumentObjectInfo(key), ForbiddenException);
  await assert.rejects(s3.deleteObject(key), ForbiddenException);
  await assert.rejects(s3.putUserContract('documents/ordinaire.pdf', pdf()), ForbiddenException);
  await assert.rejects(s3.putUserContract(`user-contracts/v1/${u.member}/../x.pdf`, pdf()), ForbiddenException);
  assert.throws(() => s3.getUserContractReadUrl('finance/mouvements/x.pdf', 'a.pdf', false), ForbiddenException);
  assert.equal(await prisma.document.count({ where: { storageKey: { startsWith: 'user-contracts/' } } }), 0);
  // Database level: append-only (no update, no delete, no truncate).
  const [row] = await prisma.contratUtilisateurDocument.findMany({ take: 1 });
  await assert.rejects(prisma.contratUtilisateurDocument.update({ where: { id: row.id }, data: { intitule: 'Modifié' } }), /append-only/);
  await assert.rejects(prisma.contratUtilisateurDocument.delete({ where: { id: row.id } }), /append-only/);
  await assert.rejects(prisma.$executeRawUnsafe('TRUNCATE "ContratUtilisateurDocument"'), /append-only/);
  await assert.rejects(prisma.$executeRawUnsafe(`UPDATE "ContratUtilisateurDocument" SET "typeMime" = 'text/html' WHERE "id" = '${row.id}'`), /append-only|check/);
  await assert.rejects(prisma.user.delete({ where: { id: u.member } }), /./, 'un utilisateur ayant des contrats n’est pas supprimable');
});

test('PG — anciens contrats préservés ; échec d’enregistrement : l’objet envoyé est retiré, jamais un contrat déjà enregistré', async () => {
  const legacy = await prisma.contratUtilisateur.create({ data: { userId: u.comptable, type: 'CDI' as any, dateDebut: new Date('2025-01-01') } });
  const piece = await prisma.pieceUtilisateur.create({ data: { userId: u.comptable, contratId: legacy.id, type: 'CONTRAT' as any, nom: 'Ancien contrat signé', url: `users/${u.comptable}/pieces/ancien.pdf` } });
  const snapshot = async () => JSON.stringify([await prisma.contratUtilisateur.findUnique({ where: { id: legacy.id } }), await prisma.pieceUtilisateur.findUnique({ where: { id: piece.id } })]);
  const legacyBefore = await snapshot();
  await contracts.upload(u.principal, u.comptable, { intitule: 'Nouveau contrat' }, file(pdf('n')));
  assert.equal(await snapshot(), legacyBefore, 'anciens contrats et pièces inchangés');
  // Journal failure → the whole registration rolls back and the uploaded object is removed.
  const failing = new UserContractsService(prisma, fakeS3 as unknown as S3Service, { log: async () => { throw new Error('journal indisponible'); } } as unknown as ActivityLogService, authzFor(prisma));
  const before = await counts();
  await assert.rejects(failing.upload(u.principal, u.member, { intitule: 'Échec' }, file(pdf('x'))), /journal indisponible/);
  assert.deepEqual(await counts(), before, 'ni ligne, ni objet orphelin');
  // Storage outage → controlled 503, nothing recorded.
  const down = new UserContractsService(prisma, { ...fakeS3, putUserContract: async () => { throw new Error('r2 down'); } } as unknown as S3Service, activityLog, authzFor(prisma));
  assert.equal(await code(down.upload(u.principal, u.member, { intitule: 'Indisponible' }, file(pdf('y')))), 503);
  assert.deepEqual(await counts(), before);
  assert.equal(await code(contracts.upload(u.principal, 'inconnu', { intitule: 'Contrat X' }, file(pdf()))), 404);
  void ConflictException; void NotFoundException;
});

test('PG — imports concurrents du même fichier : un seul enregistrement, aucun objet orphelin ; échec de purge signalé, jamais silencieux', async () => {
  const same = pdf('concurrent');
  const target = await user('JURISTE', 'concurrent');
  const before = await counts();
  const outcomes = await Promise.all(Array.from({ length: 6 }, (_, i) => code(contracts.upload(u.principal, target.id, { intitule: `Contrat concurrent ${i}` }, file(same)))));
  assert.equal(outcomes.filter((o) => o === 'ok').length, 1, JSON.stringify(outcomes));
  assert.ok(outcomes.every((o) => o === 'ok' || o === 409), JSON.stringify(outcomes));
  const rows = await prisma.contratUtilisateurDocument.findMany({ where: { userId: target.id } });
  assert.equal(rows.length, 1);
  const ownObjects = () => [...objects.keys()].filter((key) => key.startsWith(`user-contracts/v1/${target.id}/`));
  assert.deepEqual(ownObjects(), [rows[0].cleStockage], 'exactement un objet, celui du contrat enregistré');
  assert.equal(await prisma.activityLog.count({ where: { action: 'CONTRAT_UTILISATEUR_AJOUTE', entityId: target.id } }), 1, 'un seul ajout journalisé');
  assert.equal((await counts())[0], before[0] + 1);
  // Several DIFFERENT files at once: all recorded, one object each.
  const many = await Promise.all(Array.from({ length: 5 }, (_, i) => contracts.upload(u.principal, target.id, { intitule: `Lot ${i}` }, file(pdf(`lot-${i}`)))));
  assert.equal(new Set(many.map((row) => row.id)).size, 5);
  assert.equal(ownObjects().length, 6);
  // A purge failure after a registration failure is logged (manual purge); the original error is preserved.
  const warnings: string[] = [];
  const failing = new UserContractsService(prisma, { ...fakeS3, discardUncommittedUserContract: async () => { throw new Error('r2 down'); } } as unknown as S3Service, { log: async () => { throw new Error('journal indisponible'); } } as unknown as ActivityLogService, authzFor(prisma));
  (failing as any).logger = { warn: (message: string) => warnings.push(message) };
  await assert.rejects(failing.upload(u.principal, target.id, { intitule: 'Purge en échec' }, file(pdf('purge'))), /journal indisponible/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /purger manuellement : user-contracts\/v1\//);
  assert.ok(!/Purge en échec/.test(warnings[0]), 'ni intitulé ni donnée personnelle dans le journal technique');
});

test('PG — isolation sur tous les circuits existants : pièces administratives, justificatifs financiers et sanctions ne peuvent ni lire, ni signer, ni supprimer un contrat', async () => {
  const { UserPiecesService } = await import('../src/modules/users/user-pieces.service');
  const s3 = new S3Service();
  const { AuthorizationService } = await import('../src/common/authorization/authorization.service');
  const pieces = new UserPiecesService(prisma, s3, activityLog, new AuthorizationService(prisma, authorization));
  const victim = await user('JURISTE', 'isolation');
  const key = `user-contracts/v1/${victim.id}/${randomUUID()}.pdf`;
  // A piece whose stored URL points at a contract key: the legacy circuit refuses to sign or delete it.
  const piece = await prisma.pieceUtilisateur.create({ data: { userId: victim.id, type: 'CONTRAT' as any, nom: 'Piège', url: key } });
  await assert.rejects(pieces.getDownloadUrl(u.principal, victim.id, piece.id), ForbiddenException);
  // PERM-03.1 — removing such a record deletes the RECORD only; the contract object is never touched.
  const deletedObjects: string[] = [];
  (s3 as any).deleteObject = async (objectKey: string) => { deletedObjects.push(objectKey); };
  await pieces.remove(u.principal, victim.id, piece.id);
  assert.equal(await prisma.pieceUtilisateur.count({ where: { id: piece.id } }), 0);
  assert.deepEqual(deletedObjects, [], 'aucun objet de stockage supprimé pour une référence non conforme');
  // Finance attachments only delete under finance/mouvements/.
  await assert.rejects(s3.deleteFinanceObject(key), ForbiddenException);
  // Sanctions storage has its own namespace regex and its own opt-in bucket.
  const { SanctionsStorageService } = await import('../src/modules/sanctions/sanctions-storage.service');
  const sanctions = new SanctionsStorageService();
  await assert.rejects(sanctions.read(key), /indisponible/);
  await assert.rejects(sanctions.put(key, { buffer: pdf(), size: 10, mimetype: 'application/pdf' }), /indisponible/);
  // Source audit: every method of the generic service that takes a key is covered by the reserved-prefix guard.
  const source = readFileSync('src/common/s3/s3.service.ts', 'utf8').replace(/\r\n/g, '\n');
  for (const name of ['getUploadUrl', 'getDownloadUrl', 'getViewUrl', 'getDocumentUploadUrl', 'getDocumentObjectInfo', 'getDocumentReadUrl', 'deleteObject']) {
    const start = source.search(new RegExp(`\\n  (async )?${name}\\(`));
    assert.ok(start > 0, name);
    assert.match(source.slice(start, start + 400), /assert(Generic|Legacy)Key\(key\)/, name);
  }
  assert.ok(source.includes('key.startsWith(USER_CONTRACT_PREFIX)'));
  // Only the dedicated methods accept a contract key, and only a strict contract key.
  assert.equal([...source.matchAll(/this\.contractKey\(/g)].length, 4); // put, lecture signée, copie, purge d’un objet non enregistré
});
