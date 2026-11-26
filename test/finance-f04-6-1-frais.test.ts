// FINANCE F04.6.1 — opening fees: settlement rule through an invoice (A1) and exact reading (A4). No database.
// Run: node --import tsx --test test/finance-f04-6-1-frais.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openingFeeRegularisation, openingFeeSettlement, openingFeeSettlementLog } from '../src/common/finance/billing';
import { classifyOpeningFee, summarizeOpeningFees } from '../src/modules/dossiers/opening-fee-read';

const feeLine = (montant = '100.00') => ({ type: 'FRAIS_OUVERTURE_DOSSIER', montant });
const honoraires = { type: 'HONORAIRES', montant: '1000.00' };
const invoice = (fee: Record<string, unknown> | null, lignes: { type: string; montant: string }[] | undefined = [honoraires, feeLine()]) =>
  ({ id: 'fac-1', lignes, fraisOuvertureDossier: fee as any });
const fee = (over: Record<string, unknown> = {}) => ({ id: 'fee-1', statut: 'FACTURE', mouvementFinanceId: null, montant: '100.00', factureId: 'fac-1', ...over });
const paid = { statut: 'PAYEE', totalRegle: '1280.00' };

test('A1 — règle commune : réglés par la facture seulement avec preuve complète', () => {
  assert.deepEqual(openingFeeSettlement(invoice(fee()), paid), { kind: 'SETTLE', id: 'fee-1' });
  assert.deepEqual(openingFeeSettlement(invoice(null), paid), { kind: 'UNCHANGED', reason: 'AUCUN_FRAIS' });
  assert.deepEqual(openingFeeSettlement(invoice(fee()), { statut: 'PARTIELLEMENT_PAYEE', totalRegle: '500.00' }), { kind: 'UNCHANGED', reason: 'FACTURE_NON_SOLDEE' });
});

test('A1 — encaissement indépendant et frais déjà réglés : jamais modifiés (date jamais écrasée)', () => {
  assert.deepEqual(openingFeeSettlement(invoice(fee({ mouvementFinanceId: 'mvt-fee', statut: 'PAYE' })), paid), { kind: 'UNCHANGED', reason: 'ENCAISSEMENT_INDEPENDANT' });
  assert.deepEqual(openingFeeSettlement(invoice(fee({ mouvementFinanceId: 'mvt-fee', statut: 'FACTURE' })), paid), { kind: 'UNCHANGED', reason: 'ENCAISSEMENT_INDEPENDANT' });
  assert.deepEqual(openingFeeSettlement(invoice(fee({ statut: 'PAYE' })), paid), { kind: 'UNCHANGED', reason: 'DEJA_REGLES' });
});

test('A1 — situations ambiguës : statut, autre facture, ligne absente / multiple / différente, règlement non démontré → A_VERIFIER, rien modifié', () => {
  const kinds = [
    openingFeeSettlement(invoice(fee({ statut: 'A_PAYER' })), paid),
    openingFeeSettlement(invoice(fee({ factureId: 'fac-2' })), paid),
    openingFeeSettlement(invoice(fee(), [honoraires]), paid),
    openingFeeSettlement(invoice(fee(), [honoraires, feeLine(), feeLine()]), paid),
    openingFeeSettlement(invoice(fee(), [honoraires, feeLine('99.99')]), paid),
    openingFeeSettlement({ id: 'fac-1', fraisOuvertureDossier: fee() as any }, paid), // lines not read: no proof
    openingFeeSettlement(invoice(fee()), { statut: 'PAYEE', totalRegle: null }),
  ]
  for (const rule of kinds) assert.equal(rule.kind, 'A_VERIFIER', JSON.stringify(rule));
  assert.deepEqual(openingFeeSettlementLog(kinds[0]), { resultat: 'A_VERIFIER', id: 'fee-1', motif: (kinds[0] as any).reason });
  assert.equal(openingFeeSettlementLog({ kind: 'UNCHANGED', reason: 'AUCUN_FRAIS' }), null);
  assert.deepEqual(openingFeeSettlementLog({ kind: 'SETTLE', id: 'fee-1' }), { resultat: 'REGLES_VIA_FACTURE', id: 'fee-1' });
});

test('A1 — cohérence avec la régularisation inverse (annulation de règlement / retrait d’imputation) inchangée', () => {
  const settled = { statut: 'PAYEE', fraisOuvertureDossier: { id: 'fee-1', statut: 'PAYE', mouvementFinanceId: null, datePaiement: new Date('2026-11-20') } };
  assert.deepEqual(openingFeeRegularisation(settled, { solde: '0.00' }, { statutCalcule: 'ENVOYEE' }).transition?.statutApres, 'FACTURE');
  assert.equal(openingFeeRegularisation({ ...settled, fraisOuvertureDossier: { ...settled.fraisOuvertureDossier, mouvementFinanceId: 'mvt' } }, { solde: '0.00' }, { statutCalcule: 'ENVOYEE' }).ambiguous, true);
});

const cash = (over: Record<string, unknown> = {}) => ({ id: 'mvt', montant: '100000.10', type: 'ENTREE', source: 'FRAIS_OUVERTURE_DOSSIER', dossierId: 'dos-1',
  caisse: { devise: 'XOF' }, paiement: null, provision: null, fraisOuvertureDossier: { id: 'fee' }, contrePassation: null, ...over }) as any;
const row = (over: Record<string, unknown> = {}) => ({ montant: '100000.10', statut: 'PAYE', dossierId: 'dos-1', mouvementFinanceId: 'mvt', factureId: null, mouvementFinance: cash(), ...over }) as any;
const reading = (over: Record<string, unknown> = {}) => ({ dossierId: 'dos-1', feeLines: ['100000.10'], reglee: true, ...over });

test('A4 — classification : encaissement direct conforme seulement avec un mouvement reconnu ; PAYE n’est jamais une preuve seule', () => {
  assert.equal(classifyOpeningFee(row(), null).reglement, 'ENCAISSEMENT_DIRECT');
  for (const [over, label] of [[{ mouvementFinance: cash({ montant: '100000.00' }) }, 'montant'], [{ mouvementFinance: cash({ caisse: { devise: 'EUR' } }) }, 'devise'],
    [{ mouvementFinance: cash({ source: 'PAIEMENT_FACTURE' }) }, 'source'], [{ mouvementFinance: cash({ dossierId: 'dos-2' }) }, 'dossier'],
    [{ mouvementFinance: cash({ contrePassation: { id: 'rev', date: new Date() } }) }, 'contre-passé'], [{ factureId: 'fac-1' }, 'mouvement + facture'],
    [{ statut: 'A_PAYER' }, 'statut'], [{ montant: '0.00' }, 'montant nul']] as const)
    assert.equal(classifyOpeningFee(row(over), null).reglement, 'A_VERIFIER', label);
  assert.deepEqual(classifyOpeningFee(row({ mouvementFinanceId: null, mouvementFinance: null }), null), { reglement: 'A_VERIFIER', motif: 'Frais marqués payés sans encaissement ni facture.' });
});

test('A4 — classification des frais intégrés : réglés via facture, à régler, ambigus (jamais forcés à zéro)', () => {
  const linked = (over: Record<string, unknown> = {}) => row({ mouvementFinanceId: null, mouvementFinance: null, factureId: 'fac-1', ...over });
  assert.equal(classifyOpeningFee(linked(), reading()).reglement, 'REGLE_VIA_FACTURE');
  assert.equal(classifyOpeningFee(linked({ statut: 'FACTURE' }), reading({ reglee: false })).reglement, 'A_REGLER');
  assert.match(classifyOpeningFee(linked(), reading({ reglee: null })).motif!, /non démontré/);
  assert.match(classifyOpeningFee(linked(), reading({ reglee: false })).motif!, /pas soldée/);
  assert.match(classifyOpeningFee(linked({ statut: 'FACTURE' }), reading()).motif!, /soldée alors/);
  assert.match(classifyOpeningFee(linked(), reading({ feeLines: [] })).motif!, /Ligne de frais/);
  assert.match(classifyOpeningFee(linked(), reading({ feeLines: ['100000.00'] })).motif!, /Ligne de frais/);
  assert.match(classifyOpeningFee(linked(), reading({ dossierId: 'dos-2' })).motif!, /autre dossier/);
  assert.match(classifyOpeningFee(linked(), null).motif!, /introuvable/);
  assert.equal(classifyOpeningFee(row({ mouvementFinanceId: null, mouvementFinance: null, statut: 'A_PAYER' }), null).reglement, 'A_REGLER');
  assert.equal(classifyOpeningFee(row({ mouvementFinanceId: null, mouvementFinance: null, statut: 'FACTURE' }), null).reglement, 'A_VERIFIER');
});

test('A4 — agrégations exactes (centimes), trésorerie distincte des obligations, aucun double comptage, clés historiques conservées', () => {
  const items = [
    { montantExact: '100000.10', statut: 'PAYE', reglement: 'ENCAISSEMENT_DIRECT' as const, factureId: null },
    { montantExact: '200000.20', statut: 'PAYE', reglement: 'ENCAISSEMENT_DIRECT' as const, factureId: null },
    { montantExact: '50000.05', statut: 'PAYE', reglement: 'REGLE_VIA_FACTURE' as const, factureId: 'fac-1' },
    { montantExact: '30000.03', statut: 'FACTURE', reglement: 'A_REGLER' as const, factureId: 'fac-2' },
    { montantExact: '100197.00', statut: 'A_PAYER', reglement: 'A_REGLER' as const, factureId: null },
    { montantExact: '100000.00', statut: 'PAYE', reglement: 'A_VERIFIER' as const, factureId: 'fac-3' },
  ];
  const resume = summarizeOpeningFees(items);
  assert.deepEqual([resume.montantTotalExact, resume.montantEncaisseExact, resume.montantImpayesExact], ['580197.38', '450000.35', '130197.03']);
  assert.deepEqual([resume.encaissementsDirectsExact, resume.regleViaFactureExact, resume.resteAReglerExact, resume.factureEnAttenteExact, resume.aVerifierExact],
    ['300000.30', '50000.05', '130197.03', '30000.03', '100000.00']);
  assert.deepEqual([resume.montantTotal, resume.montantEncaisse, resume.montantImpayes, resume.nombreTotal, resume.nombrePayes, resume.nombreImpayes],
    [580197.38, 450000.35, 130197.03, 6, 4, 2]);
  assert.deepEqual([resume.nombreEncaissementsDirects, resume.nombreReglesViaFacture, resume.nombreARegler, resume.nombreAVerifier, resume.devise], [2, 1, 2, 1, 'XOF']);
  // The breakdown is a partition: nothing counted twice, nothing lost.
  const parts = ['encaissementsDirectsExact', 'regleViaFactureExact', 'resteAReglerExact', 'aVerifierExact'] as const;
  assert.equal(parts.reduce((total, key) => total + Math.round(Number(resume[key]) * 100), 0), Math.round(Number(resume.montantTotalExact) * 100));
  // An unreadable amount makes the total unavailable instead of silently zero.
  assert.equal(summarizeOpeningFees([...items, { montantExact: null, statut: 'PAYE', reglement: 'A_VERIFIER', factureId: null }]).montantTotalExact, null);
  assert.deepEqual(Object.keys(summarizeOpeningFees([])).slice(0, 6), ['montantTotal', 'montantEncaisse', 'montantImpayes', 'nombreTotal', 'nombrePayes', 'nombreImpayes']);
});
