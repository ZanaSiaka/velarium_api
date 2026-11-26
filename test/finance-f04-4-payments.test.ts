// FINANCE F04.4 — cancellation of invoice payments: pure rules (node:test, no Jest, no database).
// Database behaviour is covered by test/finance-f04-4-integration.pg.ts (real disposable PostgreSQL).
// Run: node --import tsx --test test/finance-f04-4-payments.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '../generated/prisma/client';
import { paymentCancellationAnalysis } from '../src/modules/finance/finance-cancellation.service';
import { activeInvoicePayments, isCancelledCash, readInvoiceBalance, recognizedCash } from '../src/common/finance/billing';

const D = (value: string | number) => new Prisma.Decimal(value);
const FUTURE = new Date('2999-12-31T00:00:00Z');
const PAST = new Date('2026-01-01T00:00:00Z');
const account = { id: 'acc', nom: 'Banque', type: 'BANCAIRE', devise: 'XOF', active: true };

/** Movement as included by BILLING_CASH_INCLUDE / TARGET_INCLUDE. */
const cash = (id: string, montant: string, over: Record<string, unknown> = {}) => ({
  id, type: 'ENTREE', montant: D(montant), source: 'PAIEMENT_FACTURE', categorie: 'PAIEMENT_FACTURE', dossierId: 'dos', caisseId: 'acc',
  caisseDestinationId: null, contrePasseMouvementId: null, caisse: account, caisseDestination: null, dossier: null,
  paiement: { id: id.replace('mvt-', 'pay-') }, provision: null, fraisOuvertureDossier: null, recuEncaissement: null,
  contrePassation: null, annulationOrigine: null, tiers: null, moyenPaiement: 'VIREMENT', description: null, ...over,
});
const payment = (n: number, montant: string, over: Record<string, unknown> = {}) => ({
  id: `pay-${n}`, factureId: 'fac', montant: D(montant), datePaiement: new Date('2026-11-20'), moyenPaiement: 'VIREMENT', note: null,
  mouvementFinanceId: `mvt-${n}`, mouvementFinance: cash(`mvt-${n}`, montant), ...over,
});
/** Invoice of 1 000 HT + 180 TVA = 1 180 TTC, as included by BILLING_INVOICE_INCLUDE. */
function invoice(payments: any[], over: Record<string, unknown> = {}) {
  return {
    id: 'fac', numero: 'FACT-2026-001', dossierId: 'dos', clientId: 'cli', statut: 'PARTIELLEMENT_PAYEE', dateEcheance: FUTURE,
    montantHT: D('1000.00'), tauxTVA: D('18'), montantTVA: D('180.00'), montantTTC: D('1180.00'),
    lignes: [{ type: 'HONORAIRES', description: 'Conseil', quantite: D('1'), prixUnitaire: D('1000.00'), montant: D('1000.00') }],
    paiements: payments, provisions: [], imputationsProvision: [], fraisOuvertureDossier: null,
    dossier: { id: 'dos', reference: 'D-1' }, client: { id: 'cli', nom: 'Client' }, ...over,
  };
}
/** Payment targeted by the cancellation, with its invoice (PAYMENT_INCLUDE shape). */
const target = (pay: any, inv: any) => ({ ...pay, facture: inv }) as any;
const analyse = (pay: any, inv: any, balance = '1000000.00') => paymentCancellationAnalysis(target(pay, inv), D(balance));
const codes = (result: ReturnType<typeof paymentCancellationAnalysis>) => result.blocks.map(b => b.code);

test('Lectures : un paiement annulé est exclu AVANT calcul et ne rend jamais la facture ambiguë', () => {
  const kept = payment(1, '500.00');
  const cancelled = payment(2, '680.00', { mouvementFinance: cash('mvt-2', '680.00', { contrePassation: { id: 'reversal-mvt-2', date: new Date() } }) });
  const balance = readInvoiceBalance(invoice([kept, cancelled]) as any);
  assert.equal(balance.totalPaiements, '500.00');
  assert.equal(balance.totalRegle, '500.00');
  assert.equal(balance.solde, '680.00');
  assert.equal(balance.statutCalcule, 'PARTIELLEMENT_PAYEE');
  assert.equal(balance.reglementAutorise, true, 'nouveau règlement possible');
  assert.equal(balance.totalPaiementsAnnules, '680.00');
  assert.equal(balance.nombrePaiementsAnnules, 1);
  assert.ok(!balance.avertissements.some(w => /Paiement historique/.test(w)));
  assert.equal(activeInvoicePayments([kept, cancelled] as any).length, 1);
  assert.equal(isCancelledCash(cancelled.mouvementFinance as any), true);
  assert.equal(recognizedCash('680.00', cancelled.mouvementFinance as any, 'dos', 'PAIEMENT_FACTURE'), null);
  assert.equal(recognizedCash('680.00', cancelled.mouvementFinance as any, 'dos', 'PAIEMENT_FACTURE', { includeCancelled: true }), '680.00');
});

test('Paiement total annulé : PAYEE → ENVOYEE (non échue) ou EN_RETARD (échue) ; montants avant/après exacts', () => {
  const full = payment(1, '1180.00');
  for (const [due, expected] of [[FUTURE, 'ENVOYEE'], [PAST, 'EN_RETARD']] as const) {
    const result = analyse(full, invoice([full], { statut: 'PAYEE', dateEcheance: due }));
    assert.deepEqual(codes(result), []);
    assert.deepEqual([result.before.totalRegle, result.before.solde, result.after.totalRegle, result.after.solde], ['1180.00', '0.00', '0.00', '1180.00']);
    assert.equal(result.after.statutCalcule, expected);
  }
});

test('Paiement partiel / un parmi plusieurs : PARTIELLEMENT_PAYEE (non échue), EN_RETARD (échue)', () => {
  const a = payment(1, '500.00'), b = payment(2, '680.00');
  const notDue = analyse(b, invoice([a, b], { statut: 'PAYEE' }));
  assert.deepEqual([notDue.after.totalRegle, notDue.after.solde, notDue.after.statutCalcule], ['500.00', '680.00', 'PARTIELLEMENT_PAYEE']);
  const due = analyse(b, invoice([a, b], { statut: 'PAYEE', dateEcheance: PAST }));
  assert.equal(due.after.statutCalcule, 'EN_RETARD');
  const partial = analyse(a, invoice([a], { statut: 'PARTIELLEMENT_PAYEE' }));
  assert.equal(partial.after.statutCalcule, 'ENVOYEE');
});

test('Frais d’ouverture réglés par la facture : retour à FACTURE seulement si la facture n’est plus intégralement réglée', () => {
  const fee = { id: 'fee', statut: 'PAYE', mouvementFinanceId: null, datePaiement: new Date('2026-11-21'), factureId: 'fac' };
  const full = payment(1, '1180.00');
  const result = analyse(full, invoice([full], { statut: 'PAYEE', fraisOuvertureDossier: fee }));
  assert.deepEqual(codes(result), []);
  assert.deepEqual(result.feeTransition, { id: 'fee', statutAvant: 'PAYE', statutApres: 'FACTURE', datePaiementAvant: fee.datePaiement });
  // Invoice still fully settled after the cancellation (by the other payments) → fee stays PAYE.
  const a = payment(1, '1180.00'), b = payment(2, '1180.00');
  const covered = analyse(b, invoice([a, b], { statut: 'PAYEE', fraisOuvertureDossier: fee }));
  assert.deepEqual([codes(covered), covered.after.statutCalcule, covered.feeTransition], [[], 'PAYEE', null]);
});

test('Frais d’ouverture : statut PAYE sans preuve (payés indépendamment ou facture non soldée) → FRAIS_OUVERTURE_AMBIGUS', () => {
  const full = payment(1, '1180.00');
  const independent = { id: 'fee', statut: 'PAYE', mouvementFinanceId: 'mvt-fee', datePaiement: new Date(), factureId: 'fac' };
  assert.deepEqual(codes(analyse(full, invoice([full], { statut: 'PAYEE', fraisOuvertureDossier: independent }))), ['FRAIS_OUVERTURE_AMBIGUS']);
  const half = payment(1, '500.00');
  const noProof = { id: 'fee', statut: 'PAYE', mouvementFinanceId: null, datePaiement: new Date(), factureId: 'fac' };
  assert.deepEqual(codes(analyse(half, invoice([half], { statut: 'PARTIELLEMENT_PAYEE', fraisOuvertureDossier: noProof }))), ['FRAIS_OUVERTURE_AMBIGUS']);
  const billed = { id: 'fee', statut: 'FACTURE', mouvementFinanceId: null, datePaiement: null, factureId: 'fac' };
  const ok = analyse(half, invoice([half], { fraisOuvertureDossier: billed }));
  assert.deepEqual([codes(ok), ok.feeTransition], [[], null]);
});

test('Imputation de provision : reste comptée après l’annulation du paiement direct', () => {
  const provision = { id: 'prov', dossierId: 'dos', montant: D('400.00'), factureId: null,
    mouvementFinance: cash('mvt-prov', '400.00', { source: 'PROVISION', paiement: null, provision: { id: 'prov' } }), imputations: [{ factureId: 'fac', montant: D('400.00') }] };
  const pay = payment(1, '780.00');
  const result = analyse(pay, invoice([pay], { statut: 'PAYEE', imputationsProvision: [{ montant: D('400.00'), provision }] }));
  assert.deepEqual(codes(result), []);
  assert.deepEqual([result.before.totalRegle, result.after.totalRegle, result.after.totalImputationsProvision, result.after.statutCalcule], ['1180.00', '400.00', '400.00', 'PARTIELLEMENT_PAYEE']);
});

test('Blocages : sans mouvement, non conforme, déjà annulé, contre-passation, devise, facture ambiguë, solde', () => {
  const noCash = payment(1, '500.00', { mouvementFinanceId: null, mouvementFinance: null });
  assert.deepEqual(codes(analyse(noCash, invoice([noCash]))), ['DONNEE_HISTORIQUE_INCOHERENTE']);
  for (const over of [{ source: 'AUTRE' }, { type: 'SORTIE' }, { dossierId: 'autre' }, { montant: D('499.00') }, { paiement: { id: 'pay-9' } }, { provision: { id: 'p' } }]) {
    const bad = payment(1, '500.00', { mouvementFinance: cash('mvt-1', '500.00', over) });
    assert.deepEqual(codes(analyse(bad, invoice([bad]))), ['DONNEE_HISTORIQUE_INCOHERENTE'], JSON.stringify(over));
  }
  const cancelled = payment(1, '500.00', { mouvementFinance: cash('mvt-1', '500.00', { contrePassation: { id: 'r', date: new Date() } }) });
  assert.deepEqual(codes(analyse(cancelled, invoice([cancelled]))), ['DEJA_ANNULEE']);
  const reversal = payment(1, '500.00', { mouvementFinance: cash('mvt-1', '500.00', { source: 'CONTRE_PASSATION', contrePasseMouvementId: 'x' }) });
  assert.deepEqual(codes(analyse(reversal, invoice([reversal]))), ['CONTRE_PASSATION']);
  const fcfa = payment(1, '500.00', { mouvementFinance: cash('mvt-1', '500.00', { caisse: { ...account, devise: 'FCFA' } }) });
  assert.deepEqual(codes(analyse(fcfa, invoice([fcfa]))), ['DEVISE_HISTORIQUE']);
  const eur = payment(1, '500.00', { mouvementFinance: cash('mvt-1', '500.00', { caisse: { ...account, devise: 'EUR' } }) });
  assert.deepEqual(codes(analyse(eur, invoice([eur]))), ['DEVISES_DIFFERENTES']);
  const pay = payment(1, '500.00');
  assert.deepEqual(codes(analyse(pay, invoice([pay], { provisions: [{ id: 'legacy' }] }))), ['FACTURE_AMBIGUE'], 'provision historique');
  const legacyPayment = payment(2, '100.00', { mouvementFinanceId: null, mouvementFinance: null });
  assert.deepEqual(codes(analyse(pay, invoice([pay, legacyPayment]))), ['FACTURE_AMBIGUE'], 'autre paiement sans encaissement');
  assert.deepEqual(codes(analyse(pay, invoice([pay]), '499.99')), ['SOLDE_INSUFFISANT']);
  assert.deepEqual(codes(analyse(pay, invoice([pay]), '500.00')), []);
});

test('Compte désactivé : annulation possible (D4), aucun blocage', () => {
  const pay = payment(1, '500.00', { mouvementFinance: cash('mvt-1', '500.00', { caisse: { ...account, active: false } }) });
  assert.deepEqual(codes(analyse(pay, invoice([pay]))), []);
});
