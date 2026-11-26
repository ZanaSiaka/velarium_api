// FINANCE F04.3 — cancellation of transfers: pure rules (node:test, no Jest, no database).
// Database behaviour is covered by test/finance-f04-3-integration.pg.ts (real disposable PostgreSQL).
// Run: node --import tsx --test test/finance-f04-3-transfers.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '../generated/prisma/client';
import {
  cancellableNature,
  cancellationBlocks,
  cancellationWarnings,
  counterEntryShape,
} from '../src/modules/finance/finance-cancellation.service';

const D = (value: string | number) => new Prisma.Decimal(value);
const account = (id: string, over: Record<string, unknown> = {}) => ({ id, nom: `Compte ${id}`, type: 'BANCAIRE', devise: 'XOF', active: true, ...over });
const transfer = (over: Record<string, unknown> = {}) => ({
  id: 'trf-1', type: 'TRANSFERT', montant: D('50000.00'), categorie: 'AUTRE', source: 'TRANSFERT', dossierId: null,
  caisseId: 'A', caisseDestinationId: 'B', contrePasseMouvementId: null, tiers: null, moyenPaiement: null,
  caisse: account('A'), caisseDestination: account('B'), dossier: null,
  paiement: null, provision: null, fraisOuvertureDossier: null, recuEncaissement: null, contrePassation: null, annulationOrigine: null,
  ...over,
}) as any;
const balances = (a: string, b: string) => new Map([['A', D(a)], ['B', D(b)]]);
const codes = (over: Record<string, unknown> = {}, a = '0.00', b = '50000.00') => cancellationBlocks(transfer(over), balances(a, b)).map(x => x.code);

test('Transfert XOF cohérent : annulable ; seul le solde du compte de destination compte (T1)', () => {
  assert.deepEqual(codes(), []);
  assert.deepEqual(codes({}, '0.00', '50000.00'), [], 'destination exactement suffisante');
  assert.deepEqual(codes({}, '999999.00', '49999.99'), ['SOLDE_INSUFFISANT'], 'origine riche, destination insuffisante');
  assert.equal(cancellableNature(transfer()), 'TRANSFERT');
});

test('Solde insuffisant : message explicite nommant le compte de destination, jamais partiel', () => {
  const [block] = cancellationBlocks(transfer(), balances('0.00', '20000.00'));
  assert.equal(block.code, 'SOLDE_INSUFFISANT');
  assert.match(block.message, /compte de destination « Compte B »/);
  assert.match(block.message, /20000\.00 XOF disponibles pour restituer 50000\.00 XOF au compte « Compte A »/);
  assert.deepEqual(cancellationBlocks(transfer(), new Map([['A', D('0')]])).map(x => x.code), ['SOLDE_INSUFFISANT'], 'solde destination illisible');
  assert.deepEqual(cancellationBlocks(transfer(), null).map(x => x.code), ['SOLDE_INSUFFISANT']);
});

test('Devises (T3/T6) : FCFA à l’origine ou à la destination → DEVISE_HISTORIQUE ; devises différentes → DEVISES_DIFFERENTES', () => {
  assert.deepEqual(codes({ caisse: account('A', { devise: 'FCFA' }) }), ['DEVISE_HISTORIQUE']);
  assert.deepEqual(codes({ caisseDestination: account('B', { devise: 'FCFA' }) }), ['DEVISE_HISTORIQUE']);
  assert.deepEqual(codes({ caisseDestination: account('B', { devise: 'EUR' }) }), ['DEVISES_DIFFERENTES']);
});

test('Transferts historiques incohérents → DONNEE_HISTORIQUE_INCOHERENTE', () => {
  assert.deepEqual(codes({ caisseDestinationId: 'A', caisseDestination: account('A') }), ['DONNEE_HISTORIQUE_INCOHERENTE'], 'même compte');
  assert.deepEqual(codes({ caisseDestination: null }), ['DONNEE_HISTORIQUE_INCOHERENTE'], 'destination absente');
  assert.deepEqual(codes({ source: 'AUTRE' }), ['DONNEE_HISTORIQUE_INCOHERENTE'], 'source inattendue');
  assert.deepEqual(codes({ type: 'ENTREE' }), ['DONNEE_HISTORIQUE_INCOHERENTE'], 'entrée avec destination');
  assert.deepEqual(codes({ categorie: 'PROVISION' }), ['DONNEE_HISTORIQUE_INCOHERENTE'], 'catégorie réservée');
  assert.deepEqual(codes({ montant: D('0') }), ['DONNEE_HISTORIQUE_INCOHERENTE']);
});

test('Double annulation et contre-passation de transfert → refusées', () => {
  assert.deepEqual(codes({ annulationOrigine: { id: 'c' } }), ['DEJA_ANNULEE']);
  assert.deepEqual(codes({ contrePassation: { id: 'r' } }), ['DEJA_ANNULEE']);
  assert.deepEqual(codes({ source: 'CONTRE_PASSATION', contrePasseMouvementId: 'trf-0', caisseId: 'B', caisseDestinationId: 'A' }), ['CONTRE_PASSATION']);
});

test('Écriture inverse : un seul TRANSFERT destination → origine ; entrées et sorties inchangées (F04.2)', () => {
  assert.deepEqual(counterEntryShape({ type: 'TRANSFERT', caisseId: 'A', caisseDestinationId: 'B' } as any), { type: 'TRANSFERT', caisseId: 'B', caisseDestinationId: 'A' });
  assert.deepEqual(counterEntryShape({ type: 'ENTREE', caisseId: 'A', caisseDestinationId: null } as any), { type: 'SORTIE', caisseId: 'A', caisseDestinationId: null });
  assert.deepEqual(counterEntryShape({ type: 'SORTIE', caisseId: 'A', caisseDestinationId: null } as any), { type: 'ENTREE', caisseId: 'A', caisseDestinationId: null });
});

test('T2 : avertissement si le compte RECEVEUR (origine du transfert) est désactivé ; aucun si seul le compte qui restitue l’est', () => {
  const [warning] = cancellationWarnings(transfer({ caisse: account('A', { active: false }) }));
  assert.equal(warning.code, 'COMPTE_RECEVEUR_DESACTIVE');
  assert.equal(warning.compteId, 'A');
  assert.match(warning.message, /« Compte A » est désactivé : il recevra 50000\.00 XOF/);
  assert.deepEqual(cancellationWarnings(transfer({ caisseDestination: account('B', { active: false }) })), []);
  assert.deepEqual(cancellationWarnings(transfer()), []);
  // Deactivated accounts never block (D4).
  assert.deepEqual(codes({ caisse: account('A', { active: false }), caisseDestination: account('B', { active: false }) }), []);
});

test('Non-régression F04.2 : entrées, sorties et forme à solde unique inchangées', () => {
  const entry = { ...transfer(), type: 'ENTREE', source: 'AUTRE', categorie: 'DEPOT', caisseDestinationId: null, caisseDestination: null };
  assert.deepEqual(cancellationBlocks(entry, D('50000.00')).map(x => x.code), []);
  assert.deepEqual(cancellationBlocks(entry, D('49999.99')).map(x => x.code), ['SOLDE_INSUFFISANT']);
  const exit = { ...entry, type: 'SORTIE', source: 'ACHAT', categorie: 'ACHAT' };
  assert.deepEqual(cancellationBlocks(exit, D('0.00')).map(x => x.code), []);
  assert.equal(cancellationWarnings({ ...exit, caisse: account('A', { active: false }) })[0]?.code, 'COMPTE_RECEVEUR_DESACTIVE', 'F04.2 : annuler une sortie crédite le compte');
  assert.deepEqual(cancellationWarnings({ ...entry, caisse: account('A', { active: false }) }), [], 'F04.2 : annuler une entrée débite le compte');
});
