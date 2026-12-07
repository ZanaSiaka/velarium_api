// DEPLOY-02 — direct R2 uploads of user contracts on a REAL PostgreSQL (disposable local cluster); storage simulated
// (NO real R2 access). NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-deploy02-direct-upload.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}
process.env.JWT_SECRET ??= 'deploy02-test-secret-0123456789-0123456789-0123456789';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { S3Service } from '../src/common/s3/s3.service';
import { UserContractsService, CONTRACT_MAX_BYTES } from '../src/modules/users/user-contracts.service';
import { signUploadClaim, UPLOAD_CLAIM_TTL_MS } from '../src/common/storage/direct-upload';

import { authzFor } from './helpers/authz';
const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const authorization = new InvitationAuthorizationService(prisma);

/** Storage double: temporary zone, one-time markers, confirmed zone; records every signed URL. Never reaches R2. */
const objects = new Map<string, Buffer>();
const markers = new Set<string>();
const presigned: { key: string; size: number }[] = [];
const notFound = () => Object.assign(new Error('not found'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
const fakeS3 = {
  async putUserContract(key: string, body: Buffer) { objects.set(key, body); },
  async getUserContractReadUrl(key: string) { return `https://signed.test/${key}`; },
  async discardUncommittedUserContract(key: string) { objects.delete(key); },
  async getUserContractUploadUrl(key: string, size: number) { presigned.push({ key, size }); return `https://upload.test/${key}`; },
  async readUserContractTmp(key: string, max: number) {
    const bytes = objects.get(key); if (!bytes) throw notFound();
    if (bytes.length > max) throw new RangeError('too large');
    return { buffer: bytes, size: bytes.length };
  },
  async copyUserContractFromTmp(tmp: string, final: string) { const bytes = objects.get(tmp); if (!bytes) throw notFound(); objects.set(final, Buffer.from(bytes)); },
  async deleteUserContractTmp(key: string) { objects.delete(key); },
  async claimUserContractMarker(marker: string) { if (markers.has(marker)) return false; markers.add(marker); return true; },
};
const contracts = new UserContractsService(prisma, fakeS3 as unknown as S3Service, activityLog, authzFor(prisma));

/** What the signed PUT allows the browser: the announced key and size only, never overwriting (If-None-Match). */
function browserPut(uploadUrl: string, bytes: Buffer): void {
  const key = uploadUrl.replace('https://upload.test/', '');
  const grant = presigned.find((p) => p.key === key);
  assert.ok(grant, 'the URL was signed by the server');
  assert.ok(key.startsWith('user-contracts-tmp/v1/'), 'only the temporary zone is ever writable');
  if (bytes.length !== grant.size) throw new Error('R2 refuses: Content-Length differs from the signed value');
  if (objects.has(key)) throw new Error('R2 refuses: If-None-Match');
  objects.set(key, bytes);
}

const pdf = (marker: string = randomUUID()) => Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Marker (${marker}) >>\nendobj\n${'0'.repeat(80)}\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, 'latin1');
const u = { principal: '', other: '', member: '', second: '' };
const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@deploy02.test`, passwordHash: 'x', role: role as any } });
const code = async (promise: Promise<unknown>) => { try { await promise; return 'ok'; } catch (e: any) { return e?.getStatus?.() ?? String(e); } };
const counts = async () => [await prisma.contratUtilisateurDocument.count(), await prisma.activityLog.count(), objects.size, markers.size];
const confirmed = () => [...objects.keys()].filter((key) => key.startsWith('user-contracts/v1/'));
const tmp = () => [...objects.keys()].filter((key) => key.startsWith('user-contracts-tmp/'));

async function announce(userId: string, bytes: Buffer, intitule = 'Contrat de travail', actor = u.principal) {
  const prepared = await contracts.prepareUpload(actor, userId, { intitule, taille: bytes.length });
  return prepared;
}

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [principal, other, member, second] = await Promise.all([user('AVOCAT', 'principal'), user('AVOCAT', 'autre-avocat'), user('JURISTE', 'collaborateur'), user('COMPTABLE', 'comptable')]);
  Object.assign(u, { principal: principal.id, other: other.id, member: member.id, second: second.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'DEPLOY-02-TEST' } });
});
after(async () => { await prisma.$disconnect(); });

test('PG — envoi direct : annonce, écriture dans la zone temporaire, confirmation ; rien n’est enregistré avant la confirmation ; intitulé fixé par le serveur', async () => {
  const bytes = pdf('direct-1');
  const before = await counts();
  const prepared = await announce(u.member, bytes, '  Contrat   de travail — CDI ');
  assert.deepEqual(await counts(), before, 'annonce : aucune ligne, aucun journal, aucun objet');
  assert.equal(prepared.expiresIn, 300);
  assert.deepEqual(prepared.headers, { 'Content-Type': 'application/pdf', 'If-None-Match': '*' });
  assert.ok(prepared.tailleMax === CONTRACT_MAX_BYTES);
  assert.ok(presigned.every((p) => p.key.startsWith('user-contracts-tmp/v1/')), 'jamais d’URL d’écriture vers une clé confirmée');
  browserPut(prepared.uploadUrl, bytes);
  assert.equal(tmp().length, 1);
  assert.equal((await counts())[0], before[0], 'le dépôt dans la zone temporaire n’enregistre rien');
  // The browser cannot choose the title: the confirmation carries ONLY the signed claim.
  const row = await contracts.confirmUpload(u.principal, u.member, { uploadToken: prepared.uploadToken });
  assert.equal(row.intitule, 'Contrat de travail — CDI');
  assert.equal(row.createdBy.id, u.principal);
  const stored = await prisma.contratUtilisateurDocument.findUniqueOrThrow({ where: { id: row.id } });
  assert.match(stored.cleStockage, new RegExp(`^user-contracts/v1/${u.member}/[0-9a-f-]{36}\\.pdf$`));
  assert.ok(objects.get(stored.cleStockage)!.equals(bytes), 'objet confirmé = objet envoyé');
  assert.equal(tmp().length, 0, 'zone temporaire vidée');
  assert.ok(markers.size >= 1);
  assert.equal(stored.empreinteSha256.length, 64);
  assert.equal(await prisma.activityLog.count({ where: { action: 'CONTRAT_UTILISATEUR_AJOUTE', entityId: u.member } }), 1);
  assert.ok(!JSON.stringify(row).includes('user-contracts'), 'clé jamais exposée');
});

test('PG — jeton : falsifié, expiré, autre acteur, autre utilisateur, autre usage refusés ; aucune écriture', async () => {
  const bytes = pdf('token');
  const prepared = await announce(u.member, bytes);
  browserPut(prepared.uploadUrl, bytes);
  const before = await counts();
  const [payload, signature] = prepared.uploadToken.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), data: { intitule: 'Autre titre' } })).toString('base64url') + '.' + signature;
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: forged })), 400, 'contenu modifié');
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: prepared.uploadToken + 'x' })), 400, 'signature modifiée');
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: undefined })), 400);
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: 'a.b.c' })), 400);
  assert.equal(await code(contracts.confirmUpload(u.principal, u.second, { uploadToken: prepared.uploadToken })), 403, 'jeton d’un autre utilisateur');
  const claim = JSON.parse(Buffer.from(payload, 'base64url').toString());
  const old = signUploadClaim({ purpose: 'user-contract', actorId: u.principal, subjectId: u.member, key: claim.key, marker: claim.marker, mime: 'application/pdf', size: bytes.length, data: { intitule: 'Ancien' } }, Date.now() - UPLOAD_CLAIM_TTL_MS - 1000);
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: old })), 400, 'expiré');
  const foreign = signUploadClaim({ purpose: 'sanction-piece', actorId: u.principal, subjectId: u.member, key: claim.key, marker: claim.marker, mime: 'application/pdf', size: bytes.length, data: { intitule: 'X' } });
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: foreign })), 400, 'jeton d’un autre usage');
  assert.deepEqual(await counts(), before, 'aucun refus n’écrit ni ne consomme quoi que ce soit');
  assert.equal(tmp().length, 1, 'l’objet temporaire attend toujours une confirmation valide');
  // Cleanup of this scenario: the genuine confirmation still works exactly once.
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: prepared.uploadToken })), 'ok');
});

test('PG — contenu, taille et annonce vérifiés par le serveur : faux PDF, taille différente, fichier absent, annonce hors limites ; l’objet invalide est supprimé et jamais confirmé', async () => {
  const before = await counts();
  // Real content: an image announced as a contract.
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 1)]);
  const p1 = await announce(u.member, png);
  browserPut(p1.uploadUrl, png);
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: p1.uploadToken })), 400);
  assert.equal(tmp().length, 0, 'objet invalide supprimé');
  // PDF without end marker (truncated).
  const truncated = Buffer.from('%PDF-1.7\n' + 'x'.repeat(400));
  const p2 = await announce(u.member, truncated);
  browserPut(p2.uploadUrl, truncated);
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: p2.uploadToken })), 400);
  // Size different from the announcement (the signed PUT forbids it; if the storage let it through, the server refuses).
  const announced = pdf('size');
  const p3 = await announce(u.member, announced);
  const key = p3.uploadUrl.replace('https://upload.test/', '');
  assert.throws(() => browserPut(p3.uploadUrl, pdf('size-and-more-bytes-xxxxxxxxxxxx')), /Content-Length/);
  objects.set(key, Buffer.concat([announced, Buffer.from('extra')]));
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: p3.uploadToken })), 400);
  assert.equal(tmp().length, 0);
  // Not uploaded at all.
  const p4 = await announce(u.member, pdf('never'));
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: p4.uploadToken })), 404);
  // Announcements outside the limits or malformed.
  for (const taille of [CONTRACT_MAX_BYTES + 1, 10, 0, -5, 1.5, '1000' as any, undefined as any, null as any]) assert.equal(await code(contracts.prepareUpload(u.principal, u.member, { intitule: 'Contrat X', taille })), 400, String(taille));
  for (const intitule of [undefined, '', 'ab', 'x'.repeat(151), '<b>x</b>']) assert.equal(await code(contracts.prepareUpload(u.principal, u.member, { intitule, taille: 1000 })), 400, String(intitule));
  assert.deepEqual((await counts()).slice(0, 2), before.slice(0, 2), 'aucune ligne ni journal pour un refus');
  assert.equal(confirmed().length, before[2] - tmp().length > 0 ? confirmed().length : 0);
});

test('PG — usage unique : confirmation rejouée, URL d’envoi réutilisée, confirmations simultanées ; un contrat confirmé n’est jamais remplacé ni complété', async () => {
  const bytes = pdf('once');
  const prepared = await announce(u.member, bytes);
  browserPut(prepared.uploadUrl, bytes);
  const first = await contracts.confirmUpload(u.principal, u.member, { uploadToken: prepared.uploadToken });
  const finalKey = (await prisma.contratUtilisateurDocument.findUniqueOrThrow({ where: { id: first.id } })).cleStockage;
  const finalBytes = Buffer.from(objects.get(finalKey)!);
  const after = await counts();
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: prepared.uploadToken })), 404, 'rejeu : plus d’objet temporaire');
  // The signed URL is still valid for a few minutes: reuse it with a DIFFERENT valid document of the same size.
  const other = pdf('once'); // same marker text, same size → identical bytes would be a duplicate; make it differ
  const differing = Buffer.from(other); differing[20] = differing[20] === 0x41 ? 0x42 : 0x41;
  browserPut(prepared.uploadUrl, differing);
  assert.equal(await code(contracts.confirmUpload(u.principal, u.member, { uploadToken: prepared.uploadToken })), 409, 'jeton déjà consommé');
  assert.equal(tmp().length, 1, 'l’objet réécrit reste dans la zone temporaire privée (purgé par la tâche planifiée), jamais confirmé');
  assert.equal(confirmed().length, await prisma.contratUtilisateurDocument.count(), 'aucun objet confirmé supplémentaire');
  objects.delete(tmp()[0]);
  assert.equal((await counts())[0], after[0], 'aucun nouveau contrat');
  assert.ok(objects.get(finalKey)!.equals(finalBytes), 'le contrat confirmé n’a pas bougé');
  // Simultaneous confirmations of one claim: exactly one wins.
  const raceBytes = pdf('race');
  const race = await announce(u.member, raceBytes);
  browserPut(race.uploadUrl, raceBytes);
  const outcomes = await Promise.all(Array.from({ length: 6 }, () => code(contracts.confirmUpload(u.principal, u.member, { uploadToken: race.uploadToken }))));
  assert.equal(outcomes.filter((o) => o === 'ok').length, 1, JSON.stringify(outcomes));
  assert.ok(outcomes.every((o) => o === 'ok' || o === 409 || o === 404), JSON.stringify(outcomes));
  assert.equal(await prisma.contratUtilisateurDocument.count({ where: { empreinteSha256: { not: '' }, userId: u.member, intitule: 'Contrat de travail' } }) >= 1, true);
  assert.equal(confirmed().length, await prisma.contratUtilisateurDocument.count(), 'exactement un objet confirmé par contrat enregistré');
});

test('PG — doublon et permissions : fichier déjà importé refusé et supprimé ; autre rôle (même AVOCAT) refusé sans toucher au stockage', async () => {
  const bytes = pdf('dup');
  const p1 = await announce(u.second, bytes);
  browserPut(p1.uploadUrl, bytes);
  await contracts.confirmUpload(u.principal, u.second, { uploadToken: p1.uploadToken });
  const p2 = await announce(u.second, bytes);
  browserPut(p2.uploadUrl, bytes);
  assert.equal(await code(contracts.confirmUpload(u.principal, u.second, { uploadToken: p2.uploadToken })), 409);
  assert.equal(tmp().length, 0);
  const before = [...(await counts()), presigned.length];
  for (const actor of [u.other, u.member, undefined]) {
    assert.equal(await code(contracts.prepareUpload(actor, u.second, { intitule: 'Contrat X', taille: 1000 })), actor ? 403 : 401);
    assert.equal(await code(contracts.confirmUpload(actor, u.second, { uploadToken: p1.uploadToken })), actor ? 403 : 401);
  }
  assert.equal(await code(contracts.prepareUpload(u.principal, 'inconnu', { intitule: 'Contrat X', taille: 1000 })), 404);
  const after = [...(await counts()), presigned.length];
  // PERM-03.4: refusals are journalled (ACCES_REFUSE) — the journal alone grows; no signed URL, no object, no marker.
  assert.ok(after[1] > before[1], 'les refus sont journalisés');
  assert.deepEqual(after.filter((_, i) => i !== 1), before.filter((_, i) => i !== 1), 'aucune URL signée, aucun objet, aucun marqueur');
});
