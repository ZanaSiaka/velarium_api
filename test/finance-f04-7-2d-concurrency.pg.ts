// FINANCE F04.7.2d — snapshot consistency and write concurrency on a REAL PostgreSQL (disposable local cluster).
// NEVER Neon. Deterministic interleavings: the instrumented pool HOLDS a precise statement (barrier) while another
// operation runs; a writer blocked on a row lock is detected through pg_stat_activity (no sleeps as ordering).
// Snapshot rule checked: a consistent answer equals the answer computed on the state BEFORE or AFTER the
// concurrent write — never a mixture of both.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-7-2d-concurrency.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(
  `^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`,
);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(
    `Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`,
  );
}

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient, Role } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';
import {
  treasuryTransaction,
  FINANCE_TRANSACTION_TIMEOUT_CODE,
} from '../src/common/finance/treasury';
import { authzFor } from './helpers/authz';
import {
  createInstrumentedPool,
  measure,
  Statement,
} from './helpers/instrumented-pool';
import { roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');

type Row = Record<string, unknown>;
type HttpError = {
  getStatus?: () => number;
  getResponse?: () => unknown;
  message?: string;
};
const instrumented = createInstrumentedPool(process.env.DATABASE_URL, 16);
const prisma = new PrismaClient({ adapter: new PrismaPg(instrumented.pool) });
const db = prisma as unknown as PrismaService;
const activityLog = new ActivityLogService(db);
const cancellationPermissions = new FinanceCancellationPermissionService(db, authzFor(db));
const cancellations = new FinanceCancellationService(db, activityLog, cancellationPermissions);
const finance = new FinanceService(db, activityLog, authzFor(db));
const factures = new FacturesService(db, activityLog, authzFor(db));
const provisions = new ProvisionsService(db, cancellationPermissions, authzFor(db));
const dossiers = new DossiersService(db, activityLog, authzFor(db));
const dashboard = new DashboardService(db, authzFor(db));
/** Independent connection (not instrumented): lock-wait observation only. */
const observer = new Client({ connectionString: process.env.DATABASE_URL });

const COMPTABLE = 'COMPTABLE' as Role;
const YEAR = ['2026-01-01', '2026-12-31'] as const;
const u = { comptable: '', principal: '' };
const acc = { bank: '', bank2: '', cash: '' };
let clientId = '';
let day = 0;
const nextDay = () =>
  new Date(Date.UTC(2026, 1, 1 + day++)).toISOString().slice(0, 10);
const json = (value: unknown): Row => JSON.parse(JSON.stringify(value)) as Row;
const status = (error: unknown) => (error as HttpError).getStatus?.() ?? null;
const code = (error: unknown) =>
  ((error as HttpError).getResponse?.() as { code?: string } | undefined)
    ?.code ?? null;
const id = (value: unknown) => (value as { id: string }).id;

const newDossier = async () =>
  (
    await prisma.dossier.create({
      data: {
        reference: `F0472D-${randomUUID().slice(0, 8)}`,
        clientId,
        avocatResponsableId: u.principal,
        natureAffaire: 'Conseil',
        typeDossier: 'CIVIL',
      },
    })
  ).id;
const invoice = async (dossierId: string, ht = 1000) =>
  id(
    await factures.create(
      {
        dossierId,
        dateEcheance: '2999-12-31',
        lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: ht }],
      },
      u.comptable,
      randomUUID(),
    ),
  );
const pay = async (factureId: string, montant: number, date = nextDay()) => {
  const key = randomUUID();
  await factures.addPaiement(
    factureId,
    {
      montant,
      caisseId: acc.bank,
      moyenPaiement: 'VIREMENT',
      datePaiement: date,
    } as never,
    u.comptable,
    key,
  );
  return `invoice-payment-${key}`;
};
const provision = async (dossierId: string, montant: number) =>
  id(
    await provisions.create(
      {
        dossierId,
        montant,
        caisseId: acc.bank,
        moyenPaiement: 'VIREMENT',
        datePaiement: nextDay(),
      } as never,
      u.comptable,
      randomUUID(),
    ),
  );
const impute = async (
  provisionId: string,
  factureId: string,
  montant: number,
) =>
  id(
    await provisions.createImputation(
      provisionId,
      { factureId, montant },
      u.comptable,
      randomUUID(),
    ),
  );
const withdraw = (provisionId: string, imputationId: string) =>
  provisions.withdrawImputation(
    provisionId,
    imputationId,
    u.comptable,
    { motif: 'Retrait pendant une lecture concurrente' },
    randomUUID(),
  );
const cancel = (
  cible: 'PAIEMENT' | 'PROVISION' | 'MOUVEMENT',
  cibleId: string,
) =>
  cancellations.cancel(
    {
      cible,
      cibleId,
      motif: 'Annulation pendant une opération concurrente',
    },
    u.comptable,
    randomUUID(),
  );
/** Accounts that only accept cash (their operations use ESPECES). */
const cashAccounts = new Set<string>();
const movement = (
  type: 'ENTREE' | 'SORTIE',
  montant: number,
  caisseId: string,
  key = randomUUID(),
  date = nextDay(),
) =>
  finance.createManualMouvement(
    {
      type,
      montant,
      categorie: type === 'ENTREE' ? 'DEPOT' : 'FOURNITURES',
      source: type === 'ENTREE' ? 'AUTRE' : 'ACHAT',
      sourceLibelle: 'Concurrence',
      caisseId,
      moyenPaiement: cashAccounts.has(caisseId) ? 'ESPECES' : 'VIREMENT',
      date,
    } as never,
    u.comptable,
    COMPTABLE,
    key,
  );
const transfer = (from: string, to: string, montant: number) =>
  finance.createManualMouvement(
    {
      type: 'TRANSFERT',
      montant,
      categorie: 'AUTRE',
      caisseId: from,
      caisseDestinationId: to,
      date: nextDay(),
    } as never,
    u.comptable,
    COMPTABLE,
    randomUUID(),
  );
const balances = async () => {
  const rows = json({ v: await finance.findCaisses(COMPTABLE, await acctId()) }).v as Row[];
  return Object.fromEntries(
    rows.map((row) => [row.id as string, row.soldeExact as string]),
  );
};

/** Barriers of the current test: ALL released after it, whatever its outcome (no transaction left held). */
const openHolds: ReturnType<typeof instrumented.hold>[] = [];
const holdUntil = (predicate: (s: Statement) => boolean) => {
  const hold = instrumented.hold(predicate);
  openHolds.push(hold);
  return hold;
};
afterEach(() => {
  for (const hold of openHolds.splice(0)) hold.release();
});
/** Every wait of a scenario is bounded: a barrier that is never reached fails the test instead of hanging. */
const bounded = <T>(promise: Promise<T>, label: string, ms = 10_000) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${label} : non atteint en ${ms} ms`)),
        ms,
      ),
    ),
  ]);
/** Per-test limit (a hung interleaving fails this test only). */
const ctest = (name: string, fn: () => Promise<void>): void => {
  void test(name, { timeout: 120_000 }, fn);
};

/** Waits until `n` sessions of this database are waiting for a lock (deterministic "writer is blocked"). */
async function lockWaiters(n: number, timeoutMs = 10_000) {
  const start = Date.now();
  for (;;) {
    const { rows } = await observer.query<{ n: string }>(
      `SELECT count(*)::text AS "n" FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (Number(rows[0].n) >= n) return;
    if (Date.now() - start > timeoutMs)
      throw new Error(`aucune attente de verrou observée (${rows[0].n}/${n})`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Snapshot case: `read` is held on the statement matching `holdOn` (after its first statements), `write`
 * commits meanwhile, then the read finishes. Its answer must equal the answer BEFORE or AFTER — never a mix.
 */
async function snapshotCase(
  read: () => Promise<unknown>,
  write: () => Promise<unknown>,
  holdOn: (s: Statement) => boolean,
  expectChange = true,
) {
  const beforeWrite = json(await read());
  const hold = holdUntil(holdOn);
  const reading = read();
  await bounded(hold.reached, 'barrière atteinte');
  await write();
  hold.release();
  const during = json(await reading);
  const afterWrite = json(await read());
  if (expectChange)
    assert.ok(
      !isDeepStrictEqual(beforeWrite, afterWrite),
      'l’écriture concurrente modifie bien la réponse (scénario significatif)',
    );
  const consistent =
    isDeepStrictEqual(during, beforeWrite) ||
    isDeepStrictEqual(during, afterWrite);
  assert.ok(consistent, 'réponse issue d’un mélange de deux états de la base');
  return { during, beforeWrite, afterWrite };
}
const invoicesRead = (s: Statement) => s.text.startsWith('WITH "issued" AS');
const withdrawnRead = (s: Statement) =>
  /"ImputationProvision"\."active" IS NULL/.test(s.text);

before(async () => {
  await observer.connect();
  const user = (role: string, name: string) =>
    prisma.user.create({
      data: {
        name,
        email: `${name}-${randomUUID()}@f0472d.test`,
        passwordHash: 'x',
        role: role as Role,
      },
    });
  u.comptable = (await user('COMPTABLE', 'comptable')).id;
  u.principal = (await user('AVOCAT', 'principal')).id;
  await prisma.invitationAuthority.upsert({
    where: { id: 'cabinet' },
    update: {},
    create: {
      id: 'cabinet',
      principalUserId: u.principal,
      version: 1,
      designationReference: 'F0472D',
    },
  });
  clientId = (await prisma.client.create({ data: { nom: 'Client F04.7.2d' } }))
    .id;
  const account = async (
    nom: string,
    soldeInitial: string,
    type = 'BANCAIRE',
    moyens = ['VIREMENT', 'CHEQUE'],
  ) =>
    (
      await prisma.caisse.create({
        data: {
          nom,
          type: type as never,
          devise: 'XOF',
          soldeInitial,
          moyensOperation: moyens as never,
        },
      })
    ).id;
  acc.bank = await account('Banque A', '500000.00');
  acc.bank2 = await account('Banque B', '200000.00');
  acc.cash = await account('Caisse', '1000.00', 'ESPECES', ['ESPECES']);
  cashAccounts.add(acc.cash);
});
after(async () => {
  await observer.end();
  await prisma.$disconnect();
});

// ------------------------------------------------------------------------------------ snapshots (reads)
ctest(
  'Snapshot — dashboard général pendant un règlement : flux, impayés et derniers paiements d’un même état',
  async () => {
    const dossier = await newDossier();
    const target = await invoice(dossier, 5000);
    await snapshotCase(
      async () => dashboard.getSummary(await acctId(), ...YEAR),
      () => pay(target, 1234.56, '2026-06-15'),
      invoicesRead,
    );
  },
);

ctest(
  'Snapshot — dashboard général pendant une annulation de règlement',
  async () => {
    const dossier = await newDossier();
    const target = await invoice(dossier, 5000);
    const payment = await pay(target, 777.77, '2026-06-16');
    await snapshotCase(
      async () => dashboard.getSummary(await acctId(), ...YEAR),
      () => cancel('PAIEMENT', payment),
      invoicesRead,
    );
  },
);

ctest(
  'Snapshot — dashboard général pendant un transfert (totaux inchangés, aucun mélange)',
  async () => {
    const { during, beforeWrite } = await snapshotCase(
      async () => dashboard.getSummary(await acctId(), ...YEAR),
      () => transfer(acc.bank, acc.bank2, 1000.5),
      invoicesRead,
      false,
    );
    assert.deepEqual(during, beforeWrite);
  },
);

ctest(
  'Snapshot — détail facture pendant un retrait d’imputation : imputation jamais à la fois active et retirée',
  async () => {
    const dossier = await newDossier();
    const target = await invoice(dossier, 3000);
    const prov = await provision(dossier, 1000);
    const imputation = await impute(prov, target, 400);
    const { during } = await snapshotCase(
      async () => factures.findOne(target, await acctId()),
      () => withdraw(prov, imputation),
      withdrawnRead,
    );
    const active = (during.imputationsProvision as Row[]).map((row) => row.id);
    const withdrawn = (during.imputationsProvisionRetirees as Row[]).map(
      (row) => row.id,
    );
    assert.ok(
      !active.some((value) => withdrawn.includes(value)),
      'imputation à la fois active et retirée',
    );
    assert.equal(
      active.length + withdrawn.length,
      1,
      'imputation ni active ni retirée',
    );
  },
);

ctest('Snapshot — livre dossier pendant un retrait d’imputation', async () => {
  const dossier = await newDossier();
  const target = await invoice(dossier, 3000);
  const prov = await provision(dossier, 1000);
  const imputation = await impute(prov, target, 300);
  const { during } = await snapshotCase(
    async () => dossiers.getLivrePaiements(dossier, COMPTABLE, await acctId()),
    () => withdraw(prov, imputation),
    withdrawnRead,
  );
  const provisionRow = ((during.consolidation as Row).provisions as Row[])[0];
  const active = (provisionRow.imputations as Row[]).map((row) => row.id);
  const withdrawn = (during.imputationsRetirees as Row[]).map((row) => row.id);
  assert.equal(
    active.length + withdrawn.length,
    1,
    'imputation comptée deux fois ou perdue',
  );
});

ctest(
  'Snapshot — livre dossier pendant une annulation de provision',
  async () => {
    const dossier = await newDossier();
    await invoice(dossier, 3000);
    const prov = await provision(dossier, 800);
    const { during, afterWrite } = await snapshotCase(
      async () => dossiers.getLivrePaiements(dossier, COMPTABLE, await acctId()),
      () => cancel('PROVISION', prov),
      withdrawnRead,
    );
    assert.equal(
      ((afterWrite.consolidation as Row).provisions as Row[])[0].annule,
      true,
    );
    assert.ok(
      typeof ((during.consolidation as Row).provisions as Row[])[0].annule ===
        'boolean',
    );
  },
);

// ---------------------------------------------------------------------------------- write concurrency
ctest(
  'Écritures — deux sorties simultanées sur un même compte : une seule passe, solde jamais négatif, journal exact',
  async () => {
    const cash = (
      await prisma.caisse.create({
        data: {
          nom: `Caisse ${randomUUID().slice(0, 6)}`,
          type: 'ESPECES',
          devise: 'XOF',
          soldeInitial: '1000.00',
          moyensOperation: ['ESPECES'],
        },
      })
    ).id;
    cashAccounts.add(cash);
    const logs = await prisma.activityLog.count({
      where: { action: 'MOUVEMENT_FINANCIER_CREE' },
    });
    const hold = holdUntil((s) =>
      s.text.startsWith('INSERT INTO "public"."MouvementFinance"'),
    );
    const first = movement('SORTIE', 600, cash).then(
      (v) => ({ ok: true as const, v }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    await bounded(hold.reached, 'barrière atteinte');
    const second = movement('SORTIE', 600, cash).then(
      (v) => ({ ok: true as const, v }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    await lockWaiters(1);
    hold.release();
    const results = await Promise.all([first, second]);
    const passed = results.filter((r) => r.ok);
    const refused = results.filter(
      (r): r is { ok: false; e: unknown } => !r.ok,
    );
    assert.equal(passed.length, 1, 'exactement une sortie acceptée');
    assert.deepEqual(
      refused.map((r) => [status(r.e), (r.e as HttpError).message]),
      [
        [
          400,
          'Le solde du compte source est insuffisant pour cette opération.',
        ],
      ],
    );
    assert.equal((await balances())[cash], '400.00');
    assert.equal(
      await prisma.activityLog.count({
        where: { action: 'MOUVEMENT_FINANCIER_CREE' },
      }),
      logs + 1,
      'aucun journal pour l’opération refusée',
    );
  },
);

ctest(
  'Écritures — transferts simultanés en sens opposés : aucun deadlock (ordre de verrouillage stable), soldes exacts',
  async () => {
    const start = await balances();
    const hold = holdUntil((s) =>
      s.text.startsWith('INSERT INTO "public"."MouvementFinance"'),
    );
    const ab = transfer(acc.bank, acc.bank2, 1111.11);
    await bounded(hold.reached, 'barrière atteinte');
    const ba = transfer(acc.bank2, acc.bank, 222.22);
    await lockWaiters(1);
    hold.release();
    await Promise.all([ab, ba]);
    const end = await balances();
    assert.equal(
      end[acc.bank],
      new Prisma.Decimal(start[acc.bank])
        .minus('1111.11')
        .plus('222.22')
        .toFixed(2),
    );
    assert.equal(
      end[acc.bank2],
      new Prisma.Decimal(start[acc.bank2])
        .plus('1111.11')
        .minus('222.22')
        .toFixed(2),
    );
  },
);

ctest(
  'Écritures — annulation d’un règlement pendant un nouveau règlement de la même facture : statut et solde cohérents',
  async () => {
    const dossier = await newDossier();
    const target = await invoice(dossier, 4000);
    const first = await pay(target, 1000);
    const hold = holdUntil((s) =>
      s.text.startsWith('INSERT INTO "public"."AnnulationFinanciere"'),
    );
    const cancelling = cancel('PAIEMENT', first);
    await bounded(hold.reached, 'barrière atteinte');
    const paying = pay(target, 500);
    await lockWaiters(1);
    hold.release();
    await Promise.all([cancelling, paying]);
    const detail = json(await factures.findOne(target, await acctId()));
    const active = (detail.paiements as Row[]).filter((p) => !p.annule);
    assert.equal(active.length, 1);
    assert.equal(detail.totalPaiements, 500);
    assert.equal(
      detail.solde,
      Number(new Prisma.Decimal(detail.montantTTCExact as string).minus(500)),
    );
    assert.equal(
      detail.statut,
      ((detail.montants as Row).statutCalcule as string | null) ??
        detail.statut,
      'statut stocké = statut calculé',
    );
  },
);

ctest(
  'Écritures — annulation de provision pendant une tentative d’imputation : jamais d’imputation active sur une provision annulée',
  async () => {
    const dossier = await newDossier();
    const target = await invoice(dossier, 2000);
    const prov = await provision(dossier, 900);
    const hold = holdUntil((s) =>
      s.text.startsWith('INSERT INTO "public"."AnnulationFinanciere"'),
    );
    const cancelling = cancel('PROVISION', prov);
    await bounded(hold.reached, 'barrière atteinte');
    const imputing = impute(prov, target, 300).then(
      () => 'imputée',
      (e: unknown) => e,
    );
    await lockWaiters(1);
    hold.release();
    await cancelling;
    const outcome = await imputing;
    assert.notEqual(
      outcome,
      'imputée',
      'imputation acceptée sur une provision annulée',
    );
    assert.ok(
      [409, 422].includes(status(outcome) ?? 0),
      `refus métier attendu, obtenu ${status(outcome)} ${code(outcome)}`,
    );
    assert.equal(
      await prisma.imputationProvision.count({
        where: { provisionId: prov, active: true },
      }),
      0,
    );
  },
);

ctest(
  'Écritures — retrait d’imputation pendant une nouvelle imputation de la même provision : disponible jamais dépassé',
  async () => {
    const dossier = await newDossier();
    const f1 = await invoice(dossier, 2000);
    const f2 = await invoice(dossier, 2000);
    const prov = await provision(dossier, 1000);
    const first = await impute(prov, f1, 400);
    const hold = holdUntil((s) =>
      s.text.startsWith('UPDATE "public"."ImputationProvision"'),
    );
    const withdrawing = withdraw(prov, first);
    await bounded(hold.reached, 'barrière atteinte');
    const imputing = impute(prov, f2, 700).then(
      () => 'imputée',
      (e: unknown) => e,
    );
    await lockWaiters(1);
    hold.release();
    await withdrawing;
    assert.equal(
      await imputing,
      'imputée',
      'après le retrait, 1 000 sont disponibles : l’imputation de 700 doit passer',
    );
    const active = await prisma.imputationProvision.findMany({
      where: { provisionId: prov, active: true },
      select: { montant: true },
    });
    assert.equal(
      active
        .reduce((sum, row) => sum.plus(row.montant), new Prisma.Decimal(0))
        .toFixed(2),
      '700.00',
    );
  },
);

ctest(
  'Idempotence — rejeu simultané avec une même clé : une écriture, réponses identiques, un journal',
  async () => {
    const key = randomUUID();
    const logs = await prisma.activityLog.count({
      where: { action: 'MOUVEMENT_FINANCIER_CREE' },
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        movement('ENTREE', 321.09, acc.bank, key, '2026-09-01').then(
          (v) => json(v),
          (e: unknown) => ({ erreur: status(e), code: code(e) }),
        ),
      ),
    );
    assert.ok(
      results.every((r) => isDeepStrictEqual(r, results[0])),
      JSON.stringify(results.map((r) => r.erreur ?? 'ok')),
    );
    assert.equal((results[0] as Row).id, `manual-movement-${key}`);
    assert.equal(
      await prisma.mouvementFinance.count({
        where: { id: `manual-movement-${key}` },
      }),
      1,
    );
    assert.equal(
      await prisma.activityLog.count({
        where: { action: 'MOUVEMENT_FINANCIER_CREE' },
      }),
      logs + 1,
    );
  },
);

ctest(
  'Concurrence — clés différentes simultanées : chaque écriture aboutit ou échoue sans trace (409 conforme), rejeu possible',
  async () => {
    const keys = Array.from({ length: 5 }, () => randomUUID());
    const startBalance = (await balances())[acc.bank];
    const results = await Promise.all(
      keys.map((key) =>
        movement('ENTREE', 10, acc.bank, key).then(
          () => 'ok',
          (e: unknown) => e,
        ),
      ),
    );
    for (const [index, result] of results.entries()) {
      const exists = await prisma.mouvementFinance.count({
        where: { id: `manual-movement-${keys[index]}` },
      });
      if (result === 'ok') assert.equal(exists, 1);
      else {
        assert.deepEqual(
          [status(result), code(result)],
          [409, 'CONFLIT_CONCURRENCE'],
          'seul un conflit de concurrence épuisé est admis',
        );
        assert.equal(exists, 0, 'aucune écriture partielle');
        await movement('ENTREE', 10, acc.bank, keys[index]); // the same key can be resent
      }
    }
    assert.equal(
      (await balances())[acc.bank],
      new Prisma.Decimal(startBalance).plus(50).toFixed(2),
    );
  },
);

ctest(
  'Échec simulé après une écriture intermédiaire : rollback complet (mouvement et journal), rejeu de la même clé sans doublon',
  async () => {
    const key = randomUUID();
    const failingLog = {
      log: () => Promise.reject(new Error('journal indisponible (simulé)')),
    } as unknown as ActivityLogService;
    const failing = new FinanceService(db, failingLog, authzFor(db));
    await assert.rejects(
      failing.createManualMouvement(
        {
          type: 'ENTREE',
          montant: 42,
          categorie: 'DEPOT',
          source: 'AUTRE',
          sourceLibelle: 'Échec',
          caisseId: acc.bank,
          moyenPaiement: 'VIREMENT',
        } as never,
        u.comptable,
        COMPTABLE,
        key,
      ),
      /journal indisponible/,
    );
    assert.equal(
      await prisma.mouvementFinance.count({
        where: { id: `manual-movement-${key}` },
      }),
      0,
    );
    assert.equal(
      await prisma.activityLog.count({
        where: { entityId: `manual-movement-${key}` },
      }),
      0,
    );
    await finance.createManualMouvement(
      {
        type: 'ENTREE',
        montant: 42,
        categorie: 'DEPOT',
        source: 'AUTRE',
        sourceLibelle: 'Échec',
        caisseId: acc.bank,
        moyenPaiement: 'VIREMENT',
      } as never,
      u.comptable,
      COMPTABLE,
      key,
    );
    await finance.createManualMouvement(
      {
        type: 'ENTREE',
        montant: 42,
        categorie: 'DEPOT',
        source: 'AUTRE',
        sourceLibelle: 'Échec',
        caisseId: acc.bank,
        moyenPaiement: 'VIREMENT',
      } as never,
      u.comptable,
      COMPTABLE,
      key,
    );
    assert.equal(
      await prisma.mouvementFinance.count({
        where: { id: `manual-movement-${key}` },
      }),
      1,
    );
    assert.equal(
      await prisma.activityLog.count({
        where: { entityId: `manual-movement-${key}` },
      }),
      1,
    );
  },
);

ctest(
  'Retries : 40001/P2034 rejoués 3 fois au plus puis 409 ; P2002 rejoué seulement si idempotent ; P2028 → 503 sans rejeu ni écriture',
  async () => {
    let attempts = 0;
    await assert.rejects(
      treasuryTransaction(db, () => {
        attempts++;
        return Promise.reject(
          Object.assign(new Error('conflit'), { code: 'P2034' }),
        );
      }),
      (e: unknown) => status(e) === 409 && code(e) === 'CONFLIT_CONCURRENCE',
    );
    assert.equal(attempts, 3);
    attempts = 0;
    await assert.rejects(
      treasuryTransaction(db, () => {
        attempts++;
        return Promise.reject(
          Object.assign(new Error('unique'), { code: 'P2002' }),
        );
      }),
      /unique/,
    );
    assert.equal(
      attempts,
      1,
      'P2002 non rejoué hors idempotence (erreur métier)',
    );
    attempts = 0;
    await assert.rejects(
      treasuryTransaction(
        db,
        () => {
          attempts++;
          return Promise.reject(
            Object.assign(new Error('unique'), { code: 'P2002' }),
          );
        },
        true,
      ),
      (e: unknown) => status(e) === 409,
    );
    assert.equal(
      attempts,
      3,
      'P2002 rejoué pour une écriture idempotente (la relecture trouve alors l’original)',
    );
    attempts = 0;
    const marker = `timeout-${randomUUID()}`;
    await assert.rejects(
      treasuryTransaction(
        db,
        async (tx) => {
          attempts++;
          await tx.client.create({ data: { nom: marker } });
          await new Promise((resolve) => setTimeout(resolve, 900));
          await tx.client.count();
        },
        { timeout: 300, idempotent: true },
      ),
      (e: unknown) =>
        status(e) === 503 && code(e) === FINANCE_TRANSACTION_TIMEOUT_CODE,
    );
    assert.equal(attempts, 1, 'transaction expirée : aucun rejeu automatique');
    assert.equal(
      await prisma.client.count({ where: { nom: marker } }),
      0,
      'résultat incertain présenté comme non confirmé : rien n’est écrit',
    );
  },
);

ctest(
  'Création de mouvement : aucune requête concurrente sur la connexion transactionnelle (création et rejeu)',
  async () => {
    const key = randomUUID();
    const created = await measure(instrumented, () =>
      movement('ENTREE', 15, acc.bank, key, '2026-09-02'),
    );
    const replayed = await measure(instrumented, () =>
      movement('ENTREE', 15, acc.bank, key, '2026-09-02'),
    );
    const exit = await measure(instrumented, () =>
      movement('SORTIE', 5, acc.bank),
    );
    const moved = await measure(instrumented, () =>
      transfer(acc.bank, acc.bank2, 3),
    );
    for (const [name, m] of [
      ['création', created],
      ['rejeu', replayed],
      ['sortie', exit],
      ['transfert', moved],
    ] as const) {
      assert.equal(m.overlaps, 0, `${name} : ${m.overlaps} concurrentes`);
      assert.equal(m.inTx, m.total, `${name} : tout dans la transaction`);
      assert.equal(m.connections, 1, name);
    }
    assert.deepEqual(
      json(replayed.value),
      json(created.value),
      'rejeu = résultat original',
    );
  },
);

ctest(
  'Lectures modifiées : une seule connexion transactionnelle RepeatableRead, aucune requête concurrente',
  async () => {
    const dossier = await newDossier();
    const target = await invoice(dossier, 1000);
    const reads: [string, () => Promise<unknown>][] = [
      ['dashboard.getSummary', async () => dashboard.getSummary(await acctId(), ...YEAR)],
      ['factures.findOne', async () => factures.findOne(target, await acctId())],
      ['livre dossier', async () => dossiers.getLivrePaiements(dossier, COMPTABLE, await acctId())],
    ];
    for (const [name, work] of reads) {
      const m = await measure(instrumented, work);
      assert.deepEqual(
        [m.connections, m.begins, m.commits, m.overlaps],
        [1, 1, 1, 0],
        name,
      );
      // PERM-03.4: only the actor / authorization statements (User, InvitationAuthority) may sit outside the snapshot;
      // every financial read stays inside the single RepeatableRead transaction.
      assert.ok(m.total - m.inTx <= 6, `${name} : lectures hors transaction ${m.total - m.inTx}`);
      assert.ok(m.inTx >= 1, `${name} : lectures dans la transaction`);
    }
    const operational = await measure(instrumented, async () =>
      dashboard.getSummary(await roleUserId(prisma, 'JURISTE'), ...YEAR),
    );
    assert.ok(
      operational.connections <= 1 && operational.overlaps === 0,
      'profil non financier : une seule lecture opérationnelle',
    );
  },
);
