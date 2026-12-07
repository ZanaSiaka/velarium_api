// FINANCE F03 — integration check on a REAL PostgreSQL (disposable local cluster only).
// Concurrent requests share the same Idempotency-Key and run in parallel real transactions
// (Serializable, row locks, primary-key uniqueness). Launched by test/finance-f03-integration.run.cjs,
// which creates and destroys the cluster. NEVER point it at Neon or any shared database.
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
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { authzFor, roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');

const PARALLEL = 8;
const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const finance = new FinanceService(prisma, activityLog, authzFor(prisma));
const provisions = new ProvisionsService(prisma, {} as any, authzFor(prisma)); // F04.5: no imputation withdrawal here
const factures = new FacturesService(prisma, activityLog, authzFor(prisma));
const dossiers = new DossiersService(prisma, activityLog, authzFor(prisma));

const ids = { user: '', client: '', dossier: '', accountA: '', accountB: '' };

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const user = await prisma.user.create({ data: { name: 'Comptable test', email: `f03-${randomUUID()}@test.local`, passwordHash: 'x', role: 'AVOCAT' } });
  // PERM-03.4: the fixture actor is the cabinet's principal (global finance and dossier rights, read from the database).
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: user.id, version: 1, designationReference: 'F03-TEST' } });
  const client = await prisma.client.create({ data: { nom: 'Client test' } });
  const dossier = await prisma.dossier.create({ data: { reference: `F03-${Date.now()}`, clientId: client.id, avocatResponsableId: user.id, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } });
  const accountA = await prisma.caisse.create({ data: { nom: 'Banque test', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '1000000.00', moyensOperation: ['VIREMENT', 'CHEQUE'] } });
  const accountB = await prisma.caisse.create({ data: { nom: 'Espèces test', type: 'ESPECES', devise: 'XOF', soldeInitial: '100000.00', moyensOperation: ['ESPECES'] } });
  Object.assign(ids, { user: user.id, client: client.id, dossier: dossier.id, accountA: accountA.id, accountB: accountB.id });
});

after(async () => { await prisma.$disconnect(); });

const settle = <T>(calls: Promise<T>[]) => Promise.allSettled(calls);
const fulfilled = <T>(results: PromiseSettledResult<T>[]) => results.filter((r): r is PromiseFulfilledResult<T> => r.status === 'fulfilled').map(r => r.value);
const reasons = (results: PromiseSettledResult<unknown>[]) => results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map(r => JSON.stringify({ name: r.reason?.name, code: r.reason?.code, meta: r.reason?.meta, status: r.reason?.status, message: String(r.reason?.message ?? r.reason).slice(0, 140) }));

test(`PG — mouvement manuel : ${PARALLEL} requêtes concurrentes, même clé → 1 mouvement, 1 journal`, async () => {
  const key = randomUUID();
  const dto = { moyenPaiement: 'VIREMENT', type: 'ENTREE', montant: 1234.56, categorie: 'DEPOT', caisseId: ids.accountA, source: 'AUTRE', sourceLibelle: 'Apport', date: '2026-11-20' } as any;
  const results = await settle(Array.from({ length: PARALLEL }, () => finance.createManualMouvement(dto, ids.user, 'AVOCAT' as any, key)));
  assert.deepEqual(reasons(results), []);
  assert.equal(new Set(fulfilled(results).map(r => r.id)).size, 1);
  assert.equal(await prisma.mouvementFinance.count({ where: { id: `manual-movement-${key}` } }), 1);
  assert.equal(await prisma.activityLog.count({ where: { entityId: `manual-movement-${key}` } }), 1);
  await assert.rejects(finance.createManualMouvement({ ...dto, montant: 1 }, ids.user, 'AVOCAT' as any, key), /déjà été utilisée/);
});

test(`PG — transfert : ${PARALLEL} requêtes concurrentes, même clé → 1 transfert ; soldes exacts`, async () => {
  const before = await finance.findCaisses('AVOCAT' as any, await acctId());
  const key = randomUUID();
  const dto = { type: 'TRANSFERT', montant: 500, categorie: 'AUTRE', caisseId: ids.accountA, caisseDestinationId: ids.accountB, date: '2026-11-20' } as any;
  const results = await settle(Array.from({ length: PARALLEL }, () => finance.createManualMouvement(dto, ids.user, 'AVOCAT' as any, key)));
  assert.deepEqual(reasons(results), []);
  const after = await finance.findCaisses('AVOCAT' as any, await acctId());
  const delta = (id: string) => Number(after.find(a => a.id === id)!.soldeExact) - Number(before.find(a => a.id === id)!.soldeExact);
  assert.equal(delta(ids.accountA), -500);
  assert.equal(delta(ids.accountB), 500);
});

test(`PG — provision : ${PARALLEL} requêtes concurrentes, même clé → 1 provision, 1 mouvement, 1 reçu`, async () => {
  const key = randomUUID();
  const receiptsBefore = await prisma.recuEncaissement.count();
  const dto = { dossierId: ids.dossier, montant: 250000, caisseId: ids.accountA, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any;
  const results = await settle(Array.from({ length: PARALLEL }, () => provisions.create(dto, ids.user, key)));
  assert.deepEqual(reasons(results), []);
  assert.equal(await prisma.provision.count({ where: { id: `provision-${key}` } }), 1);
  assert.equal(await prisma.mouvementFinance.count({ where: { id: `provision-${key}` } }), 1);
  assert.equal(await prisma.recuEncaissement.count() - receiptsBefore, 1);
});

test(`PG — facture puis paiement : ${PARALLEL} requêtes concurrentes chacune → 1 facture, 1 numéro, 1 paiement`, async () => {
  const invoiceKey = randomUUID();
  const invoicesBefore = await prisma.facture.count();
  const dto = { dossierId: ids.dossier, dateEcheance: '2026-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 100000 }] } as any;
  const created = await settle(Array.from({ length: PARALLEL }, () => factures.create(dto, ids.user, invoiceKey)));
  assert.deepEqual(reasons(created), []);
  assert.equal(await prisma.facture.count() - invoicesBefore, 1);
  const invoice = await prisma.facture.findUniqueOrThrow({ where: { id: `invoice-${invoiceKey}` } });

  const paymentKey = randomUUID();
  const payment = { montant: Number(invoice.montantTTC), caisseId: ids.accountA, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-21' } as any;
  const paid = await settle(Array.from({ length: PARALLEL }, () => factures.addPaiement(invoice.id, payment, ids.user, paymentKey)));
  assert.deepEqual(reasons(paid), []);
  assert.equal(await prisma.paiement.count({ where: { factureId: invoice.id } }), 1);
  assert.equal(await prisma.mouvementFinance.count({ where: { id: `invoice-payment-${paymentKey}` } }), 1);
  assert.equal((await prisma.facture.findUniqueOrThrow({ where: { id: invoice.id } })).statut, 'PAYEE');
  // Replay after full settlement returns the invoice instead of "exceeds the balance".
  const replay: any = await factures.addPaiement(invoice.id, payment, ids.user, paymentKey);
  assert.equal(replay.id, invoice.id);
});

test(`PG — création de dossier avec frais : ${PARALLEL} requêtes concurrentes, même clé → 1 dossier, 1 encaissement, 1 reçu`, async () => {
  const key = randomUUID();
  const dossiersBefore = await prisma.dossier.count();
  const receiptsBefore = await prisma.recuEncaissement.count();
  const dto = { natureAffaire: 'Contentieux', typeDossier: 'CIVIL', statut: 'EN_COURS', clientId: ids.client, avocatResponsableId: ids.user,
    montantFraisOuverture: 50000, fraisOuvertureRegles: true, caisseIdFraisOuverture: ids.accountA, moyenPaiementFraisOuverture: 'VIREMENT',
    datePaiementFraisOuverture: '2026-11-20' } as any;
  const results = await settle(Array.from({ length: PARALLEL }, () => dossiers.create(dto, ids.user, key)));
  assert.deepEqual(reasons(results), []);
  assert.equal(new Set(fulfilled(results).map((r: any) => r.id)).size, 1);
  assert.equal(await prisma.dossier.count() - dossiersBefore, 1);
  assert.equal(await prisma.mouvementFinance.count({ where: { id: `opening-fee-${key}` } }), 1);
  assert.equal(await prisma.recuEncaissement.count() - receiptsBefore, 1);
  assert.equal(await prisma.activityLog.count({ where: { action: 'DOSSIER_CREE', entityId: fulfilled(results)[0] && (fulfilled(results)[0] as any).id } }), 1);
});

test('PG — dépense de dossier : mécanisme existant, requêtes concurrentes → 1 dépense', async () => {
  const key = randomUUID();
  const dto = { categorie: 'TRANSPORT', motif: 'Taxi', montant: 2500, date: '2026-11-20', caisseId: ids.accountB } as any;
  const results = await settle(Array.from({ length: PARALLEL }, () => finance.createDossierExpense(ids.dossier, dto, ids.user, 'AVOCAT' as any, key)));
  assert.deepEqual(reasons(results), []);
  assert.equal(await prisma.mouvementFinance.count({ where: { id: `dossier-expense-${key}` } }), 1);
});

test('PG — cohérence finale : solde recalculé en SQL identique à celui de l’application', async () => {
  const accounts = await finance.findCaisses('AVOCAT' as any, await acctId());
  for (const account of accounts) {
    const [row] = await prisma.$queryRaw<{ solde: string }[]>`
      SELECT (c."soldeInitial"
        + coalesce((SELECT sum(CASE WHEN m."type" = 'ENTREE' THEN m."montant" ELSE -m."montant" END) FROM "MouvementFinance" m WHERE m."caisseId" = c."id"), 0)
        + coalesce((SELECT sum(m."montant") FROM "MouvementFinance" m WHERE m."caisseDestinationId" = c."id" AND m."type" = 'TRANSFERT'), 0))::text AS solde
      FROM "Caisse" c WHERE c."id" = ${account.id}`;
    assert.equal(Number(row.solde).toFixed(2), account.soldeExact);
  }
});
