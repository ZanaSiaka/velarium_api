// FINANCE F04.7.2e.1 — write circuits (invoice creation, invoice payment, provision creation, movement
// cancellation) on a REAL PostgreSQL (disposable local cluster). NEVER Neon. Deterministic interleavings through the
// barriers of the instrumented pool; a writer blocked on a lock is observed through pg_stat_activity.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-7-2e1-integration.pg.ts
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
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import {
  PROVISION_RESULT_INCLUDE,
  ProvisionsService,
} from '../src/modules/provisions/provisions.service';
import { TARGET_INCLUDE } from '../src/modules/finance/finance-cancellation.service';
import {
  readCancellationTarget,
  readProvisionResult,
} from '../src/common/finance/billing-tree-read';
import {
  createInstrumentedPool,
  measure,
  Statement,
} from './helpers/instrumented-pool';

import { authzFor } from './helpers/authz';
import { roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');
type Row = Record<string, unknown>;
type HttpError = {
  getStatus?: () => number;
  getResponse?: () => unknown;
  message?: string;
};
type Outcome =
  | { ok: true; value: Row }
  | { ok: false; status: number | null; code: string | null; message: string };

const instrumented = createInstrumentedPool(process.env.DATABASE_URL, 16);
const prisma = new PrismaClient({ adapter: new PrismaPg(instrumented.pool) });
const observer = new Client({ connectionString: process.env.DATABASE_URL });

/** Services on a given client (the failing variant uses a client whose journal writes fail once). */
function servicesOf(client: PrismaClient) {
  const db = client;
  const activityLog = new ActivityLogService(db);
  const cancellationPermissions = new FinanceCancellationPermissionService(db, authzFor(db));
  return {
    finance: new FinanceService(db, activityLog, authzFor(db)),
    factures: new FacturesService(db, activityLog, authzFor(db)),
    provisions: new ProvisionsService(db, cancellationPermissions, authzFor(db)),
    cancellations: new FinanceCancellationService(db, activityLog, cancellationPermissions),
  };
}
const { finance, factures, provisions, cancellations } = servicesOf(prisma);

const COMPTABLE = 'COMPTABLE' as Role;
const u = { comptable: '', principal: '' };
const acc = { bank: '', bank2: '' };
let clientId = '';
const json = (value: unknown): Row => JSON.parse(JSON.stringify(value)) as Row;
const outcome = (promise: Promise<unknown>): Promise<Outcome> =>
  promise.then(
    (value) => ({ ok: true as const, value: json(value) }),
    (error: unknown) => {
      const e = error as HttpError;
      return {
        ok: false as const,
        status: e.getStatus?.() ?? null,
        code:
          (e.getResponse?.() as { code?: string } | undefined)?.code ?? null,
        message: e.message ?? String(error),
      };
    },
  );
const failed = (o: Outcome) => (o.ok ? null : o);
/** Id of a service answer whose type is a union (first answer or replay). */
const idOf = (value: unknown) => (value as { id: string }).id;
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
const openHolds: ReturnType<typeof instrumented.hold>[] = [];
const holdUntil = (predicate: (s: Statement) => boolean) => {
  const hold = instrumented.hold(predicate);
  openHolds.push(hold);
  return hold;
};
afterEach(() => {
  for (const hold of openHolds.splice(0)) hold.release();
});
const ctest = (name: string, fn: () => Promise<void>): void => {
  void test(name, { timeout: 120_000 }, fn);
};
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

const newDossier = async () =>
  (
    await prisma.dossier.create({
      data: {
        reference: `F0472E1-${randomUUID().slice(0, 8)}`,
        clientId,
        avocatResponsableId: u.principal,
        natureAffaire: 'Conseil',
        typeDossier: 'CIVIL',
      },
    })
  ).id;
const invoiceDto = (dossierId: string, ht = 1000) => ({
  dossierId,
  dateEcheance: '2999-12-31',
  lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: ht }],
});
const createInvoice = async (dossierId: string, ht = 1000) =>
  (await factures.create(invoiceDto(dossierId, ht), u.comptable, randomUUID()))
    .id;
const payDto = (montant: number, caisseId = acc.bank) =>
  ({
    montant,
    caisseId,
    moyenPaiement: 'VIREMENT',
    datePaiement: '2026-11-20',
  }) as never;
const provisionDto = (dossierId: string, montant: number) =>
  ({
    dossierId,
    montant,
    caisseId: acc.bank,
    moyenPaiement: 'VIREMENT',
    datePaiement: '2026-11-20',
  }) as never;
const manual = async (
  type: 'ENTREE' | 'SORTIE',
  montant: number,
  caisseId = acc.bank,
) =>
  (
    await finance.createManualMouvement(
      {
        type,
        montant,
        categorie: type === 'ENTREE' ? 'DEPOT' : 'FOURNITURES',
        source: type === 'ENTREE' ? 'AUTRE' : 'ACHAT',
        sourceLibelle: 'Test',
        caisseId,
        moyenPaiement: 'VIREMENT',
        date: '2026-11-20',
      } as never,
      u.comptable,
      COMPTABLE,
      randomUUID(),
    )
  ).id;
const transfer = async (from: string, to: string, montant: number) =>
  (
    await finance.createManualMouvement(
      {
        type: 'TRANSFERT',
        montant,
        categorie: 'AUTRE',
        caisseId: from,
        caisseDestinationId: to,
        date: '2026-11-20',
      } as never,
      u.comptable,
      COMPTABLE,
      randomUUID(),
    )
  ).id;
const cancelMovement = (id: string, key = randomUUID()) =>
  cancellations.cancel(
    {
      cible: 'MOUVEMENT',
      cibleId: id,
      motif: 'Annulation concurrente de contrôle',
    } as never,
    u.comptable,
    key,
  );
const balance = async (caisseId: string) => {
  const rows = json({ v: await finance.findCaisses(COMPTABLE, await acctId()) }).v as Row[];
  return rows.find((row) => row.id === caisseId)!.soldeExact as string;
};
const settled = async (factureId: string) => {
  const detail = json(await factures.findOne(factureId, await acctId()));
  return {
    totalRegle: detail.totalRegle as number,
    ttc: Number(detail.montantTTCExact),
    statut: detail.statut as string,
    calcule: (detail.montants as Row).statutCalcule as string | null,
  };
};
const counts = async () => ({
  factures: await prisma.facture.count(),
  paiements: await prisma.paiement.count(),
  provisions: await prisma.provision.count(),
  recus: await prisma.recuEncaissement.count(),
  mouvements: await prisma.mouvementFinance.count(),
  annulations: await prisma.annulationFinanciere.count(),
  journal: await prisma.activityLog.count(),
});

before(async () => {
  await observer.connect();
  const user = (role: string, name: string) =>
    prisma.user.create({
      data: {
        name,
        email: `${name}-${randomUUID()}@f0472e1.test`,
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
      designationReference: 'F0472E1',
    },
  });
  clientId = (
    await prisma.client.create({ data: { nom: 'Client F04.7.2e.1' } })
  ).id;
  const account = async (nom: string, soldeInitial: string) =>
    (
      await prisma.caisse.create({
        data: {
          nom,
          type: 'BANCAIRE',
          devise: 'XOF',
          soldeInitial,
          moyensOperation: ['VIREMENT', 'CHEQUE'],
        },
      })
    ).id;
  acc.bank = await account('Banque A', '1000000.00');
  acc.bank2 = await account('Banque B', '0.00');
});
after(async () => {
  await observer.end();
  await prisma.$disconnect();
});

// ------------------------------------------------------------------------------- no concurrent statements
ctest(
  'Aucune requête concurrente : création, rejeu et refus des 4 circuits (une connexion, tout dans la transaction)',
  async () => {
    const dossier = await newDossier();
    const invKey = randomUUID(),
      payKey = randomUUID(),
      provKey = randomUUID(),
      cancelKey = randomUUID();
    const invoice = await measure(instrumented, () =>
      factures.create(invoiceDto(dossier, 5000) as never, u.comptable, invKey),
    );
    const invoiceId = invoice.value.id;
    const movement = await manual('ENTREE', 123.45);
    // PERM-03.4: budgets +2 statements — the central authorization reads the actor (account + principal) on every call.
    const runs: [string, () => Promise<unknown>, number][] = [
      [
        'facture : rejeu',
        () => factures.create(invoiceDto(dossier, 5000), u.comptable, invKey),
        17,
      ],
      [
        'règlement : création',
        () => factures.addPaiement(invoiceId, payDto(100), u.comptable, payKey),
        22,
      ],
      [
        'règlement : rejeu',
        () => factures.addPaiement(invoiceId, payDto(100), u.comptable, payKey),
        22,
      ],
      [
        'règlement : surpaiement refusé',
        () =>
          factures
            .addPaiement(
              invoiceId,
              payDto(9_999_999),
              u.comptable,
              randomUUID(),
            )
            .catch(() => 'refusé'),
        22,
      ],
      [
        'provision : création',
        () =>
          provisions.create(provisionDto(dossier, 700), u.comptable, provKey),
        18,
      ],
      [
        'provision : rejeu',
        () =>
          provisions.create(provisionDto(dossier, 700), u.comptable, provKey),
        18,
      ],
      [
        'annulation : aperçu',
        () => cancellations.preview('MOUVEMENT', movement, u.comptable),
        17,
      ],
      ['annulation : mouvement', () => cancelMovement(movement, cancelKey), 20],
      ['annulation : rejeu', () => cancelMovement(movement, cancelKey), 20],
      [
        'annulation : déjà annulée refusée',
        () => cancelMovement(movement).catch(() => 'refusé'),
        17,
      ],
    ];
    assert.deepEqual(
      [invoice.overlaps, invoice.connections],
      [0, 1],
      'facture : création',
    );
    assert.ok(
      invoice.total <= 16, // PERM-03.4: +1 (actor read from the database)
      `facture : création ${invoice.total} requêtes`,
    );
    for (const [name, work, limit] of runs) {
      const m = await measure(instrumented, work);
      assert.equal(m.overlaps, 0, `${name} : ${m.overlaps} concurrentes`);
      assert.ok(
        m.total <= limit,
        `${name} : ${m.total} requêtes (cible ${limit})`,
      );
      if (!name.includes('aperçu'))
        assert.equal(m.inTx, m.total, `${name} : tout dans la transaction`);
    }
  },
);

// -------------------------------------------------------------------------------------- invoice creation
ctest(
  'Créations simultanées de factures : numéros distincts et consécutifs, aucune collision',
  async () => {
    const dossier = await newDossier();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        outcome(
          factures.create(
            invoiceDto(dossier) as never,
            u.comptable,
            randomUUID(),
          ),
        ),
      ),
    );
    const numbers = results.map((r) =>
      r.ok ? (r.value.numero as string) : `refus ${r.status}`,
    );
    for (const r of results)
      assert.ok(
        r.ok || (r.status === 409 && r.code === 'CONFLIT_CONCURRENCE'),
        JSON.stringify(failed(r)),
      );
    const created = numbers.filter((n) => !n.startsWith('refus'));
    assert.equal(new Set(created).size, created.length, 'numéros uniques');
    const sequence = created
      .map((n) => Number(n.split('-').pop()))
      .sort((a, b) => a - b);
    for (let i = 1; i < sequence.length; i++)
      assert.equal(
        sequence[i],
        sequence[i - 1] + 1,
        `numéros consécutifs : ${created.join(', ')}`,
      );
  },
);

// --------------------------------------------------------------------------------------- invoice payment
ctest(
  'Règlements simultanés d’une même facture : jamais de surpaiement (le second est refusé après le premier)',
  async () => {
    const dossier = await newDossier();
    const target = await createInvoice(dossier, 100); // TTC 118
    const hold = holdUntil((s) =>
      s.text.startsWith('INSERT INTO "public"."Paiement"'),
    );
    const first = outcome(
      factures.addPaiement(target, payDto(80), u.comptable, randomUUID()),
    );
    await bounded(hold.reached, 'barrière');
    const second = outcome(
      factures.addPaiement(target, payDto(80), u.comptable, randomUUID()),
    );
    await lockWaiters(1);
    hold.release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.ok, true, JSON.stringify(failed(a)));
    assert.deepEqual(
      [failed(b)?.status, failed(b)?.message],
      [400, 'Le paiement dépasse le reste à payer de la facture.'],
    );
    const state = await settled(target);
    assert.ok(state.totalRegle <= state.ttc, 'aucun surpaiement');
    assert.equal(state.totalRegle, 80);
    assert.equal(
      await prisma.paiement.count({ where: { factureId: target } }),
      1,
      'aucun double encaissement',
    );
  },
);

ctest(
  'Règlement concurrent d’une annulation de règlement : statut stocké = statut calculé, solde exact',
  async () => {
    const dossier = await newDossier();
    const target = await createInvoice(dossier, 1000);
    const firstKey = randomUUID();
    await factures.addPaiement(target, payDto(300), u.comptable, firstKey);
    const hold = holdUntil((s) =>
      s.text.startsWith('INSERT INTO "public"."AnnulationFinanciere"'),
    );
    const cancelling = outcome(
      cancellations.cancel(
        {
          cible: 'PAIEMENT',
          cibleId: `invoice-payment-${firstKey}`,
          motif: 'Annulation pendant un règlement',
        } as never,
        u.comptable,
        randomUUID(),
      ),
    );
    await bounded(hold.reached, 'barrière');
    const paying = outcome(
      factures.addPaiement(target, payDto(200), u.comptable, randomUUID()),
    );
    await lockWaiters(1);
    hold.release();
    const [c, p] = await Promise.all([cancelling, paying]);
    assert.ok(c.ok && p.ok, JSON.stringify([failed(c), failed(p)]));
    const state = await settled(target);
    assert.deepEqual(
      [state.totalRegle, state.statut],
      [200, state.calcule ?? state.statut],
    );
  },
);

ctest(
  'Règlement concurrent d’une imputation : le total réglé ne dépasse jamais le TTC',
  async () => {
    const dossier = await newDossier();
    const target = await createInvoice(dossier, 100); // TTC 118
    const prov = (
      await provisions.create(
        provisionDto(dossier, 500),
        u.comptable,
        randomUUID(),
      )
    ).id;
    const hold = holdUntil((s) =>
      s.text.startsWith('INSERT INTO "public"."Paiement"'),
    );
    const paying = outcome(
      factures.addPaiement(target, payDto(70), u.comptable, randomUUID()),
    );
    await bounded(hold.reached, 'barrière');
    const imputing = outcome(
      provisions.createImputation(
        prov,
        { factureId: target, montant: 70 },
        u.comptable,
        randomUUID(),
      ),
    );
    await lockWaiters(1);
    hold.release();
    const [p, i] = await Promise.all([paying, imputing]);
    assert.equal(p.ok, true, JSON.stringify(failed(p)));
    assert.equal(i.ok, false, 'l’imputation dépasserait le reste dû');
    assert.ok(
      [400, 409, 422].includes(failed(i)!.status ?? 0),
      JSON.stringify(failed(i)),
    );
    const state = await settled(target);
    assert.ok(state.totalRegle <= state.ttc);
  },
);

// -------------------------------------------------------------------------------------- provision creation
ctest(
  'Provisions simultanées : reçus distincts et consécutifs, un mouvement et un reçu par provision',
  async () => {
    const dossier = await newDossier();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        outcome(
          provisions.create(
            provisionDto(dossier, 100 + i),
            u.comptable,
            randomUUID(),
          ),
        ),
      ),
    );
    for (const r of results)
      assert.ok(
        r.ok || (r.status === 409 && r.code === 'CONFLIT_CONCURRENCE'),
        JSON.stringify(failed(r)),
      );
    const created = results.filter((r): r is { ok: true; value: Row } => r.ok);
    const receipts = created.map(
      (r) =>
        ((r.value.mouvementFinance as Row).recuEncaissement as Row)
          .numero as string,
    );
    assert.equal(
      new Set(receipts).size,
      receipts.length,
      'numéros de reçu uniques',
    );
    const sequence = receipts
      .map((n) => Number(n.split('-').pop()))
      .sort((a, b) => a - b);
    for (let i = 1; i < sequence.length; i++)
      assert.equal(
        sequence[i],
        sequence[i - 1] + 1,
        `reçus consécutifs : ${receipts.join(', ')}`,
      );
    for (const r of created)
      assert.equal(
        await prisma.recuEncaissement.count({
          where: {
            mouvementFinanceId: (r.value.mouvementFinance as Row).id as string,
          },
        }),
        1,
      );
  },
);

// -------------------------------------------------------------------------------------- movement cancellation
ctest(
  'Annulations simultanées d’un même mouvement (clés différentes) : une seule contre-passation, refus conformes',
  async () => {
    const movement = await manual('ENTREE', 250);
    const before = await counts();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => outcome(cancelMovement(movement))),
    );
    assert.equal(
      results.filter((r) => r.ok).length,
      1,
      JSON.stringify(results.map(failed)),
    );
    for (const r of results.filter((x) => !x.ok))
      assert.ok(
        failed(r)!.status === 409 &&
          ['DEJA_ANNULEE', 'CONFLIT_CONCURRENCE'].includes(
            failed(r)!.code ?? '',
          ),
        JSON.stringify(failed(r)),
      );
    const afterCounts = await counts();
    assert.deepEqual(
      [
        afterCounts.annulations - before.annulations,
        afterCounts.mouvements - before.mouvements,
        afterCounts.journal - before.journal,
      ],
      [1, 1, 1],
    );
  },
);

ctest(
  'Transfert concurrent de l’annulation d’un transfert : aucun solde négatif',
  async () => {
    const c = (
      await prisma.caisse.create({
        data: {
          nom: 'Banque C',
          type: 'BANCAIRE',
          devise: 'XOF',
          soldeInitial: '0.00',
          moyensOperation: ['VIREMENT'],
        },
      })
    ).id;
    const b = (
      await prisma.caisse.create({
        data: {
          nom: `Banque B2 ${randomUUID().slice(0, 4)}`,
          type: 'BANCAIRE',
          devise: 'XOF',
          soldeInitial: '0.00',
          moyensOperation: ['VIREMENT'],
        },
      })
    ).id;
    const original = await transfer(acc.bank, b, 1000);
    const hold = holdUntil((s) =>
      s.text.startsWith('INSERT INTO "public"."AnnulationFinanciere"'),
    );
    const cancelling = outcome(cancelMovement(original));
    await bounded(hold.reached, 'barrière');
    const moving = outcome(transfer(b, c, 900).then((id) => ({ id })));
    await lockWaiters(1);
    hold.release();
    const [x, y] = await Promise.all([cancelling, moving]);
    assert.equal(x.ok, true, JSON.stringify(failed(x)));
    assert.deepEqual(
      [failed(y)?.status, failed(y)?.message],
      [400, 'Le solde du compte source est insuffisant pour ce transfert.'],
    );
    assert.ok(
      new Prisma.Decimal(await balance(b)).greaterThanOrEqualTo(0),
      'solde jamais négatif',
    );
    assert.equal(await balance(b), '0.00');
  },
);

// ---------------------------------------------------------------------------------------------- idempotence
ctest(
  'Rejeux simultanés avec une même clé (4 circuits) : une écriture, réponses identiques, un journal',
  async () => {
    const dossier = await newDossier();
    const target = await createInvoice(dossier, 5000);
    const movement = await manual('ENTREE', 77);
    const cases: [string, () => Promise<unknown>, () => Promise<number>][] =
      (() => {
        const invKey = randomUUID(),
          payKey = randomUUID(),
          provKey = randomUUID(),
          cancelKey = randomUUID();
        return [
          [
            'facture',
            () => factures.create(invoiceDto(dossier, 10), u.comptable, invKey),
            () => prisma.facture.count({ where: { id: `invoice-${invKey}` } }),
          ],
          [
            'règlement',
            () => factures.addPaiement(target, payDto(10), u.comptable, payKey),
            () =>
              prisma.paiement.count({
                where: { id: `invoice-payment-${payKey}` },
              }),
          ],
          [
            'provision',
            () =>
              provisions.create(
                provisionDto(dossier, 10),
                u.comptable,
                provKey,
              ),
            () =>
              prisma.provision.count({ where: { id: `provision-${provKey}` } }),
          ],
          [
            'annulation',
            () => cancelMovement(movement, cancelKey),
            () =>
              prisma.annulationFinanciere.count({
                where: { mouvementOrigineId: movement },
              }),
          ],
        ];
      })();
    for (const [name, work, written] of cases) {
      const journal = await prisma.activityLog.count();
      const results = await Promise.all(
        Array.from({ length: 4 }, () => outcome(work())),
      );
      assert.ok(
        results.every((r) => isDeepStrictEqual(r, results[0])) && results[0].ok,
        `${name} : ${JSON.stringify(results.map(failed))}`,
      );
      assert.equal(await written(), 1, `${name} : une seule écriture`);
      assert.equal(
        (await prisma.activityLog.count()) - journal,
        1,
        `${name} : un seul journal`,
      );
    }
  },
);

ctest(
  'Échec après une écriture intermédiaire (4 circuits) : rollback intégral, aucun journal partiel, rejeu sans doublon',
  async () => {
    const dossier = await newDossier();
    const target = await createInvoice(dossier, 5000);
    const movement = await manual('ENTREE', 55);
    let failNext = false;
    const failing = prisma.$extends({
      query: {
        activityLog: {
          create({ args, query }) {
            if (failNext) {
              failNext = false;
              return Promise.reject(new Error('journal indisponible (simulé)'));
            }
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    const broken = servicesOf(failing);
    const invKey = randomUUID(),
      payKey = randomUUID(),
      provKey = randomUUID(),
      cancelKey = randomUUID();
    const cases: [
      string,
      (s: ReturnType<typeof servicesOf>) => Promise<unknown>,
    ][] = [
      [
        'facture',
        (s) => s.factures.create(invoiceDto(dossier, 20), u.comptable, invKey),
      ],
      [
        'règlement',
        (s) => s.factures.addPaiement(target, payDto(20), u.comptable, payKey),
      ],
      [
        'provision',
        (s) =>
          s.provisions.create(provisionDto(dossier, 20), u.comptable, provKey),
      ],
      [
        'annulation',
        (s) =>
          s.cancellations.cancel(
            {
              cible: 'MOUVEMENT',
              cibleId: movement,
              motif: 'Annulation après échec simulé',
            } as never,
            u.comptable,
            cancelKey,
          ),
      ],
    ];
    for (const [name, work] of cases) {
      const start = await counts();
      failNext = true;
      const failure = await outcome(work(broken));
      assert.equal(
        failure.ok,
        false,
        `${name} : l’échec simulé doit interrompre l’opération`,
      );
      assert.match(failed(failure)!.message, /journal indisponible/);
      assert.deepEqual(
        await counts(),
        start,
        `${name} : rollback intégral (aucune ligne, aucun journal)`,
      );
      const first = await outcome(
        work({ finance, factures, provisions, cancellations }),
      );
      const replay = await outcome(
        work({ finance, factures, provisions, cancellations }),
      );
      assert.ok(
        first.ok && isDeepStrictEqual(first, replay),
        `${name} : ${JSON.stringify([failed(first), failed(replay)])}`,
      );
      const end = await counts();
      assert.equal(
        end.journal - start.journal,
        1,
        `${name} : un seul journal après rejeu`,
      );
    }
  },
);

// ---------------------------------------------------------------------------------------- oracles (old includes)
ctest(
  'Oracles : lecteurs ciblés = anciens includes Prisma (cible d’annulation, réponse de provision), texte JSON identique',
  async () => {
    const dossier = await newDossier();
    const target = await createInvoice(dossier, 3000);
    const prov = (
      await provisions.create(
        provisionDto(dossier, 900),
        u.comptable,
        randomUUID(),
      )
    ).id;
    const kept = idOf(
      await provisions.createImputation(
        prov,
        { factureId: target, montant: 100 },
        u.comptable,
        randomUUID(),
      ),
    );
    const withdrawn = idOf(
      await provisions.createImputation(
        prov,
        { factureId: await createInvoice(dossier, 500), montant: 50 },
        u.comptable,
        randomUUID(),
      ),
    );
    await provisions.withdrawImputation(
      prov,
      withdrawn,
      u.comptable,
      { motif: 'Retrait pour l’oracle des lecteurs' },
      randomUUID(),
    );
    assert.ok(kept);
    for (const id of (
      await prisma.provision.findMany({ select: { id: true } })
    ).map((row) => row.id)) {
      const old = await prisma.provision.findUniqueOrThrow({
        where: { id },
        include: PROVISION_RESULT_INCLUDE,
      });
      assert.equal(
        JSON.stringify(await readProvisionResult(prisma, id)),
        JSON.stringify(old),
        `provision ${id}`,
      );
    }
    const cancelledEntry = await manual('ENTREE', 12);
    await cancelMovement(cancelledEntry);
    await transfer(acc.bank, acc.bank2, 3);
    for (const id of (
      await prisma.mouvementFinance.findMany({ select: { id: true } })
    ).map((row) => row.id)) {
      const old = await prisma.mouvementFinance.findUniqueOrThrow({
        where: { id },
        include: TARGET_INCLUDE,
      });
      assert.equal(
        JSON.stringify(await readCancellationTarget(prisma, id)),
        JSON.stringify(old),
        `mouvement ${id}`,
      );
    }
    assert.equal(await readProvisionResult(prisma, 'inexistante'), null);
    assert.equal(await readCancellationTarget(prisma, 'inexistant'), null);
  },
);
