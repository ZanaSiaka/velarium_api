// FINANCE F04.7.2d — independent tests of the statement instrumentation (test/helpers/instrumented-pool.ts) on a
// REAL PostgreSQL (disposable local cluster). NEVER Neon. Every expected number is known by construction.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-7-2d-instrumentation.pg.ts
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

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { PoolClient, QueryResult } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { treasuryTransaction } from '../src/common/finance/treasury';
import { createInstrumentedPool, measure } from './helpers/instrumented-pool';

const instrumented = createInstrumentedPool(process.env.DATABASE_URL);
const prisma = new PrismaClient({ adapter: new PrismaPg(instrumented.pool) });
const service = prisma as unknown as PrismaService;
const withTimeout = <T>(promise: Promise<T>, ms: number, label: string) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${label} : blocage (> ${ms} ms)`)),
        ms,
      ),
    ),
  ]);

after(async () => {
  await prisma.$disconnect();
});

void test('Chaque requête est comptée exactement une fois : pool.query, pool.connect() promesse, pool.connect(callback), query(callback)', async () => {
  const viaPoolQuery = await measure(instrumented, () =>
    instrumented.pool.query('SELECT 1 AS "a"'),
  );
  assert.deepEqual(
    [viaPoolQuery.total, viaPoolQuery.connections, viaPoolQuery.begins],
    [1, 1, 0],
  );

  const viaPromise = await measure(instrumented, async () => {
    const client = await instrumented.pool.connect();
    try {
      await client.query('SELECT 1');
      await client.query({ text: 'SELECT $1::int AS "b"', values: [2] });
    } finally {
      client.release();
    }
  });
  assert.deepEqual([viaPromise.total, viaPromise.connections], [2, 1]);

  const viaCallback = await measure(
    instrumented,
    () =>
      new Promise<QueryResult>((resolve, reject) => {
        (
          instrumented.pool as unknown as {
            connect: (
              cb: (
                e: Error | undefined,
                c?: PoolClient,
                done?: () => void,
              ) => void,
            ) => void;
          }
        ).connect((error, client, done) => {
          if (error || !client) return reject(error ?? new Error('no client'));
          (
            client as unknown as {
              query: (
                text: string,
                cb: (e: Error | null, r?: QueryResult) => void,
              ) => void;
            }
          ).query('SELECT 3 AS "c"', (e, r) => {
            done?.();
            if (e || !r) reject(e ?? new Error('no result'));
            else resolve(r);
          });
        });
      }),
  );
  assert.deepEqual(
    [viaCallback.total, viaCallback.connections, viaCallback.value.rows[0]],
    [1, 1, { c: 3 }],
  );

  const failing = await measure(instrumented, () =>
    instrumented.pool.query('SELECT * FROM "TableInexistante"').then(
      () => 'ok',
      () => 'erreur',
    ),
  );
  assert.deepEqual(
    [failing.value, failing.total],
    ['erreur', 1],
    'une requête en échec est comptée une fois et propagée',
  );
});

void test('Prisma : hors transaction et dans une transaction (BEGIN … COMMIT identifiés), ROLLBACK compté', async () => {
  const outside = await measure(instrumented, () => prisma.user.count());
  assert.deepEqual([outside.total, outside.inTx, outside.begins], [1, 0, 0]);
  const inside = await measure(instrumented, () =>
    prisma.$transaction(
      async (tx) => {
        await tx.user.count();
        await tx.caisse.count();
      },
      { isolationLevel: 'RepeatableRead' },
    ),
  );
  assert.deepEqual(
    [
      inside.total,
      inside.inTx,
      inside.begins,
      inside.commits,
      inside.connections,
    ],
    [2, 2, 1, 1, 1],
  );
  assert.ok(inside.statements.every((s) => s.inTransaction));
  const afterCommit = await measure(instrumented, async () => {
    await prisma.$transaction(async (tx) => tx.user.count());
    await prisma.user.count();
  });
  assert.equal(
    afterCommit.statements.filter((s) => s.inTransaction).length,
    1,
    'la requête après COMMIT n’est plus marquée transactionnelle',
  );
  const rolledBack = await measure(instrumented, () =>
    prisma
      .$transaction(async (tx) => {
        await tx.user.count();
        throw new Error('échec voulu');
      })
      .catch(() => 'annulée'),
  );
  assert.deepEqual(
    [rolledBack.value, rolledBack.rollbacks, rolledBack.commits],
    ['annulée', 1, 0],
  );
});

void test('Requêtes concurrentes : détectées sur une même connexion, jamais confondues entre connexions distinctes', async () => {
  const sameClient = await measure(instrumented, async () => {
    const client = await instrumented.pool.connect();
    try {
      await Promise.all([
        client.query('SELECT pg_sleep(0.05)'),
        client.query('SELECT 1'),
      ]);
    } finally {
      client.release();
    }
  });
  assert.deepEqual(
    [sameClient.total, sameClient.overlaps, sameClient.connections],
    [2, 1, 1],
  );
  const twoClients = await measure(instrumented, async () => {
    const [a, b] = await Promise.all([
      instrumented.pool.connect(),
      instrumented.pool.connect(),
    ]);
    try {
      await Promise.all([
        a.query('SELECT pg_sleep(0.05)'),
        b.query('SELECT pg_sleep(0.05)'),
      ]);
    } finally {
      a.release();
      b.release();
    }
  });
  assert.deepEqual(
    [twoClients.total, twoClients.overlaps, twoClients.connections],
    [2, 0, 2],
  );
  const poolParallel = await measure(instrumented, () =>
    Promise.all(Array.from({ length: 6 }, () => prisma.user.count())),
  );
  assert.deepEqual(
    [poolParallel.total, poolParallel.overlaps],
    [6, 0],
    'le pool répartit sur des connexions distinctes',
  );
});

void test('Retries : chaque tentative est une transaction distincte (BEGIN / ROLLBACK), aucune requête perdue ni doublée', async () => {
  let attempts = 0;
  const retried = await measure(instrumented, () =>
    treasuryTransaction(service, async (tx) => {
      attempts++;
      await tx.user.count();
      if (attempts < 3)
        throw Object.assign(new Error('conflit simulé'), { code: 'P2034' });
      return 'ok';
    }),
  );
  assert.deepEqual(
    [
      retried.value,
      attempts,
      retried.begins,
      retried.rollbacks,
      retried.commits,
      retried.total,
    ],
    ['ok', 3, 3, 2, 1, 3],
  );
});

void test('Absence de blocage : 200 requêtes mêlées ; une barrière ne bloque que la requête retenue', async () => {
  const mixed = await measure(instrumented, () =>
    withTimeout(
      Promise.all([
        ...Array.from({ length: 100 }, () =>
          instrumented.pool.query('SELECT 1'),
        ),
        ...Array.from({ length: 50 }, () => prisma.user.count()),
        ...Array.from({ length: 10 }, () =>
          prisma.$transaction(async (tx) => {
            for (let i = 0; i < 5; i++) await tx.user.count();
          }),
        ),
      ]),
      20_000,
      'requêtes mêlées',
    ),
  );
  assert.deepEqual([mixed.total, mixed.overlaps], [200, 0]);
  const hold = instrumented.hold((s) => s.text.includes('/* retenue */'));
  const held = instrumented.pool.query('SELECT 1 /* retenue */');
  await withTimeout(hold.reached, 5_000, 'barrière');
  await withTimeout(
    instrumented.pool.query('SELECT 2'),
    5_000,
    'autre connexion pendant la barrière',
  );
  let done = false;
  void held.then(() => (done = true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(done, false, 'la requête retenue attend la libération');
  hold.release();
  await withTimeout(held, 5_000, 'libération');
});
