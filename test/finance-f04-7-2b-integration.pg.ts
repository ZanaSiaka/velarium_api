// FINANCE F04.7.2b — financial dashboards (finance.getDashboard, dashboard.getSummary) on a REAL PostgreSQL
// (disposable local cluster). NEVER Neon. Two oracles: (1) an INDEPENDENT SQL computation of the main
// aggregates (balances, receipts/expenses with reversals, unpaid amounts, latest payments); (2) the OLD
// Prisma trees (BILLING_INVOICE_INCLUDE, former movement include) read on the SAME data.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-7-2b-integration.pg.ts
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

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient, Role } from '../generated/prisma/client';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinancePermissionService } from '../src/modules/finance/finance-permission.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';
import {
  BILLING_INVOICE_INCLUDE,
  readInvoiceBalance,
} from '../src/common/finance/billing';
import {
  invoiceJsonSql,
  parseJson,
  RawContextInvoice,
  toContextInvoice,
} from '../src/common/finance/imputation-context';
import {
  ISSUED_INVOICES_SQL,
  MOVEMENT_RELATIONS_SQL,
  readIssuedInvoices,
  readMovementRelations,
} from '../src/common/finance/dashboard-read';

import { authzFor, roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');
// Instrumented pool. BOTH query forms are counted: the promise form (transactions) and the callback form
// used by Pool.query for every statement outside a transaction. Overlap = a statement sent while the same
// client is still executing one (refused by pg@9). `texts` keeps the statements for permission checks.
const counter = { total: 0, inTx: 0, overlaps: 0, texts: [] as string[] };
const CONTROL = /^(BEGIN|COMMIT|ROLLBACK|SET TRANSACTION|SAVEPOINT|RELEASE)/i;
function instrumentedPool() {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 12,
  });
  const wrap = (client: any) => {
    if (client.__counted) return client;
    const query = client.query.bind(client);
    let inFlight = 0;
    let inTx = false;
    const counted = (...args: any[]) => {
      const text = String(
        typeof args[0] === 'string' ? args[0] : (args[0]?.text ?? ''),
      ).trim();
      if (/^BEGIN/i.test(text)) inTx = true;
      if (!CONTROL.test(text)) {
        counter.total++;
        counter.texts.push(text);
        if (inTx) counter.inTx++;
        if (inFlight > 0) counter.overlaps++;
      }
      if (/^(COMMIT|ROLLBACK)/i.test(text)) inTx = false;
      inFlight++;
      return Promise.resolve(query(...args)).finally(() => {
        inFlight--;
      });
    };
    client.query = (...args: any[]) => {
      if (typeof args[args.length - 1] !== 'function') return counted(...args);
      const callback = args.pop();
      counted(...args).then(
        (result) => callback(null, result),
        (error) => callback(error),
      );
      return undefined;
    };
    client.__counted = true;
    return client;
  };
  const connect = pool.connect.bind(pool);
  (pool as any).connect = (
    callback?: (
      error: Error | undefined,
      client?: any,
      done?: () => void,
    ) => void,
  ) => {
    const connected = connect().then(wrap);
    if (typeof callback !== 'function') return connected;
    connected.then(
      (client) => callback(undefined, client, () => client.release()),
      (error) => callback(error as Error),
    );
    return undefined;
  };
  return pool;
}
const prisma = new PrismaClient({ adapter: new PrismaPg(instrumentedPool()) });
const activityLog = new ActivityLogService(prisma);
const financePermissions = new FinancePermissionService();
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, authzFor(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions);
const finance = new FinanceService(prisma, activityLog, authzFor(prisma));
const factures = new FacturesService(prisma, activityLog, authzFor(prisma));
const provisions = new ProvisionsService(prisma, cancellationPermissions, authzFor(prisma));
const dashboard = new DashboardService(prisma, authzFor(prisma));

const ROLES: Role[] = [
  'COMPTABLE',
  'AVOCAT',
  'SECRETARIAT',
  'COLLABORATEUR_ASSOCIE',
  'JURISTE',
] as Role[];
const YEAR = ['2026-01-01', '2026-12-31'] as const;
const u = { comptable: '', principal: '' };
let clientId = '';
const acc = { bank: '', bank2: '', cash: '', dormant: '' };
const json = (value: unknown) => JSON.parse(JSON.stringify(value));
let dayIndex = 0;
/** Every dated operation gets its own day (no tie in "most recent"). */
const nextDay = () =>
  new Date(Date.UTC(2026, 0, 2 + dayIndex++)).toISOString().slice(0, 10);

async function measure<T>(work: () => Promise<T>) {
  counter.total = 0;
  counter.inTx = 0;
  counter.overlaps = 0;
  counter.texts = [];
  const result = await work();
  return {
    result,
    total: counter.total,
    inTx: counter.inTx,
    overlaps: counter.overlaps,
    texts: [...counter.texts],
  };
}

const ACTOR_STATEMENTS = 3;
const manual = (type: 'ENTREE' | 'SORTIE', montant: number, caisseId: string) =>
  finance.createManualMouvement(
    {
      type,
      montant,
      categorie: type === 'ENTREE' ? 'DEPOT' : 'FOURNITURES',
      source: type === 'ENTREE' ? 'AUTRE' : 'ACHAT',
      sourceLibelle: 'Jeu F04.7.2b',
      caisseId,
      moyenPaiement: caisseId === acc.cash ? 'ESPECES' : 'VIREMENT',
      date: nextDay(),
    } as any,
    u.comptable,
    'COMPTABLE',
    randomUUID(),
  ) as Promise<any>;
const cancelTarget = (
  cible: 'MOUVEMENT' | 'PAIEMENT' | 'PROVISION',
  cibleId: string,
) =>
  cancellations.cancel(
    { cible, cibleId, motif: 'Annulation du jeu de test F04.7.2b' },
    u.comptable,
    randomUUID(),
  ) as Promise<any>;
const newDossier = async (suffix = randomUUID().slice(0, 8)) =>
  (
    await prisma.dossier.create({
      data: {
        reference: `F0472B-${suffix}`,
        clientId,
        avocatResponsableId: u.principal,
        natureAffaire: 'Conseil',
        typeDossier: 'CIVIL',
      },
    })
  ).id;
const invoice = async (dossierId: string, ht: number) =>
  (
    (await factures.create(
      {
        dossierId,
        dateEcheance: '2999-12-31',
        lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: ht }],
      },
      u.comptable,
      randomUUID(),
    )) as any
  ).id as string;
const pay = async (factureId: string, montant: number) => {
  const key = randomUUID();
  await factures.addPaiement(
    factureId,
    {
      montant,
      caisseId: acc.bank,
      moyenPaiement: 'VIREMENT',
      datePaiement: nextDay(),
    } as any,
    u.comptable,
    key,
  );
  return `invoice-payment-${key}`;
};
const provision = async (dossierId: string, montant: number) =>
  (
    (await provisions.create(
      {
        dossierId,
        montant,
        caisseId: acc.bank,
        moyenPaiement: 'VIREMENT',
        datePaiement: nextDay(),
      } as any,
      u.comptable,
      randomUUID(),
    )) as any
  ).id as string;
const impute = async (
  provisionId: string,
  factureId: string,
  montant: number,
) =>
  (
    (await provisions.createImputation(
      provisionId,
      { factureId, montant },
      u.comptable,
      randomUUID(),
    )) as any
  ).id as string;

/** One unit of activity: every kind of operation the dashboards aggregate (repeatable for volume). */
async function unit() {
  await manual('ENTREE', 15000.25, acc.bank);
  await manual('SORTIE', 3200.1, acc.bank);
  await manual('ENTREE', 4000, acc.cash);
  await finance.createManualMouvement(
    {
      type: 'TRANSFERT',
      montant: 1000.5,
      categorie: 'AUTRE',
      caisseId: acc.bank,
      caisseDestinationId: acc.bank2,
      date: nextDay(),
    } as any,
    u.comptable,
    'COMPTABLE',
    randomUUID(),
  );
  await cancelTarget(
    'MOUVEMENT',
    (await manual('SORTIE', 777.77, acc.bank)).id,
  ); // reversal = ENTREE CONTRE_PASSATION
  await cancelTarget(
    'MOUVEMENT',
    (await manual('ENTREE', 333.33, acc.bank)).id,
  ); // reversal = SORTIE CONTRE_PASSATION
  const dossier = await newDossier();
  await finance.createDossierExpense(
    dossier,
    {
      categorie: 'TRANSPORT',
      motif: 'Taxi audience',
      montant: 2500,
      date: nextDay(),
      caisseId: acc.cash,
    } as any,
    u.comptable,
    'COMPTABLE',
    randomUUID(),
  );
  await prisma.fraisOuvertureDossier.create({
    data: { dossierId: dossier, montant: '100.00', statut: 'A_PAYER' },
  }); // settled through the first invoice
  void (await invoice(dossier, 1000)); // unpaid
  const partial = await invoice(dossier, 2000);
  await pay(partial, 500.55);
  await cancelTarget('PAIEMENT', await pay(partial, 300)); // cancelled payment
  const paid = await invoice(dossier, 1500);
  const p1 = await provision(dossier, 1000);
  await impute(p1, paid, 400);
  const ttc = (
    await prisma.facture.findUniqueOrThrow({
      where: { id: paid },
      select: { montantTTC: true },
    })
  ).montantTTC;
  await pay(paid, Number(ttc) - 400);
  const p2 = await provision(dossier, 600);
  const withdrawn = await impute(p2, partial, 200);
  await provisions.withdrawImputation(
    p2,
    withdrawn,
    u.comptable,
    { motif: 'Imputation retirée (jeu de test)' },
    randomUUID(),
  );
  await cancelTarget('PROVISION', await provision(dossier, 250));
  // Opening fee encashed directly (own movement) on another dossier.
  const d2 = await newDossier();
  const fee = await prisma.mouvementFinance.create({
    data: {
      type: 'ENTREE',
      montant: '50.00',
      categorie: 'FRAIS_OUVERTURE_DOSSIER',
      source: 'FRAIS_OUVERTURE_DOSSIER',
      caisseId: acc.cash,
      userId: u.comptable,
      dossierId: d2,
      date: new Date(nextDay() + 'T00:00:00.000Z'),
    },
  });
  await prisma.fraisOuvertureDossier.create({
    data: {
      dossierId: d2,
      montant: '50.00',
      statut: 'PAYE',
      datePaiement: fee.date,
      mouvementFinanceId: fee.id,
    },
  });
}

// ------------------------------------------------------------------ independent oracle (plain SQL)
const one = async <T>(sql: string, ...params: unknown[]) =>
  (await prisma.$queryRawUnsafe<T[]>(sql, ...params))[0];
/** Balance of every account, recomputed from the raw movements (transfers in/out, every type). */
const ORACLE_BALANCES = `SELECT k."id", k."devise",
    (k."soldeInitial"
      + COALESCE((SELECT SUM(m."montant") FROM "MouvementFinance" m WHERE m."caisseId" = k."id" AND m."type" = 'ENTREE'), 0)
      + COALESCE((SELECT SUM(m."montant") FROM "MouvementFinance" m WHERE m."caisseDestinationId" = k."id" AND m."type" = 'TRANSFERT'), 0)
      - COALESCE((SELECT SUM(m."montant") FROM "MouvementFinance" m WHERE m."caisseId" = k."id" AND m."type" IN ('SORTIE', 'TRANSFERT')), 0))::text AS "solde"
  FROM "Caisse" k ORDER BY k."createdAt"`;
/** Receipts / expenses: a counter-entry neutralises the flow it reverses (never counted as a flow itself). */
const flowSql = (range: boolean) => `SELECT
    (COALESCE(SUM(m."montant") FILTER (WHERE m."type" = 'ENTREE' AND m."source" <> 'CONTRE_PASSATION'), 0)
      - COALESCE(SUM(m."montant") FILTER (WHERE m."type" = 'SORTIE' AND m."source" = 'CONTRE_PASSATION'), 0)
      ${
        range
          ? `+ COALESCE((SELECT SUM(p."montant") FROM "Paiement" p WHERE p."mouvementFinanceId" IS NULL AND p."datePaiement" BETWEEN $1 AND $2), 0)
      + COALESCE((SELECT SUM(p."montant") FROM "Provision" p WHERE p."mouvementFinanceId" IS NULL AND p."datePaiement" BETWEEN $1 AND $2), 0)`
          : ''
      })::text AS "entrees",
    (COALESCE(SUM(m."montant") FILTER (WHERE m."type" = 'SORTIE' AND m."source" <> 'CONTRE_PASSATION'), 0)
      - COALESCE(SUM(m."montant") FILTER (WHERE m."type" = 'ENTREE' AND m."source" = 'CONTRE_PASSATION'), 0))::text AS "sorties"
  FROM "MouvementFinance" m ${range ? `WHERE m."date" BETWEEN $1 AND $2` : ''}`;
/** Unpaid amount of the clean dataset: TTC − active payments (movement not reversed) − active imputations. */
const ORACLE_UNPAID = `SELECT COALESCE(SUM(GREATEST(f."montantTTC"
      - COALESCE((SELECT SUM(p."montant") FROM "Paiement" p JOIN "MouvementFinance" m ON m."id" = p."mouvementFinanceId"
          WHERE p."factureId" = f."id" AND NOT EXISTS (SELECT 1 FROM "MouvementFinance" r WHERE r."contrePasseMouvementId" = m."id")), 0)
      - COALESCE((SELECT SUM(i."montant") FROM "ImputationProvision" i WHERE i."factureId" = f."id" AND i."active" IS TRUE), 0), 0)), 0)::text AS "impayes"
  FROM "Facture" f WHERE f."statut" <> 'BROUILLON'`;
const ORACLE_LATEST_PAYMENTS = `SELECT p."id" FROM "Paiement" p WHERE p."datePaiement" BETWEEN $1 AND $2
    AND (p."mouvementFinanceId" IS NULL OR NOT EXISTS (SELECT 1 FROM "MouvementFinance" r WHERE r."contrePasseMouvementId" = p."mouvementFinanceId"))
  ORDER BY p."datePaiement" DESC LIMIT 7`;
const range = (a: string, b: string) => [
  new Date(a + 'T00:00:00.000Z'),
  new Date(b + 'T23:59:59.999Z'),
];
const money = (value: string | number | null) =>
  value === null ? null : new Prisma.Decimal(value).toFixed(2);

/** OLD include of finance.getDashboard (before F04.7.2b), used as an oracle only. */
const OLD_RECENT_INCLUDE = {
  caisse: { select: { id: true, nom: true, type: true, devise: true } },
  caisseDestination: {
    select: { id: true, nom: true, type: true, devise: true },
  },
  user: { select: { id: true, name: true, email: true } },
  dossier: { select: { id: true, reference: true } },
  contrePassation: { select: { id: true, date: true } },
  contrePasseMouvement: { select: { id: true, type: true, date: true } },
  annulationOrigine: {
    select: {
      id: true,
      motif: true,
      createdAt: true,
      auteur: { select: { id: true, name: true } },
    },
  },
} satisfies Prisma.MouvementFinanceInclude;

before(async () => {
  const user = (role: string, name: string) =>
    prisma.user.create({
      data: {
        name,
        email: `${name}-${randomUUID()}@f0472b.test`,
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
      designationReference: 'F0472B',
    },
  });
  clientId = (await prisma.client.create({ data: { nom: 'Client F04.7.2b' } }))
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
          type: type as any,
          devise: 'XOF',
          soldeInitial,
          moyensOperation: moyens as any,
        },
      })
    ).id;
  acc.bank = await account('Banque A', '500000.00');
  acc.bank2 = await account('Banque B', '120000.50');
  acc.cash = await account('Caisse espèces', '25000.00', 'ESPECES', [
    'ESPECES',
  ]);
  acc.dormant = await account('Compte fermé', '10.00');
  await prisma.caisse.update({
    where: { id: acc.dormant },
    data: { active: false },
  });
});
after(async () => {
  await prisma.$disconnect();
});

test('Oracle indépendant : soldes, entrées/sorties (contre-passations), impayés, derniers paiements et derniers mouvements', async () => {
  for (let n = 0; n < 3; n++) await unit();
  const board: any = json(await finance.getDashboard('COMPTABLE', await acctId()));
  const balances =
    await prisma.$queryRawUnsafe<
      { id: string; devise: string; solde: string }[]
    >(ORACLE_BALANCES);
  assert.deepEqual(
    board.caisses.map((row: any) => [row.id, row.soldeExact]),
    balances.map((row) => [row.id, money(row.solde)]),
  );
  assert.ok(
    board.caisses.some(
      (row: any) => row.id === acc.dormant && row.active === false,
    ),
    'compte désactivé présent',
  );
  const total = balances.reduce(
    (sum, row) => sum.plus(row.solde),
    new Prisma.Decimal(0),
  );
  assert.equal(board.soldeGlobalExact, total.toFixed(2));
  const all = await one<{ entrees: string; sorties: string }>(flowSql(false));
  assert.equal(board.totalEntreesExact, money(all.entrees));
  assert.equal(board.totalSortiesExact, money(all.sorties));
  assert.equal(board.deviseGlobale, 'XOF');
  assert.deepEqual(board.totauxParDevise, [
    {
      devise: 'XOF',
      solde: total.toFixed(2),
      totalEntrees: money(all.entrees),
      totalSorties: money(all.sorties),
    },
  ]);
  // Invariant (one currency): Σ balances = Σ initial balances + receipts − expenses (transfers cancel out).
  const initial = await one<{ s: string }>(
    `SELECT SUM("soldeInitial")::text AS "s" FROM "Caisse"`,
  );
  assert.equal(
    new Prisma.Decimal(initial.s)
      .plus(board.totalEntreesExact)
      .minus(board.totalSortiesExact)
      .toFixed(2),
    board.soldeGlobalExact,
  );

  // Latest movements: same ids/order as SQL, same relations as the OLD include (cancellation fields included).
  const latestIds = (
    await prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT "id" FROM "MouvementFinance" ORDER BY "date" DESC LIMIT 10`,
    )
  ).map((row) => row.id);
  assert.deepEqual(
    board.derniersMouvements.map((row: any) => row.id),
    latestIds,
  );
  const old = await prisma.mouvementFinance.findMany({
    orderBy: { date: 'desc' },
    take: 10,
    include: OLD_RECENT_INCLUDE,
  });
  assert.deepEqual(
    board.derniersMouvements,
    json(
      old.map((row) => ({
        ...row,
        montant: row.montant.toNumber(),
        montantExact: row.montant.toFixed(2),
      })),
    ),
  );
  assert.ok(
    board.derniersMouvements.some((row: any) => row.contrePasseMouvement),
    'une contre-passation figure parmi les derniers mouvements',
  );

  const summary: any = json(await dashboard.getSummary(await acctId(), ...YEAR));
  const flows = await one<{ entrees: string; sorties: string }>(
    flowSql(true),
    ...range(...YEAR),
  );
  assert.equal(money(summary.totalEntrees), money(flows.entrees));
  assert.equal(money(summary.totalSorties), money(flows.sorties));
  assert.equal(money(summary.soldeGlobal), total.toFixed(2));
  const unpaid = await one<{ impayes: string }>(ORACLE_UNPAID);
  assert.equal(money(summary.impayes), money(unpaid.impayes));
  assert.ok(new Prisma.Decimal(unpaid.impayes).greaterThan(0));
  const latestPayments = (
    await prisma.$queryRawUnsafe<{ id: string }[]>(
      ORACLE_LATEST_PAYMENTS,
      ...range(...YEAR),
    )
  ).map((row) => row.id);
  assert.deepEqual(
    summary.derniersPaiements.map((row: any) => row.id),
    latestPayments,
  );
  // Monthly series add up to the cards (same rows, same bounds).
  const series = (rows: any[]) =>
    rows
      .reduce((sum, row) => sum.plus(row.total), new Prisma.Decimal(0))
      .toFixed(2);
  assert.equal(series(summary.entreesParMois), money(summary.totalEntrees));
  assert.equal(series(summary.sortiesParMois), money(summary.totalSorties));
  assert.deepEqual(summary.avertissementsFinanciers, []);
});

test('Second oracle : ancien arbre BILLING_INVOICE_INCLUDE — solde de chaque facture identique, y compris données historiques ambiguës', async () => {
  // Historical data: payment without movement, provision allocated through the legacy factureId, foreign label.
  const dossier = await newDossier('HIST');
  const legacyPaid = await invoice(dossier, 800);
  await prisma.paiement.create({
    data: {
      factureId: legacyPaid,
      montant: '120.00',
      moyenPaiement: 'ESPECES',
      datePaiement: new Date('2026-06-10T00:00:00.000Z'),
    },
  });
  const legacyProvision = await invoice(dossier, 700);
  await prisma.provision.create({
    data: {
      dossierId: dossier,
      factureId: legacyProvision,
      montant: '90.00',
      moyenPaiement: 'ESPECES',
      datePaiement: new Date('2026-06-11T00:00:00.000Z'),
    },
  });
  const draft = await prisma.facture.create({
    data: {
      numero: `BR-${randomUUID().slice(0, 6)}`,
      clientId,
      dossierId: dossier,
      statut: 'BROUILLON',
      montantHT: '10.00',
      montantTVA: '0.00',
      montantTTC: '10.00',
      dateEcheance: new Date('2999-12-31T00:00:00.000Z'),
    } as any,
  });
  const fresh = await readIssuedInvoices(prisma);
  const tree = await prisma.facture.findMany({
    where: { statut: { not: 'BROUILLON' } },
    include: BILLING_INVOICE_INCLUDE,
  });
  assert.equal(fresh.length, tree.length);
  assert.ok(!fresh.some((row) => row.id === draft.id), 'brouillon exclu');
  const byId = new Map(fresh.map((row) => [row.id, row]));
  for (const row of tree)
    assert.deepEqual(
      json(readInvoiceBalance(byId.get(row.id)!)),
      json(readInvoiceBalance(row)),
      `facture ${row.numero}`,
    );
  const states = new Set(
    tree.map((row) =>
      readInvoiceBalance(row).solde === null
        ? 'ambigu'
        : readInvoiceBalance(row).solde === '0.00'
          ? 'soldee'
          : 'due',
    ),
  );
  assert.deepEqual([...states].sort(), ['ambigu', 'due', 'soldee']);
  // Ambiguous history makes the global unpaid amount unavailable (rule unchanged), never a wrong number.
  const summary: any = await dashboard.getSummary(await acctId(), ...YEAR);
  assert.equal(summary.impayes, null);
  assert.ok(
    summary.avertissementsFinanciers.some((text: string) =>
      /historiques sans mouvement/.test(text),
    ),
  );
  // Clean the ambiguous rows again for the next tests (local disposable database).
  await prisma.provision.deleteMany({ where: { factureId: legacyProvision } });
  await prisma.paiement.deleteMany({
    where: { factureId: legacyPaid, mouvementFinanceId: null },
  });
  await prisma.facture.delete({ where: { id: draft.id } });
  await prisma.facture.updateMany({
    where: { id: { in: [legacyPaid, legacyProvision] } },
    data: { statut: 'BROUILLON' },
  });
  const cleaned: any = await dashboard.getSummary(await acctId(), ...YEAR);
  assert.notEqual(cleaned.impayes, null);
});

test('Requêtes : getDashboard ≤ 8 (toutes dans la transaction RR, 0 concurrente), getSummary ≤ 15 (0 concurrente), stables avec le volume', async () => {
  const accountant = await acctId();
  const runs = async () => ({
    board: await measure(async () => finance.getDashboard('COMPTABLE', accountant)),
    summary: await measure(async () => dashboard.getSummary(accountant, ...YEAR)),
  });
  const small = await runs();
  for (let n = 0; n < 4; n++) await unit();
  const large = await runs();
  for (const [label, run] of [
    ['petit', small],
    ['grand', large],
  ] as const) {
    // PERM-03.4: the actor (account + principal authority) is read from the database BEFORE the snapshot: 3 statements outside it;
    // the 6 financial statements stay all inside the single RepeatableRead transaction.
    assert.equal(run.board.total, 6 + ACTOR_STATEMENTS, `${label} getDashboard`);
    assert.equal(run.board.inTx, 6, `${label} getDashboard dans la transaction`);
    assert.equal(run.board.overlaps, 0, `${label} getDashboard concurrentes`);
    assert.ok(
      run.summary.total <= 15 + ACTOR_STATEMENTS, // PERM-03.4: + actor statements
      `${label} getSummary ${run.summary.total}`,
    );
    assert.equal(run.summary.overlaps, 0, `${label} getSummary concurrentes`);
  }
  assert.equal(
    large.board.total,
    small.board.total,
    'nombre de requêtes indépendant du volume',
  );
  assert.equal(
    large.summary.total,
    small.summary.total,
    'nombre de requêtes indépendant du volume',
  );
  assert.equal(
    large.summary.texts.filter((text) => /"Facture"/.test(text)).length,
    2,
    'factures : une lecture ciblée + la facture des derniers paiements',
  );
  assert.equal(large.board.result.derniersMouvements.length, 10);
});

test('Permissions : refus sans aucune requête financière ; profil non financier = indicateurs opérationnels uniquement', async () => {
  for (const role of ROLES) {
    const allowed =
      financePermissions.canViewFinance(role) &&
      financePermissions.canViewCaisses(role);
    const roleUser = await roleUserId(prisma, role);
    const board = await measure(async () =>
      finance.getDashboard(role, roleUser).then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      ),
    );
    if (allowed) assert.ok(board.result.ok, role);
    else {
      assert.equal(board.result.ok, false, role);
      assert.equal((board.result as any).error.getStatus(), 403, role);
      assert.ok(board.total <= ACTOR_STATEMENTS, `${role} : aucune requête financière (seulement la lecture de l’acteur : ${board.total})`);
      assert.equal(board.inTx, 0, `${role} : aucune requête dans une transaction financière`);
    }
    const summary = await measure(async () => dashboard.getSummary(roleUser, ...YEAR));
    const value: any = summary.result;
    if (!financePermissions.canViewFinance(role)) {
      assert.deepEqual(
        Object.keys(value).sort(),
        [
          'clients',
          'dossiersActifs',
          'echeancesSemaine',
          'periode',
          'permissions',
        ],
        role,
      );
      assert.equal(
        summary.texts.filter((text) =>
          /"MouvementFinance"|"Facture"|"Paiement"|"Provision"|"Caisse"/.test(
            text,
          ),
        ).length,
        0,
        `${role} : aucune lecture financière`,
      );
    } else {
      assert.equal(
        'soldeGlobal' in value,
        financePermissions.canViewCaisses(role),
        role,
      );
      assert.equal(
        'totalEntrees' in value,
        financePermissions.canViewMouvements(role),
        role,
      );
      if (!financePermissions.canViewMouvements(role))
        assert.equal(
          summary.texts.filter(
            (text) =>
              /"MouvementFinance"/.test(text) && !/GROUP BY/i.test(text),
          ).length,
          0,
          `${role} : aucun mouvement lu`,
        );
    }
  }
});

test('Écritures concurrentes : chaque tableau de bord reste cohérent (instantané unique), aucune erreur, aucune requête concurrente', async () => {
  const initial = await one<{ s: string }>(
    `SELECT SUM("soldeInitial")::text AS "s" FROM "Caisse"`,
  );
  // The manual-movement write circuit (out of scope of F04.7.2b) has its own concurrent statements
  // (sibling relations of CREATED_MOVEMENT_INCLUDE): measured alone first, the dashboards must add none.
  const perWrite = (await measure(() => manual('ENTREE', 99, acc.bank)))
    .overlaps;
  counter.overlaps = 0;
  // One writer (sequential writes: writer-vs-writer serialisation conflicts are another circuit's rule)
  // while dashboards are read concurrently, staggered so that they observe intermediate states.
  const writer = (async () => {
    for (let index = 0; index < 12; index++)
      await manual(
        index % 2 ? 'SORTIE' : 'ENTREE',
        100 + index,
        index % 3 ? acc.bank : acc.cash,
      );
  })();
  const pause = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const reads = Array.from({ length: 10 }, async (_, index) => {
    await pause(index * 25);
    return finance.getDashboard('COMPTABLE', await acctId());
  });
  const summaries = Array.from({ length: 4 }, async (_, index) => {
    await pause(index * 60);
    return dashboard.getSummary(await acctId(), ...YEAR);
  });
  const [results] = await Promise.all([
    Promise.all(reads),
    writer,
    Promise.all(summaries),
  ]);
  assert.equal(
    counter.overlaps,
    perWrite * 12,
    'aucune requête concurrente ajoutée par les tableaux de bord',
  );
  const states = new Set(
    (results as any[]).map((board) => board.soldeGlobalExact),
  );
  console.log(
    '# états distincts observés pendant les écritures :',
    states.size,
  );
  for (const board of results as any[]) {
    // Balances, totals and the latest movements come from ONE snapshot: the invariant holds exactly.
    assert.equal(
      new Prisma.Decimal(initial.s)
        .plus(board.totalEntreesExact)
        .minus(board.totalSortiesExact)
        .toFixed(2),
      board.soldeGlobalExact,
    );
    assert.equal(
      board.caisses
        .reduce(
          (sum: Prisma.Decimal, row: any) => sum.plus(row.soldeExact),
          new Prisma.Decimal(0),
        )
        .toFixed(2),
      board.soldeGlobalExact,
    );
    for (const row of board.derniersMouvements)
      assert.ok(row.caisse?.id && row.user?.id, 'relations présentes');
  }
  const final: any = await finance.getDashboard('COMPTABLE', await acctId());
  const all = await one<{ entrees: string; sorties: string }>(flowSql(false));
  assert.equal(final.totalEntreesExact, money(all.entrees));
  assert.equal(final.totalSortiesExact, money(all.sorties));
});

test('Double comptage : transfert, imputation, retrait, frais d’ouverture et règlement ne créent ni entrée ni sortie fictive', async () => {
  const read = async () => {
    const board: any = await finance.getDashboard('COMPTABLE', await acctId());
    const summary: any = await dashboard.getSummary(await acctId(), ...YEAR);
    return {
      e: board.totalEntreesExact,
      s: board.totalSortiesExact,
      solde: board.soldeGlobalExact,
      se: money(summary.totalEntrees),
      ss: money(summary.totalSorties),
      impayes: money(summary.impayes),
    };
  };
  const start = await read();
  await finance.createManualMouvement(
    {
      type: 'TRANSFERT',
      montant: 5000,
      categorie: 'AUTRE',
      caisseId: acc.bank,
      caisseDestinationId: acc.bank2,
      date: nextDay(),
    } as any,
    u.comptable,
    'COMPTABLE',
    randomUUID(),
  );
  assert.deepEqual(
    await read(),
    start,
    'transfert : ni entrée ni sortie, solde global inchangé',
  );
  const dossier = await newDossier();
  const target = await invoice(dossier, 3000);
  const afterInvoice = await read();
  const ttc = (
    await prisma.facture.findUniqueOrThrow({
      where: { id: target },
      select: { montantTTC: true },
    })
  ).montantTTC;
  assert.equal(
    afterInvoice.impayes,
    new Prisma.Decimal(start.impayes!).plus(ttc).toFixed(2),
  );
  const prov = await provision(dossier, 1000);
  const afterProvision = await read();
  assert.equal(
    afterProvision.e,
    new Prisma.Decimal(start.e).plus(1000).toFixed(2),
    'provision encaissée une fois',
  );
  const imputation = await impute(prov, target, 700);
  const afterImputation = await read();
  assert.deepEqual(
    { ...afterImputation, impayes: undefined },
    { ...afterProvision, impayes: undefined },
    'imputation : aucun flux de trésorerie',
  );
  assert.equal(
    afterImputation.impayes,
    new Prisma.Decimal(afterProvision.impayes!).minus(700).toFixed(2),
  );
  await provisions.withdrawImputation(
    prov,
    imputation,
    u.comptable,
    { motif: 'Retrait pour contrôle du double comptage' },
    randomUUID(),
  );
  assert.deepEqual(
    await read(),
    afterProvision,
    'retrait : retour exact à l’état précédent',
  );
  const payment = await pay(target, 250.5);
  const afterPayment = await read();
  assert.equal(
    afterPayment.e,
    new Prisma.Decimal(afterProvision.e).plus(250.5).toFixed(2),
    'règlement compté une fois (mouvement)',
  );
  assert.equal(
    afterPayment.impayes,
    new Prisma.Decimal(afterProvision.impayes!).minus(250.5).toFixed(2),
  );
  await cancelTarget('PAIEMENT', payment);
  assert.deepEqual(
    await read(),
    afterProvision,
    'annulation : original + contre-passation = zéro',
  );
});

test('Plans d’exécution : les deux lectures ciblées sont valides (EXPLAIN) et relations = ancien include sur tous les mouvements', async () => {
  const ids = (
    await prisma.mouvementFinance.findMany({ select: { id: true } })
  ).map((row) => row.id);
  const plan = await prisma.$queryRawUnsafe<any[]>(
    `EXPLAIN ${MOVEMENT_RELATIONS_SQL}`,
    ids,
  );
  assert.ok(plan.length > 0);
  // "LigneFacture"."factureId" has no index: the lines must be read ONCE (aggregated join), never once per
  // invoice (a correlated scan would be quadratic with the volume).
  const invoicePlan = (
    await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
      `EXPLAIN (ANALYZE, BUFFERS OFF) ${ISSUED_INVOICES_SQL}`,
    )
  ).map((row) => row['QUERY PLAN']);
  const lineScans = invoicePlan.filter((line) =>
    /on "LigneFacture"/.test(line),
  );
  assert.equal(lineScans.length, 1, lineScans.join(' | '));
  assert.match(lineScans[0], /loops=1(\.0+)?\)/);
  const correlated = await prisma.$queryRawUnsafe<{ invoice: unknown }[]>(
    `SELECT ${invoiceJsonSql('x."id"')} AS "invoice" FROM "Facture" x WHERE x."statut" <> 'BROUILLON'`,
  );
  const setBased = await readIssuedInvoices(prisma);
  const sorted = (rows: any[]) =>
    json(
      rows
        .map((row) => ({
          ...row,
          lignes: [...row.lignes].sort((a: any, b: any) =>
            JSON.stringify(a).localeCompare(JSON.stringify(b)),
          ),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
  assert.equal(setBased.length, correlated.length);
  assert.deepEqual(
    sorted(setBased),
    sorted(
      correlated.map((row) =>
        toContextInvoice(parseJson<RawContextInvoice>(row.invoice)!),
      ),
    ),
  );
  const fresh = await readMovementRelations(prisma, ids);
  const old = await prisma.mouvementFinance.findMany({
    where: { id: { in: ids } },
    include: OLD_RECENT_INCLUDE,
  });
  assert.equal(fresh.size, old.length);
  for (const row of old) {
    const {
      caisse,
      caisseDestination,
      user,
      dossier,
      contrePassation,
      contrePasseMouvement,
      annulationOrigine,
    } = row;
    assert.deepEqual(
      json(fresh.get(row.id)),
      json({
        caisse,
        caisseDestination,
        user,
        dossier,
        contrePassation,
        contrePasseMouvement,
        annulationOrigine,
      }),
      row.id,
    );
  }
  const cancelled = [...fresh.values()].filter((row) => row.annulationOrigine);
  assert.ok(
    cancelled.length > 0 &&
      cancelled.every(
        (row) => row.annulationOrigine!.auteur.id === u.comptable,
      ),
    'originaux annulés avec leur auteur',
  );
  assert.ok(
    [...fresh.values()].some((row) => row.contrePasseMouvement),
    'contre-passations présentes',
  );
  assert.ok(
    [...fresh.values()].some((row) => row.caisseDestination),
    'transferts présents',
  );
  assert.ok(
    [...fresh.values()].some((row) => row.dossier),
    'mouvements de dossier présents',
  );
  assert.equal((await readMovementRelations(prisma as any, [])).size, 0);
});
