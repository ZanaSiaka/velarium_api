// FINANCE F04.6.1 — opening fees: settlement through an invoice (A1) and exact listing (A4) on a REAL
// PostgreSQL (disposable local cluster). NEVER Neon. Every scenario checks the database state.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-6-1-integration.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinancePermissionService } from '../src/modules/finance/finance-permission.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';

const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const financePermissions = new FinancePermissionService();
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, financePermissions, new InvitationAuthorizationService(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions, financePermissions);
const factures = new FacturesService(prisma, activityLog);
const provisions = new ProvisionsService(prisma, financePermissions, cancellationPermissions);
const dossiers = new DossiersService(prisma, activityLog, financePermissions);

const u = { comptable: '', principal: '' };
let clientId = '', bank = '';
const MOTIF = 'Règlement saisi sur la mauvaise facture';

const newDossier = async () => (await prisma.dossier.create({ data: { reference: `F061-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
/** Historical fee (legacy A_PAYER, no cash): it is integrated in the next invoice of the dossier. */
const legacyFee = (dossierId: string, montant = '100.00') => prisma.fraisOuvertureDossier.create({ data: { dossierId, montant, statut: 'A_PAYER' } });
/** Invoice of 1 000 HT + 18 % = 1 180 TTC (+ the untaxed fee when integrated). */
const newInvoice = async (dossierId: string) => (await factures.create({ dossierId, dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }] } as any, u.comptable, randomUUID()) as any) as { id: string; montantTTC: number; paiements: { id: string }[] };
const pay = (factureId: string, montant: number, date = '2026-11-21') => factures.addPaiement(factureId, { montant, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: date } as any, u.comptable, randomUUID()) as Promise<any>;
const feeOf = (dossierId: string) => prisma.fraisOuvertureDossier.findUniqueOrThrow({ where: { dossierId } });
const lastPaymentLog = async (factureId: string) => ((await prisma.activityLog.findFirstOrThrow({ where: { action: 'PAIEMENT_ENREGISTRE', entityId: factureId }, orderBy: { createdAt: 'desc' } })).metadata as any);
const dossierDto = (over: Record<string, unknown> = {}) => ({ natureAffaire: 'Contentieux', typeDossier: 'CIVIL', statut: 'EN_COURS', clientId, avocatResponsableId: u.principal,
  montantFraisOuverture: 50000.5, fraisOuvertureRegles: true, caisseIdFraisOuverture: bank, moyenPaiementFraisOuverture: 'VIREMENT', datePaiementFraisOuverture: '2026-11-10', ...over }) as any;

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@f061.test`, passwordHash: 'x', role: role as any } });
  const [comptable, principal] = await Promise.all([user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'F04-6-1-TEST' } });
  clientId = (await prisma.client.create({ data: { nom: 'Client F04.6.1' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque F04.6.1', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '100000.00', moyensOperation: ['VIREMENT', 'CHEQUE'] } })).id;
});
after(async () => { await prisma.$disconnect(); });

test('PG — création de dossier : paiement des frais toujours obligatoire ; paiement conforme → frais PAYE, mouvement, reçu ; aucune annulation directe', async () => {
  await assert.rejects(dossiers.create(dossierDto({ fraisOuvertureRegles: false }), u.comptable, randomUUID()), (e: any) => e.getStatus() === 400 && /doivent être réglés/.test(e.message));
  const key = randomUUID();
  const created: any = await dossiers.create(dossierDto(), u.comptable, key);
  const fee = await feeOf(created.id);
  assert.deepEqual([fee.statut, fee.montant.toFixed(2), fee.mouvementFinanceId, fee.factureId, fee.datePaiement?.toISOString().slice(0, 10)], ['PAYE', '50000.50', `opening-fee-${key}`, null, '2026-11-10']);
  const receipt = await prisma.recuEncaissement.findUniqueOrThrow({ where: { mouvementFinanceId: fee.mouvementFinanceId! } });
  assert.deepEqual([receipt.type, receipt.montant.toFixed(2)], ['FRAIS_OUVERTURE_DOSSIER', '50000.50']);
  // Direct cancellation from Finance stays refused (no new cancellation mechanism in this lot).
  const ap: any = await cancellations.preview('MOUVEMENT', fee.mouvementFinanceId!, u.comptable);
  assert.deepEqual([ap.peutAnnuler, ap.blocages.map((b: any) => b.code)], [false, ['OPERATION_AUTOMATIQUE']]);
  await assert.rejects(cancellations.cancel({ cible: 'MOUVEMENT', cibleId: fee.mouvementFinanceId!, motif: 'Frais encaissés par erreur sur ce dossier' } as any, u.comptable, randomUUID()),
    (e: any) => e.getStatus() === 422 && e.getResponse().code === 'OPERATION_AUTOMATIQUE');
  assert.equal(await prisma.annulationFinanciere.count({ where: { mouvementOrigineId: fee.mouvementFinanceId! } }), 0);
});

test('PG — A1 : frais historiques intégrés — règlement partiel (rien), règlement intégral (PAYE à la date du paiement), aucun mouvement supplémentaire', async () => {
  const dossier = await newDossier();
  await legacyFee(dossier);
  const invoice = await newInvoice(dossier);
  assert.equal(invoice.montantTTC, 1280);
  let fee = await feeOf(dossier);
  assert.deepEqual([fee.statut, fee.factureId, fee.datePaiement], ['FACTURE', invoice.id, null]);
  const movements0 = await prisma.mouvementFinance.count({ where: { dossierId: dossier } });
  await pay(invoice.id, 500, '2026-11-21');
  fee = await feeOf(dossier);
  assert.deepEqual([fee.statut, fee.datePaiement], ['FACTURE', null], 'partial settlement: unchanged');
  assert.equal((await lastPaymentLog(invoice.id)).fraisOuverture.motif, 'FACTURE_NON_SOLDEE');
  await pay(invoice.id, 780, '2026-11-22');
  fee = await feeOf(dossier);
  assert.deepEqual([fee.statut, fee.datePaiement?.toISOString().slice(0, 10), fee.mouvementFinanceId], ['PAYE', '2026-11-22', null]);
  assert.deepEqual((await lastPaymentLog(invoice.id)).fraisOuverture, { resultat: 'REGLES_VIA_FACTURE', id: fee.id });
  assert.equal(await prisma.mouvementFinance.count({ where: { dossierId: dossier } }) - movements0, 2, 'only the two payments: no fee movement');
});

test('PG — A1 : frais encaissés indépendamment (même rattachés à une facture) → jamais modifiés, date conservée', async () => {
  const created: any = await dossiers.create(dossierDto({ montantFraisOuverture: 100 }), u.comptable, randomUUID());
  const fee0 = await feeOf(created.id);
  const invoice = await newInvoice(created.id); // a paid fee is never integrated in an invoice
  assert.equal(invoice.montantTTC, 1180);
  // Legacy inconsistency forced locally: the independently encashed fee is also attached to the invoice.
  await prisma.fraisOuvertureDossier.update({ where: { id: fee0.id }, data: { factureId: invoice.id } });
  await pay(invoice.id, 1180, '2026-11-25');
  const fee = await feeOf(created.id);
  assert.deepEqual([fee.statut, fee.datePaiement?.toISOString(), fee.mouvementFinanceId], [fee0.statut, fee0.datePaiement?.toISOString(), fee0.mouvementFinanceId]);
  assert.deepEqual((await lastPaymentLog(invoice.id)).fraisOuverture, { resultat: 'INCHANGES', motif: 'ENCAISSEMENT_INDEPENDANT' });
});

test('PG — A1 : situation ambiguë (ligne de frais d’un autre montant) → paiement accepté, frais non modifiés, signalés', async () => {
  const dossier = await newDossier();
  const fee0 = await legacyFee(dossier);
  const invoice = await newInvoice(dossier);
  await prisma.fraisOuvertureDossier.update({ where: { id: fee0.id }, data: { montant: '90.00' } });
  await pay(invoice.id, 1280);
  const fee = await feeOf(dossier);
  assert.deepEqual([fee.statut, fee.datePaiement], ['FACTURE', null]);
  const log = (await lastPaymentLog(invoice.id)).fraisOuverture;
  assert.deepEqual([log.resultat, log.id], ['A_VERIFIER', fee0.id]);
  assert.match(log.motif, /Ligne de frais/);
});

test('PG — A1 : règlement par imputation ; annulation du règlement et retrait d’imputation → retour à FACTURE (inchangé) ; nouveau règlement → PAYE', async () => {
  const dossier = await newDossier();
  await legacyFee(dossier);
  const invoice = await newInvoice(dossier);
  const provision: any = await provisions.create({ dossierId: dossier, montant: 1280, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-17' } as any, u.comptable, randomUUID());
  const imp = await provisions.createImputation(provision.id, { factureId: invoice.id, montant: 1280 } as any, u.comptable, randomUUID()) as any;
  let fee = await feeOf(dossier);
  assert.equal(fee.statut, 'PAYE');
  assert.equal(fee.datePaiement?.getTime(), new Date(imp.dateImputation).getTime(), 'dated by the imputation');
  const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'PROVISION_IMPUTEE', entityId: imp.id } });
  assert.deepEqual((log.metadata as any).fraisOuverture, { resultat: 'REGLES_VIA_FACTURE', id: fee.id });
  await provisions.withdrawImputation(provision.id, imp.id, u.comptable, { motif: 'Imputation saisie sur la mauvaise facture' }, randomUUID());
  fee = await feeOf(dossier);
  assert.deepEqual([fee.statut, fee.datePaiement], ['FACTURE', null], 'withdrawal: regularised back');
  // Direct payment, then its cancellation, then a new payment.
  const paid = await pay(invoice.id, 1280, '2026-11-23');
  assert.equal((await feeOf(dossier)).statut, 'PAYE');
  await cancellations.cancel({ cible: 'PAIEMENT', cibleId: paid.paiements.at(-1).id, motif: MOTIF } as any, u.comptable, randomUUID());
  fee = await feeOf(dossier);
  assert.deepEqual([fee.statut, fee.datePaiement], ['FACTURE', null], 'payment cancellation: regularised back');
  await pay(invoice.id, 1280, '2026-11-24');
  fee = await feeOf(dossier);
  assert.deepEqual([fee.statut, fee.datePaiement?.toISOString().slice(0, 10)], ['PAYE', '2026-11-24']);
});

test('PG — A4 : GET /dossiers/frais-ouverture — décimales exactes, trésorerie distincte des obligations, ambiguïtés visibles, contrat historique conservé', async () => {
  // Direct encashment with cents.
  const direct: any = await dossiers.create(dossierDto({ montantFraisOuverture: 100000.1 }), u.comptable, randomUUID());
  // Legacy fee still due, and integrated fee settled through a payment whose movement is not recognised (A2-like).
  const due = await newDossier();
  await legacyFee(due, '200000.20');
  const ambiguous = await newDossier();
  await legacyFee(ambiguous, '100.00');
  const ambiguousInvoice = await newInvoice(ambiguous);
  const settled = await pay(ambiguousInvoice.id, 1280);
  await prisma.mouvementFinance.update({ where: { id: settled.paiements.at(-1).mouvementFinanceId }, data: { source: 'FRAIS_OUVERTURE_DOSSIER', categorie: 'FRAIS_OUVERTURE_DOSSIER' } });
  // Fee marked paid without any proof.
  const noProof = await newDossier();
  await prisma.fraisOuvertureDossier.create({ data: { dossierId: noProof, montant: '300.00', statut: 'PAYE', datePaiement: new Date('2026-09-01') } });

  const result: any = await dossiers.findFraisOuverture('COMPTABLE' as any);
  const byDossier = (id: string) => result.items.find((item: any) => item.dossier.id === id);
  assert.deepEqual([byDossier(direct.id).reglement, byDossier(direct.id).montantExact, byDossier(direct.id).encaissement.montantExact, byDossier(direct.id).encaissement.devise],
    ['ENCAISSEMENT_DIRECT', '100000.10', '100000.10', 'XOF']);
  assert.deepEqual([byDossier(due).reglement, byDossier(due).montantExact], ['A_REGLER', '200000.20']);
  assert.equal(byDossier(ambiguous).statut, 'PAYE');
  assert.equal(byDossier(ambiguous).reglement, 'A_VERIFIER', 'PAYE is not a proof: the invoice settlement is not recognised');
  assert.match(byDossier(ambiguous).motifVerification, /non démontré/);
  assert.equal(byDossier(ambiguous).facture.reglee, null);
  assert.deepEqual([byDossier(noProof).reglement, byDossier(noProof).motifVerification], ['A_VERIFIER', 'Frais marqués payés sans encaissement ni facture.']);

  // The summary is exactly the sum of the items, by status (legacy keys) and by settlement (exact keys).
  const sum = (rows: any[]) => rows.reduce((total, row) => total.plus(row.montantExact), new Prisma.Decimal(0)).toFixed(2);
  const of = (kind: string) => result.items.filter((item: any) => item.reglement === kind);
  const r = result.resume;
  assert.equal(r.montantTotalExact, sum(result.items));
  assert.equal(r.montantEncaisseExact, sum(result.items.filter((item: any) => item.statut === 'PAYE')));
  assert.equal(r.montantImpayesExact, sum(result.items.filter((item: any) => item.statut !== 'PAYE')));
  assert.deepEqual([r.encaissementsDirectsExact, r.regleViaFactureExact, r.resteAReglerExact, r.aVerifierExact],
    [sum(of('ENCAISSEMENT_DIRECT')), sum(of('REGLE_VIA_FACTURE')), sum(of('A_REGLER')), sum(of('A_VERIFIER'))]);
  assert.equal(new Prisma.Decimal(r.encaissementsDirectsExact).plus(r.regleViaFactureExact).plus(r.resteAReglerExact).plus(r.aVerifierExact).toFixed(2), r.montantTotalExact, 'partition: no double counting');
  assert.ok(new Prisma.Decimal(r.aVerifierExact).greaterThanOrEqualTo('400.00'), 'ambiguous amounts are kept, never zeroed');
  // Direct cash = the conform fee movements in the database (real treasury).
  const [cash] = await prisma.$queryRaw<{ total: string }[]>`
    SELECT COALESCE(sum(m."montant"), 0)::numeric(14, 2)::text AS total FROM "FraisOuvertureDossier" f JOIN "MouvementFinance" m ON m."id" = f."mouvementFinanceId"
     WHERE f."statut" = 'PAYE' AND f."factureId" IS NULL AND m."source" = 'FRAIS_OUVERTURE_DOSSIER' AND m."montant" = f."montant"
       AND NOT EXISTS (SELECT 1 FROM "MouvementFinance" r WHERE r."contrePasseMouvementId" = m."id")`;
  assert.equal(r.encaissementsDirectsExact, cash.total);
  // Legacy contract: same keys, numbers derived from the exact decimals.
  for (const key of ['montantTotal', 'montantEncaisse', 'montantImpayes', 'nombreTotal', 'nombrePayes', 'nombreImpayes']) assert.ok(key in r, key);
  assert.equal(r.montantTotal, Number(r.montantTotalExact));
  for (const key of ['id', 'montant', 'statut', 'statutAffichage', 'datePaiement', 'createdAt', 'dossier', 'encaissement', 'facture']) assert.ok(key in byDossier(direct.id), key);
  assert.equal(typeof byDossier(direct.id).montant, 'number');
  assert.equal(byDossier(direct.id).encaissement.recu.type, 'FRAIS_OUVERTURE_DOSSIER');
  await assert.rejects(dossiers.findFraisOuverture('JURISTE' as any), (e: any) => e.getStatus() === 403);
});
