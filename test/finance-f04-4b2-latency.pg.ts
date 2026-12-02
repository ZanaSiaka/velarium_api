// FINANCE F04.4b.2 — cancellation preview/confirmation against a REMOTE-like PostgreSQL (P2028 on Neon).
// Disposable local cluster + a pg pool that adds latency to EVERY round trip, serialised per connection
// exactly like node-postgres does (one query in flight per client). Counts SQL round trips through
// Prisma query events. NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-4b2-latency.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinancePermissionService } from '../src/modules/finance/finance-permission.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { FINANCE_READ_TIMEOUT_MESSAGE, FINANCE_TRANSACTION_TIMEOUT_CODE, FINANCE_WRITE_TIMEOUT_MESSAGE, financeReadTransaction, readTreasuryAccounts, treasuryTransaction } from '../src/common/finance/treasury';

/**
 * Latency injected before each round trip, serialised per pg client (like a real remote link).
 * `overlaps` counts queries sent on a connection while another one is still running on it: the
 * pattern node-postgres reports as "Calling client.query() when the client is already executing a query".
 */
const latency = { ms: 0 };
const link = { overlaps: 0 };
function remotePool() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const wrap = (client: any) => {
    if (client.__remote) return client;
    const query = client.query.bind(client);
    let chain: Promise<unknown> = Promise.resolve();
    let inFlight = 0;
    client.query = (...args: any[]) => {
      if (typeof args[args.length - 1] === 'function') return query(...args); // callback form: untouched
      if (inFlight > 0) link.overlaps++;
      inFlight++;
      const run = chain.then(async () => {
        if (latency.ms) await new Promise(resolve => setTimeout(resolve, latency.ms));
        return query(...args);
      }).finally(() => { inFlight--; });
      chain = run.catch(() => undefined);
      return run;
    };
    client.__remote = true;
    return client;
  };
  const connect = pool.connect.bind(pool) as () => Promise<any>;
  (pool as any).connect = async () => wrap(await connect());
  (pool as any).query = async (...args: any[]) => {
    const client = await (pool as any).connect();
    try { return await client.query(...args); } finally { client.release(); }
  };
  return pool;
}

const queries: string[] = [];
const client = new PrismaClient({ adapter: new PrismaPg(remotePool()), log: [{ emit: 'event', level: 'query' }] });
(client as any).$on('query', (event: { query: string }) => queries.push(event.query));
const prisma = client as unknown as PrismaService;
const activityLog = new ActivityLogService(prisma);
const financePermissions = new FinancePermissionService();
const cancellations = new FinanceCancellationService(prisma, activityLog,
  new FinanceCancellationPermissionService(prisma, financePermissions, new InvitationAuthorizationService(prisma)), financePermissions);
const finance = new FinanceService(prisma, activityLog, financePermissions);
const factures = new FacturesService(prisma, activityLog);

const MOTIF = 'Règlement saisi sur la mauvaise facture';
let comptable = '', bank = '', clientId = '', principal = '';

/** Counts the SQL statements of `work` (BEGIN/COMMIT/ROLLBACK excluded) and measures its duration. */
async function measure<T>(work: () => Promise<T>) {
  queries.length = 0;
  const start = performance.now();
  const result = await work();
  const ms = Math.round(performance.now() - start);
  const statements = queries.filter(q => !/^(BEGIN|COMMIT|ROLLBACK|SET TRANSACTION)/i.test(q.trim()));
  return { result, ms, count: statements.length, statements };
}

async function paidInvoice(payments: number) {
  const dossier = (await prisma.dossier.create({ data: { reference: `F04B2-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
  const fac: any = await factures.create({ dossierId: dossier, dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }] } as any, comptable, randomUUID());
  const ids: string[] = [];
  for (let i = 0; i < payments; i++) {
    const key = randomUUID();
    await factures.addPaiement(fac.id, { montant: 100, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, comptable, key);
    ids.push(`invoice-payment-${key}`);
  }
  return { factureId: fac.id as string, payments: ids };
}
const balance = async (id: string) => (await finance.findCaisse(id, 'COMPTABLE' as any)).soldeExact;

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
  assert.equal(db.db, 'velarium_f03_test');
  const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@f04b2.test`, passwordHash: 'x', role: role as any } });
  comptable = (await user('COMPTABLE', 'comptable')).id;
  principal = (await user('AVOCAT', 'principal')).id;
  clientId = (await prisma.client.create({ data: { nom: 'Client F04.4b.2' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque F04.4b.2', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '0.00', moyensOperation: ['VIREMENT'] } })).id;
});
after(async () => { await prisma.$disconnect(); });

test('Mesure — allers-retours SQL de l’aperçu et de la confirmation (sans latence)', async () => {
  const { payments } = await paidInvoice(3);
  const preview = await measure(() => cancellations.preview('PAIEMENT', payments[0], comptable));
  const manual: any = await finance.createManualMouvement({ moyenPaiement: 'VIREMENT', type: 'ENTREE', montant: 10, categorie: 'DEPOT', caisseId: bank, source: 'AUTRE', sourceLibelle: 'Apport', date: '2026-11-20' } as any, comptable, 'COMPTABLE' as any, randomUUID());
  const movementPreview = await measure(() => cancellations.preview('MOUVEMENT', manual.id, comptable));
  const confirm = await measure(() => cancellations.cancel({ cible: 'PAIEMENT', cibleId: payments[0], motif: MOTIF }, comptable, randomUUID()));
  console.log(`[F04.4b.2] aperçu PAIEMENT : ${preview.count} requêtes, ${preview.ms} ms`);
  console.log(`[F04.4b.2] aperçu MOUVEMENT : ${movementPreview.count} requêtes, ${movementPreview.ms} ms`);
  console.log(`[F04.4b.2] confirmation PAIEMENT : ${confirm.count} requêtes, ${confirm.ms} ms`);
  // Budgets (before F04.4b.2: confirmation 127 statements). Regression guard, not an exact count.
  assert.ok(confirm.count <= 90, `confirmation: ${confirm.count} statements`);
  assert.ok(preview.count <= 70 && movementPreview.count <= 20);
  if (process.env.F04B2_DUMP) for (const q of (process.env.F04B2_DUMP === 'confirm' ? confirm : preview).statements) console.log('   ', q.replace(/\s+/g, ' ').slice(0, 160));
});

// Note: Prisma 7 itself loads SIBLING relations of an include concurrently; inside a transaction they
// share the connection (see the diagnostic test below). That is internal to Prisma (no upgrade in this
// lot); this test covers the application code: readTreasuryAccounts no longer sends parallel queries.
test('Connexion transactionnelle : readTreasuryAccounts n’envoie plus de requêtes concurrentes ; soldes identiques en transaction et hors transaction', async () => {
  await paidInvoice(2);
  link.overlaps = 0;
  await prisma.$transaction(tx => readTreasuryAccounts(tx, [bank]), { isolationLevel: 'RepeatableRead' });
  await prisma.$transaction(tx => readTreasuryAccounts(tx));
  assert.equal(link.overlaps, 0);
  // Outside a transaction the three reads stay parallel (separate pooled connections) and give the same balances.
  const pooled = await readTreasuryAccounts(prisma as any, [bank]);
  const inTx = await prisma.$transaction(tx => readTreasuryAccounts(tx, [bank]));
  assert.deepEqual(pooled.map(row => [row.id, row.solde.toFixed(2), row.totalEntrees.toFixed(2), row.totalSorties.toFixed(2), row.hasHistory]),
    inTx.map(row => [row.id, row.solde.toFixed(2), row.totalEntrees.toFixed(2), row.totalSorties.toFixed(2), row.hasHistory]));
  assert.equal(link.overlaps, 0);
});

// FINANCE F04.7.2a — the payment preview is now ONE targeted statement (6 round trips instead of 63): at
// 150 ms it lasts ~1.3 s, so the premise « > 5 s » of this scenario is checked by a second preview at
// 700 ms per round trip (the F04.4b.2 limits — 30 s / 10 s — must still let a > 5 s preview succeed).
test('Latence distante simulée (150 ms par aller-retour) : aperçu rapide (F04.7.2a) puis aperçu > 5 s (700 ms) réussi, confirmation exacte, rejeu identique, aucune double contre-passation', { timeout: 240_000 }, async () => {
  const { factureId, payments } = await paidInvoice(3);
  const before = await balance(bank);
  latency.ms = 150;
  link.overlaps = 0;
  try {
    const preview = await measure(() => cancellations.preview('PAIEMENT', payments[1], comptable)) as any;
    console.log(`[F04.4b.2] latence 150 ms — aperçu PAIEMENT : ${preview.count} requêtes, ${preview.ms} ms`);
    assert.ok(preview.count <= 10 && preview.ms < 2_000, `F04.7.2a objective: ${preview.count} statements, ${preview.ms} ms`);
    assert.equal(link.overlaps, 0, 'no concurrent statement on the transaction connection');
    latency.ms = 700;
    const slow = await measure(() => cancellations.preview('PAIEMENT', payments[1], comptable)) as any;
    console.log(`[F04.4b.2] latence 700 ms — aperçu PAIEMENT : ${slow.count} requêtes, ${slow.ms} ms`);
    assert.ok(slow.ms > 5_000, 'the old 5 s default timeout would have expired');
    assert.deepEqual(JSON.parse(JSON.stringify(slow.result)), JSON.parse(JSON.stringify(preview.result)), 'same preview, whatever the latency');
    latency.ms = 150;
    assert.equal(preview.result.peutAnnuler, true);
    assert.equal(preview.result.facture.resteAPayerApresExact, '980.00');
    assert.equal(preview.result.operation.moyenPaiement, 'VIREMENT');
    const key = randomUUID();
    const first = await measure(() => cancellations.cancel({ cible: 'PAIEMENT', cibleId: payments[1], motif: MOTIF }, comptable, key)) as any;
    console.log(`[F04.4b.2] latence 150 ms — confirmation PAIEMENT : ${first.count} requêtes, ${first.ms} ms`);
    // Replay with the same key: same answer, invoice re-read from the database.
    const replay: any = await cancellations.cancel({ cible: 'PAIEMENT', cibleId: payments[1], motif: MOTIF }, comptable, key);
    assert.equal(replay.id, first.result.id);
    assert.deepEqual(replay.facture, first.result.facture, 'state computed in the transaction = state re-read');
    // Another key: refused, never a second counter-entry.
    await assert.rejects(cancellations.cancel({ cible: 'PAIEMENT', cibleId: payments[1], motif: MOTIF }, comptable, randomUUID()),
      (e: any) => e.getStatus() === 409 && e.getResponse().code === 'DEJA_ANNULEE');
  } finally { latency.ms = 0; }
  const movementId = (await prisma.paiement.findUniqueOrThrow({ where: { id: payments[1] } })).mouvementFinanceId!;
  assert.equal(await prisma.mouvementFinance.count({ where: { contrePasseMouvementId: movementId } }), 1);
  assert.equal(await prisma.annulationFinanciere.count({ where: { cible: 'PAIEMENT', cibleId: payments[1] } }), 1);
  // Exact balances: the counter-entry removes exactly the payment amount.
  assert.equal(await balance(bank), (Number(before) - 100).toFixed(2));
  const invoice: any = await factures.findOne(factureId);
  assert.deepEqual([invoice.statut, invoice.montants.totalRegle, invoice.montants.solde], ['PARTIELLEMENT_PAYEE', '200.00', '980.00']);
});

test('Expiration transactionnelle contrôlée (P2028 réel) : lecture → 503 FINANCE_TRANSACTION_TIMEOUT ; écriture → 503 non confirmé, rien d’écrit, aucune nouvelle tentative', async () => {
  const slow = () => new Promise(resolve => setTimeout(resolve, 800));
  await assert.rejects(financeReadTransaction(prisma, async tx => { await tx.caisse.findMany({ take: 1 }); await slow(); return tx.caisse.findMany({ take: 1 }); }, { timeout: 200 }),
    (e: any) => e.getStatus() === 503 && e.getResponse().code === FINANCE_TRANSACTION_TIMEOUT_CODE && e.message === FINANCE_READ_TIMEOUT_MESSAGE);
  let attempts = 0;
  const marker = `timeout-${randomUUID()}`;
  await assert.rejects(treasuryTransaction(prisma, async tx => {
    attempts++;
    await tx.caisse.create({ data: { id: marker, nom: marker, type: 'BANCAIRE', devise: 'XOF', soldeInitial: '0.00' } });
    await slow();
    return tx.caisse.findMany({ take: 1 });
  }, { idempotent: true, timeout: 200 }),
  (e: any) => e.getStatus() === 503 && e.getResponse().code === FINANCE_TRANSACTION_TIMEOUT_CODE && e.message === FINANCE_WRITE_TIMEOUT_MESSAGE);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(attempts, 1, 'an expired transaction is not retried');
  assert.equal(await prisma.caisse.count({ where: { id: marker } }), 0, 'rolled back');
});

test('Diagnostic — origine des requêtes concurrentes sur une connexion transactionnelle', { skip: !process.env.F04B2_DIAG }, async () => {
  const { payments } = await paidInvoice(1);
  const probe = async (label: string, work: (tx: any) => Promise<unknown>) => {
    link.overlaps = 0;
    await prisma.$transaction(work, { isolationLevel: 'RepeatableRead' });
    console.log(`[F04.4b.2 diag] ${label}: ${link.overlaps} chevauchement(s)`);
  };
  await probe('findUnique simple', tx => tx.caisse.findUnique({ where: { id: bank } }));
  await probe('findUnique + 1 relation', tx => tx.paiement.findUnique({ where: { id: payments[0] }, include: { facture: true } }));
  await probe('findUnique + 2 relations sœurs', tx => tx.paiement.findUnique({ where: { id: payments[0] }, include: { facture: true, mouvementFinance: true } }));
  await probe('readTreasuryAccounts', tx => readTreasuryAccounts(tx, [bank]));
  link.overlaps = 0;
  await prisma.paiement.findUnique({ where: { id: payments[0] }, include: { facture: true, mouvementFinance: true } });
  console.log(`[F04.4b.2 diag] hors transaction, 2 relations sœurs: ${link.overlaps} chevauchement(s)`);
});

test('F04.5a — provision : allers-retours SQL (local et 150 ms), budgets, P2028 contrôlé sur l’aperçu', { timeout: 240_000 }, async () => {
  const { ProvisionsService } = await import('../src/modules/provisions/provisions.service');
  const cancelPerms = new FinanceCancellationPermissionService(prisma, financePermissions, new InvitationAuthorizationService(prisma));
  const provisions = new ProvisionsService(prisma, financePermissions, cancelPerms);
  const dossier = (await prisma.dossier.create({ data: { reference: `F045L-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
  const newProvision = async () => (await provisions.create({ dossierId: dossier, montant: 100, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, comptable, randomUUID()) as any).id as string;
  const p1 = await newProvision(), p2 = await newProvision();
  const local = await measure(() => cancellations.preview('PROVISION', p1, comptable));
  const localConfirm = await measure(() => cancellations.cancel({ cible: 'PROVISION', cibleId: p1, motif: MOTIF } as any, comptable, randomUUID()));
  console.log(`[F04.5a] aperçu PROVISION : ${local.count} requêtes, ${local.ms} ms ; confirmation : ${localConfirm.count} requêtes, ${localConfirm.ms} ms`);
  if (process.env.F04B2_DUMP === 'provision') for (const q of [...local.statements, '---', ...localConfirm.statements]) console.log('   ', q.replace(/\s+/g, ' ').slice(0, 140));
  assert.ok(local.count <= 15, `preview: ${local.count}`);
  assert.ok(localConfirm.count <= 22, `confirmation: ${localConfirm.count}`);
  latency.ms = 150;
  try {
    const remote = await measure(() => cancellations.preview('PROVISION', p2, comptable)) as any;
    const remoteConfirm = await measure(() => cancellations.cancel({ cible: 'PROVISION', cibleId: p2, motif: MOTIF } as any, comptable, randomUUID()));
    console.log(`[F04.5a] latence 150 ms — aperçu PROVISION : ${remote.ms} ms ; confirmation : ${remoteConfirm.ms} ms`);
    assert.equal(remote.result.peutAnnuler, true);
    assert.ok(remote.ms < 3_500, `preview with 150 ms latency: ${remote.ms} ms`);
  } finally { latency.ms = 0; }
  // P2028 on the same read path (financeReadTransaction, tiny timeout): explicit 503, no generic 500.
  await assert.rejects(financeReadTransaction(prisma, async tx => { await tx.provision.findMany({ take: 1 }); await new Promise(resolve => setTimeout(resolve, 800)); return 1; }, { timeout: 200 }),
    (e: any) => e.getStatus() === 503 && e.getResponse().code === FINANCE_TRANSACTION_TIMEOUT_CODE);
});
