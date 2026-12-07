// FINANCE F04.7.2c — invoice detail / list and client / dossier ledgers: targeted set-based reads on a REAL
// PostgreSQL (disposable local cluster). NEVER Neon. Oracles: (1) the OLD Prisma reads (includes copied from
// the code before F04.7.2c) on the SAME data — identical serialised answers; (2) an INDEPENDENT SQL
// computation of the ledger totals; (3) the database catalogue for the column descriptors.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-7-2c-integration.pg.ts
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
import { Pool, PoolClient, QueryResult } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { ExecutionContext } from '@nestjs/common';
import { Prisma, PrismaClient, Role } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinancePermissionService } from '../src/modules/finance/finance-permission.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { FacturesController } from '../src/modules/factures/factures.controller';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { ClientsService } from '../src/modules/clients/clients.service';
import { ClientsController } from '../src/modules/clients/clients.controller';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import {
  readDossierFinance,
  DossierFinanceInput,
} from '../src/modules/dossiers/dossier-finance-read';
import { FinancialDataGuard } from '../src/common/guards/financial-data.guard';
import {
  BILLING_CASH_INCLUDE,
  BILLING_INVOICE_INCLUDE,
  BILLING_PROVISION_INCLUDE,
  serializeBillingInvoice,
} from '../src/common/finance/billing';
import {
  ACTIVE_IMPUTATION_WHERE,
  readWithdrawnImputations,
  serializeImputationHistory,
} from '../src/common/finance/imputation-history';
import { authzFor } from './helpers/authz';
import {
  CLIENT_LEDGER_SQL,
  DOSSIER_LEDGER_SQL,
  INVOICE_TREE_SQL,
  INVOICE_LIST_SQL,
  readClientLedger,
  TREE_MODELS,
} from '../src/common/finance/billing-tree-read';
import { roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');

type Row = Record<string, unknown>;
type Measured<T> = {
  result: T;
  total: number;
  overlaps: number;
  texts: string[];
};

// Instrumented pool. BOTH query forms are counted (promise form; callback form used by Pool.query outside
// transactions) and BOTH pool.connect forms are supported. Overlap = statement sent while the client is busy.
const counter = { total: 0, overlaps: 0, texts: [] as string[] };
const CONTROL = /^(BEGIN|COMMIT|ROLLBACK|SET TRANSACTION|SAVEPOINT|RELEASE)/i;
type QueryFn = (...args: unknown[]) => Promise<QueryResult>;
type Callback = (error: Error | null, result?: QueryResult) => void;
function instrumentedPool(): Pool {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 12,
  });
  const counted = new WeakSet<PoolClient>();
  const wrap = (client: PoolClient): PoolClient => {
    if (counted.has(client)) return client;
    counted.add(client);
    const query = client.query.bind(client) as unknown as QueryFn;
    let inFlight = 0;
    const run = (...args: unknown[]): Promise<QueryResult> => {
      const first = args[0] as string | { text?: string } | undefined;
      const text = String(
        typeof first === 'string' ? first : (first?.text ?? ''),
      ).trim();
      if (!CONTROL.test(text)) {
        counter.total++;
        counter.texts.push(text);
        if (inFlight > 0) counter.overlaps++;
      }
      inFlight++;
      return query(...args).finally(() => {
        inFlight--;
      });
    };
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (
      ...args: unknown[]
    ) => {
      if (typeof args[args.length - 1] !== 'function') return run(...args);
      const callback = args.pop() as Callback;
      run(...args).then(
        (result) => callback(null, result),
        (error: Error) => callback(error),
      );
      return undefined;
    };
    return client;
  };
  const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
  (pool as unknown as { connect: (callback?: unknown) => unknown }).connect = (
    callback?: unknown,
  ) => {
    const connected = connect().then(wrap);
    if (typeof callback !== 'function') return connected;
    const done = callback as (
      error: Error | undefined,
      client?: PoolClient,
      release?: () => void,
    ) => void;
    connected.then(
      (client) => done(undefined, client, () => client.release()),
      (error: Error) => done(error),
    );
    return undefined;
  };
  return pool;
}
const prisma = new PrismaClient({ adapter: new PrismaPg(instrumentedPool()) });
const db = prisma as unknown as PrismaService;
const activityLog = new ActivityLogService(db);
const financePermissions = new FinancePermissionService();
const cancellationPermissions = new FinanceCancellationPermissionService(db, authzFor(db));
const cancellations = new FinanceCancellationService(db, activityLog, cancellationPermissions);
const finance = new FinanceService(db, activityLog, authzFor(db));
const factures = new FacturesService(db, activityLog, authzFor(db));
const provisions = new ProvisionsService(db, cancellationPermissions, authzFor(db));
const clients = new ClientsService(db, activityLog, authzFor(db));
const dossiers = new DossiersService(db, activityLog, authzFor(db));

const ROLES = [
  'COMPTABLE',
  'AVOCAT',
  'SECRETARIAT',
  'COLLABORATEUR_ASSOCIE',
  'JURISTE',
] as Role[];
const COMPTABLE = 'COMPTABLE' as Role;
const u = { comptable: '', principal: '' };
const acc = { bank: '', cash: '', dormant: '' };
let clientId = '';
let dayIndex = 0;
const nextDay = () =>
  new Date(Date.UTC(2026, 0, 2 + dayIndex++)).toISOString().slice(0, 10);
const text = (value: unknown) => JSON.stringify(value);
const json = (value: unknown): Row => JSON.parse(JSON.stringify(value)) as Row;
const money = (value: string | number | null) =>
  value === null ? null : new Prisma.Decimal(value).toFixed(2);

async function measure<T>(work: () => Promise<T>): Promise<Measured<T>> {
  counter.total = 0;
  counter.overlaps = 0;
  counter.texts = [];
  const result = await work();
  return {
    result,
    total: counter.total,
    overlaps: counter.overlaps,
    texts: [...counter.texts],
  };
}

// ------------------------------------------------------------------------------------- dataset
const id = (value: unknown) => (value as { id: string }).id;
const newDossier = async (
  client = clientId,
  suffix = randomUUID().slice(0, 8),
) =>
  (
    await prisma.dossier.create({
      data: {
        reference: `F0472C-${suffix}`,
        clientId: client,
        avocatResponsableId: u.principal,
        natureAffaire: 'Conseil',
        typeDossier: 'CIVIL',
      },
    })
  ).id;
const invoice = async (
  dossierId: string,
  lines: { description: string; quantite: number; prixUnitaire: number }[],
  due = '2999-12-31',
) =>
  id(
    await factures.create(
      { dossierId, dateEcheance: due, lignes: lines },
      u.comptable,
      randomUUID(),
    ),
  );
const pay = async (factureId: string, montant: number) => {
  const key = randomUUID();
  await factures.addPaiement(
    factureId,
    {
      montant,
      caisseId: acc.bank,
      moyenPaiement: 'VIREMENT',
      datePaiement: nextDay(),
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
    { motif: 'Imputation retirée (jeu de test F04.7.2c)' },
    randomUUID(),
  );
const cancel = (
  cible: 'PAIEMENT' | 'PROVISION' | 'MOUVEMENT',
  cibleId: string,
) =>
  cancellations.cancel(
    { cible, cibleId, motif: 'Annulation du jeu de test F04.7.2c' },
    u.comptable,
    randomUUID(),
  );

/** One unit: invoices (unpaid, partial + cancelled payment, paid by payment + imputation, overdue, multi-line),
 *  provisions (available, imputed then withdrawn, cancelled), expense, direct opening fee with receipt. */
async function unit(client = clientId) {
  const direct = id(
    await dossiers.create(
      {
        natureAffaire: 'Contentieux',
        typeDossier: 'CIVIL',
        statut: 'EN_COURS',
        clientId: client,
        avocatResponsableId: u.principal,
        montantFraisOuverture: 1500.5,
        fraisOuvertureRegles: true,
        caisseIdFraisOuverture: acc.bank,
        moyenPaiementFraisOuverture: 'VIREMENT',
        datePaiementFraisOuverture: nextDay(),
      } as never,
      u.comptable,
      randomUUID(),
    ),
  );
  const dossier = await newDossier(client);
  await prisma.fraisOuvertureDossier.create({
    data: { dossierId: dossier, montant: '100.00', statut: 'A_PAYER' },
  }); // integrated in the first invoice
  void (await invoice(dossier, [
    { description: 'Conseil', quantite: 1, prixUnitaire: 1000 },
  ]));
  const partial = await invoice(dossier, [
    { description: 'Audience', quantite: 2, prixUnitaire: 1250.33 },
    { description: 'Débours', quantite: 3, prixUnitaire: 0.01 },
  ]);
  await pay(partial, 500.55);
  await cancel('PAIEMENT', await pay(partial, 300));
  const paid = await invoice(dossier, [
    { description: 'Mission', quantite: 1.5, prixUnitaire: 999.99 },
  ]);
  const p1 = await provision(dossier, 1000);
  await impute(p1, paid, 400);
  const ttc = (
    await prisma.facture.findUniqueOrThrow({
      where: { id: paid },
      select: { montantTTC: true },
    })
  ).montantTTC;
  await pay(paid, Number(ttc.minus(400)));
  const p2 = await provision(dossier, 600);
  await withdraw(p2, await impute(p2, partial, 200));
  await cancel('PROVISION', await provision(dossier, 250));
  void (await invoice(
    dossier,
    [{ description: 'Échue', quantite: 1, prixUnitaire: 80 }],
    '2026-01-15',
  ));
  await finance.createDossierExpense(
    dossier,
    {
      categorie: 'TRANSPORT',
      motif: 'Taxi audience',
      montant: 2500,
      date: nextDay(),
      caisseId: acc.cash,
    } as never,
    u.comptable,
    COMPTABLE,
    randomUUID(),
  );
  return { direct, dossier, partial, paid };
}

// --------------------------------------------------------------------- OLD reads (oracle only)
const OLD_DOSSIER_INCLUDE = {
  client: true,
  fraisOuverture: {
    include: { mouvementFinance: { include: BILLING_CASH_INCLUDE } },
  },
  factures: {
    orderBy: { dateEmission: 'asc' },
    include: {
      lignes: true,
      paiements: {
        include: { mouvementFinance: { include: BILLING_CASH_INCLUDE } },
        orderBy: { datePaiement: 'asc' },
      },
      imputationsProvision: {
        where: ACTIVE_IMPUTATION_WHERE,
        select: {
          id: true,
          provisionId: true,
          factureId: true,
          montant: true,
          dateImputation: true,
        },
      },
      provisions: { select: { id: true, montant: true, factureId: true } },
    },
  },
  provisions: {
    orderBy: { datePaiement: 'asc' },
    include: {
      imputations: {
        where: ACTIVE_IMPUTATION_WHERE,
        orderBy: { dateImputation: 'asc' },
        select: {
          createdBy: { select: { id: true, name: true } },
          id: true,
          factureId: true,
          montant: true,
          dateImputation: true,
        },
      },
      mouvementFinance: { include: BILLING_CASH_INCLUDE },
    },
  },
} satisfies Prisma.DossierInclude;
const OLD_CLIENT_INCLUDE = {
  dossiers: {
    orderBy: { createdAt: 'asc' },
    include: {
      factures: { include: BILLING_INVOICE_INCLUDE },
      provisions: { include: BILLING_PROVISION_INCLUDE },
      fraisOuverture: {
        include: { mouvementFinance: { include: BILLING_CASH_INCLUDE } },
      },
    },
  },
} satisfies Prisma.ClientInclude;
const ledgerOf = (dossier: unknown) =>
  text(
    readDossierFinance({
      ...(dossier as DossierFinanceInput),
      client: { id: 'c', nom: 'c' },
    }),
  );

// ------------------------------------------------------------------------- independent oracle
/** Totals of one dossier from the raw tables (clean data: XOF accounts, movements consistent with their record). */
const ORACLE_DOSSIER = `SELECT
  (SELECT COALESCE(SUM(f."montantTTC"), 0) FROM "Facture" f WHERE f."dossierId" = $1 AND f."statut" <> 'BROUILLON')::text AS "totalFacture",
  (SELECT COALESCE(SUM(p."montant"), 0) FROM "Paiement" p JOIN "Facture" f ON f."id" = p."factureId" JOIN "MouvementFinance" m ON m."id" = p."mouvementFinanceId"
     WHERE f."dossierId" = $1 AND NOT EXISTS (SELECT 1 FROM "MouvementFinance" r WHERE r."contrePasseMouvementId" = m."id"))::text AS "totalPaiements",
  (SELECT COALESCE(SUM(v."montant"), 0) FROM "Provision" v JOIN "MouvementFinance" m ON m."id" = v."mouvementFinanceId"
     WHERE v."dossierId" = $1 AND NOT EXISTS (SELECT 1 FROM "MouvementFinance" r WHERE r."contrePasseMouvementId" = m."id"))::text AS "totalProvisionsEncaissees",
  (SELECT COALESCE(SUM(i."montant"), 0) FROM "ImputationProvision" i JOIN "Provision" v ON v."id" = i."provisionId" WHERE v."dossierId" = $1 AND i."active" IS TRUE)::text AS "totalProvisionsImputees",
  (SELECT COALESCE(SUM(GREATEST(f."montantTTC"
     - COALESCE((SELECT SUM(p."montant") FROM "Paiement" p JOIN "MouvementFinance" m ON m."id" = p."mouvementFinanceId"
         WHERE p."factureId" = f."id" AND NOT EXISTS (SELECT 1 FROM "MouvementFinance" r WHERE r."contrePasseMouvementId" = m."id")), 0)
     - COALESCE((SELECT SUM(i."montant") FROM "ImputationProvision" i WHERE i."factureId" = f."id" AND i."active" IS TRUE), 0), 0)), 0)
     FROM "Facture" f WHERE f."dossierId" = $1 AND f."statut" <> 'BROUILLON')::text AS "resteAPayer"`;
type OracleTotals = {
  totalFacture: string;
  totalPaiements: string;
  totalProvisionsEncaissees: string;
  totalProvisionsImputees: string;
  resteAPayer: string;
};
const oracle = async (dossierId: string) =>
  (await prisma.$queryRawUnsafe<OracleTotals[]>(ORACLE_DOSSIER, dossierId))[0];
type Montants = Record<string, string | null>;
const ledgerMontants = async (dossierId: string) =>
  (
    (await dossiers.getLivrePaiements(dossierId, COMPTABLE, await acctId())) as unknown as {
      consolidation: { montants: Montants };
    }
  ).consolidation.montants;
const clientMontants = async (client: string) =>
  (
    (await clients.getLivrePaiements(client, {}, u.principal)) as unknown as {
      montants: Montants;
    }
  ).montants;

let main: Awaited<ReturnType<typeof unit>>;
before(async () => {
  const user = (role: string, name: string) =>
    prisma.user.create({
      data: {
        name,
        email: `${name}-${randomUUID()}@f0472c.test`,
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
      designationReference: 'F0472C',
    },
  });
  clientId = (
    await prisma.client.create({
      data: {
        nom: 'Client F04.7.2c',
        email: 'client@f0472c.test',
        telephone: '+225 01',
      },
    })
  ).id;
  const account = async (nom: string, type: string, moyens: string[]) =>
    (
      await prisma.caisse.create({
        data: {
          nom,
          type: type as never,
          devise: 'XOF',
          soldeInitial: '1000000.00',
          moyensOperation: moyens as never,
        },
      })
    ).id;
  acc.bank = await account('Banque F04.7.2c', 'BANCAIRE', [
    'VIREMENT',
    'CHEQUE',
  ]);
  acc.cash = await account('Caisse F04.7.2c', 'ESPECES', ['ESPECES']);
  acc.dormant = await account('Compte fermé F04.7.2c', 'BANCAIRE', [
    'VIREMENT',
  ]);
  main = await unit();
  await unit();
  await prisma.caisse.update({
    where: { id: acc.dormant },
    data: { active: false },
  });
});
after(async () => {
  await prisma.$disconnect();
});

test('Descripteurs de modèles = catalogue PostgreSQL (toutes les colonnes, décimaux = numeric, dates = timestamp)', async () => {
  for (const [name, model] of Object.entries(TREE_MODELS)) {
    const columns = await prisma.$queryRawUnsafe<
      { column_name: string; data_type: string }[]
    >(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = $1`,
      model.table,
    );
    assert.deepEqual(
      [...model.fields].sort(),
      columns.map((c) => c.column_name).sort(),
      `${name} : colonnes`,
    );
    assert.deepEqual(
      [...model.decimals].sort(),
      columns
        .filter((c) => c.data_type === 'numeric')
        .map((c) => c.column_name)
        .sort(),
      `${name} : décimaux`,
    );
    assert.deepEqual(
      [...model.dates].sort(),
      columns
        .filter((c) => c.data_type.startsWith('timestamp'))
        .map((c) => c.column_name)
        .sort(),
      `${name} : dates`,
    );
  }
});

test('Oracle ancien arbre : findAll / findOne identiques (texte JSON, ordre des clés) pour chaque facture, filtre dossier, historique des retraits', async () => {
  const old = await prisma.facture.findMany({
    orderBy: { createdAt: 'desc' },
    include: BILLING_INVOICE_INCLUDE,
  });
  assert.equal(
    text(await factures.findAll(undefined, await acctId())),
    text(old.map(serializeBillingInvoice)),
  );
  for (const row of old) {
    const history = (
      await readWithdrawnImputations(prisma, { factureIds: [row.id] })
    ).map(serializeImputationHistory);
    assert.equal(
      text(await factures.findOne(row.id, await acctId())),
      text({
        ...serializeBillingInvoice(row),
        imputationsProvisionRetirees: history,
        // DEV-04.4 — display-rate correction history (none in this suite), read independently.
        correctionsTauxAffichage: await prisma.factureCorrectionTauxAffichage.findMany({ where: { factureId: row.id } }),
      }),
      row.numero,
    );
  }
  const listed = json({
    all: await factures.findAll(undefined, await acctId()),
    one: await factures.findAll(main.dossier, await acctId()),
  });
  const ofDossier = (listed.all as Row[]).filter(
    (row) => row.dossierId === main.dossier,
  );
  assert.equal(
    text(listed.one),
    text(ofDossier),
    'filtre dossierId = sous-liste, même ordre',
  );
  assert.deepEqual(await factures.findAll('inexistant', await acctId()), []);
  await assert.rejects(
    factures.findOne('inexistante', await acctId()),
    (e: { getStatus: () => number }) => e.getStatus() === 404,
  );
  const detail = json(await factures.findOne(main.partial, await acctId()));
  assert.equal(
    (detail.imputationsProvisionRetirees as Row[]).length,
    1,
    'imputation retirée visible dans l’historique',
  );
  assert.equal(
    (detail.paiements as Row[]).filter((p) => p.annule).length,
    1,
    'règlement annulé conservé',
  );
});

test('Oracle anciens livres : client et dossier identiques à l’ancienne lecture Prisma pour chaque dossier et chaque client', async () => {
  const other = (
    await prisma.client.create({ data: { nom: 'Client sans dossier' } })
  ).id;
  for (const client of [clientId, other]) {
    const old = await prisma.client.findUniqueOrThrow({
      where: { id: client },
      include: OLD_CLIENT_INCLUDE,
    });
    const fresh = (await readClientLedger(prisma, client))!;
    assert.deepEqual(fresh.client, {
      id: old.id,
      nom: old.nom,
      email: old.email,
      telephone: old.telephone,
    });
    assert.deepEqual(
      fresh.dossiers.map((d) => [d.id, d.reference]),
      old.dossiers.map((d) => [d.id, d.reference]),
      'mêmes dossiers, même ordre',
    );
    assert.equal(
      fresh.dossiers.map(ledgerOf).join('|'),
      old.dossiers.map(ledgerOf).join('|'),
      'consolidation identique par dossier',
    );
    const answer = await measure(() => clients.getLivrePaiements(client, {}, u.principal));
    // DEV-08 — one targeted statement + the withdrawn-imputation history (same snapshot).
    assert.ok(answer.total >= 1 && answer.total <= 9, `client : ${answer.total} requêtes`);
  }
  for (const dossier of await prisma.dossier.findMany({
    select: { id: true },
  })) {
    const old = await prisma.dossier.findUniqueOrThrow({
      where: { id: dossier.id },
      include: OLD_DOSSIER_INCLUDE,
    });
    const fresh = json(await dossiers.getLivrePaiements(dossier.id, COMPTABLE, await acctId()));
    assert.equal(text(fresh.consolidation), ledgerOf(old), dossier.id);
    assert.equal(
      text(fresh.dossier),
      text(json({ id: old.id, reference: old.reference, client: old.client })),
    );
  }
  await assert.rejects(
    clients.getLivrePaiements('inexistant', {}, u.principal),
    (e: { getStatus: () => number }) => e.getStatus() === 404,
  );
  await assert.rejects(
    dossiers.getLivrePaiements('inexistant', COMPTABLE, await acctId()),
    (e: { getStatus: () => number }) => e.getStatus() === 404,
  );
});

test('Oracle indépendant (SQL brut) : facturé, règlements, provisions encaissées, imputées, reste dû ; livre client = Σ des dossiers', async () => {
  for (const dossier of [main.dossier, main.direct]) {
    const expected = await oracle(dossier);
    const got = await ledgerMontants(dossier);
    for (const key of Object.keys(expected) as (keyof OracleTotals)[])
      assert.equal(got[key], money(expected[key]), `${dossier} ${key}`);
  }
  const all = await prisma.dossier.findMany({
    where: { clientId },
    select: { id: true },
  });
  const per = await Promise.all(all.map((d) => ledgerMontants(d.id)));
  const sum = (key: string) =>
    per
      .reduce((total, row) => total.plus(row[key] ?? 0), new Prisma.Decimal(0))
      .toFixed(2);
  const client = await clientMontants(clientId);
  assert.equal(client.totalFacture, sum('totalFacture'));
  assert.equal(client.totalPaiements, sum('totalPaiements'));
  assert.equal(client.totalProvisions, sum('totalProvisionsEncaissees'));
  assert.equal(client.totalProvisionsImputees, sum('totalProvisions'));
  assert.equal(client.solde, sum('resteAPayer'));
  assert.ok(new Prisma.Decimal(client.solde ?? '0').greaterThan(0));
});

test('Requêtes : 1 instruction ciblée par circuit (+ historique des retraits via imputation-history.ts), objectifs respectés, 0 concurrente, indépendant du volume', async () => {
  const runs = async () => ({
    one: await measure(async () => factures.findOne(main.partial, await acctId())),
    all: await measure(async () => factures.findAll(undefined, await acctId())),
    client: await measure(() => clients.getLivrePaiements(clientId, {}, u.principal)),
    dossier: await measure(async () =>
      dossiers.getLivrePaiements(main.dossier, COMPTABLE, await acctId()),
    ),
  });
  const small = await runs();
  await unit();
  await unit();
  const large = await runs();
  for (const [label, run] of [
    ['petit', small],
    ['grand', large],
  ] as const) {
    // Target statement counts (F04.7.2c) and composition: ONE targeted statement (WITH "inv" / "dos") and,
    // for the detail and the dossier ledger, the Prisma reads of the withdrawn-imputation history only.
    const targets: Record<string, number> = {
      // PERM-03.4: +1 statement each — the actor (role, activity, principal) is read from the database on every call.
      one: 11,
      all: 11,
      client: 18,
      dossier: 13,
    };
    const withHistory = new Set(['one', 'dossier', 'client']);
    for (const [name, m] of Object.entries(run)) {
      assert.ok(
        m.total <= targets[name],
        `${label} ${name} : ${m.total} requêtes`,
      );
      assert.equal(m.overlaps, 0, `${label} ${name}`);
      const targeted = m.texts.filter((t) =>
        /^WITH "(inv|dos)"|^SELECT .*AS "client"|^SELECT q\."dossier"/s.test(t),
      );
      assert.equal(
        targeted.length,
        1,
        `${label} ${name} : une instruction ciblée`,
      );
      // DEV-04.4 — the invoice detail adds exactly ONE statement: its display-rate correction history.
      const displayRates = m.texts.filter((t) => /"FactureCorrectionTauxAffichage"/.test(t));
      assert.equal(displayRates.length, name === 'one' ? 1 : 0, `${label} ${name} : historique des taux d’affichage`);
      const others = m.texts.filter((t) => !targeted.includes(t) && !displayRates.includes(t));
      if (!withHistory.has(name))
        // PERM-03.4: nothing but the actor / authorization statements (User, InvitationAuthority, dossier scope) besides the targeted one.
        assert.ok(others.every((t) => /"public"\."(User|InvitationAuthority|Dossier|DossierCollaborateur)"/.test(t)), `${label} ${name} : ${others.length} autres`);
      else {
        assert.ok(
          others.length <= 9, // PERM-03.2/03.4 : + lecture de l’acteur, du principal et de la portée financière du dossier
          `${label} ${name} : historique ${others.length}`,
        );
        assert.ok(
          others.every((t) =>
            /"public"\."(ImputationProvision|Facture|Provision|User|InvitationAuthority|Dossier|DossierCollaborateur)"/.test(t),
          ),
          `${label} ${name} : historique uniquement`,
        );
        assert.ok(
          others.some((t) => /"ImputationProvision"\."active" IS NULL/.test(t)),
          `${label} ${name} : lecture des retraits`,
        );
      }
    }
  }
  assert.equal(
    large.one.total,
    small.one.total,
    'détail : nombre de requêtes indépendant du volume',
  );
  assert.equal(
    large.dossier.total,
    small.dossier.total,
    'livre dossier : nombre de requêtes indépendant du volume',
  );
  assert.ok(
    (json({ v: large.all.result }).v as Row[]).length >
      (json({ v: small.all.result }).v as Row[]).length,
  );
});

test('Permissions : refus du livre dossier sans aucune requête ; garde financière inchangée sur factures et livre client', async () => {
  // PERM-03.4: the decision is the central authorization's (actor read from the database): principal/accountant read the
  // ledger; a profile without finance right, or an unassigned lawyer, never gets it (403 or 404) and reads no financial table.
  for (const role of ROLES) {
    const allowed = role === 'COMPTABLE' || role === 'AVOCAT';
    const roleUser = role === 'AVOCAT' ? u.principal : await roleUserId(prisma, role);
    const m = await measure(async () =>
      dossiers.getLivrePaiements(main.dossier, role, roleUser).then(
        () => 'ok',
        (e: { getStatus: () => number }) => e.getStatus(),
      ),
    );
    if (allowed) assert.equal(m.result, 'ok', role);
    else {
      assert.ok([403, 404].includes(m.result as number), `${role} : ${String(m.result)}`);
      assert.equal(m.texts.filter((t) => /"Paiement"|"Facture"|"Provision"|"MouvementFinance"/.test(t) && !/"Dossier"/.test(t)).length, 0, `${role} : aucune lecture financière`);
    }
  }
  assert.equal(
    await dossiers
      .getLivrePaiements(main.dossier, undefined)
      .catch((e: { getStatus: () => number }) => e.getStatus()),
    401,
  );
  const guards = (target: object) =>
    (Reflect.getMetadata('__guards__', target) as unknown[] | undefined) ?? [];
  assert.ok(
    guards(FacturesController).includes(FinancialDataGuard),
    'garde sur tout le contrôleur factures',
  );
  assert.ok(
    guards(
      Object.getOwnPropertyDescriptor(
        ClientsController.prototype,
        'getLivrePaiements',
      )!.value as object,
    ).includes(FinancialDataGuard),
    'garde sur le livre client',
  );
  const guard = new FinancialDataGuard(authzFor(db));
  for (const role of ROLES) {
    const user = await prisma.user.create({
      data: {
        name: `g-${role}`,
        email: `g-${role}-${randomUUID()}@f0472c.test`,
        passwordHash: 'x',
        role,
      },
    });
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ user: { id: user.id } }),
        getResponse: () => ({ setHeader: () => undefined }),
      }),
    } as unknown as ExecutionContext;
    const expected =
      financePermissions.canViewFinance(role) &&
      financePermissions.canViewCaisses(role);
    const outcome = await guard.canActivate(context).then(
      () => true,
      () => false,
    );
    assert.equal(outcome, expected, role);
  }
});

test('Double comptage et précision : règlement, provision, imputation, retrait, annulation ; décimaux exacts', async () => {
  const dossier = await newDossier();
  const target = await invoice(dossier, [
    { description: 'Contrôle', quantite: 1, prixUnitaire: 3000 },
  ]);
  const read = async () => {
    const m = await ledgerMontants(dossier);
    return {
      paiements: m.totalPaiements,
      provisions: m.totalProvisionsEncaissees,
      imputees: m.totalProvisionsImputees,
      encaisse: m.totalEncaisse,
      reste: m.resteAPayer,
    };
  };
  const start = await read();
  const payment = await pay(target, 250.55);
  const afterPayment = await read();
  assert.equal(
    afterPayment.paiements,
    new Prisma.Decimal(start.paiements!).plus('250.55').toFixed(2),
    'règlement compté une fois',
  );
  assert.equal(
    afterPayment.reste,
    new Prisma.Decimal(start.reste!).minus('250.55').toFixed(2),
  );
  const prov = await provision(dossier, 1000);
  const afterProvision = await read();
  assert.equal(
    afterProvision.provisions,
    new Prisma.Decimal(afterPayment.provisions!).plus(1000).toFixed(2),
  );
  assert.equal(
    afterProvision.encaisse,
    new Prisma.Decimal(afterPayment.encaisse!).plus(1000).toFixed(2),
    'provision encaissée une fois',
  );
  const imputation = await impute(prov, target, 700);
  const afterImputation = await read();
  assert.equal(
    afterImputation.encaisse,
    afterProvision.encaisse,
    'imputation : aucun encaissement supplémentaire',
  );
  assert.equal(
    afterImputation.reste,
    new Prisma.Decimal(afterProvision.reste!).minus(700).toFixed(2),
  );
  await withdraw(prov, imputation);
  assert.deepEqual(await read(), afterProvision, 'retrait : retour exact');
  await cancel('PAIEMENT', payment);
  const afterCancel = await read();
  assert.equal(
    afterCancel.paiements,
    start.paiements,
    'règlement annulé exclu des totaux',
  );
  // Exact decimals at the capacity of the columns (Decimal 14,2): inserted directly, read back exactly.
  const big = await prisma.facture.create({
    data: {
      numero: `F0472C-MAX-${randomUUID().slice(0, 6)}`,
      statut: 'BROUILLON',
      dossierId: dossier,
      clientId,
      dateEcheance: new Date('2999-12-31T00:00:00.000Z'),
      montantHT: '999999999999.99',
      tauxTVA: '0.00',
      montantTVA: '0.00',
      montantTTC: '999999999999.99',
    },
  });
  await prisma.ligneFacture.create({
    data: {
      factureId: big.id,
      type: 'HONORAIRES',
      description: 'Capacité',
      quantite: '1.00',
      prixUnitaire: '999999999999.99',
      montant: '999999999999.99',
    },
  });
  const detail = json(await factures.findOne(big.id, await acctId()));
  assert.equal(detail.montantTTCExact, '999999999999.99');
  assert.equal((detail.lignes as Row[])[0].montantExact, '999999999999.99');
});

test('Écritures concurrentes : chaque lecture est cohérente (une instruction = un instantané), aucune erreur', async () => {
  const dossier = await newDossier();
  const target = await invoice(dossier, [
    { description: 'Concurrence', quantite: 1, prixUnitaire: 10000 },
  ]);
  const writer = (async () => {
    for (let index = 0; index < 8; index++) await pay(target, 100 + index);
  })();
  const pause = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const reads = Array.from({ length: 10 }, async (_, index) => {
    await pause(index * 30);
    return {
      detail: json(await factures.findOne(target, await acctId())),
      ledger: json(await dossiers.getLivrePaiements(dossier, COMPTABLE, await acctId())),
    };
  });
  const [results] = await Promise.all([Promise.all(reads), writer]);
  for (const { detail, ledger } of results) {
    const payments = detail.paiements as Row[];
    const sum = payments
      .reduce(
        (total, p) => total.plus(p.montantExact as string),
        new Prisma.Decimal(0),
      )
      .toFixed(2);
    assert.equal(
      money(detail.totalPaiements as number),
      sum,
      'total = Σ des règlements lus dans le même instantané',
    );
    assert.equal(
      money(detail.solde as number),
      new Prisma.Decimal(detail.montantTTCExact as string)
        .minus(sum)
        .toFixed(2),
    );
    const invoiceRow = ((ledger.consolidation as Row).factures as Row[]).find(
      (row) => row.id === target,
    )!;
    const listed = (invoiceRow.paiements as Row[])
      .reduce(
        (total, p) => total.plus(p.montant as string),
        new Prisma.Decimal(0),
      )
      .toFixed(2);
    assert.equal(
      invoiceRow.montantRegle,
      listed,
      'livre : réglé = Σ des règlements du même instantané',
    );
    assert.equal(
      invoiceRow.resteAPayer,
      new Prisma.Decimal(invoiceRow.montantTTC as string)
        .minus(listed)
        .toFixed(2),
    );
  }
  console.log(
    '# états distincts observés :',
    new Set(results.map((r) => (r.detail.paiements as Row[]).length)).size,
  );
});

test('Plans d’exécution : lignes et factures lues en une passe (boucles = 1), quel que soit le circuit', async () => {
  const plans: [string, string, string | null][] = [
    ['liste', INVOICE_LIST_SQL, null],
    ['détail', INVOICE_TREE_SQL, main.partial],
    ['livre client', CLIENT_LEDGER_SQL, clientId],
    ['livre dossier', DOSSIER_LEDGER_SQL, main.dossier],
  ];
  for (const [name, sql, param] of plans) {
    const lines = (
      await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
        `EXPLAIN (ANALYZE, BUFFERS OFF) ${sql}`,
        param,
      )
    ).map((row) => row['QUERY PLAN']);
    const scans = lines.filter((line) => /on "LigneFacture"/.test(line));
    assert.ok(scans.length >= 1, `${name} : lignes lues`);
    // A full scan is executed at most once (never once per invoice / per dossier); "never executed" is allowed.
    for (const scan of scans)
      assert.match(
        scan,
        /loops=1\)|never executed/,
        `${name} : ${scan.trim()}`,
      );
    for (const scan of lines.filter((line) =>
      /Seq Scan on "Facture"/.test(line),
    ))
      assert.match(
        scan,
        /loops=1\)|never executed/,
        `${name} : ${scan.trim()}`,
      );
  }
});
