// FINANCE F04.5a — provision cancellation: pure rules (no database).
// Run: node --import tsx --test test/finance-f04-5-provisions.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '../generated/prisma/client';
import { provisionCancellationAnalysis, type ProvisionTarget } from '../src/modules/finance/finance-cancellation.service';
import { readProvisionBalance } from '../src/common/finance/financial-read';
import { openingFeeRegularisation } from '../src/common/finance/billing';
import { withMovementInvoice } from '../src/modules/finance/finance.service';
import { receiptCancellationMention } from '../src/modules/recus/recus.service';
import { SUPPORTED_CANCELLATION_TARGETS } from '../src/modules/finance/dto/create-annulation.dto';

const D = (value: string) => new Prisma.Decimal(value);
function target(over: Partial<ProvisionTarget> = {}, movement: Partial<NonNullable<ProvisionTarget['movement']>> = {}): ProvisionTarget {
  return {
    id: 'provision-1', dossierId: 'dos-1', dossierReference: 'DOS-1', montant: D('500.00'), factureId: null,
    datePaiement: new Date('2026-11-20'), moyenPaiement: 'VIREMENT', recu: { id: 'rec-1', numero: 'REC-2026-0001' }, imputations: [],
    movement: {
      id: 'provision-1', type: 'ENTREE', source: 'PROVISION', categorie: 'PROVISION', montant: D('500.00'), dossierId: 'dos-1',
      caisseId: 'acc-a', caisseDestinationId: null, contrePasseMouvementId: null, moyenPaiement: 'VIREMENT', tiers: 'Client',
      description: null, date: new Date('2026-11-20'), caisse: { id: 'acc-a', nom: 'Banque A', type: 'BANCAIRE', devise: 'XOF', active: true },
      paiementId: null, fraisOuvertureId: null, contrePassationId: null, annulationOrigineId: null, ...movement,
    },
    ...over,
  };
}
const codes = (t: ProvisionTarget, balance: Prisma.Decimal | null = D('10000.00')) => provisionCancellationAnalysis(t, balance).blocks.map(b => b.code);

test('Cible PROVISION acceptée par le DTO, en plus de MOUVEMENT et PAIEMENT', () => {
  assert.deepEqual([...SUPPORTED_CANCELLATION_TARGETS], ['MOUVEMENT', 'PAIEMENT', 'PROVISION']);
});

test('Provision conforme jamais imputée, solde suffisant → aucun blocage ; montants exacts', () => {
  const analysis = provisionCancellationAnalysis(target(), D('500.00'));
  assert.deepEqual(analysis.blocks, []);
  assert.deepEqual(analysis.warnings, []);
  assert.deepEqual([analysis.balance.montantInitial, analysis.balance.montantImpute, analysis.balance.montantDisponible, analysis.balance.mode],
    ['500.00', '0.00', '500.00', 'NON_AFFECTEE']);
});

test('Sans mouvement → DONNEE_HISTORIQUE_INCOHERENTE ; déjà annulée → DEJA_ANNULEE ; contre-passation → CONTRE_PASSATION', () => {
  assert.deepEqual(codes(target({ movement: null })), ['DONNEE_HISTORIQUE_INCOHERENTE']);
  assert.deepEqual(codes(target({}, { contrePassationId: 'reversal-x' })), ['DEJA_ANNULEE']);
  assert.deepEqual(codes(target({}, { annulationOrigineId: 'cancellation-x' })), ['DEJA_ANNULEE']);
  assert.deepEqual(codes(target({}, { source: 'CONTRE_PASSATION' })), ['CONTRE_PASSATION']);
  assert.deepEqual(codes(target({}, { contrePasseMouvementId: 'mvt-0' })), ['CONTRE_PASSATION']);
});

test('Mouvement non conforme → DONNEE_HISTORIQUE_INCOHERENTE (jamais réparé)', () => {
  const variants: Partial<NonNullable<ProvisionTarget['movement']>>[] = [
    { type: 'SORTIE' }, { source: 'AUTRE' }, { categorie: 'DEPOT' }, { caisseDestinationId: 'acc-b' }, { dossierId: 'dos-2' },
    { montant: D('499.99') }, { paiementId: 'pay-1' }, { fraisOuvertureId: 'fee-1' }, { caisse: null },
  ];
  for (const variant of variants) assert.deepEqual(codes(target({}, variant)), ['DONNEE_HISTORIQUE_INCOHERENTE'], JSON.stringify(variant));
  assert.deepEqual(codes(target({ montant: D('0.00') }, { montant: D('0.00') })), ['DONNEE_HISTORIQUE_INCOHERENTE']);
});

test('Devises : historique → DEVISE_HISTORIQUE ; autre devise ISO → DEVISES_DIFFERENTES', () => {
  const caisse = (devise: string) => ({ caisse: { id: 'acc-a', nom: 'Banque A', type: 'BANCAIRE', devise, active: true } });
  assert.deepEqual(codes(target({}, caisse('FCFA'))), ['DEVISE_HISTORIQUE']);
  assert.deepEqual(codes(target({}, caisse('EUR'))), ['DEVISES_DIFFERENTES']);
});

test('Affectation historique, imputations (même partielles) et solde : tous les blocages métier listés', () => {
  assert.deepEqual(codes(target({ factureId: 'fac-legacy' })), ['AFFECTATION_HISTORIQUE']);
  const imputed = target({ imputations: [{ id: 'imp-1', factureId: 'fac-1', factureNumero: 'FACT-2026-001', montant: '100.00' }] });
  const analysis = provisionCancellationAnalysis(imputed, D('10000.00'));
  assert.deepEqual(analysis.blocks.map(b => b.code), ['IMPUTATIONS_ACTIVES']);
  assert.match(analysis.blocks[0].message, /FACT-2026-001 \(100\.00 XOF\)/);
  const full = target({ imputations: [{ id: 'imp-1', factureId: 'fac-1', factureNumero: 'FACT-2026-001', montant: '500.00' }] });
  assert.deepEqual(codes(full), ['IMPUTATIONS_ACTIVES']);
  assert.deepEqual(codes(target({ factureId: 'fac-legacy', imputations: full.imputations }), D('10.00')), ['AFFECTATION_HISTORIQUE', 'IMPUTATIONS_ACTIVES', 'SOLDE_INSUFFISANT']);
});

test('Solde insuffisant ou indisponible → SOLDE_INSUFFISANT (jamais de solde négatif, jamais partiel)', () => {
  assert.deepEqual(codes(target(), D('499.99')), ['SOLDE_INSUFFISANT']);
  assert.deepEqual(codes(target(), null), ['SOLDE_INSUFFISANT']);
  assert.deepEqual(codes(target(), D('500.00')), []);
});

test('Compte désactivé → avertissement COMPTE_DESACTIVE, annulation autorisée (D4)', () => {
  const analysis = provisionCancellationAnalysis(target({}, { caisse: { id: 'acc-a', nom: 'Banque A', type: 'BANCAIRE', devise: 'XOF', active: false } }), D('500.00'));
  assert.deepEqual(analysis.blocks, []);
  assert.deepEqual(analysis.warnings.map(w => [w.code, w.compteId]), [['COMPTE_DESACTIVE', 'acc-a']]);
});

test('readProvisionBalance : annulée conforme → ANNULEE (imputé 0, disponible 0) ; annulée encore affectée → AMBIGUE ; non annulée inchangée', () => {
  const base = { montant: '500.00', factureId: null, imputations: [] as { montant: string }[] };
  assert.deepEqual(readProvisionBalance({ ...base, mouvementFinance: { contrePassation: { id: 'r' } } }),
    { montantInitial: '500.00', montantImpute: '0.00', montantDisponible: '0.00', montantImputationsExplicites: '0.00', mode: 'ANNULEE', avertissement: null, annulee: true });
  assert.equal(readProvisionBalance({ ...base, annulee: true }).mode, 'ANNULEE');
  const stillImputed = readProvisionBalance({ ...base, imputations: [{ montant: '100.00' }], annulee: true });
  assert.deepEqual([stillImputed.mode, stillImputed.montantDisponible, stillImputed.montantImpute, stillImputed.annulee], ['AMBIGUE', null, null, true]);
  assert.match(stillImputed.avertissement!, /annulée mais encore affectée/);
  assert.equal(readProvisionBalance({ ...base, factureId: 'fac', annulee: true }).mode, 'AMBIGUE');
  assert.deepEqual(readProvisionBalance({ ...base, imputations: [{ montant: '100.00' }], mouvementFinance: { contrePassation: null } }),
    { montantInitial: '500.00', montantImpute: '100.00', montantDisponible: '400.00', montantImputationsExplicites: '100.00', mode: 'IMPUTATIONS', avertissement: null, annulee: false });
});

test('Frais d’ouverture (règle F04.4 partagée) : retour à FACTURE seulement avec preuve ; encaissés à part → ambigus ; non payés → rien', () => {
  const invoice = (fee: any, statut = 'PAYEE') => ({ statut, fraisOuvertureDossier: fee });
  const fee = { id: 'fee', statut: 'PAYE', mouvementFinanceId: null, datePaiement: new Date('2026-11-20') };
  assert.deepEqual(openingFeeRegularisation(invoice(fee), { solde: '0.00' }, { statutCalcule: 'ENVOYEE' }),
    { ambiguous: false, transition: { id: 'fee', statutAvant: 'PAYE', statutApres: 'FACTURE', datePaiementAvant: fee.datePaiement } });
  assert.deepEqual(openingFeeRegularisation(invoice(fee), { solde: '0.00' }, { statutCalcule: 'PAYEE' }), { ambiguous: false, transition: null });
  assert.equal(openingFeeRegularisation(invoice({ ...fee, mouvementFinanceId: 'mvt-fee' }), { solde: '0.00' }, { statutCalcule: 'ENVOYEE' }).ambiguous, true);
  assert.equal(openingFeeRegularisation(invoice(fee, 'PARTIELLEMENT_PAYEE'), { solde: '0.00' }, { statutCalcule: 'ENVOYEE' }).ambiguous, true);
  assert.deepEqual(openingFeeRegularisation(invoice({ ...fee, statut: 'FACTURE' }), { solde: '0.00' }, { statutCalcule: 'ENVOYEE' }), { ambiguous: false, transition: null });
  assert.deepEqual(openingFeeRegularisation(invoice(null), { solde: '0.00' }, { statutCalcule: 'ENVOYEE' }), { ambiguous: false, transition: null });
});

test('Mouvements : provision {id, dossierId, reçu} sur l’encaissement et sa contre-passation (relations), null ailleurs ; facture F04.4b.1 conservée', () => {
  const recu = { id: 'rec-1', numero: 'REC-2026-0001' };
  const prov = { id: 'provision-1', dossierId: 'dos-1' };
  const base = { id: 'x', source: 'PROVISION' as any, paiement: null, provision: null, recuEncaissement: null, contrePasseMouvement: null };
  assert.deepEqual(withMovementInvoice({ ...base, provision: prov, recuEncaissement: recu }).provision, { ...prov, recu });
  const reversal = withMovementInvoice({ ...base, source: 'CONTRE_PASSATION' as any,
    contrePasseMouvement: { id: 'provision-1', type: 'ENTREE', date: new Date(), paiement: null, provision: prov, recuEncaissement: recu } });
  assert.deepEqual(reversal.provision, { ...prov, recu });
  assert.deepEqual(Object.keys(reversal.contrePasseMouvement!).sort(), ['date', 'id', 'type']);
  assert.equal(withMovementInvoice({ ...base, source: 'AUTRE' as any }).provision, null);
  const payment = withMovementInvoice({ ...base, source: 'PAIEMENT_FACTURE' as any, paiement: { facture: { id: 'fac', numero: 'FACT-1' } } });
  assert.deepEqual([payment.facture, payment.provision], [{ id: 'fac', numero: 'FACT-1' }, null]);
  assert.ok(!('recuEncaissement' in reversal) && !('paiement' in reversal));
});

test('Reçu : mention « ANNULÉ le … par contre-passation — ne constitue plus un encaissement actif. »', () => {
  assert.equal(receiptCancellationMention({ date: new Date('2026-11-25T10:00:00Z') }), 'ANNULÉ le 25/11/2026 par contre-passation — ne constitue plus un encaissement actif.');
  assert.equal(receiptCancellationMention(null), null);
});
