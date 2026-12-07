// FINANCE F04.2 — cancellation rules and permissions (node:test, no Jest, no database).
// Database behaviour (locks, uniqueness, statistics, AUTH-02 read) is covered by
// test/finance-f04-2-integration.pg.ts on a real disposable PostgreSQL.
// Run: node --import tsx --test test/finance-f04-2-cancellation.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { cancellableNature, cancellationBlocks, validCancellationReason, CANCELLATION_REASON_MESSAGE } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { authzFor } from './helpers/authz';

const D = (value: string | number) => new Prisma.Decimal(value);
const movement = (over: Record<string, unknown> = {}) => ({
  id: 'mvt-1', type: 'ENTREE', montant: D('180000.00'), categorie: 'DEPOT', source: 'AUTRE', dossierId: null, caisseId: 'acc',
  caisseDestinationId: null, contrePasseMouvementId: null, tiers: null, moyenPaiement: null,
  caisse: { id: 'acc', nom: 'Banque', type: 'BANCAIRE', devise: 'XOF', active: true }, dossier: null,
  paiement: null, provision: null, fraisOuvertureDossier: null, recuEncaissement: null, contrePassation: null, annulationOrigine: null,
  ...over,
}) as any;
const codes = (over: Record<string, unknown>, balance: string | null = '500000.00') => cancellationBlocks(movement(over), balance === null ? null : D(balance)).map(b => b.code);

// ---------------------------------------------------------------- annulable / non annulable
test('Entrée manuelle, sortie manuelle, dépense de dossier : annulables (aucun blocage)', () => {
  assert.deepEqual(codes({}), []);
  assert.deepEqual(codes({ type: 'SORTIE', categorie: 'FOURNITURES', source: 'ACHAT' }), []);
  assert.deepEqual(codes({ type: 'SORTIE', categorie: 'TRANSPORT', dossierId: 'dos-1', id: 'dossier-expense-x' }), []);
  assert.equal(cancellableNature(movement({})), 'ENTREE_MANUELLE');
  assert.equal(cancellableNature(movement({ type: 'SORTIE' })), 'SORTIE_MANUELLE');
  assert.equal(cancellableNature(movement({ type: 'SORTIE', dossierId: 'dos-1' })), 'DEPENSE_DOSSIER');
  assert.equal(cancellableNature(movement({ type: 'TRANSFERT' })), 'TRANSFERT'); // FINANCE F04.3
});

test('Solde insuffisant : entrée de 180 000 sur un solde de 179 999,99 → SOLDE_INSUFFISANT (jamais partiel) ; solde égal → autorisé', () => {
  assert.deepEqual(codes({}, '179999.99'), ['SOLDE_INSUFFISANT']);
  assert.deepEqual(codes({}, '180000.00'), []);
  assert.deepEqual(codes({}, null), ['SOLDE_INSUFFISANT']);
  // Reversing an exit adds money: never blocked by the balance.
  assert.deepEqual(codes({ type: 'SORTIE', source: 'ACHAT', categorie: 'ACHAT' }, '0.00'), []);
});

test('Compte désactivé : annulable (D4) ; devise historique FCFA : bloquée', () => {
  assert.deepEqual(codes({ caisse: { id: 'acc', nom: 'Ancien', type: 'BANCAIRE', devise: 'XOF', active: false } }), []);
  assert.deepEqual(codes({ caisse: { id: 'acc', nom: 'Ancien', type: 'BANCAIRE', devise: 'FCFA', active: true } }), ['DEVISE_HISTORIQUE']);
});

test('Déjà annulée, contre-passation, transfert, mouvement automatique, historique incohérent → refusés', () => {
  assert.deepEqual(codes({ annulationOrigine: { id: 'c' } }), ['DEJA_ANNULEE']);
  assert.deepEqual(codes({ contrePassation: { id: 'r' } }), ['DEJA_ANNULEE']);
  assert.deepEqual(codes({ source: 'CONTRE_PASSATION', contrePasseMouvementId: 'mvt-0' }), ['CONTRE_PASSATION']);
  // FINANCE F04.3 — transfers are now handled; one without its destination account is incoherent.
  assert.deepEqual(codes({ type: 'TRANSFERT', source: 'TRANSFERT', caisseDestinationId: 'acc-b' }), ['DONNEE_HISTORIQUE_INCOHERENTE']);
  for (const over of [{ source: 'PROVISION', categorie: 'PROVISION' }, { source: 'PAIEMENT_FACTURE', categorie: 'PAIEMENT_FACTURE' },
    { source: 'FRAIS_OUVERTURE_DOSSIER', categorie: 'FRAIS_OUVERTURE_DOSSIER' }, { paiement: { id: 'p' } }, { provision: { id: 'p' } },
    { fraisOuvertureDossier: { id: 'f' } }, { recuEncaissement: { id: 'r' } }]) {
    assert.deepEqual(codes(over), ['OPERATION_AUTOMATIQUE'], JSON.stringify(over));
  }
  assert.deepEqual(codes({ categorie: 'HONORAIRES' }), ['DONNEE_HISTORIQUE_INCOHERENTE']);
  assert.deepEqual(codes({ montant: D('0') }), ['DONNEE_HISTORIQUE_INCOHERENTE']);
  assert.deepEqual(codes({ montant: D('10.005') }), ['DONNEE_HISTORIQUE_INCOHERENTE']);
});

test('Motif : obligatoire, 10 à 500 caractères après suppression des espaces', () => {
  for (const bad of [undefined, null, 42, '', '   ', 'court', ' 123456789 ', 'x'.repeat(501)]) {
    assert.throws(() => validCancellationReason(bad as any), (e: any) => e.getStatus() === 400 && e.message === CANCELLATION_REASON_MESSAGE, String(bad));
  }
  assert.equal(validCancellationReason('  Erreur de saisie  '), 'Erreur de saisie');
  assert.equal(validCancellationReason('x'.repeat(500)).length, 500);
});

// ---------------------------------------------------------------- permissions (D2)
type Actor = { active: boolean; role: string } | null;
function permissionService(actor: Actor, invitations: (id: string) => unknown) {
  // PERM-03.4 — the central authorization reads the account and the principal authority from the database.
  const db: any = {
    user: { findUnique: async () => (actor ? { id: 'u', ...actor } : null) },
    invitationAuthority: { findUnique: async () => {
      try {
        const kind = (invitations('u') as { kind: string }).kind;
        return { principalUserId: kind === 'PRINCIPAL' ? 'u' : 'autre', principal: { active: true, role: kind === 'PRINCIPAL' && actor ? actor.role : 'AVOCAT' } };
      } catch (error) {
        if ((error as { code?: string }).code === 'P2010') throw error; // database error: propagated, never a refusal
        if (error instanceof ServiceUnavailableException) return { principalUserId: 'u', principal: { active: false, role: 'AVOCAT' } };
        return { principalUserId: 'autre', principal: { active: true, role: 'AVOCAT' } };
      }
    } },
  };
  const service = new FinanceCancellationPermissionService(db, authzFor(db));
  return { service, db };
}
const principal = () => ({ kind: 'PRINCIPAL' });
const delegate = () => ({ kind: 'DELEGATE' });
const forbidden = () => { throw new ForbiddenException('non'); };
const inoperative = () => { throw new ServiceUnavailableException('autorité inopérante'); };

test('Permission : COMPTABLE actif autorisé (droit global du comptable, indépendant du principal)', async () => {
  const { service, db } = permissionService({ active: true, role: 'COMPTABLE' }, () => ({ kind: 'NONE' }));
  assert.deepEqual(await service.evaluate('u', db), { allowed: true, reason: null });
});

test('Permission : responsable principal AVOCAT autorisé ; AVOCAT ordinaire et délégué refusés', async () => {
  assert.equal((await permissionService({ active: true, role: 'AVOCAT' }, principal).service.evaluate('u')).allowed, true);
  assert.deepEqual(await permissionService({ active: true, role: 'AVOCAT' }, forbidden).service.evaluate('u'), { allowed: false, reason: 'NON_HABILITE' });
  assert.deepEqual(await permissionService({ active: true, role: 'AVOCAT' }, delegate).service.evaluate('u'), { allowed: false, reason: 'NON_HABILITE' });
});

test('Permission : autorité AUTH-02 inopérante (principal plus AVOCAT ou inactif) → refus ; rôle sans Finance → refus', async () => {
  assert.deepEqual(await permissionService({ active: true, role: 'AVOCAT' }, inoperative).service.evaluate('u'), { allowed: false, reason: 'NON_HABILITE' });
  for (const role of ['JURISTE', 'COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'SECRETARIAT', 'ARCHIVISTE']) {
    assert.deepEqual(await permissionService({ active: true, role }, principal).service.evaluate('u'), { allowed: false, reason: 'SANS_ACCES_FINANCE' }, role);
  }
  assert.deepEqual(await permissionService({ active: false, role: 'COMPTABLE' }, principal).service.evaluate('u'), { allowed: false, reason: 'INACTIF' });
  assert.deepEqual(await permissionService(null, principal).service.evaluate('u'), { allowed: false, reason: 'INACTIF' });
  await assert.rejects(permissionService({ active: true, role: 'AVOCAT' }, forbidden).service.require('u'), (e: any) => e.getStatus() === 403);
});

test('Permission : une erreur base de données (conflit de sérialisation) est propagée, jamais transformée en refus', async () => {
  const conflict = Object.assign(new Error('could not serialize'), { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '40001' } } } });
  await assert.rejects(permissionService({ active: true, role: 'AVOCAT' }, () => { throw conflict; }).service.evaluate('u'), /could not serialize/);
});

// ---------------------------------------------------------------- frontend mirror and F02/F03 non-regression
test('Contre-passation : source réservée aux annulations (refusée en saisie manuelle F02/F03)', () => {
  const source = readFileSync(join(__dirname, '..', 'src', 'modules', 'finance', 'finance.service.ts'), 'utf8');
  const block = source.slice(source.indexOf('const sourcesAutomatiques'), source.indexOf('];', source.indexOf('const sourcesAutomatiques')));
  assert.match(block, /SourceMouvementFinance\.CONTRE_PASSATION/);
});
