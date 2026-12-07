// PERM-03.4 — invitations, délégations, révocations et concurrence (activation / révocation / worker) sur une VRAIE base PostgreSQL jetable.
// Aucun courriel réel : seul l'outbox chiffré est exercé. NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-perm03-4-invitations.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}
process.env.INVITATION_DELIVERY_KEYRING = `1:${'ab'.repeat(32)}`;
process.env.INVITATION_DELIVERY_ACTIVE_KEY_VERSION = '1';
process.env.WEB_URL ??= 'https://app.cabinet.test';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { InvitationsService } from '../src/modules/auth/invitations/invitations.service';
import { InvitationDelegationsService } from '../src/modules/auth/invitations/invitation-delegations.service';
import { InvitationSettings } from '../src/modules/auth/invitations/invitation-settings';
import { InvitationDeliveryKeyring, InvitationDeliveryOpener, InvitationDeliverySealer } from '../src/modules/auth/invitations/invitation-delivery-crypto';
import { InvitationDeliveryProcessor } from '../src/modules/auth/invitations/invitation-delivery.processor';
import { UserAdministrationService } from '../src/modules/users/user-administration.service';
import { UserPiecesService } from '../src/modules/users/user-pieces.service';
import { S3Service } from '../src/common/s3/s3.service';
import { authzFor } from './helpers/authz';

const prisma = new PrismaService();
const invitationAuthz = new InvitationAuthorizationService(prisma);
const settings = new InvitationSettings();
const keyring = new InvitationDeliveryKeyring();
const invitations = new InvitationsService(prisma, invitationAuthz, settings, new InvitationDeliverySealer(keyring));
const delegations = new InvitationDelegationsService(prisma, invitationAuthz);
const opener = new InvitationDeliveryOpener(keyring);
const processor = new InvitationDeliveryProcessor(prisma, settings, opener);
const activityLog = new ActivityLogService(prisma);
const spy = { async revokeAllForUser() { return 0; } };
const administration = new UserAdministrationService(prisma, invitationAuthz, spy as never, spy as never, activityLog);

const id: Record<string, string> = {};
const mk = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@perm034i.test`, passwordHash: 'x', role: role as any } });
const code = async (promise: Promise<unknown>) => { try { await promise; return 'ok'; } catch (e: any) { return e?.getStatus?.() ?? String(e); } };
const mail = (label: string) => `${label}-${randomUUID().slice(0, 8)}@invite.test`;
const PASSWORD = 'Mot-de-passe-personnel-2026';
const statusOf = async (invitationId: string) => (await prisma.userInvitation.findUniqueOrThrow({ where: { id: invitationId } })).status;
const deliveryOf = (invitationId: string) => prisma.invitationDelivery.findUniqueOrThrow({ where: { invitationId } });
async function secretsOf(invitationId: string) {
  const d = await deliveryOf(invitationId);
  return opener.open({ deliveryKey: d.deliveryKey, invitationId }, { ciphertext: d.payloadCiphertext!, nonce: d.payloadNonce!, authTag: d.payloadAuthTag!, keyVersion: d.keyVersion! });
}
const activationDto = (email: string, secrets: { token: string; provisionalPassword: string }) =>
  ({ token: secrets.token, email, provisionalPassword: secrets.provisionalPassword, name: 'Nouveau Membre', newPassword: PASSWORD, confirmPassword: PASSWORD }) as any;
async function invite(actor: string, role: string, label = 'invite') {
  const email = mail(label);
  const row: any = await invitations.create(actor, { email, role } as any);
  return { id: row.invitation.id as string, email };
}

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  id.principal = (await mk('AVOCAT', 'principal')).id;
  for (const name of ['delegue1', 'delegue2', 'delegue3', 'delegue4', 'ordinaire']) id[name] = (await mk('AVOCAT', name)).id;
  for (const role of ['COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'COMPTABLE', 'ARCHIVISTE', 'SECRETARIAT']) id[role] = (await mk(role, role.toLowerCase())).id;
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: id.principal, version: 1, designationReference: 'PERM-03-4-INV' } });
});
after(async () => { await prisma.$disconnect(); });

test('PG — qui invite quoi : AVOCAT par le principal seul ; autres profils par le principal et les délégués désignés ; gestion des délégations au principal seul', async () => {
  const delegation: any = await delegations.grant(id.principal, { delegateUserId: id.delegue1, assignableRoles: ['JURISTE', 'SECRETARIAT'] } as any);
  assert.ok(!('expiresAt' in delegation), 'aucune expiration automatique');
  assert.ok(!/model InvitationDelegation \{[^}]*expire/i.test(readFileSync('prisma/schema.prisma', 'utf8')), 'le modèle ne porte aucune échéance');
  assert.equal(await code(invite(id.principal, 'AVOCAT')), 'ok');
  for (const role of ['COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'COMPTABLE', 'ARCHIVISTE', 'SECRETARIAT']) assert.equal(await code(invite(id.principal, role)), 'ok', `principal → ${role}`);
  assert.equal(await code(invite(id.delegue1, 'JURISTE')), 'ok');
  assert.equal(await code(invite(id.delegue1, 'SECRETARIAT')), 'ok');
  assert.equal(await code(invite(id.delegue1, 'AVOCAT')), 403, 'jamais un AVOCAT par un délégué');
  assert.equal(await code(invite(id.delegue1, 'COMPTABLE')), 403, 'rôle hors délégation');
  assert.equal(await code(invite(id.ordinaire, 'JURISTE')), 403, 'avocat non délégué');
  for (const role of ['COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'COMPTABLE', 'ARCHIVISTE', 'SECRETARIAT']) assert.equal(await code(invite(id[role], 'JURISTE')), 403, `${role} n’invite pas`);
  // Delegation management: principal only, no sub-delegation.
  assert.equal(await code(delegations.grant(id.delegue1, { delegateUserId: id.delegue2, assignableRoles: ['JURISTE'] } as any)), 403);
  assert.equal(await code(delegations.list(id.delegue1)), 403);
  assert.equal(await code(delegations.revoke(id.delegue1, delegation.id)), 403);
  assert.equal(await code(delegations.list(id.principal)), 'ok');
  // Global view: principal only; a delegate sees his own invitations.
  const all: any = await invitations.list(id.principal, { page: 1, limit: 100 } as any);
  const own: any = await invitations.list(id.delegue1, { page: 1, limit: 100 } as any);
  assert.ok(all.total > own.total && own.total === 2, `${all.total} / ${own.total}`);
  assert.equal(await code(invitations.list(id.ordinaire, { page: 1, limit: 10 } as any)), 403);
  assert.equal(await code(invitations.list(id.JURISTE, { page: 1, limit: 10 } as any)), 403);
  // Resend / revoke: principal or the issuing delegate (still authorised) only.
  const sec = await invite(id.delegue1, 'JURISTE');
  assert.equal(await code(invitations.revoke(id.ordinaire, sec.id)), 403);
  assert.equal(await code(invitations.resend(id.ordinaire, sec.id)), 403);
  await delegations.grant(id.principal, { delegateUserId: id.delegue2, assignableRoles: ['JURISTE'] } as any);
  assert.equal(await code(invitations.revoke(id.delegue2, sec.id)), 403, 'un autre délégué ne gère pas l’invitation d’autrui');
  assert.equal(await code(invitations.revoke(id.delegue1, sec.id)), 'ok');
  assert.equal(await statusOf(sec.id), 'REVOKED');
});

test('PG — révocation d’une délégation : invitations actives non utilisées révoquées, comptes déjà activés intacts, droits de gestion retirés', async () => {
  await prisma.invitationDelegation.updateMany({ where: { delegateUserId: id.delegue3 }, data: {} });
  const delegation: any = await delegations.grant(id.principal, { delegateUserId: id.delegue3, assignableRoles: ['JURISTE', 'ARCHIVISTE'] } as any);
  const used = await invite(id.delegue3, 'JURISTE', 'used');
  const pendingOne = await invite(id.delegue3, 'ARCHIVISTE', 'pending1');
  const pendingTwo = await invite(id.delegue3, 'JURISTE', 'pending2');
  assert.deepEqual(await invitations.activate(activationDto(used.email, await secretsOf(used.id))), { activated: true, sessionIssued: false, activationSessionAvailable: false });
  const account = await prisma.user.findFirstOrThrow({ where: { email: used.email.toLowerCase() } });
  const sealedBefore = await secretsOf(pendingTwo.id);
  await delegations.revoke(id.principal, delegation.id);
  assert.equal(await statusOf(pendingOne.id), 'REVOKED');
  assert.equal(await statusOf(pendingTwo.id), 'REVOKED');
  assert.equal(await statusOf(used.id), 'ACCEPTED', 'invitation déjà utilisée : inchangée');
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: account.id } })).active, true, 'compte déjà activé : intact');
  assert.equal((await deliveryOf(pendingOne.id)).status === 'PENDING', false, 'livraison invalidée');
  assert.equal(await code(invitations.revoke(id.delegue3, pendingOne.id)), 403);
  assert.equal(await code(invite(id.delegue3, 'JURISTE')), 403, 'plus aucun droit d’inviter');
  // A revoked invitation can never be activated.
  assert.equal((await deliveryOf(pendingTwo.id)).payloadCiphertext, null, 'secrets scellés purgés à la révocation');
  assert.equal(await code(invitations.activate(activationDto(pendingTwo.email, sealedBefore))), 400);
  assert.equal(await prisma.user.count({ where: { email: pendingTwo.email.toLowerCase() } }), 0);
});

test('PG — perte du rôle AVOCAT ou désactivation du délégué : délégations et invitations en attente révoquées, aucune restauration à la réactivation', async () => {
  for (const [name, action] of [['delegue2', 'role'], ['delegue4', 'deactivate']] as const) {
    if (name === 'delegue4') await delegations.grant(id.principal, { delegateUserId: id.delegue4, assignableRoles: ['JURISTE'] } as any);
    const pending = await invite(id[name], 'JURISTE', name);
    const sealedBefore = await secretsOf(pending.id);
    assert.equal(await statusOf(pending.id), 'PENDING');
    if (action === 'role') assert.equal(await code(administration.changeRole(id.principal, id[name], 'JURISTE' as any)), 'ok');
    else assert.equal(await code(administration.deactivate(id.principal, id[name])), 'ok');
    assert.equal(await statusOf(pending.id), 'REVOKED', `${name} : invitation en attente révoquée`);
    assert.equal(await prisma.invitationDelegation.count({ where: { delegateUserId: id[name], revokedAt: null } }), 0, `${name} : délégation révoquée`);
    assert.equal(await code(invitations.activate(activationDto(pending.email, sealedBefore))), 400, 'activation impossible');
  }
  assert.equal(await code(administration.reactivate(id.principal, id.delegue4)), 'ok');
  assert.equal(await code(invite(id.delegue4, 'JURISTE')), 403, 'rien n’est restauré par la réactivation');
});

test('PG — concurrence activation / révocation / worker : jamais à la fois compte créé et invitation révoquée ; livraison jamais soumise après révocation', async () => {
  const outcomes = { activated: 0, revoked: 0 };
  for (let round = 0; round < 8; round += 1) {
    const created = await invite(id.principal, 'JURISTE', `race${round}`);
    const secrets = await secretsOf(created.id);
    const [activation, revocation, claim] = await Promise.allSettled([
      invitations.activate(activationDto(created.email, secrets)),
      invitations.revoke(id.principal, created.id),
      processor.claimNext(),
    ]);
    const status = await statusOf(created.id);
    const accounts = await prisma.user.count({ where: { email: created.email.toLowerCase() } });
    assert.ok(['ACCEPTED', 'REVOKED'].includes(status), `${round} : ${status}`);
    assert.equal(accounts, status === 'ACCEPTED' ? 1 : 0, `${round} : compte créé ⇔ invitation acceptée`);
    assert.equal(activation.status === 'fulfilled', status === 'ACCEPTED', `${round} : activation`);
    assert.equal(revocation.status === 'fulfilled', status === 'REVOKED', `${round} : révocation`);
    if (status === 'ACCEPTED') outcomes.activated += 1; else outcomes.revoked += 1;
    // The worker either claimed before the decision (then the next steps are blocked) or found nothing: never a submission of a dead invitation.
    if (claim.status === 'fulfilled' && claim.value.kind === 'CLAIMED' && claim.value.claim.invitationId === created.id) {
      const prepared = await processor.prepare(claim.value.claim);
      assert.equal(prepared.kind === 'READY', false, `${round} : invitation terminée, aucune soumission`);
    }
    const delivery = await deliveryOf(created.id);
    assert.ok(!(delivery.status === 'PENDING' && delivery.leaseToken === null && delivery.payloadCiphertext !== null), `${round} : livraison non réutilisable`);
  }
  assert.ok(outcomes.activated + outcomes.revoked === 8);
  // Sequential: revoke then claim → nothing is claimed; activation after revocation → refused.
  const dead = await invite(id.principal, 'ARCHIVISTE', 'dead');
  const secrets = await secretsOf(dead.id);
  await invitations.revoke(id.principal, dead.id);
  let guard = 0;
  while (guard++ < 30) { const next = await processor.claimNext(); if (next.kind === 'EMPTY') break; if (next.kind === 'CLAIMED') assert.notEqual(next.claim.invitationId, dead.id); }
  assert.equal(await code(invitations.activate(activationDto(dead.email, secrets))), 400);
  assert.equal(await prisma.user.count({ where: { email: dead.email.toLowerCase() } }), 0);
});

test('PG — pièces administratives : enregistrement concurrent d’un même fichier = un seul succès (409 pour les autres), index d’unicité partiel, taille annoncée bornée', async () => {
  const objects = new Map<string, { taille: number; type: string }>();
  const fakeS3 = {
    async getUploadUrl(key: string) { return `https://signed.test/put/${key}`; },
    async getUserPieceUploadUrl(key: string) { return `https://signed.test/put/${key}`; },
    async getDownloadUrl(key: string) { return `https://signed.test/get/${key}`; },
    async getDocumentObjectInfo(key: string) { const object = objects.get(key); if (!object) throw new Error('NotFound'); return object; },
    async deleteObject(key: string) { objects.delete(key); },
  };
  const pieces = new UserPiecesService(prisma, fakeS3 as unknown as S3Service, activityLog, authzFor(prisma));
  const { storageKey } = await pieces.presignUpload(id.JURISTE, id.JURISTE, { filename: 'cni.pdf', contentType: 'application/pdf', taille: 1000 });
  objects.set(storageKey, { taille: 2048, type: 'application/pdf' });
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => pieces.create(id.JURISTE, id.JURISTE, { type: 'CNI' as any, nom: 'cni.pdf', url: storageKey })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  for (const r of results.filter(r => r.status === 'rejected') as PromiseRejectedResult[]) assert.equal(r.reason?.getStatus?.(), 409);
  assert.equal(await prisma.pieceUtilisateur.count({ where: { url: storageKey } }), 1);
  // The unique index guards the recent rows at the database level (historical duplicates are never touched).
  const index = await prisma.$queryRaw<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE tablename = 'PieceUtilisateur' AND indexdef ILIKE '%UNIQUE%' AND indexdef ILIKE '%url%'`;
  assert.equal(index.length, 1);
  await assert.rejects(prisma.pieceUtilisateur.create({ data: { userId: id.JURISTE, type: 'CNI' as any, nom: 'copie.pdf', url: storageKey } as any }), (e: any) => e?.code === 'P2002');
  // Declared size and ownership: oversize refused before any signed URL; a foreign user's folder refused.
  assert.equal(await code(pieces.presignUpload(id.JURISTE, id.JURISTE, { filename: 'gros.pdf', contentType: 'application/pdf', taille: 11 * 1024 * 1024 } as any)), 400);
  assert.equal(await code(pieces.presignUpload(id.JURISTE, id.COMPTABLE, { filename: 'a.pdf', contentType: 'application/pdf', taille: 1000 })), 403);
  const foreign = `users/${id.COMPTABLE}/pieces/${randomUUID()}.pdf`;
  objects.set(foreign, { taille: 10, type: 'application/pdf' });
  assert.equal(await code(pieces.create(id.JURISTE, id.JURISTE, { type: 'CNI' as any, nom: 'x.pdf', url: foreign })), 400);
});
