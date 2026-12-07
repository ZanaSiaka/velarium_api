// FINANCE F04.5d.2 — withdrawal API and idempotent creation: pure rules, validations, routes (no database).
// Run: node --import tsx --test test/finance-f04-5d-2-api.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoneException, RequestMethod } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { Prisma } from '../generated/prisma/client';
import { idempotentId } from '../src/common/finance/idempotency';
import { ContextImputation, ContextInvoice, ContextProvision, imputationCreationAnalysis, imputationWithdrawalAnalysis, WITHDRAWAL_CONSEQUENCES } from '../src/common/finance/imputation-context';
import { ProvisionsController } from '../src/modules/provisions/provisions.controller';
import { ProvisionsService, withdrawalReason } from '../src/modules/provisions/provisions.service';
import { authzFor } from './helpers/authz';

const cash = (over: Record<string, unknown> = {}) => ({ id: 'mvt-p1', montant: '1000.00', type: 'ENTREE', source: 'PROVISION', dossierId: 'dos-1',
  caisse: { devise: 'XOF' }, paiement: null, provision: { id: 'p1' }, fraisOuvertureDossier: null, contrePassation: null, ...over }) as any;
const provision = (over: Partial<ContextProvision> = {}): ContextProvision => ({
  id: 'p1', dossierId: 'dos-1', montant: '1000.00', factureId: null, mouvementFinance: cash(), dossierReference: 'DOS-1', dossierClientId: 'c1',
  devise: 'XOF', recu: { id: 'r1', numero: 'REC-2026-0001' }, imputations: [{ id: 'i1', factureId: 'f1', montant: '500.00' }], ...over });
const invoice = (p: ContextProvision, over: Partial<ContextInvoice> = {}): ContextInvoice => ({
  id: 'f1', numero: 'FACT-1', statut: 'PARTIELLEMENT_PAYEE', dossierId: 'dos-1', clientId: 'c1', montantTTC: '1180.00', dateEcheance: new Date('2999-12-31'),
  paiements: [], provisions: [], imputationsProvision: [{ id: 'i1', provisionId: 'p1', montant: '500.00', provision: p }], fraisOuvertureDossier: null, ...over });
const imputation = (over: Partial<ContextImputation> = {}): ContextImputation => ({
  id: 'i1', provisionId: 'p1', factureId: 'f1', montant: '500.00', dateImputation: new Date('2026-11-17'), createdAt: new Date('2026-11-17'), createdById: 'u1',
  active: true, dateRetrait: null, motifRetrait: null, retraitId: null, createdBy: { id: 'u1', name: 'Comptable' }, retraitPar: null, ...over });
const target = (p = provision(), inv = invoice(p), imp = imputation()) => ({ provision: p, invoice: inv, imputation: imp, actor: { id: 'u1', name: 'Comptable' } });
const codes = (analysis: { blocks: { code: string }[] }) => analysis.blocks.map(b => b.code);

test('Motif du retrait : normalisé, 10 à 500 caractères, message propre au retrait', () => {
  assert.equal(withdrawalReason('  Imputation saisie à tort  '), 'Imputation saisie à tort');
  assert.equal(withdrawalReason('1234567890'), '1234567890');
  assert.equal(withdrawalReason('x'.repeat(500)).length, 500);
  for (const value of ['123456789', '   neuf c.   ', 'x'.repeat(501), undefined, null, 42])
    assert.throws(() => withdrawalReason(value), (e: any) => e.getStatus() === 400 && /motif du retrait/.test(e.message));
});

test('Portées d’idempotence dédiées : création = id de l’imputation, retrait = retraitId', () => {
  assert.equal(idempotentId('imputation-creation', 'k'), 'imputation-creation-k');
  assert.equal(idempotentId('imputation-withdrawal', 'k'), 'imputation-withdrawal-k');
});

test('Analyse commune : retrait simple → chiffres avant/après exacts, aucune conséquence de trésorerie', () => {
  const a = imputationWithdrawalAnalysis(target(), true);
  assert.deepEqual(codes(a), []);
  assert.deepEqual(a.figures.provision, { id: 'p1', dossierId: 'dos-1', dossierReference: 'DOS-1', recuNumero: 'REC-2026-0001', montantInitialExact: '1000.00',
    montantImputeAvantExact: '500.00', montantImputeApresExact: '0.00', disponibleAvantExact: '500.00', disponibleApresExact: '1000.00', devise: 'XOF' });
  assert.deepEqual(a.figures.facture, { id: 'f1', numero: 'FACT-1', montantTTCExact: '1180.00', totalRegleAvantExact: '500.00', totalRegleApresExact: '0.00',
    resteAPayerAvantExact: '680.00', resteAPayerApresExact: '1180.00', statutAvant: 'PARTIELLEMENT_PAYEE', statutApres: 'ENVOYEE' });
  assert.equal(a.figures.fraisOuverture, null);
  assert.ok(WITHDRAWAL_CONSEQUENCES.some(c => c.startsWith('Aucun mouvement de trésorerie')) && WITHDRAWAL_CONSEQUENCES.some(c => c.startsWith('Aucun remboursement')));
});

test('Analyse commune : blocages (permission, déjà retirée, provision annulée, affectation historique, facture d’un autre dossier, frais ambigus)', () => {
  assert.deepEqual(codes(imputationWithdrawalAnalysis(target(), false)), ['PERMISSION']);
  const p = provision({ imputations: [] });
  const retiree = imputationWithdrawalAnalysis(target(p, invoice(p, { imputationsProvision: [] }), imputation({ active: null, dateRetrait: new Date(), motifRetrait: 'Déjà retirée auparavant' })), true);
  assert.deepEqual(codes(retiree), ['IMPUTATION_RETIREE']);
  assert.equal(retiree.figures.facture.statutApres, 'PARTIELLEMENT_PAYEE', 'nothing changes for a withdrawn imputation');
  const cancelled = provision({ mouvementFinance: cash({ contrePassation: { id: 'rev', date: new Date() } }) });
  assert.ok(codes(imputationWithdrawalAnalysis(target(cancelled, invoice(cancelled)), true)).includes('PROVISION_ANNULEE'));
  const legacy = provision({ factureId: 'f0' });
  assert.ok(codes(imputationWithdrawalAnalysis(target(legacy, invoice(legacy)), true)).includes('AFFECTATION_HISTORIQUE'));
  const base = provision();
  assert.ok(codes(imputationWithdrawalAnalysis(target(base, invoice(base, { dossierId: 'dos-2' })), true)).includes('FACTURE_AMBIGUE'));
  // Fee PAYE with its own movement, invoice fully paid before: ambiguous → blocked.
  const full = provision({ imputations: [{ id: 'i1', factureId: 'f1', montant: '1180.00' }], montant: '1180.00', mouvementFinance: cash({ montant: '1180.00' }) });
  const fee = { id: 'fee', statut: 'PAYE', mouvementFinanceId: 'mvt-fee', montant: '180.00', factureId: 'f1', datePaiement: new Date('2026-11-20') };
  const paid = invoice(full, { statut: 'PAYEE', imputationsProvision: [{ id: 'i1', provisionId: 'p1', montant: '1180.00', provision: full }], fraisOuvertureDossier: fee });
  assert.deepEqual(codes(imputationWithdrawalAnalysis(target(full, paid, imputation({ montant: '1180.00' })), true)), ['FRAIS_OUVERTURE_AMBIGUS']);
  // Same without own movement: RETOUR_A_FACTURE.
  const ok = imputationWithdrawalAnalysis(target(full, { ...paid, fraisOuvertureDossier: { ...fee, mouvementFinanceId: null } }, imputation({ montant: '1180.00' })), true);
  assert.deepEqual([codes(ok), ok.figures.fraisOuverture], [[], { id: 'fee', statutAvant: 'PAYE', statutApres: 'FACTURE', impact: 'RETOUR_A_FACTURE' }]);
});

test('Création : règles F04.5a inchangées sur le contexte (annulée, dossier/client, doublon actif, éligibilité, montant) ; frais réglés via la facture', () => {
  const ctx = (p: ContextProvision, inv: ContextInvoice) => ({ provision: p, invoice: inv, imputation: null, actor: null });
  const free = provision({ imputations: [] });
  const open = invoice(free, { statut: 'ENVOYEE', imputationsProvision: [] });
  const ok = imputationCreationAnalysis(ctx(free, open), new Prisma.Decimal('300'));
  assert.deepEqual([ok.status, ok.impute.toFixed(2), ok.disponible.toFixed(2), ok.feeToPay], ['PARTIELLEMENT_PAYEE', '300.00', '700.00', null]);
  assert.throws(() => imputationCreationAnalysis({ provision: null, invoice: open, imputation: null, actor: null }, new Prisma.Decimal(1)), (e: any) => e.getStatus() === 404);
  const cancelled = provision({ imputations: [], mouvementFinance: cash({ contrePassation: { id: 'rev', date: new Date() } }) });
  assert.throws(() => imputationCreationAnalysis(ctx(cancelled, open), new Prisma.Decimal(1)), (e: any) => e.getResponse().code === 'PROVISION_ANNULEE');
  assert.throws(() => imputationCreationAnalysis(ctx(free, { ...open, clientId: 'c2' }), new Prisma.Decimal(1)), (e: any) => e.getStatus() === 400);
  assert.throws(() => imputationCreationAnalysis(ctx(provision(), open), new Prisma.Decimal(1)), (e: any) => /déjà une imputation active/.test(e.message));
  assert.throws(() => imputationCreationAnalysis(ctx(free, { ...open, statut: 'BROUILLON' }), new Prisma.Decimal(1)), (e: any) => e.getStatus() === 400);
  assert.throws(() => imputationCreationAnalysis(ctx(free, open), new Prisma.Decimal('1180.01')), (e: any) => /dépasse/.test(e.message));
  // F04.6.1 — the fee is settled only with proof: attached to this invoice, one fee line of its amount.
  const fee = { id: 'fee', statut: 'FACTURE', mouvementFinanceId: null, montant: '180.00', factureId: 'f1', datePaiement: null };
  const feeLine = [{ type: 'FRAIS_OUVERTURE_DOSSIER', montant: '180.00', quantite: '1', prixUnitaire: '180.00' }];
  const withFee = { ...open, lignes: feeLine, fraisOuvertureDossier: fee };
  assert.equal(imputationCreationAnalysis(ctx(free, withFee), new Prisma.Decimal('1000')).feeToPay, null, 'not fully paid');
  const big = provision({ imputations: [], montant: '2000.00', mouvementFinance: cash({ montant: '2000.00' }) });
  assert.equal(imputationCreationAnalysis(ctx(big, withFee), new Prisma.Decimal('1180')).feeToPay?.id, 'fee');
  assert.equal(imputationCreationAnalysis(ctx(big, { ...withFee, lignes: [] }), new Prisma.Decimal('1180')).feeToPay, null, 'no fee line: not settled');
  assert.equal(imputationCreationAnalysis(ctx(big, { ...withFee, fraisOuvertureDossier: { ...fee, mouvementFinanceId: 'mvt-fee' } }), new Prisma.Decimal('1180')).feeToPay, null, 'independent encashment: never touched');
});

test('Routes : GET …/retrait/apercu, POST …/retrait (clé + corps), POST …/imputations (clé), DELETE → 410 sans appel au service', async () => {
  const route = (name: keyof ProvisionsController) => [Reflect.getMetadata(PATH_METADATA, ProvisionsController.prototype[name]), Reflect.getMetadata(METHOD_METADATA, ProvisionsController.prototype[name])];
  assert.deepEqual(route('previewImputationWithdrawal'), [':id/imputations/:imputationId/retrait/apercu', RequestMethod.GET]);
  assert.deepEqual(route('withdrawImputation'), [':id/imputations/:imputationId/retrait', RequestMethod.POST]);
  assert.deepEqual(route('createImputation'), [':id/imputations', RequestMethod.POST]);
  assert.deepEqual(route('removeImputation'), [':id/imputations/:imputationId', RequestMethod.DELETE]);
  const calls: unknown[][] = [];
  const service = new Proxy({}, { get: (_t, name) => (...args: unknown[]) => { calls.push([name, ...args]); return 'ok'; } }) as unknown as ProvisionsService;
  const controller = new ProvisionsController(service);
  const request = { user: { id: 'u1' } } as any;
  controller.previewImputationWithdrawal(request, 'p1', 'i1');
  controller.withdrawImputation(request, 'p1', 'i1', { motif: 'Motif du retrait test' }, 'key-1');
  controller.createImputation(request, 'p1', { factureId: 'f1', montant: 10 } as any, 'key-2');
  assert.deepEqual(calls, [['previewImputationWithdrawal', 'p1', 'i1', 'u1'], ['withdrawImputation', 'p1', 'i1', 'u1', { motif: 'Motif du retrait test' }, 'key-1'],
    ['createImputation', 'p1', { factureId: 'f1', montant: 10 }, 'u1', 'key-2']]);
  assert.throws(() => controller.withdrawImputation({ user: {} } as any, 'p1', 'i1', { motif: 'x' }, 'k'), (e: any) => e.getStatus() === 401);
  assert.throws(() => controller.removeImputation(), (e: any) => e instanceof GoneException && (e.getResponse() as any).code === 'RETRAIT_LOGIQUE_REQUIS');
  assert.equal(calls.length, 3, 'DELETE never reaches the service');
});

test('Refus avant tout accès à la base : clé absente ou invalide (création et retrait), motif invalide, auteur absent', async () => {
  const untouchable = new Proxy({}, { get: () => { throw new Error('the database must not be reached'); } }) as any;
  const service = new ProvisionsService(untouchable, untouchable, authzFor(untouchable));
  await assert.rejects(service.createImputation('p1', { factureId: 'f1', montant: 10 } as any, 'u1', undefined), (e: any) => e.getStatus() === 400);
  await assert.rejects(service.createImputation('p1', { factureId: 'f1', montant: 10 } as any, 'u1', 'pas-une-cle'), (e: any) => e.getStatus() === 400);
  await assert.rejects(service.withdrawImputation('p1', 'i1', 'u1', { motif: 'Motif valide du retrait' }, undefined), (e: any) => e.getStatus() === 400);
  await assert.rejects(service.withdrawImputation('p1', 'i1', 'u1', { motif: 'court' }, '5f0c1c5e-7b5a-4d7c-9a51-8d6f3b2e1a90'), (e: any) => e.getStatus() === 400 && /motif du retrait/.test(e.message));
  await assert.rejects(service.withdrawImputation('p1', 'i1', undefined, { motif: 'Motif valide du retrait' }, '5f0c1c5e-7b5a-4d7c-9a51-8d6f3b2e1a90'), (e: any) => e.getStatus() === 401);
  await assert.rejects(service.previewImputationWithdrawal('p1', 'i1', undefined), (e: any) => e.getStatus() === 401);
});
