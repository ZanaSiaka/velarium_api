// FINANCE F04.4 — cancellation of invoice payments on a REAL PostgreSQL (disposable local cluster).
// Real migrations (incl. 20261124000000/20261124010000: enum value, CHECK, trigger), Serializable
// transactions, account + invoice locks, real AUTH-02 service. NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-4-integration.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { ClientsService } from '../src/modules/clients/clients.service';
import { PaiementsService } from '../src/modules/paiements/paiements.service';
import { authzFor } from './helpers/authz';
import { roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');

const PARALLEL = 8;
const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, authzFor(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions);
const finance = new FinanceService(prisma, activityLog, authzFor(prisma));
const factures = new FacturesService(prisma, activityLog, authzFor(prisma));
const provisions = new ProvisionsService(prisma, cancellationPermissions, authzFor(prisma));
const dashboard = new DashboardService(prisma, authzFor(prisma));
const dossiers = new DossiersService(prisma, activityLog, authzFor(prisma));
const clients = new ClientsService(prisma, activityLog, authzFor(prisma));
const paiementsList = new PaiementsService(prisma, authzFor(prisma));

const u = { comptable: '', principal: '', avocat: '', delegue: '', juriste: '' };
let clientId = '';
const MOTIF = 'Règlement saisi sur la mauvaise facture';
const FUTURE = '2999-12-31', PAST = '2026-01-01';

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@f044.test`, passwordHash: 'x', role: role as any } });
const account = async (nom: string, soldeInitial = '0.00', devise = 'XOF') =>
  (await prisma.caisse.create({ data: { nom, type: 'BANCAIRE', devise, soldeInitial, moyensOperation: ['VIREMENT', 'CHEQUE'] } })).id;
const newDossier = async () => (await prisma.dossier.create({ data: { reference: `F044-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
/** Invoice of 1 000 HT (+ 18 % TVA) = 1 180 TTC (+ untaxed opening fee if A_PAYER). */
const newInvoice = async (dossierId: string, due = FUTURE) =>
  (await factures.create({ dossierId, dateEcheance: due, lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }] } as any, u.comptable, randomUUID()) as any).id as string;
const pay = async (factureId: string, montant: number, caisseId: string) => {
  const key = randomUUID();
  await factures.addPaiement(factureId, { montant, caisseId, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, u.comptable, key);
  return `invoice-payment-${key}`;
};
const cancel = (paiementId: string, actor = u.comptable, key = randomUUID(), motif = MOTIF) => cancellations.cancel({ cible: 'PAIEMENT', cibleId: paiementId, motif }, actor, key);
const invoiceState = async (id: string) => { const row: any = await factures.findOne(id, await acctId()); return { statut: row.statut, regle: row.montants.totalRegle, solde: row.montants.solde, autorise: row.reglementAutorise, row }; };
const balance = async (id: string) => (await finance.findCaisse(id, 'COMPTABLE' as any, undefined, undefined, await acctId())).soldeExact;
const statusOf = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? 200 : (r.reason?.getStatus?.() ?? r.reason?.code ?? 'ERR'));

let bank = '';
before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, avocat, delegue, juriste] = await Promise.all([
    user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'), user('AVOCAT', 'avocat'), user('AVOCAT', 'delegue'), user('JURISTE', 'juriste')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, avocat: avocat.id, delegue: delegue.id, juriste: juriste.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'F04-4-TEST' } });
  await prisma.invitationDelegation.create({ data: { delegateUserId: delegue.id, grantedById: principal.id, authorityVersion: 1, assignableRoles: ['JURISTE'] } });
  clientId = (await prisma.client.create({ data: { nom: 'Client F04.4' } })).id;
  bank = await account('Banque F04.4');
});
after(async () => { await prisma.$disconnect(); });

test('PG — paiement total annulé (non échue) : PAYEE → ENVOYEE, solde neutralisé, original conservé, journal, nouveau règlement possible', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier);
  const b0 = await balance(bank);
  const paymentId = await pay(fac, 1180, bank);
  assert.equal((await invoiceState(fac)).statut, 'PAYEE');
  const preview: any = await cancellations.preview('PAIEMENT', paymentId, u.comptable);
  assert.equal(preview.nature, 'PAIEMENT_FACTURE');
  assert.equal(preview.peutAnnuler, true);
  assert.deepEqual([preview.facture.paiementId, preview.facture.montantTTCExact, preview.facture.montantPaiementExact, preview.facture.totalRegleAvantExact, preview.facture.totalRegleApresExact, preview.facture.resteAPayerAvantExact, preview.facture.resteAPayerApresExact, preview.facture.statutAvant, preview.facture.statutApres],
    [paymentId, '1180.00', '1180.00', '1180.00', '0.00', '0.00', '1180.00', 'PAYEE', 'ENVOYEE']);
  const movementId = (await prisma.paiement.findUniqueOrThrow({ where: { id: paymentId } })).mouvementFinanceId!;
  const result: any = await cancel(paymentId);
  assert.deepEqual([result.cible, result.cibleId, result.mouvementOrigine.id, result.facture.statut, result.facture.resteAPayerExact, result.facture.reglementAutorise], ['PAIEMENT', paymentId, movementId, 'ENVOYEE', '1180.00', true]);
  assert.equal(await balance(bank), b0);
  const reversal = await prisma.mouvementFinance.findUniqueOrThrow({ where: { id: result.contrePassations[0].id } });
  assert.deepEqual([reversal.type, reversal.source, reversal.categorie, reversal.caisseId, reversal.contrePasseMouvementId, reversal.dossierId], ['SORTIE', 'CONTRE_PASSATION', 'PAIEMENT_FACTURE', bank, movementId, dossier]);
  const kept = await prisma.paiement.findUniqueOrThrow({ where: { id: paymentId }, include: { mouvementFinance: true } });
  assert.equal(kept.montant.toFixed(2), '1180.00');
  assert.equal(kept.mouvementFinance!.source, 'PAIEMENT_FACTURE');
  const state = await invoiceState(fac);
  assert.deepEqual([state.statut, state.regle, state.solde, state.autorise], ['ENVOYEE', '0.00', '1180.00', true]);
  const listed = state.row.paiements.find((p: any) => p.id === paymentId);
  assert.equal(listed.annule, true);
  assert.equal(listed.annulation.motif, MOTIF);
  const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'ANNULATION_FINANCIERE', entityId: result.id } });
  const meta = log.metadata as Record<string, any>;
  assert.deepEqual([meta.paiementId, meta.factureId, meta.mouvementOrigineId, meta.contrePassationId, meta.caisseId, meta.montantExact, meta.devise, meta.statutAvant, meta.statutApres, meta.totalRegleAvant, meta.totalRegleApres, meta.resteAPayerAvant, meta.resteAPayerApres],
    [paymentId, fac, movementId, reversal.id, bank, '1180.00', 'XOF', 'PAYEE', 'ENVOYEE', '1180.00', '0.00', '0.00', '1180.00']);
  await pay(fac, 1180, bank);
  assert.equal((await invoiceState(fac)).statut, 'PAYEE', 'nouveau règlement après annulation');
  // History: the movement list shows the cancelled entry.
  const moves: any = await finance.findMouvements('COMPTABLE' as any, { caisseId: bank }, await acctId());
  assert.ok(moves.some((m: any) => m.id === movementId && m.annulationOrigine?.motif === MOTIF));
});

test('PG — cohérence : tableaux de bord, derniers paiements, livre du dossier, situation client, liste des paiements', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier);
  const day = new Date().toISOString().slice(0, 10);
  const fin0 = await finance.getDashboard('COMPTABLE' as any, await acctId()), gen0: any = await dashboard.getSummary(await acctId(), '2026-01-01', day);
  const p = await pay(fac, 1180, bank);
  await prisma.paiement.update({ where: { id: p }, data: { datePaiement: new Date() } }); // inside the dashboard period
  await prisma.mouvementFinance.update({ where: { id: (await prisma.paiement.findUniqueOrThrow({ where: { id: p } })).mouvementFinanceId! }, data: { date: new Date() } });
  const gen1: any = await dashboard.getSummary(await acctId(), '2026-01-01', day);
  // Runs before the tests that insert historical incoherent payments (which make totals unavailable).
  assert.notEqual(gen0.totalEntrees, null);
  assert.notEqual(gen0.impayes, null);
  assert.ok(gen1.derniersPaiements.some((row: any) => row.id === p));
  await cancel(p);
  const fin2 = await finance.getDashboard('COMPTABLE' as any, await acctId()), gen2: any = await dashboard.getSummary(await acctId(), '2026-01-01', day);
  const xof = (d: any) => d.totauxParDevise.find((t: any) => t.devise === 'XOF');
  assert.deepEqual([xof(fin2).totalEntrees, xof(fin2).solde], [xof(fin0).totalEntrees, xof(fin0).solde], 'recettes et solde Finance neutralisés');
  // The invoice existed before gen0: its 1 180 were already outstanding, settled at gen1, outstanding again after cancelling.
  assert.equal(gen1.impayes, gen0.impayes - 1180, 'impayés diminués par le paiement');
  assert.deepEqual([gen2.totalEntrees, gen2.impayes], [gen0.totalEntrees, gen0.impayes], 'recettes neutralisées, impayés rétablis');
  assert.ok(!gen2.derniersPaiements.some((row: any) => row.id === p), 'paiement annulé hors « derniers paiements »');
  const ledger: any = await dossiers.getLivrePaiements(dossier, 'COMPTABLE' as any, await acctId());
  const invoiceLedger = ledger.consolidation.factures.find((f: any) => f.id === fac);
  assert.deepEqual([invoiceLedger.montantRegle, invoiceLedger.resteAPayer, ledger.consolidation.montants.totalPaiements], ['0.00', '1180.00', '0.00']);
  const listed = invoiceLedger.paiements.find((row: any) => row.id === p);
  assert.deepEqual([listed.annule, listed.encaissementConfirme, listed.annulation.motif], [true, true, MOTIF]);
  const situation: any = await clients.getLivrePaiements(clientId, { limit: 50 } as any, u.principal);
  assert.ok(situation.operations === undefined, 'DEV-08: the unpaginated list is gone');
  assert.ok(situation.historique.operations.some((op: any) => op.id === 'PAIEMENT:' + p && op.statut === 'ANNULE'));
  const numero = (await prisma.facture.findUniqueOrThrow({ where: { id: fac } })).numero;
  assert.ok(!situation.avertissements.some((w: string) => /Paiement historique sans encaissement/.test(w) && w.includes(numero)), 'paiement annulé ≠ facture ambiguë');
  const list: any[] = await paiementsList.findAll(await acctId());
  assert.equal(list.find(row => row.id === p)?.annule, true);
});

test('PG — factures échue / non échue, paiement partiel et un parmi plusieurs', async () => {
  const due = await newInvoice(await newDossier(), PAST);
  const p1 = await pay(due, 500, bank);
  assert.equal((await invoiceState(due)).statut, 'EN_RETARD');
  await cancel(p1);
  assert.deepEqual([(await invoiceState(due)).statut, (await invoiceState(due)).solde], ['EN_RETARD', '1180.00']);

  const partial = await newInvoice(await newDossier());
  const p2 = await pay(partial, 500, bank);
  assert.equal((await invoiceState(partial)).statut, 'PARTIELLEMENT_PAYEE');
  await cancel(p2);
  assert.equal((await invoiceState(partial)).statut, 'ENVOYEE');

  const multi = await newInvoice(await newDossier());
  await pay(multi, 500, bank);
  const second = await pay(multi, 680, bank);
  assert.equal((await invoiceState(multi)).statut, 'PAYEE');
  await cancel(second);
  const s = await invoiceState(multi);
  assert.deepEqual([s.statut, s.regle, s.solde], ['PARTIELLEMENT_PAYEE', '500.00', '680.00']);
  await pay(multi, 680, bank);
  assert.equal((await invoiceState(multi)).statut, 'PAYEE');
});

test('PG — facture avec imputation de provision : l’imputation reste comptée', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier);
  const provision: any = await provisions.create({ dossierId: dossier, montant: 400, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, u.comptable, randomUUID());
  await provisions.createImputation(provision.id, { factureId: fac, montant: 400 } as any, u.comptable, randomUUID());
  const p = await pay(fac, 780, bank);
  assert.equal((await invoiceState(fac)).statut, 'PAYEE');
  await cancel(p);
  const s = await invoiceState(fac);
  assert.deepEqual([s.statut, s.regle, s.solde, s.row.montants.totalImputationsProvision], ['PARTIELLEMENT_PAYEE', '400.00', '780.00', '400.00']);
  assert.equal(await prisma.imputationProvision.count({ where: { factureId: fac } }), 1);
});

test('PG — frais d’ouverture inclus dans la facture : PAYE → FACTURE, date vidée, rattachement conservé, transition journalisée', async () => {
  const dossier = await newDossier();
  const fee = await prisma.fraisOuvertureDossier.create({ data: { dossierId: dossier, montant: '100.00', statut: 'A_PAYER' } });
  const fac = await newInvoice(dossier);
  assert.equal((await prisma.fraisOuvertureDossier.findUniqueOrThrow({ where: { id: fee.id } })).statut, 'FACTURE');
  const p = await pay(fac, 1280, bank);
  const paid = await prisma.fraisOuvertureDossier.findUniqueOrThrow({ where: { id: fee.id } });
  assert.deepEqual([paid.statut, !!paid.datePaiement], ['PAYE', true]);
  const preview: any = await cancellations.preview('PAIEMENT', p, u.comptable);
  assert.deepEqual(preview.facture.fraisOuverture, { id: fee.id, statutAvant: 'PAYE', statutApres: 'FACTURE', impact: 'RETOUR_A_FACTURE' });
  const result: any = await cancel(p);
  const after = await prisma.fraisOuvertureDossier.findUniqueOrThrow({ where: { id: fee.id } });
  assert.deepEqual([after.statut, after.datePaiement, after.factureId], ['FACTURE', null, fac]);
  assert.ok(await prisma.activityLog.findFirst({ where: { action: 'FRAIS_OUVERTURE_REGULARISES', entityId: fee.id } }));
  assert.deepEqual((await prisma.activityLog.findFirstOrThrow({ where: { entityId: result.id } })).metadata && ((await prisma.activityLog.findFirstOrThrow({ where: { entityId: result.id } })).metadata as any).fraisOuverture, { id: fee.id, statutAvant: 'PAYE', statutApres: 'FACTURE' });
});

test('PG — frais d’ouverture réglés indépendamment (hors facture) : jamais modifiés', async () => {
  const dossier = await newDossier();
  const feeCash = await prisma.mouvementFinance.create({ data: { type: 'ENTREE', montant: '50.00', categorie: 'FRAIS_OUVERTURE_DOSSIER', source: 'FRAIS_OUVERTURE_DOSSIER', caisseId: bank, userId: u.comptable, dossierId: dossier } });
  const fee = await prisma.fraisOuvertureDossier.create({ data: { dossierId: dossier, montant: '50.00', statut: 'PAYE', datePaiement: new Date('2026-11-01'), mouvementFinanceId: feeCash.id } });
  const fac = await newInvoice(dossier);
  const p = await pay(fac, 1180, bank);
  await cancel(p);
  const after = await prisma.fraisOuvertureDossier.findUniqueOrThrow({ where: { id: fee.id } });
  assert.deepEqual([after.statut, after.factureId, after.datePaiement?.toISOString()], ['PAYE', null, '2026-11-01T00:00:00.000Z']);
});

test('PG — paiements historiques incohérents (sans mouvement, mouvement non conforme) et facture ambiguë → refus', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier);
  const legacy = await prisma.paiement.create({ data: { factureId: fac, montant: '100.00', moyenPaiement: 'ESPECES' } });
  await assert.rejects(cancel(legacy.id), (e: any) => e.getStatus() === 422 && e.getResponse().code === 'DONNEE_HISTORIQUE_INCOHERENTE');
  const fac2 = await newInvoice(await newDossier());
  const odd = await prisma.mouvementFinance.create({ data: { type: 'ENTREE', montant: '100.00', categorie: 'DEPOT', source: 'AUTRE', caisseId: bank, userId: u.comptable } });
  const oddPayment = await prisma.paiement.create({ data: { factureId: fac2, montant: '100.00', mouvementFinanceId: odd.id } });
  await assert.rejects(cancel(oddPayment.id), (e: any) => e.getResponse().code === 'DONNEE_HISTORIQUE_INCOHERENTE');
  // A conform payment on an invoice made ambiguous by a legacy payment without cash.
  const fac3 = await newInvoice(await newDossier());
  const good = await pay(fac3, 500, bank);
  await prisma.paiement.create({ data: { factureId: fac3, montant: '10.00' } });
  await assert.rejects(cancel(good), (e: any) => e.getResponse().code === 'FACTURE_AMBIGUE');
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: { in: [legacy.id, oddPayment.id, good] } } }), 0);
});

test('PG — solde insuffisant → 422 sans écriture ; compte désactivé → autorisé ; devise historique → 422', async () => {
  const poor = await account('Pauvre F04.4');
  const fac = await newInvoice(await newDossier());
  const p = await pay(fac, 1180, poor);
  await finance.createManualMouvement({ moyenPaiement: 'VIREMENT', type: 'SORTIE', montant: 1000, categorie: 'ACHAT', caisseId: poor, source: 'ACHAT', date: '2026-11-22' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  await assert.rejects(cancel(p), (e: any) => e.getStatus() === 422 && e.getResponse().code === 'SOLDE_INSUFFISANT');
  assert.deepEqual([(await invoiceState(fac)).statut, await balance(poor)], ['PAYEE', '180.00']);

  const sleeping = await account('Désactivé F04.4');
  const fac2 = await newInvoice(await newDossier());
  const p2 = await pay(fac2, 500, sleeping);
  await prisma.caisse.update({ where: { id: sleeping }, data: { active: false } });
  await cancel(p2);
  assert.equal((await prisma.caisse.findUniqueOrThrow({ where: { id: sleeping } })).active, false);
  assert.equal(await balance(sleeping), '0.00');

  // DEV-04.3 — a payment on an FCFA account can no longer be stored: the database refuses the account itself
  // (caisse_devise_xof_check). The guard DEVISE_HISTORIQUE stays covered by finance-f04-4-payments.test.ts.
  await assert.rejects(account('FCFA F04.4', '0.00', 'FCFA'), (e: any) => /caisse_devise_xof_check/.test(`${e?.message ?? ''} ${JSON.stringify(e?.meta ?? {})}`));
});

test(`PG — double annulation, idempotence, ${PARALLEL} requêtes concurrentes (même clé → 1 ; clés différentes → 1 + 409)`, async () => {
  const fac = await newInvoice(await newDossier());
  const p = await pay(fac, 300, bank);
  const key = randomUUID();
  const same = await Promise.allSettled(Array.from({ length: PARALLEL }, () => cancel(p, u.comptable, key)));
  assert.deepEqual(same.map(statusOf), Array(PARALLEL).fill(200));
  const replay: any = await cancel(p, u.comptable, key);
  assert.deepEqual([replay.id, replay.facture.statut], [`cancellation-${key}`, 'ENVOYEE']);
  await assert.rejects(cancel(p), (e: any) => e.getStatus() === 409);
  await assert.rejects(cancel(p, u.comptable, key, 'Autre motif différent'), (e: any) => e.getStatus() === 409);
  const p2 = await pay(fac, 400, bank);
  const distinct = await Promise.allSettled(Array.from({ length: PARALLEL }, () => cancel(p2)));
  const statuses = distinct.map(statusOf);
  assert.equal(statuses.filter(s => s === 200).length, 1, JSON.stringify(statuses));
  assert.equal(statuses.filter(s => s === 409).length, PARALLEL - 1, JSON.stringify(statuses));
  for (const id of [p, p2]) assert.equal(await prisma.annulationFinanciere.count({ where: { cible: 'PAIEMENT', cibleId: id } }), 1);
  assert.equal(await prisma.mouvementFinance.count({ where: { annulation: { cibleId: { in: [p, p2] } } } }), 2);
});

test('PG — annulation simultanée avec un nouveau règlement sur la même facture : état final cohérent, aucune écriture partielle', async () => {
  const fac = await newInvoice(await newDossier());
  const first = await pay(fac, 500, bank);
  const results = await Promise.allSettled([cancel(first), factures.addPaiement(fac, { montant: 680, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-21' } as any, u.comptable, randomUUID())]);
  for (const r of results) if (r.status === 'rejected') assert.equal(r.reason?.getStatus?.(), 409, String(r.reason?.message));
  if (results[0].status === 'rejected') await cancel(first);
  const state = await invoiceState(fac);
  const payments = state.row.paiements.filter((p: any) => !p.annule).map((p: any) => p.montantExact).sort();
  assert.equal(state.statut, state.row.montants.statutCalcule, 'statut stocké = statut recalculé');
  assert.equal(state.regle, payments.reduce((t: number, v: string) => t + Number(v), 0).toFixed(2));
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: first } }), 1);
});

test('PG — permissions : AVOCAT ordinaire, délégué, JURISTE → 403 ; principal AVOCAT autorisé', async () => {
  const fac = await newInvoice(await newDossier());
  const p = await pay(fac, 200, bank);
  for (const actor of [u.avocat, u.delegue, u.juriste]) await assert.rejects(cancel(p, actor), (e: any) => e.getStatus() === 403);
  await assert.rejects(cancellations.preview('PAIEMENT', p, u.avocat), (e: any) => e.getStatus() === 403); // PERM-03.3
  const done: any = await cancel(p, u.principal);
  assert.equal(done.auteur.id, u.principal);
});

test('PG — F04.4b.1 : facture {id, numero} sur le mouvement d’encaissement et sa contre-passation (relations réelles), null ailleurs ; moyen de paiement dans l’aperçu', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier);
  const numero = (await prisma.facture.findUniqueOrThrow({ where: { id: fac } })).numero;
  const p = await pay(fac, 300, bank);
  const movementId = (await prisma.paiement.findUniqueOrThrow({ where: { id: p } })).mouvementFinanceId!;
  // Labels made deliberately misleading: the invoice must come from the relations, never from them.
  await prisma.mouvementFinance.update({ where: { id: movementId }, data: { sourceReference: 'FACT-LEURRE', sourceLibelle: 'Libellé sans rapport' } });
  const preview: any = await cancellations.preview('PAIEMENT', p, u.comptable);
  assert.equal(preview.operation.moyenPaiement, 'VIREMENT', 'means of the original encashment');
  const result: any = await cancel(p);
  const reversalId = result.contrePassations[0].id;
  await prisma.mouvementFinance.update({ where: { id: reversalId }, data: { sourceLibelle: 'Contre-passation du paiement de la facture FACT-LEURRE' } });
  // Unrelated movements on the same account: manual entry, provision encashment.
  const manual: any = await finance.createManualMouvement({ moyenPaiement: 'VIREMENT', type: 'ENTREE', montant: 25, categorie: 'DEPOT', caisseId: bank, source: 'AUTRE', sourceLibelle: 'Apport', date: '2026-11-20' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  const provision: any = await provisions.create({ dossierId: dossier, montant: 40, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, u.comptable, randomUUID());
  const provisionMovementId = (await prisma.provision.findUniqueOrThrow({ where: { id: provision.id } })).mouvementFinanceId!;

  const list: any[] = await finance.findMouvements('COMPTABLE' as any, { caisseId: bank }, await acctId()) as any[];
  const detail: any = await finance.findCaisse(bank, 'COMPTABLE' as any, undefined, undefined, await acctId());
  for (const [name, rows] of [['GET /finance/mouvements', list], ['GET /finance/caisses/:id', detail.mouvements]] as const) {
    const byId = (id: string) => rows.find((row: any) => row.id === id);
    assert.deepEqual(byId(movementId).facture, { id: fac, numero }, `${name} — original`);
    assert.deepEqual(byId(reversalId).facture, { id: fac, numero }, `${name} — contre-passation`);
    assert.equal(byId(manual.id).facture, null, `${name} — entrée manuelle`);
    assert.equal(byId(provisionMovementId).facture, null, `${name} — provision`);
    assert.ok(rows.every((row: any) => 'facture' in row && !('paiement' in row)), `${name} — no internal relation leaked`);
    // F04.2 shape of the reversed movement is unchanged.
    assert.deepEqual(Object.keys(byId(reversalId).contrePasseMouvement).sort(), ['date', 'id', 'type']);
    assert.equal(byId(reversalId).contrePasseMouvement.id, movementId);
  }
  // Read permissions unchanged: no movement list without canViewMouvements.
  await assert.rejects(finance.findMouvements('JURISTE' as any, { caisseId: bank }, await roleUserId(prisma, 'JURISTE')), (e: any) => e.getStatus() === 403);
});

test('PG — F04.4b.1 : moyen de paiement d’un paiement historique sans mouvement lu sur le paiement', async () => {
  const fac = await newInvoice(await newDossier());
  const legacy = await prisma.paiement.create({ data: { factureId: fac, montant: '100.00', moyenPaiement: 'ESPECES' } });
  const preview: any = await cancellations.preview('PAIEMENT', legacy.id, u.comptable);
  assert.equal(preview.operation.moyenPaiement, 'ESPECES');
  assert.equal(preview.peutAnnuler, false);
});

test('PG — protections base : mouvement de paiement non annulable directement ; déclencheur et CHECK refusent une annulation de paiement incohérente', async () => {
  const fac = await newInvoice(await newDossier());
  const p = await pay(fac, 100, bank);
  const movementId = (await prisma.paiement.findUniqueOrThrow({ where: { id: p } })).mouvementFinanceId!;
  await assert.rejects(cancellations.cancel({ cible: 'MOUVEMENT', cibleId: movementId, motif: MOTIF }, u.comptable, randomUUID()), (e: any) => e.getResponse().code === 'OPERATION_AUTOMATIQUE');
  const other = await prisma.mouvementFinance.create({ data: { type: 'ENTREE', montant: '1.00', categorie: 'DEPOT', source: 'AUTRE', caisseId: bank, userId: u.comptable } });
  await assert.rejects(prisma.annulationFinanciere.create({ data: { id: `cancellation-${randomUUID()}`, cible: 'PAIEMENT', cibleId: p, motif: MOTIF, auteurId: u.comptable, dateEffet: new Date(), mouvementOrigineId: other.id } }), /is not the cash movement|check|violates/i);
  // The trigger (BEFORE INSERT) refuses first; the CHECK constraint is the second barrier.
  await assert.rejects(prisma.annulationFinanciere.create({ data: { id: `cancellation-${randomUUID()}`, cible: 'PAIEMENT', cibleId: p, motif: MOTIF, auteurId: u.comptable, dateEffet: new Date() } }), /is not the cash movement|check|violates|constraint/i);
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: p } }), 0);
});

test('PG — cohérence finale : statut stocké = statut recalculé pour toutes les factures touchées ; soldes = recalcul SQL ; aucun solde négatif', async () => {
  for (const row of await factures.findAll(undefined, await acctId()) as any[]) {
    if (row.montants.statutCalcule) assert.equal(row.statut, row.montants.statutCalcule, row.numero);
  }
  for (const acc of await finance.findCaisses('COMPTABLE' as any, await acctId())) {
    const [sql] = await prisma.$queryRaw<{ solde: string }[]>`
      SELECT (c."soldeInitial"
        + coalesce((SELECT sum(CASE WHEN m."type" = 'ENTREE' THEN m."montant" ELSE -m."montant" END) FROM "MouvementFinance" m WHERE m."caisseId" = c."id"), 0)
        + coalesce((SELECT sum(m."montant") FROM "MouvementFinance" m WHERE m."caisseDestinationId" = c."id" AND m."type" = 'TRANSFERT'), 0))::text AS solde
      FROM "Caisse" c WHERE c."id" = ${acc.id}`;
    assert.equal(Number(sql.solde).toFixed(2), acc.soldeExact, acc.nom);
    assert.ok(Number(acc.soldeExact) >= 0, acc.nom);
  }
});
