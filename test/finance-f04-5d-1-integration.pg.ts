// FINANCE F04.5d.1 — logical withdrawal of imputations: schema, CHECKs, triggers, over-imputation,
// concurrency and financial reads on a REAL PostgreSQL (disposable local cluster). NEVER Neon.
// Withdrawn states are built locally (raw SQL, or the internal service core that F04.5d.2 will route).
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-5d-1-integration.pg.ts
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
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { ClientsService } from '../src/modules/clients/clients.service';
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

const u = { comptable: '', principal: '', avocat: '' };
let clientId = '';
let bank = '';
const MOTIF = 'Provision encaissée sur le mauvais dossier';
const MOTIF_RETRAIT = 'Imputation saisie sur la mauvaise facture';

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@f045d1.test`, passwordHash: 'x', role: role as any } });
const newDossier = async (client = clientId) => (await prisma.dossier.create({ data: { reference: `F045D-${randomUUID().slice(0, 8)}`, clientId: client, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
/** Invoice of 1 000 HT (+ 18 % TVA) = 1 180 TTC, due 2999-12-31 (ENVOYEE while unpaid). */
const newInvoice = async (dossierId: string) =>
  (await factures.create({ dossierId, dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }] } as any, u.comptable, randomUUID()) as any).id as string;
const newProvision = async (dossierId: string, montant: number) =>
  (await provisions.create({ dossierId, montant, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, u.comptable, randomUUID()) as any).id as string;
const impute = (provisionId: string, factureId: string, montant: number, actor = u.comptable) =>
  provisions.createImputation(provisionId, { factureId, montant } as any, actor, randomUUID()) as Promise<any>;
const withdraw = (provisionId: string, imputationId: string, actor = u.comptable, motif: unknown = MOTIF_RETRAIT) =>
  provisions.withdrawImputation(provisionId, imputationId, actor, { motif }, randomUUID()) as Promise<any>;
const cancel = (provisionId: string, actor = u.comptable) =>
  cancellations.cancel({ cible: 'PROVISION', cibleId: provisionId, motif: MOTIF } as any, actor, randomUUID()) as Promise<any>;
const movementOf = async (provisionId: string) => (await prisma.provision.findUniqueOrThrow({ where: { id: provisionId } })).mouvementFinanceId!;
const balance = async (id: string) => (await finance.findCaisse(id, 'COMPTABLE' as any, undefined, undefined, await acctId())).soldeExact;
const codeOf = (r: PromiseSettledResult<unknown>) => (r.status === 'rejected' ? (r.reason as any)?.getResponse?.()?.code : undefined);
const json = (value: unknown) => JSON.parse(JSON.stringify(value));

/** SQLSTATE + message of a failed statement (Prisma 7 driver adapter or plain error). */
function pgText(error: any): string {
  const cause = error?.meta?.driverAdapterError?.cause;
  return [cause?.originalCode, error?.meta?.code, cause?.originalMessage, cause?.message, error?.message].filter(Boolean).join(' | ');
}
const sqlState = (r: PromiseSettledResult<unknown>) => r.status === 'rejected'
  ? String((r.reason as any)?.meta?.driverAdapterError?.cause?.originalCode ?? (r.reason as any)?.meta?.code ?? (r.reason as any)?.message) : 'OK';
const SUCCESS = 'ROLLBACK_AFTER_SUCCESS';
/** Runs raw SQL in a transaction that is ALWAYS rolled back (a destructive attempt can never persist). */
const attempt = (sql: string, ...params: unknown[]) =>
  prisma.$transaction(async tx => { await tx.$executeRawUnsafe(sql, ...params); throw new Error(SUCCESS); });
async function refused(promise: Promise<unknown>, pattern: RegExp) {
  try { await promise; } catch (error) {
    const text = pgText(error);
    assert.ok(!text.includes(SUCCESS), `expected a refusal matching ${pattern}, the statement succeeded`);
    assert.match(text, pattern);
    return text;
  }
  assert.fail(`expected a refusal matching ${pattern}`);
}
async function accepted(promise: Promise<unknown>) {
  try { await promise; } catch (error) { if (pgText(error).includes(SUCCESS)) return; throw error; }
}
const rawInsert = (tx: Prisma.TransactionClient | PrismaService, provisionId: string, factureId: string, montant: string) =>
  tx.$executeRaw`INSERT INTO "ImputationProvision" ("id", "provisionId", "factureId", "montant", "createdById") VALUES (${randomUUID()}, ${provisionId}, ${factureId}, ${montant}::numeric, ${u.comptable})`;
const rawWithdraw = (tx: Prisma.TransactionClient | PrismaService, imputationId: string) =>
  tx.$executeRaw`UPDATE "ImputationProvision" SET "active" = NULL, "dateRetrait" = now(), "retraitParId" = ${u.comptable},
                 "motifRetrait" = ${MOTIF_RETRAIT}, "retraitId" = ${'imputation-withdrawal-' + randomUUID()} WHERE "id" = ${imputationId}`;
const rawCancellation = (tx: Prisma.TransactionClient, provisionId: string, movementId: string) =>
  tx.$executeRaw`INSERT INTO "AnnulationFinanciere" ("id", "cible", "cibleId", "motif", "auteurId", "dateEffet", "mouvementOrigineId")
                 VALUES (${'cancellation-' + randomUUID()}, 'PROVISION'::"CibleAnnulation", ${provisionId}, ${MOTIF}, ${u.comptable}, now(), ${movementId})`;
const activeSum = async (provisionId: string) => (await prisma.$queryRaw<{ s: string }[]>`
  SELECT COALESCE(sum("montant"), 0)::text AS s FROM "ImputationProvision" WHERE "provisionId" = ${provisionId} AND "active" IS TRUE`)[0].s;
const imputationIdOf = async (provisionId: string, factureId: string) =>
  (await prisma.imputationProvision.findFirstOrThrow({ where: { provisionId, factureId, active: true } })).id;
/** Global invariants: no active imputation on a cancelled provision; active sum never above the provision. */
const brokenInvariants = async () => (await prisma.$queryRaw<{ n: bigint }[]>`
  SELECT count(*) AS n FROM "Provision" p
   WHERE (SELECT COALESCE(sum(i."montant"), 0) FROM "ImputationProvision" i WHERE i."provisionId" = p."id" AND i."active" IS TRUE) > p."montant"
      OR (EXISTS (SELECT 1 FROM "ImputationProvision" i WHERE i."provisionId" = p."id" AND i."active" IS TRUE)
          AND (EXISTS (SELECT 1 FROM "AnnulationFinanciere" a WHERE a."cible" = 'PROVISION' AND a."cibleId" = p."id")
               OR EXISTS (SELECT 1 FROM "MouvementFinance" r WHERE r."contrePasseMouvementId" = p."mouvementFinanceId")))`)[0].n;

/** T1 (REPEATABLE READ) writes after T2 took its snapshot; T2 (given isolation) then writes and waits on the provision row. */
async function interleave(firstWrite: (tx: Prisma.TransactionClient) => Promise<unknown>, secondWrite: (tx: Prisma.TransactionClient) => Promise<unknown>, secondIsolation: Prisma.TransactionIsolationLevel) {
  let firstWritten!: () => void, secondReady!: () => void;
  const written = new Promise<void>(resolve => { firstWritten = resolve; });
  const ready = new Promise<void>(resolve => { secondReady = resolve; });
  const t1 = prisma.$transaction(async tx => {
    await ready;
    await firstWrite(tx);
    firstWritten();
    await new Promise(resolve => setTimeout(resolve, 400));
  }, { isolationLevel: 'RepeatableRead', timeout: 15_000 });
  const t2 = prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1`;
    secondReady();
    await written;
    await secondWrite(tx);
  }, { isolationLevel: secondIsolation, timeout: 15_000 });
  return Promise.allSettled([t1, t2]);
}

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, avocat] = await Promise.all([user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'), user('AVOCAT', 'avocat')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, avocat: avocat.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'F04-5D1-TEST' } });
  clientId = (await prisma.client.create({ data: { nom: 'Client F04.5d.1' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque F04.5d.1', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '100000.00', moyensOperation: ['VIREMENT', 'CHEQUE'] } })).id;
});
after(async () => { await prisma.$disconnect(); });

test('PG — schéma : colonne active (défaut true, nullable), unicité (provision, facture, active), relations RESTRICT, CHECK et déclencheurs installés', async () => {
  const [col] = await prisma.$queryRaw<{ column_default: string; is_nullable: string }[]>`
    SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name = 'ImputationProvision' AND column_name = 'active'`;
  assert.deepEqual([col.column_default, col.is_nullable], ['true', 'YES']);
  const indexes = (await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'ImputationProvision'`);
  const names = indexes.map(row => row.indexname);
  assert.ok(names.includes('ImputationProvision_provisionId_factureId_active_key'));
  assert.ok(!names.includes('ImputationProvision_provisionId_factureId_key'), 'old uniqueness dropped');
  assert.ok(names.includes('ImputationProvision_retraitId_key') && names.includes('ImputationProvision_retraitParId_idx'));
  assert.ok(!/NULLS NOT DISTINCT/i.test(indexes.find(row => row.indexname === 'ImputationProvision_provisionId_factureId_active_key')!.indexdef));
  const fks = await prisma.$queryRaw<{ conname: string; confdeltype: string }[]>`
    SELECT conname, confdeltype::text FROM pg_constraint WHERE conrelid = '"ImputationProvision"'::regclass AND contype = 'f' ORDER BY conname`;
  assert.deepEqual(fks.map(row => [row.conname, row.confdeltype]), [
    ['ImputationProvision_createdById_fkey', 'r'], ['ImputationProvision_factureId_fkey', 'r'],
    ['ImputationProvision_provisionId_fkey', 'r'], ['ImputationProvision_retraitParId_fkey', 'r']]);
  const checks = (await prisma.$queryRaw<{ conname: string }[]>`SELECT conname FROM pg_constraint WHERE conrelid = '"ImputationProvision"'::regclass AND contype = 'c'`).map(row => row.conname).sort();
  assert.deepEqual(checks, ['ImputationProvision_active_not_false_check', 'ImputationProvision_montant_positive_check', 'ImputationProvision_retrait_state_check']);
  const triggers = (await prisma.$queryRaw<{ tgname: string }[]>`SELECT tgname FROM pg_trigger WHERE tgrelid = '"ImputationProvision"'::regclass AND NOT tgisinternal ORDER BY tgname`).map(row => row.tgname);
  assert.deepEqual(triggers, ['ImputationProvision_insertion_active_check', 'ImputationProvision_provision_annulee_check', 'ImputationProvision_retrait_immuable',
    'ImputationProvision_suppression_interdite', 'ImputationProvision_surimputation_check', 'ImputationProvision_truncate_interdit']);
  assert.ok((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_trigger WHERE tgname = 'Provision_montant_imputations_check'`)[0].n === 1n);
  assert.equal((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_proc WHERE proname = 'imputation_provision_retrait_serialise'`)[0].n, 0n);
  // A new imputation (service) is active, without any withdrawal data.
  const dossier = await newDossier(), fac = await newInvoice(dossier), p = await newProvision(dossier, 300);
  const created = await impute(p, fac, 100);
  const row = await prisma.imputationProvision.findUniqueOrThrow({ where: { id: created.id } });
  assert.deepEqual([row.active, row.dateRetrait, row.retraitParId, row.motifRetrait, row.retraitId], [true, null, null, null, null]);
});

test('PG — unicité : deux imputations actives sur le même couple refusées ; plusieurs retirées acceptées ; nouvelle imputation après retrait = nouvelle ligne', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier), p = await newProvision(dossier, 1000);
  const first = await impute(p, fac, 100);
  await refused(rawInsert(prisma, p, fac, '10.00'), /23505|ImputationProvision_provisionId_factureId_active_key/);
  await assert.rejects(impute(p, fac, 10), (e: any) => e.getStatus() === 400 && /déjà une imputation active/.test(e.message));
  await withdraw(p, first.id);
  await rawInsert(prisma, p, fac, '50.00');
  await rawWithdraw(prisma, await imputationIdOf(p, fac));
  const again = await impute(p, fac, 30); // service, same invoice, after two withdrawals
  assert.notEqual(again.id, first.id);
  const rows = await prisma.imputationProvision.findMany({ where: { provisionId: p, factureId: fac }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(rows.map(row => [row.montant.toFixed(2), row.active]), [['100.00', null], ['50.00', null], ['30.00', true]]);
  assert.equal(await activeSum(p), '30.00');
  // The original row keeps its author and date; the withdrawal metadata are complete.
  const kept = rows[0];
  assert.deepEqual([kept.id, kept.createdById, kept.retraitParId, kept.motifRetrait], [first.id, u.comptable, u.comptable, MOTIF_RETRAIT]);
  assert.ok(kept.dateRetrait && kept.retraitId?.startsWith('imputation-withdrawal-'));
});

test('PG — CHECK : toutes les combinaisons incohérentes refusées (active false, métadonnées partielles, motif invalide), INSERT retiré refusé', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier), p = await newProvision(dossier, 500);
  const id = (await impute(p, fac, 100)).id;
  const fields = ['dateRetrait', 'retraitParId', 'motifRetrait', 'retraitId'] as const;
  const value = { dateRetrait: 'now()', retraitParId: `'${u.comptable}'`, motifRetrait: `'${MOTIF_RETRAIT}'`, retraitId: `'imputation-withdrawal-check'` };
  let tried = 0;
  for (let mask = 0; mask < 16; mask++) {
    const set = fields.map((field, bit) => `"${field}" = ${mask & (1 << bit) ? value[field] : 'NULL'}`).join(', ');
    for (const active of ['TRUE', 'NULL', 'FALSE']) {
      const valid = (active === 'TRUE' && mask === 0) || (active === 'NULL' && mask === 15);
      const sql = `UPDATE "ImputationProvision" SET "active" = ${active}, ${set} WHERE "id" = $1`;
      if (valid) await accepted(attempt(sql, id));
      else await refused(attempt(sql, id), /23514|check constraint|ImputationProvision_(retrait_state|active_not_false)_check/);
      tried++;
    }
  }
  assert.equal(tried, 48);
  // Reason: normalised, 10 to 500 characters.
  const withReason = (motif: string) => attempt(`UPDATE "ImputationProvision" SET "active" = NULL, "dateRetrait" = now(), "retraitParId" = $2, "motifRetrait" = $3, "retraitId" = 'imputation-withdrawal-motif' WHERE "id" = $1`, id, u.comptable, motif);
  for (const motif of ['123456789', ' 1234567890', '1234567890 ', '1234567890\n', '          ', '\t123456789012'])
    await refused(withReason(motif), /23514|ImputationProvision_retrait_state_check/);
  await refused(withReason('x'.repeat(501)), /22001|too long/);
  await accepted(withReason('1234567890'));
  await accepted(withReason('x'.repeat(500)));
  // INSERT: never inactive, never with a withdrawal history.
  const insert = async (columns: string, values: string) => attempt(`INSERT INTO "ImputationProvision" ("id", "provisionId", "factureId", "montant", "createdById"${columns}) VALUES ('${randomUUID()}', $1, $2, 1.00, $3${values})`, p, await newInvoice(dossier), u.comptable);
  await refused(insert(', "active"', ', FALSE'), /must be active/);
  await refused(insert(', "active"', ', NULL'), /must be active/);
  await refused(insert(', "active", "dateRetrait", "retraitParId", "motifRetrait", "retraitId"', `, NULL, now(), '${u.comptable}', '${MOTIF_RETRAIT}', 'imputation-withdrawal-x'`), /must be active/);
  await refused(insert(', "motifRetrait"', `, '${MOTIF_RETRAIT}'`), /must be active/);
  await refused(attempt(`INSERT INTO "ImputationProvision" ("id", "provisionId", "factureId", "montant", "createdById") VALUES ('${randomUUID()}', $1, $2, 0, $3)`, p, await newInvoice(dossier), u.comptable), /23514|montant_positive/);
  await refused(attempt(`INSERT INTO "ImputationProvision" ("id", "provisionId", "factureId", "montant", "createdById") VALUES ('${randomUUID()}', $1, $2, -5, $3)`, p, await newInvoice(dossier), u.comptable), /23514|montant_positive/);
  assert.equal(await prisma.imputationProvision.count({ where: { provisionId: p } }), 1);
});

test('PG — immutabilité : données d’origine figées ; retrait irréversible ; une imputation retirée ne change plus', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier), fac2 = await newInvoice(dossier);
  const p = await newProvision(dossier, 500), other = await newProvision(dossier, 500);
  const id = (await impute(p, fac, 100)).id;
  const original = /original data of imputation/;
  for (const [sql, ...params] of [
    ['UPDATE "ImputationProvision" SET "montant" = 99 WHERE "id" = $1', id],
    ['UPDATE "ImputationProvision" SET "factureId" = $2 WHERE "id" = $1', id, fac2],
    ['UPDATE "ImputationProvision" SET "provisionId" = $2 WHERE "id" = $1', id, other],
    ['UPDATE "ImputationProvision" SET "createdById" = $2 WHERE "id" = $1', id, u.principal],
    ['UPDATE "ImputationProvision" SET "dateImputation" = now() - interval \'1 day\' WHERE "id" = $1', id],
    ['UPDATE "ImputationProvision" SET "createdAt" = now() - interval \'1 day\' WHERE "id" = $1', id],
    ['UPDATE "ImputationProvision" SET "id" = \'imputation-renamed\' WHERE "id" = $1', id],
  ] as [string, ...string[]][]) await refused(attempt(sql, ...params), original);
  await accepted(attempt('UPDATE "ImputationProvision" SET "montant" = "montant" WHERE "id" = $1', id)); // no-op on an active row
  await rawWithdraw(prisma, id);
  const frozen = /withdrawn imputation .* is immutable/;
  await refused(attempt('UPDATE "ImputationProvision" SET "active" = TRUE, "dateRetrait" = NULL, "retraitParId" = NULL, "motifRetrait" = NULL, "retraitId" = NULL WHERE "id" = $1', id), frozen);
  await refused(attempt('UPDATE "ImputationProvision" SET "motifRetrait" = \'Un autre motif de retrait\' WHERE "id" = $1', id), frozen);
  await refused(attempt('UPDATE "ImputationProvision" SET "dateRetrait" = now() WHERE "id" = $1', id), frozen);
  await refused(attempt('UPDATE "ImputationProvision" SET "montant" = "montant" WHERE "id" = $1', id), frozen);
  // Through Prisma too (the application cannot bypass the triggers).
  await refused(prisma.imputationProvision.update({ where: { id }, data: { active: true, dateRetrait: null, retraitParId: null, motifRetrait: null, retraitId: null } }), frozen);
  const row = await prisma.imputationProvision.findUniqueOrThrow({ where: { id } });
  assert.deepEqual([row.active, row.montant.toFixed(2), row.provisionId, row.factureId, row.createdById, row.motifRetrait], [null, '100.00', p, fac, u.comptable, MOTIF_RETRAIT]);
});

test('PG — suppression : DELETE direct (active ou retirée), deleteMany, suppression de facture, provision ou dossier, TRUNCATE (même en cascade) — tout refusé', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier), fac2 = await newInvoice(dossier), p = await newProvision(dossier, 500);
  const active = (await impute(p, fac, 100)).id;
  const gone = (await impute(p, fac2, 50)).id;
  await rawWithdraw(prisma, gone);
  const before = await prisma.imputationProvision.count();
  await refused(attempt('DELETE FROM "ImputationProvision" WHERE "id" = $1', active), /cannot be deleted/);
  await refused(attempt('DELETE FROM "ImputationProvision" WHERE "id" = $1', gone), /cannot be deleted/);
  await refused(prisma.imputationProvision.delete({ where: { id: active } }), /cannot be deleted/);
  await refused(prisma.imputationProvision.deleteMany({ where: { provisionId: p } }), /cannot be deleted/);
  await refused(attempt('DELETE FROM "Facture" WHERE "id" = $1', fac), /23001|23503|restrict|foreign key/i);
  await refused(attempt('DELETE FROM "Provision" WHERE "id" = $1', p), /23001|23503|restrict|foreign key/i);
  await refused(attempt('DELETE FROM "Dossier" WHERE "id" = $1', dossier), /23001|23503|restrict|foreign key|cannot be deleted/i);
  await refused(attempt('TRUNCATE "ImputationProvision"'), /TRUNCATE is forbidden/);
  await refused(attempt('TRUNCATE "Provision" CASCADE'), /TRUNCATE is forbidden/);
  assert.equal(await prisma.imputationProvision.count(), before);
  assert.deepEqual((await prisma.imputationProvision.findMany({ where: { provisionId: p }, orderBy: { montant: 'desc' } })).map(row => [row.id, row.active]), [[active, true], [gone, null]]);
});

test('PG — surimputation garantie en base : insert direct, égalité acceptée, retirées non comptées, montant de provision non réductible sous les imputations actives', async () => {
  const dossier = await newDossier(), [f1, f2, f3] = [await newInvoice(dossier), await newInvoice(dossier), await newInvoice(dossier)];
  const p = await newProvision(dossier, 300);
  await rawInsert(prisma, p, f1, '200.00');
  await refused(rawInsert(prisma, p, f2, '100.01'), /would exceed its amount/);
  await rawInsert(prisma, p, f2, '100.00'); // exactly the provision amount
  assert.equal(await activeSum(p), '300.00');
  await refused(attempt('UPDATE "Provision" SET "montant" = 299.99 WHERE "id" = $1', p), /cannot be lower than its active imputations/);
  await accepted(attempt('UPDATE "Provision" SET "montant" = 300 WHERE "id" = $1', p));
  await accepted(attempt('UPDATE "Provision" SET "montant" = 400 WHERE "id" = $1', p));
  // A withdrawn imputation frees its amount; a new allocation uses it.
  await rawWithdraw(prisma, await imputationIdOf(p, f1));
  await rawInsert(prisma, p, f3, '200.00');
  assert.equal(await activeSum(p), '300.00');
  await accepted(attempt('UPDATE "Provision" SET "montant" = 300 WHERE "id" = $1', p));
  // The application check stays first (clear 400), the database is the last line of defence.
  await assert.rejects(impute(p, f1, 1), (e: any) => e.getStatus() === 400);
  assert.equal(await brokenInvariants(), 0n);
});

test('PG — concurrence sous entrelacement contrôlé (SQL direct), REPEATABLE READ et READ COMMITTED : état final vérifié en base', async () => {
  for (const isolation of ['RepeatableRead', 'ReadCommitted'] as const) {
    const expectRefusal = (r: PromiseSettledResult<unknown>, rc: string[], label: string) => {
      assert.equal(r.status, 'rejected', `${isolation} ${label}: must fail`);
      const state = sqlState(r);
      assert.ok((isolation === 'RepeatableRead' ? ['40001'] : rc).includes(state), `${isolation} ${label}: ${state}`);
    };
    const dossier = await newDossier(), [f1, f2] = [await newInvoice(dossier), await newInvoice(dossier)];
    // 1. Two imputations on different invoices exceeding the provision together: only one survives.
    const a = await newProvision(dossier, 300);
    const [a1, a2] = await interleave(tx => rawInsert(tx, a, f1, '200.00'), tx => rawInsert(tx, a, f2, '200.00'), isolation);
    assert.equal(a1.status, 'fulfilled', String((a1 as any).reason));
    expectRefusal(a2, ['23514'], 'over-imputation');
    assert.equal(await activeSum(a), '200.00');
    // 2. Two imputations on the same pair: one active row only.
    const b = await newProvision(dossier, 300);
    const [b1, b2] = await interleave(tx => rawInsert(tx, b, f1, '10.00'), tx => rawInsert(tx, b, f1, '10.00'), isolation);
    assert.equal(b1.status, 'fulfilled', String((b1 as any).reason));
    expectRefusal(b2, ['23505'], 'same pair');
    assert.equal(await prisma.imputationProvision.count({ where: { provisionId: b, active: true } }), 1);
    // 3. Withdrawal committed first, then a new imputation that needs the freed amount.
    const c = await newProvision(dossier, 300);
    await rawInsert(prisma, c, f1, '300.00');
    const cId = await imputationIdOf(c, f1);
    const [c1, c2] = await interleave(tx => rawWithdraw(tx, cId), tx => rawInsert(tx, c, f2, '300.00'), isolation);
    assert.equal(c1.status, 'fulfilled', String((c1 as any).reason));
    if (isolation === 'RepeatableRead') expectRefusal(c2, [], 'stale snapshot after withdrawal');
    else assert.equal(c2.status, 'fulfilled', `ReadCommitted: the insert sees the committed withdrawal (${sqlState(c2)})`);
    assert.ok(new Prisma.Decimal(await activeSum(c)).lessThanOrEqualTo(300));
    assert.equal((await prisma.imputationProvision.findUniqueOrThrow({ where: { id: cId } })).active, null);
    // 4. New imputation committed first, then a withdrawal of another imputation of the same provision.
    const d = await newProvision(dossier, 300);
    await rawInsert(prisma, d, f1, '100.00');
    const dId = await imputationIdOf(d, f1);
    const [d1, d2] = await interleave(tx => rawInsert(tx, d, f2, '200.00'), tx => rawWithdraw(tx, dId), isolation);
    assert.equal(d1.status, 'fulfilled', String((d1 as any).reason));
    if (isolation === 'RepeatableRead') expectRefusal(d2, [], 'withdrawal on stale snapshot');
    else assert.equal(d2.status, 'fulfilled', sqlState(d2));
    assert.ok(new Prisma.Decimal(await activeSum(d)).lessThanOrEqualTo(300));
    // 5. Withdrawal of the last active imputation committed first, then the cancellation of the provision.
    const e = await newProvision(dossier, 300);
    await rawInsert(prisma, e, f1, '100.00');
    const eId = await imputationIdOf(e, f1), eMove = await movementOf(e);
    const [e1, e2] = await interleave(tx => rawWithdraw(tx, eId), tx => rawCancellation(tx, e, eMove), isolation);
    assert.equal(e1.status, 'fulfilled', String((e1 as any).reason));
    if (isolation === 'RepeatableRead') expectRefusal(e2, [], 'cancellation on stale snapshot');
    else assert.equal(e2.status, 'fulfilled', `ReadCommitted: no active imputation left (${sqlState(e2)})`);
    // 6. Cancellation committed first (only withdrawn imputations), then a new imputation: refused.
    const g = await newProvision(dossier, 300);
    await rawInsert(prisma, g, f1, '100.00');
    await rawWithdraw(prisma, await imputationIdOf(g, f1));
    const gMove = await movementOf(g);
    const [g1, g2] = await interleave(tx => rawCancellation(tx, g, gMove), tx => rawInsert(tx, g, f2, '10.00'), isolation);
    assert.equal(g1.status, 'fulfilled', `cancellation with withdrawn imputations only (${sqlState(g1)})`);
    expectRefusal(g2, ['23514'], 'imputation of a cancelled provision');
    // 7. Imputation committed first, then a reduction of the provision amount below the active sum.
    const h = await newProvision(dossier, 300);
    const [h1, h2] = await interleave(tx => rawInsert(tx, h, f1, '200.00'),
      tx => tx.$executeRaw`UPDATE "Provision" SET "montant" = 150 WHERE "id" = ${h}`, isolation);
    assert.equal(h1.status, 'fulfilled', String((h1 as any).reason));
    expectRefusal(h2, ['23514'], 'provision amount below active imputations');
    assert.equal((await prisma.provision.findUniqueOrThrow({ where: { id: h } })).montant.toFixed(2), '300.00');
  }
  assert.equal(await brokenInvariants(), 0n);
});

test(`PG — concurrence applicative (${PARALLEL} requêtes) : imputations simultanées ≤ provision ; retrait ∥ nouvelle imputation ; retrait ∥ annulation ; annulation ∥ imputation`, async () => {
  const dossier = await newDossier();
  const invoices: string[] = [];
  for (let i = 0; i < PARALLEL; i++) invoices.push(await newInvoice(dossier)); // numbering is serialised: fixtures sequential
  const p = await newProvision(dossier, 500);
  const results = await Promise.allSettled(invoices.map(fac => impute(p, fac, 200)));
  const ok = results.filter(r => r.status === 'fulfilled').length;
  const statuses = results.map(r => r.status === 'rejected' ? ((r.reason as any)?.getStatus?.() ?? pgText(r.reason)) : 'ok');
  // At most two imputations of 200 fit in 500; a loser gets 400 (amount) or 409 (retries exhausted), never a 500.
  assert.ok(ok >= 1 && ok <= 2, statuses.join(','));
  assert.ok(statuses.every(status => status === 'ok' || status === 400 || status === 409), statuses.join(','));
  assert.equal(await activeSum(p), new Prisma.Decimal(200).times(ok).toFixed(2));
  for (let round = 0; round < 4; round++) {
    const [f1, f2] = [await newInvoice(dossier), await newInvoice(dossier)];
    // Withdrawal ∥ new imputation on another invoice that needs the freed amount.
    const q = await newProvision(dossier, 300);
    const imp = await impute(q, f1, 300);
    const [w, n] = await Promise.allSettled([withdraw(q, imp.id), impute(q, f2, 300)]);
    assert.equal(w.status, 'fulfilled', String((w as any).reason));
    if (n.status === 'rejected') assert.ok([400, 409].includes((n.reason as any).getStatus?.()), pgText(n.reason));
    assert.ok(new Prisma.Decimal(await activeSum(q)).lessThanOrEqualTo(300));
    // Withdrawal ∥ cancellation: never a cancellation with an active imputation; the withdrawal always applies.
    const r = await newProvision(dossier, 300);
    const rImp = await impute(r, f1, 100);
    const [rw, rc] = await Promise.allSettled([withdraw(r, rImp.id), cancel(r)]);
    assert.equal(rw.status, 'fulfilled', String((rw as any).reason));
    if (rc.status === 'rejected') assert.equal(codeOf(rc), 'IMPUTATIONS_ACTIVES');
    // Cancellation ∥ imputation: never both.
    const s = await newProvision(dossier, 300);
    const [sc, si] = await Promise.allSettled([cancel(s), impute(s, f2, 50)]);
    assert.ok(!(sc.status === 'fulfilled' && si.status === 'fulfilled'), 'cancellation and imputation cannot both succeed');
  }
  assert.equal(await brokenInvariants(), 0n);
});

test('PG — lectures financières : imputation retirée exclue partout (provision, facture, dossier, client, tableau de bord) ; trésorerie et reçus inchangés ; historique séparé', async () => {
  // Dedicated client: its ledger totals only depend on this test.
  const ownClient = (await prisma.client.create({ data: { nom: 'Client lectures F04.5d.1' } })).id;
  const dossier = await newDossier(ownClient), facA = await newInvoice(dossier), facB = await newInvoice(dossier);
  const p = await newProvision(dossier, 1000);
  const impA = await impute(p, facA, 500);
  const impB = await impute(p, facB, 200);
  await factures.addPaiement(facA, { montant: 300, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-21' } as any, u.comptable, randomUUID());
  const day = new Date().toISOString().slice(0, 10);
  const snapshot = async () => ({
    movements: await prisma.mouvementFinance.count(), balance: await balance(bank),
    receipts: json(await prisma.recuEncaissement.findMany({ where: { dossierId: dossier }, orderBy: { numero: 'asc' } })),
    dossier: (await dossiers.getLivrePaiements(dossier, 'COMPTABLE' as any, await acctId()) as any),
    client: (await clients.getLivrePaiements(ownClient, {}, u.principal) as any),
    dashboard: (await dashboard.getSummary(await acctId(), '2026-01-01', day) as any),
  });
  const s0 = await snapshot();
  assert.equal((await factures.findOne(facA, await acctId()) as any).statut, 'PARTIELLEMENT_PAYEE');

  const out = await withdraw(p, impA.id);
  // F04.5d.2 contract (was factureMiseAJour.statut / montantImpute / montantDisponible).
  assert.deepEqual([out.facture.statutApres, out.provision.montantImputeApresExact, out.provision.disponibleApresExact], ['PARTIELLEMENT_PAYEE', '200.00', '800.00']);
  const s1 = await snapshot();
  // Treasury and receipts: nothing created, cancelled or modified.
  assert.deepEqual([s1.movements, s1.balance], [s0.movements, s0.balance]);
  assert.deepEqual(s1.receipts, s0.receipts);
  // Provision: active amount down, available up; only the active imputation is listed for calculations.
  const listed: any = (await provisions.findAll(dossier, await acctId())).find((row: any) => row.id === p);
  assert.deepEqual([listed.montantImpute, listed.montantDisponible, listed.lectureFinanciere.mode, listed.imputations.map((row: any) => row.id)], [200, 800, 'IMPUTATIONS', [impB.id]]);
  // Invoice A: settled 300 (payment only), remaining 880; invoice B unchanged.
  const a: any = await factures.findOne(facA, await acctId());
  assert.deepEqual([a.montants.totalImputationsProvision, a.montants.totalPaiements, a.montants.totalRegle, a.montants.solde, a.statut, a.imputationsProvision.length],
    ['0.00', '300.00', '300.00', '880.00', 'PARTIELLEMENT_PAYEE', 0]);
  assert.deepEqual(json(a.imputationsProvisionRetirees).map((row: any) => Object.keys(row).sort()),
    [['auteurInitial', 'dateImputation', 'facture', 'id', 'montant', 'montantExact', 'provision', 'retrait'].sort()]);
  const history = a.imputationsProvisionRetirees[0];
  assert.deepEqual([history.id, history.montantExact, history.facture.id, history.provision.id, history.auteurInitial.id, history.retrait.auteur.id, history.retrait.motif],
    [impA.id, '500.00', facA, p, u.comptable, u.comptable, MOTIF_RETRAIT]);
  assert.ok(!('retraitId' in history) && !('email' in history.auteurInitial) && !('email' in history.retrait.auteur));
  const b: any = await factures.findOne(facB, await acctId());
  assert.deepEqual([b.montants.totalRegle, b.imputationsProvisionRetirees.length], ['200.00', 0]);
  // Dossier ledger: active totals, real ids, separate history; cash received unchanged.
  const m0 = s0.dossier.consolidation.montants, m1 = s1.dossier.consolidation.montants;
  assert.deepEqual([m0.totalProvisionsImputees, m1.totalProvisionsImputees, m0.totalProvisionsDisponibles, m1.totalProvisionsDisponibles], ['700.00', '200.00', '300.00', '800.00']);
  assert.deepEqual([m1.totalEncaisse, m1.totalProvisionsEncaissees, m1.totalPaiements], [m0.totalEncaisse, m0.totalProvisionsEncaissees, m0.totalPaiements]);
  assert.equal(new Prisma.Decimal(m1.resteAPayer).minus(m0.resteAPayer).toFixed(2), '500.00');
  const ledgerProvision = s1.dossier.consolidation.provisions.find((row: any) => row.id === p);
  assert.deepEqual(json(ledgerProvision.imputations).map((row: any) => [row.id, row.factureId, row.montant, row.auteur.id]), [[impB.id, facB, '200.00', u.comptable]]);
  assert.deepEqual(s1.dossier.imputationsRetirees.map((row: any) => [row.id, row.retrait.motif]), [[impA.id, MOTIF_RETRAIT]]);
  assert.deepEqual(s0.dossier.imputationsRetirees, []);
  // Client ledger and dashboard: receivables up by the withdrawn amount, cash unchanged.
  assert.equal(new Prisma.Decimal(s1.client.solde).minus(s0.client.solde).toFixed(2), '500.00');
  assert.equal(s1.client.totalEncaisse, s0.client.totalEncaisse);
  if (s0.dashboard.impayes !== null) assert.equal(new Prisma.Decimal(s1.dashboard.impayes).minus(s0.dashboard.impayes).toFixed(2), '500.00');

  // No double counting after a new imputation on the same invoice (new row, the old one stays history).
  const again = await impute(p, facA, 300);
  const a2: any = await factures.findOne(facA, await acctId());
  assert.deepEqual([a2.montants.totalImputationsProvision, a2.montants.totalRegle, a2.imputationsProvisionRetirees.length], ['300.00', '600.00', 1]);
  const listed2: any = (await provisions.findAll(dossier, await acctId())).find((row: any) => row.id === p);
  assert.deepEqual([listed2.montantImpute, listed2.montantDisponible, listed2.imputations.map((row: any) => row.id).sort()], [500, 500, [impB.id, again.id].sort()]);

  // A provision whose imputations are all withdrawn: back to NON_AFFECTEE, cancellable.
  const q = await newProvision(dossier, 400);
  const qImp = await impute(q, facB, 100);
  await withdraw(q, qImp.id);
  const qListed: any = (await provisions.findAll(dossier, await acctId())).find((row: any) => row.id === q);
  assert.deepEqual([qListed.montantImpute, qListed.montantDisponible, qListed.lectureFinanciere.mode, qListed.imputations.length], [0, 400, 'NON_AFFECTEE', 0]);
  const ap: any = await cancellations.preview('PROVISION', q, u.comptable);
  assert.deepEqual([ap.peutAnnuler, ap.provision.imputations], [true, []]);
  await cancel(q);
  assert.equal(await prisma.imputationProvision.count({ where: { provisionId: q, active: null } }), 1, 'history kept after the cancellation');
  assert.equal(await brokenInvariants(), 0n);
});

test('PG — retrait (cœur interne, non routé) : 409 IMPUTATION_RETIREE, motif obligatoire, permission, aucune écriture en cas de refus', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier), p = await newProvision(dossier, 500);
  const imp = await impute(p, fac, 100);
  await assert.rejects(withdraw(p, imp.id, u.comptable, 'court'), (e: any) => e.getStatus() === 400 && /motif du retrait/.test(e.message));
  await assert.rejects(withdraw(p, imp.id, u.comptable, '   neuf c.   '), (e: any) => e.getStatus() === 400);
  await assert.rejects(withdraw(p, imp.id, u.avocat), (e: any) => e.getStatus() === 403);
  assert.equal((await prisma.imputationProvision.findUniqueOrThrow({ where: { id: imp.id } })).active, true);
  await withdraw(p, imp.id, u.principal, `  ${MOTIF_RETRAIT}  `);
  const row = await prisma.imputationProvision.findUniqueOrThrow({ where: { id: imp.id } });
  assert.deepEqual([row.active, row.retraitParId, row.motifRetrait], [null, u.principal, MOTIF_RETRAIT], 'reason stored normalised');
  await assert.rejects(withdraw(p, imp.id), (e: any) => e.getStatus() === 409 && e.getResponse().code === 'IMPUTATION_RETIREE');
  const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'IMPUTATION_PROVISION_RETIREE', entityId: imp.id } });
  assert.deepEqual([(log.metadata as any).retraitLogique, (log.metadata as any).motif, (log.metadata as any).effetTresorerie], [true, MOTIF_RETRAIT, false]);
  assert.equal(await prisma.activityLog.count({ where: { action: 'IMPUTATION_PROVISION_RETIREE', entityId: imp.id } }), 1);
});
