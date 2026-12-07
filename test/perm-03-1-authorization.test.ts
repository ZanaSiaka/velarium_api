// PERM-03.1 — central authorization: matrix of the 8 functional profiles, absolute prohibitions, contextual scopes,
// revocation and Prisma filters. Pure unit test (in-memory doubles, no database, no network).
// Run: node --import tsx --test test/perm-03-1-authorization.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { AuthorizationService, NO_ROWS } from '../src/common/authorization/authorization.service';
import { ABSOLUTE_PROHIBITIONS, Actor, PERMISSIONS, Permission, RULES, isPermitted } from '../src/common/authorization/permissions';

const ROLES = ['AVOCAT', 'COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'COMPTABLE', 'ARCHIVISTE', 'SECRETARIAT'] as const;
// The eight functional profiles: the principal lawyer + the seven Prisma roles (ordinary AVOCAT included).
const PROFILES: { name: string; actor: Actor }[] = [
  { name: 'principal', actor: { id: 'p', role: 'AVOCAT' as any, isPrincipal: true } },
  ...ROLES.map(role => ({ name: role === 'AVOCAT' ? 'avocat ordinaire' : role, actor: { id: 'u-' + role, role: role as any, isPrincipal: false } })),
];
const PIECE_PERMISSIONS = [PERMISSIONS.USER_PIECE_READ, PERMISSIONS.USER_PIECE_DOWNLOAD, PERMISSIONS.USER_PIECE_UPLOAD, PERMISSIONS.USER_PIECE_DELETE];

test('matrice des 8 profils : le principal agit sur toute pièce, tous les autres exclusivement sur les leurs', () => {
  assert.equal(PROFILES.length, 8);
  for (const { name, actor } of PROFILES) {
    for (const permission of PIECE_PERMISSIONS) {
      assert.equal(isPermitted(actor, permission, { ownerId: actor.id }), true, `${name} / ${permission} / sa pièce`);
      assert.equal(isPermitted(actor, permission, { ownerId: 'un-autre' }), name === 'principal', `${name} / ${permission} / pièce d’un autre`);
      assert.equal(isPermitted(actor, permission), name === 'principal' ? true : false, `${name} / ${permission} / sans contexte`);
    }
  }
});

test('le principal se distingue de l’avocat ordinaire par la désignation, jamais par le rôle seul', () => {
  const ordinary: Actor = { id: 'a', role: 'AVOCAT' as any, isPrincipal: false };
  assert.equal(isPermitted(ordinary, PERMISSIONS.USER_PIECE_READ, { ownerId: 'autre' }), false);
  assert.equal(isPermitted({ ...ordinary, isPrincipal: true }, PERMISSIONS.USER_PIECE_READ, { ownerId: 'autre' }), true);
});

test('interdictions absolues : personne, principal compris, ne modifie les contrats ni le journal ni ne lit un calendrier personnel d’autrui', () => {
  assert.equal(ABSOLUTE_PROHIBITIONS.size, 5);
  for (const permission of ABSOLUTE_PROHIBITIONS) {
    for (const { actor } of PROFILES) assert.equal(isPermitted(actor, permission, { ownerId: actor.id, createdById: actor.id }), false, permission);
  }
  // Even a (mistaken) rule can never grant them.
  const rules = { ...RULES, USER_CONTRACT_UPDATE: { principal: ['GLOBAL' as const], roles: { '*': ['GLOBAL' as const] } } };
  assert.equal(isPermitted(PROFILES[0].actor, PERMISSIONS.USER_CONTRACT_UPDATE, {}, rules), false);
});

test('refus par défaut : permission inconnue ou sans règle, acteur sans identifiant', () => {
  for (const { actor } of PROFILES) {
    assert.equal(isPermitted(actor, 'FINANCE_CAISSE_READ' as Permission, { ownerId: actor.id }), false);
  }
  assert.equal(isPermitted({ id: '', role: 'AVOCAT' as any, isPrincipal: true }, PERMISSIONS.USER_PIECE_READ), false);
  assert.equal(isPermitted(undefined as unknown as Actor, PERMISSIONS.USER_PIECE_READ), false);
});

// ---------------------------------------------------------------------------------------------------- service doubles
type Db = {
  users: Record<string, { id: string; role: string; active: boolean }>;
  authority: { principalUserId: string; principal: { active: boolean; role: string } } | null | 'missing-table';
  dossiers: Record<string, { avocatResponsableId: string | null; collaborateurs: { userId: string }[] }>;
};
const build = (db: Db, rules: typeof RULES = RULES) => {
  const prisma = {
    user: { findUnique: async ({ where }: any) => db.users[where.id] ?? null },
    invitationAuthority: { findUnique: async () => { if (db.authority === 'missing-table') throw Object.assign(new Error('x'), { code: 'P2021' }); return db.authority; } },
    dossier: { findUnique: async ({ where }: any) => db.dossiers[where.id] ?? null },
  };
  class Testable extends AuthorizationService { protected override get rules() { return rules; } }
  return new Testable(prisma as any, { describeCapabilities: async () => ({ kind: 'DELEGATE' }) } as any);
};
const baseDb = (): Db => ({
  users: {
    p: { id: 'p', role: 'AVOCAT', active: true }, a: { id: 'a', role: 'AVOCAT', active: true }, c: { id: 'c', role: 'COMPTABLE', active: true },
    off: { id: 'off', role: 'AVOCAT', active: false },
  },
  authority: { principalUserId: 'p', principal: { active: true, role: 'AVOCAT' } },
  dossiers: { d1: { avocatResponsableId: 'a', collaborateurs: [{ userId: 'c' }] } },
});

test('acteur chargé depuis la base : compte inactif ou absent refusé, rôle et principal lus en base (pas dans le jeton)', async () => {
  const db = baseDb();
  const service = build(db);
  await assert.rejects(service.actor('off'), UnauthorizedException);
  await assert.rejects(service.actor('inconnu'), UnauthorizedException);
  await assert.rejects(service.actor(undefined), UnauthorizedException);
  assert.deepEqual(await service.actor('p'), { id: 'p', role: 'AVOCAT', isPrincipal: true });
  assert.equal((await service.actor('a')).isPrincipal, false);
  // Role changed in the database: the next decision follows it immediately.
  db.users.a.role = 'JURISTE';
  assert.equal((await service.actor('a')).role, 'JURISTE');
  // Deactivation applies at once.
  db.users.a.active = false;
  await assert.rejects(service.actor('a'), UnauthorizedException);
});

test('principal actif : désignation inexistante, principal désactivé ou non avocat, table absente → personne n’est principal', async () => {
  const db = baseDb();
  const service = build(db);
  assert.equal(await service.activePrincipalId(), 'p');
  db.authority = { principalUserId: 'p', principal: { active: false, role: 'AVOCAT' } };
  assert.equal(await service.activePrincipalId(), null);
  assert.equal((await service.actor('p')).isPrincipal, false);
  db.authority = { principalUserId: 'p', principal: { active: true, role: 'JURISTE' } };
  assert.equal(await service.activePrincipalId(), null);
  db.authority = null;
  assert.equal(await service.activePrincipalId(), null);
  db.authority = 'missing-table';
  assert.equal(await service.activePrincipalId(), null);
  assert.equal(await service.invitationKind('a'), 'DELEGATE');
});

test('assert : 403 générique ; hasGlobal distingue l’accès global du contextuel', async () => {
  const service = build(baseDb());
  const principal = await service.actor('p');
  const lawyer = await service.actor('a');
  assert.throws(() => service.assert(lawyer, PERMISSIONS.USER_PIECE_READ, { ownerId: 'p' }), ForbiddenException);
  assert.doesNotThrow(() => service.assert(lawyer, PERMISSIONS.USER_PIECE_READ, { ownerId: 'a' }));
  assert.equal(service.hasGlobal(principal, PERMISSIONS.USER_PIECE_READ), true);
  assert.equal(service.hasGlobal(lawyer, PERMISSIONS.USER_PIECE_READ), false);
});

// Test-only rule table: contextual scopes, each attached to ONE permission. Real modules add theirs in PERM-03.2+.
const T = (name: string) => name as Permission;
const TEST_RULES = {
  ...RULES,
  [T('T_DOSSIER_READ')]: { roles: { AVOCAT: ['GLOBAL'], COMPTABLE: ['ASSIGNED'], JURISTE: ['ASSIGNED'] } },
  [T('T_DOSSIER_EDIT')]: { roles: { AVOCAT: ['RESPONSIBLE'], JURISTE: ['RESPONSIBLE'] } },
  [T('T_NOTE_EDIT')]: { roles: { '*': ['CREATOR'] } },
  [T('T_EVENT_READ')]: { roles: { '*': ['PARTICIPANT', 'CREATOR'] } },
} as unknown as typeof RULES;

test('périmètres contextuels : affectation, responsabilité, création, participation — chaque permission séparément', async () => {
  const db = baseDb();
  const service = build(db, TEST_RULES);
  const accountant = await service.actor('c'); // collaborator of d1
  const lawyer = await service.actor('a'); // responsible for d1
  const dossier = (await service.dossierContext('d1'))!;
  assert.deepEqual(dossier, { responsableId: 'a', collaboratorIds: ['c'] });
  // Assigned collaborator reads, but the assignment does NOT open the edit permission of the same module.
  assert.equal(service.can(accountant, T('T_DOSSIER_READ'), { dossier }), true);
  assert.equal(service.can(accountant, T('T_DOSSIER_EDIT'), { dossier }), false);
  assert.equal(service.can(accountant, T('T_DOSSIER_READ'), { dossier: { responsableId: 'x', collaboratorIds: [] } }), false, 'dossier non affecté');
  // Responsible lawyer: edit on HIS dossier only.
  assert.equal(service.can(lawyer, T('T_DOSSIER_EDIT'), { dossier }), true);
  assert.equal(service.can(lawyer, T('T_DOSSIER_EDIT'), { dossier: { responsableId: 'x', collaboratorIds: ['a'] } }), false, 'collaborateur ≠ responsable');
  // Creator and participant.
  assert.equal(service.can(accountant, T('T_NOTE_EDIT'), { createdById: 'c' }), true);
  assert.equal(service.can(accountant, T('T_NOTE_EDIT'), { createdById: 'a' }), false);
  assert.equal(service.can(accountant, T('T_EVENT_READ'), { participantIds: ['c', 'a'] }), true);
  assert.equal(service.can(accountant, T('T_EVENT_READ'), { participantIds: ['a'] }), false);
  assert.equal(service.can(accountant, T('T_EVENT_READ'), { participantIds: null }), false);
  assert.equal(await service.isAssignedToDossier('c', 'd1'), true);
  assert.equal(await service.isResponsibleForDossier('c', 'd1'), false);
  assert.equal(await service.isAssignedToDossier('c', 'inconnu'), false);
});

test('révocation : retirer le collaborateur ou le responsable retire l’accès à la requête suivante', async () => {
  const db = baseDb();
  const service = build(db, TEST_RULES);
  const accountant = await service.actor('c');
  await assert.doesNotReject(service.assertOnDossier(accountant, T('T_DOSSIER_READ'), 'd1'));
  db.dossiers.d1.collaborateurs = []; // assignment revoked
  await assert.rejects(service.assertOnDossier(accountant, T('T_DOSSIER_READ'), 'd1'), ForbiddenException);
  db.dossiers.d1.avocatResponsableId = 'p'; // responsibility transferred
  await assert.rejects(service.assertOnDossier(await service.actor('a'), T('T_DOSSIER_EDIT'), 'd1'), ForbiddenException);
  await assert.rejects(service.assertOnDossier(accountant, T('T_DOSSIER_READ'), 'inexistant'), NotFoundException);
});

test('filtres Prisma : global = {}, contextuel = OR des périmètres accordés, sinon aucune ligne', async () => {
  const service = build(baseDb(), TEST_RULES);
  const lawyer = await service.actor('a');
  const accountant = await service.actor('c');
  const secretary: Actor = { id: 's', role: 'SECRETARIAT' as any, isPrincipal: false };
  assert.deepEqual(service.dossierScopeWhere(lawyer, T('T_DOSSIER_READ')), {});
  assert.deepEqual(service.dossierScopeWhere(accountant, T('T_DOSSIER_READ')), { OR: [{ OR: [{ avocatResponsableId: 'c' }, { collaborateurs: { some: { userId: 'c' } } }] }] });
  assert.deepEqual(service.dossierScopeWhere(lawyer, T('T_DOSSIER_EDIT')), { OR: [{ avocatResponsableId: 'a' }] });
  assert.deepEqual(service.dossierScopeWhere(secretary, T('T_DOSSIER_READ')), NO_ROWS, 'rôle sans règle : aucune ligne');
  assert.deepEqual(service.dossierScopeWhere(accountant, T('INCONNUE')), NO_ROWS, 'permission inconnue : aucune ligne');
  assert.deepEqual(service.ownershipWhere(accountant, T('T_NOTE_EDIT'), { ownerField: 'userId', createdByField: 'createdById' }), { OR: [{ createdById: 'c' }] });
  assert.deepEqual(service.ownershipWhere(accountant, PERMISSIONS.USER_PIECE_READ, { ownerField: 'userId' }), { OR: [{ userId: 'c' }] });
  assert.deepEqual(service.ownershipWhere({ ...accountant, id: 'p', isPrincipal: true }, PERMISSIONS.USER_PIECE_READ, { ownerField: 'userId' }), {});
});
