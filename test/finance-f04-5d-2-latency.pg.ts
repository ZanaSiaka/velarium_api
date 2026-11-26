// FINANCE F04.5d.2 — imputation creation / withdrawal preview / confirmation / replay against a
// REMOTE-like PostgreSQL: disposable local cluster + a pg pool adding latency to EVERY round trip,
// serialised per connection (same harness as finance-f04-4b2-latency.pg.ts). NEVER Neon.
// Run alone (no build, lint or other test in parallel):
//   PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-5d-2-latency.pg.ts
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
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';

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
      if (typeof args[args.length - 1] === 'function') return query(...args);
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
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, financePermissions, new InvitationAuthorizationService(prisma));
const factures = new FacturesService(prisma, activityLog);
const provisions = new ProvisionsService(prisma, financePermissions, cancellationPermissions);
const MOTIF = 'Imputation saisie sur la mauvaise facture';
let comptable = '', bank = '', clientId = '', principal = '';

/** SQL statements of `work` (BEGIN/COMMIT/ROLLBACK excluded) and its duration. */
async function measure<T>(work: () => Promise<T>) {
  queries.length = 0;
  const start = performance.now();
  const result = await work();
  const ms = Math.round(performance.now() - start);
  const statements = queries.filter(q => !/^(BEGIN|COMMIT|ROLLBACK|SET TRANSACTION)/i.test(q.trim()));
  return { result, ms, count: statements.length, statements };
}

/** Realistic invoice: one payment, two other provisions imputed on it, an integrated opening fee. */
async function scenario() {
  const dossier = (await prisma.dossier.create({ data: { reference: `F045D2L-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
  await prisma.fraisOuvertureDossier.create({ data: { dossierId: dossier, montant: '100.00', statut: 'A_PAYER' } });
  const fac: any = await factures.create({ dossierId: dossier, dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 10000 }] } as any, comptable, randomUUID());
  await factures.addPaiement(fac.id, { montant: 500, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, comptable, randomUUID());
  const provision = async (montant: number) => (await provisions.create({ dossierId: dossier, montant, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-17' } as any, comptable, randomUUID()) as any).id as string;
  for (const montant of [300, 200]) await provisions.createImputation(await provision(1000), { factureId: fac.id, montant } as any, comptable, randomUUID());
  return { factureId: fac.id as string, provisionId: await provision(3000) };
}

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
  assert.equal(db.db, 'velarium_f03_test');
  const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@f045d2l.test`, passwordHash: 'x', role: role as any } });
  comptable = (await user('COMPTABLE', 'comptable')).id;
  principal = (await user('AVOCAT', 'principal')).id;
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal, version: 1, designationReference: 'F04-5D2-LAT' } });
  clientId = (await prisma.client.create({ data: { nom: 'Client F04.5d.2 latence' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque latence', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '100000.00', moyensOperation: ['VIREMENT'] } })).id;
});
after(async () => { await (client as any).$disconnect(); });

for (const ms of [0, 150]) {
  test(`Allers-retours SQL et durées à ${ms} ms par aller-retour : création, aperçu, confirmation, rejeu (budgets)`, { timeout: 240_000 }, async t => {
    latency.ms = 0;
    const { factureId, provisionId } = await scenario();
    latency.ms = ms;
    link.overlaps = 0;
    const creation = await measure(() => provisions.createImputation(provisionId, { factureId, montant: 1000 } as any, comptable, randomUUID()));
    const imputationId = (creation.result as any).id as string;
    const preview = await measure(() => provisions.previewImputationWithdrawal(provisionId, imputationId, comptable));
    assert.equal((preview.result as any).peutRetirer, true);
    const key = randomUUID();
    const confirmation = await measure(() => provisions.withdrawImputation(provisionId, imputationId, comptable, { motif: MOTIF }, key));
    const replay = await measure(() => provisions.withdrawImputation(provisionId, imputationId, comptable, { motif: MOTIF }, key));
    const creationReplay = await measure(() => provisions.createImputation(provisionId, { factureId, montant: 1000 } as any, comptable, (creation.result as any).id.replace('imputation-creation-', '')));
    latency.ms = 0;
    for (const [name, m] of Object.entries({ creation, preview, confirmation, replay, creationReplay })) t.diagnostic(`${ms} ms — ${name}: ${m.count} requêtes, ${m.ms} ms`);
    assert.equal((replay.result as any).rejeu, true);
    assert.equal((creationReplay.result as any).rejeu, true);
    // Statement budgets (independent of the invoice size: one SQL read for the whole context).
    assert.ok(preview.count <= 5, `preview: ${preview.count}\n${preview.statements.join('\n')}`);
    assert.ok(confirmation.count <= 14, `confirmation: ${confirmation.count}\n${confirmation.statements.join('\n')}`);
    assert.ok(replay.count <= 6, `replay: ${replay.count}`);
    assert.ok(creation.count <= 12, `creation: ${creation.count}\n${creation.statements.join('\n')}`);
    assert.equal(link.overlaps, 0, 'no concurrent query on a transactional connection');
    if (ms === 150) {
      assert.ok(preview.ms < 3000, `preview ${preview.ms} ms`);
      assert.ok(confirmation.ms < 5000, `confirmation ${confirmation.ms} ms`);
    }
  });
}

test('Référence (diagnostic) : ancienne lecture arborescente utilisée avant F04.5d.2 (facture + provision via BILLING_*_INCLUDE)', { timeout: 240_000 }, async t => {
  const { BILLING_INVOICE_INCLUDE, BILLING_PROVISION_INCLUDE } = await import('../src/common/finance/billing');
  latency.ms = 0;
  const { factureId, provisionId } = await scenario();
  for (const ms of [0, 150]) {
    latency.ms = ms;
    const tree = await measure(async () => {
      await prisma.facture.findUniqueOrThrow({ where: { id: factureId }, include: BILLING_INVOICE_INCLUDE });
      return prisma.provision.findUniqueOrThrow({ where: { id: provisionId }, include: BILLING_PROVISION_INCLUDE });
    });
    t.diagnostic(`${ms} ms — ancienne lecture (facture + provision) : ${tree.count} requêtes, ${tree.ms} ms`);
  }
  latency.ms = 0;
});
