// FINANCE F04.7.1c.1 — idempotent creation of financial accounts on a REAL PostgreSQL (disposable local
// cluster). NEVER Neon. Every scenario checks the database state directly.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-7-1c-1-integration.pg.ts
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
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { readAccountProof } from '../src/common/finance/account-idempotency';
import { authzFor } from './helpers/authz';
import { roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');

const PARALLEL = 8;
const prisma = new PrismaService();
const finance = new FinanceService(prisma, new ActivityLogService(prisma), authzFor(prisma));
const u = { comptable: '', avocat: '' };
let legacyId = '';
let legacyBefore: unknown = null;

const json = (value: unknown) => JSON.parse(JSON.stringify(value));
const money = (value: unknown) => new Prisma.Decimal(String(value)).toFixed(2);
const status = (e: any) => e?.getStatus?.();
const code = (e: any) => e?.getResponse?.()?.code;
const create = (
  dto: Record<string, unknown>,
  key: string,
  actor = u.comptable,
  role = 'COMPTABLE',
) => finance.createCaisse(dto as any, actor, role as any, key) as Promise<any>;
const accountRows = (id: string) => prisma.caisse.count({ where: { id } });
const creationLogs = (id: string) =>
  prisma.activityLog.count({ where: { action: 'CAISSE_CREEE', entityId: id } });
const movements = (id: string) =>
  prisma.mouvementFinance.count({
    where: { OR: [{ caisseId: id }, { caisseDestinationId: id }] },
  });
const dbRow = async (id: string) =>
  json(await prisma.caisse.findUnique({ where: { id } }));
const ECOBANK = {
  nom: 'Ecobank',
  type: 'BANCAIRE',
  devise: 'XOF',
  soldeInitial: 500000,
  institution: 'Ecobank CI',
  moyensOperation: ['VIREMENT', 'CHEQUE'],
};

before(async () => {
  u.comptable = (
    await prisma.user.create({
      data: {
        name: 'Comptable',
        email: `c-${randomUUID()}@f0471c.test`,
        passwordHash: 'x',
        role: 'COMPTABLE' as any,
      },
    })
  ).id;
  u.avocat = (
    await prisma.user.create({
      data: {
        name: 'Avocat',
        email: `a-${randomUUID()}@f0471c.test`,
        passwordHash: 'x',
        role: 'AVOCAT' as any,
      },
    })
  ).id;
  // Historical account (cuid id, created before F04.7.1c.1): must stay untouched.
  legacyId = (
    await prisma.caisse.create({
      data: {
        nom: 'Caisse historique',
        type: 'ESPECES' as any,
        devise: 'XOF',
        soldeInitial: '1250.50',
        moyensOperation: ['ESPECES' as any],
      },
    })
  ).id;
  legacyBefore = await dbRow(legacyId);
});
after(async () => {
  assert.deepEqual(
    await dbRow(legacyId),
    legacyBefore,
    'historical account untouched',
  );
  await prisma.$disconnect();
});

test('Création avec solde initial nul et positif : compte account-<clé>, solde dans la colonne, aucun mouvement, un seul journal avec preuve', async () => {
  for (const soldeInitial of [0, 500000.25]) {
    const key = randomUUID();
    const created = await create({ ...ECOBANK, soldeInitial }, key);
    const id = `account-${key}`;
    assert.deepEqual(
      [
        created.id,
        created.rejeu,
        created.soldeInitialExact,
        created.soldeExact,
      ],
      [id, false, soldeInitial.toFixed(2), soldeInitial.toFixed(2)],
    );
    const row = await dbRow(id);
    assert.deepEqual(
      [
        row.nom,
        row.devise,
        money(row.soldeInitial),
        row.active,
        [...row.moyensOperation].sort(),
      ],
      ['Ecobank', 'XOF', soldeInitial.toFixed(2), true, ['CHEQUE', 'VIREMENT']],
    );
    assert.deepEqual([await movements(id), await creationLogs(id)], [0, 1]);
    const log = await prisma.activityLog.findFirst({
      where: { action: 'CAISSE_CREEE', entityId: id },
    });
    assert.equal(log!.userId, u.comptable);
    assert.equal(
      readAccountProof(log!.metadata)!.requete.soldeInitial,
      soldeInitial.toFixed(2),
    );
    assert.equal(
      (await finance.findCaisse(id, 'COMPTABLE' as any, undefined, undefined, await acctId())).soldeExact,
      soldeInitial.toFixed(2),
      'readable through the consultation endpoint',
    );
  }
});

test(`Concurrence : ${PARALLEL} requêtes simultanées, même clé, mêmes paramètres → un seul compte, un seul journal ; les autres rejouent (ou CONFLIT_CONCURRENCE, sans écriture)`, async () => {
  const key = randomUUID();
  const id = `account-${key}`;
  const results = await Promise.allSettled(
    Array.from({ length: PARALLEL }, () => create(ECOBANK, key)),
  );
  const ok = results
    .filter((r) => r.status === 'fulfilled')
    .map((r) => (r as PromiseFulfilledResult<any>).value);
  const failed = results
    .filter((r) => r.status === 'rejected')
    .map((r) => (r as PromiseRejectedResult).reason);
  for (const error of failed)
    assert.deepEqual(
      [status(error), code(error)],
      [409, 'CONFLIT_CONCURRENCE'],
      String(error?.message),
    );
  assert.ok(ok.length >= 1);
  assert.equal(
    ok.filter((r) => r.rejeu === false).length,
    1,
    'exactly one real creation',
  );
  for (const result of ok) assert.equal(result.id, id);
  assert.deepEqual(
    [await accountRows(id), await creationLogs(id), await movements(id)],
    [1, 1, 0],
  );
  const retry = await create(ECOBANK, key); // a client whose answer was a conflict retries with the same key
  assert.deepEqual(
    [retry.rejeu, await accountRows(id), await creationLogs(id)],
    [true, 1, 1],
  );
  console.log(
    `  concurrence même clé : ${ok.length} succès (1 création + ${ok.length - 1} rejeux), ${failed.length} CONFLIT_CONCURRENCE`,
  );
});

test(`Concurrence : ${PARALLEL} requêtes simultanées, même clé, paramètres différents → un seul compte, conforme à UNE des demandes ; les autres 409 sans écriture`, async () => {
  const key = randomUUID();
  const id = `account-${key}`;
  const requests = Array.from({ length: PARALLEL }, (_, index) => ({
    ...ECOBANK,
    soldeInitial: 1000 + index,
  }));
  const results = await Promise.allSettled(
    requests.map((dto) => create(dto, key)),
  );
  const created = results
    .filter((r) => r.status === 'fulfilled')
    .map((r) => (r as PromiseFulfilledResult<any>).value);
  for (const r of results)
    if (r.status === 'rejected')
      assert.ok(
        ['CLE_IDEMPOTENCE_REUTILISEE', 'CONFLIT_CONCURRENCE'].includes(
          code(r.reason),
        ),
        String(r.reason?.message),
      );
  assert.ok(
    created.length <= 1,
    'at most one success: the others are different requests',
  );
  const rows = await accountRows(id);
  assert.ok(rows <= 1);
  assert.equal(
    await creationLogs(id),
    rows,
    'account and proof always together',
  );
  if (rows === 1) {
    const row = await dbRow(id);
    assert.ok(
      requests.some(
        (dto) => dto.soldeInitial.toFixed(2) === money(row.soldeInitial),
      ),
    );
    if (created.length === 1)
      assert.equal(created[0].soldeInitialExact, money(row.soldeInitial));
  } else assert.equal(created.length, 0, 'no success without an account');
  console.log(
    `  concurrence paramètres différents : ${created.length} succès, ${rows} compte`,
  );
});

test('Rejeu après perte de la réponse, après modification puis désactivation : intention reconnue, rien de modifié, soldes et consultation cohérents', async () => {
  const key = randomUUID();
  const id = `account-${key}`;
  await create({ ...ECOBANK, soldeInitial: 0 }, key); // response "lost"
  const lost = await create({ ...ECOBANK, soldeInitial: 0 }, key);
  assert.equal(lost.rejeu, true);
  // Later modifications (no history: name, means and even the opening balance may change), then deactivation.
  await finance.updateCaisse(
    id,
    {
      nom: 'Ecobank — principal',
      moyensOperation: ['VIREMENT'],
      soldeInitial: 75000,
    } as any,
    u.comptable,
    'COMPTABLE' as any,
  );
  await finance.updateCaisse(
    id,
    { soldeInitial: 0 } as any,
    u.comptable,
    'COMPTABLE' as any,
  );
  await finance.updateCaisse(
    id,
    { active: false } as any,
    u.comptable,
    'COMPTABLE' as any,
  );
  const before = await dbRow(id);
  const logsBefore = await prisma.activityLog.count({
    where: { entityId: id },
  });
  const dashboardBefore = json(await finance.findCaisses('COMPTABLE' as any, await acctId()));
  const replay = await create({ ...ECOBANK, soldeInitial: 0 }, key);
  assert.deepEqual(
    [replay.rejeu, replay.nom, replay.active],
    [true, 'Ecobank', true],
    'historical result',
  );
  assert.deepEqual(
    [
      replay.etatActuel.nom,
      replay.etatActuel.active,
      replay.etatActuel.moyensOperation,
    ],
    ['Ecobank — principal', false, ['VIREMENT']],
    'current state',
  );
  assert.deepEqual(
    await dbRow(id),
    before,
    'nothing restored, nothing reactivated, nothing overwritten',
  );
  assert.equal(
    await prisma.activityLog.count({ where: { entityId: id } }),
    logsBefore,
    'no log written by a replay',
  );
  assert.deepEqual(
    json(await finance.findCaisses('COMPTABLE' as any, await acctId())),
    dashboardBefore,
    'balances unchanged',
  );
  // Same key, different parameters, after modification: still a conflict on the ORIGINAL request.
  await assert.rejects(
    create({ ...ECOBANK, nom: 'Ecobank — principal', soldeInitial: 0 }, key),
    (e: any) => code(e) === 'CLE_IDEMPOTENCE_REUTILISEE',
  );
});

test('Rejeu après mouvements : solde initial jamais dupliqué ; rejeu après suppression : jamais recréé', async () => {
  const key = randomUUID();
  const id = `account-${key}`;
  await create(ECOBANK, key);
  await finance.createManualMouvement(
    {
      type: 'ENTREE',
      montant: 1000,
      categorie: 'DEPOT',
      source: 'AUTRE',
      sourceLibelle: 'Apport',
      caisseId: id,
      moyenPaiement: 'VIREMENT',
    } as any,
    u.comptable,
    'COMPTABLE' as any,
    randomUUID(),
  );
  const replay = await create(ECOBANK, key);
  assert.deepEqual(
    [replay.soldeExact, replay.etatActuel.soldeExact],
    ['500000.00', '501000.00'],
    'historical vs current balance',
  );
  assert.equal(
    (await finance.findCaisse(id, 'COMPTABLE' as any, undefined, undefined, await acctId())).soldeExact,
    '501000.00',
    'opening balance counted once',
  );
  assert.deepEqual([await accountRows(id), await movements(id)], [1, 1]);
  // Deletion (no history, zero balance) then replay.
  const zeroKey = randomUUID();
  const zeroId = `account-${zeroKey}`;
  await create({ ...ECOBANK, soldeInitial: 0 }, zeroKey);
  await finance.deleteCaisse(zeroId, u.comptable, 'COMPTABLE' as any);
  const afterDeletion = await create({ ...ECOBANK, soldeInitial: 0 }, zeroKey);
  assert.deepEqual(
    [afterDeletion.rejeu, afterDeletion.etatActuel],
    [true, null],
  );
  assert.equal(await accountRows(zeroId), 0, 'never re-created');
});

test('Autre utilisateur et permission insuffisante : aucun accès, aucune écriture', async () => {
  const key = randomUUID();
  await create(ECOBANK, key);
  await assert.rejects(
    create(ECOBANK, key, u.avocat, 'AVOCAT'),
    (e: any) =>
      status(e) === 403 && // PERM-03.4: authorization first, the idempotency key of someone else is never revealed
      !JSON.stringify(e.getResponse()).includes('Ecobank CI'),
  );
  await assert.rejects(
    create(ECOBANK, randomUUID(), u.avocat, 'AVOCAT'),
    (e: any) => status(e) === 403,
  );
  assert.equal(await accountRows(`account-${key}`), 1);
});

test('Échec transactionnel simulé (journal impossible : auteur inexistant) → aucune création partielle ; la même clé reste utilisable', async () => {
  const key = randomUUID();
  const id = `account-${key}`;
  await assert.rejects(create(ECOBANK, key, `absent-${randomUUID()}`));
  assert.deepEqual(
    [await accountRows(id), await creationLogs(id)],
    [0, 0],
    'account and log rolled back together',
  );
  const created = await create(ECOBANK, key);
  assert.equal(created.rejeu, false);
  assert.deepEqual([await accountRows(id), await creationLogs(id)], [1, 1]);
});

test('Clés différentes, paramètres identiques → deux comptes légitimes (aucune contrainte de nom existante)', async () => {
  const a = await create(ECOBANK, randomUUID());
  const b = await create(ECOBANK, randomUUID());
  assert.notEqual(a.id, b.id);
  assert.deepEqual([await accountRows(a.id), await accountRows(b.id)], [1, 1]);
});

test('Clé absente → 400, aucune écriture', async () => {
  const count = await prisma.caisse.count();
  await assert.rejects(
    finance.createCaisse(
      ECOBANK as any,
      u.comptable,
      'COMPTABLE' as any,
      undefined,
    ),
    (e: any) => status(e) === 400,
  );
  assert.equal(await prisma.caisse.count(), count);
});
