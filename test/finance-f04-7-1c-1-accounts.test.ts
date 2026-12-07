// FINANCE F04.7.1c.1 — idempotent creation of financial accounts (node:test, no Jest, no network, no Neon).
// Small in-memory Prisma for the account circuit only: staged writes per transaction, primary-key
// uniqueness (P2002) and rollback on error. Real concurrency: test/finance-f04-7-1c-1-integration.pg.ts.
// Run: node --import tsx --test test/finance-f04-7-1c-1-accounts.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma/client';
import { FinanceService } from '../src/modules/finance/finance.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import {
  IDEMPOTENCY_CONFLICT_CODE,
  IDEMPOTENCY_KEY_REQUIRED_MESSAGE,
} from '../src/common/finance/idempotency';
import {
  accountRequest,
  normalizedMeans,
  readAccountProof,
} from '../src/common/finance/account-idempotency';

import { authzFor } from './helpers/authz';
type Row = Record<string, any>;
const D = (value: string | number) => new Prisma.Decimal(value);

function makeDb() {
  const tables: Record<string, Map<string, Row>> = {
    caisse: new Map(),
    activityLog: new Map(),
    mouvementFinance: new Map(),
  };
  const writes = { caisse: 0, activityLog: 0 };
  let failNextLog = false;
  const tx = (staged: Record<string, Map<string, Row>>) => {
    const read = (model: string) =>
      new Map([...tables[model], ...(staged[model] ?? new Map())]);
    const stage = (model: string) => (staged[model] ??= new Map());
    return {
      caisse: {
        findUnique: async ({ where }: any) => {
          const row = read('caisse').get(where.id);
          return row ? { ...row } : null;
        },
        findMany: async ({ where }: any) =>
          [...read('caisse').values()]
            .filter((row) => !where?.id?.in || where.id.in.includes(row.id))
            .map((row) => ({ ...row })),
        create: async ({ data }: any) => {
          const id = data.id ?? `c${randomUUID()}`;
          if (read('caisse').has(id))
            throw Object.assign(new Error('Unique constraint failed'), {
              code: 'P2002',
            });
          const row = {
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
            id,
            soldeInitial: D(data.soldeInitial),
          };
          stage('caisse').set(id, row);
          writes.caisse++;
          return { ...row };
        },
      },
      user: { findUnique: async ({ where }: any) => ({ id: where.id, role: String(where.id).startsWith('role:') ? String(where.id).slice(5) : 'COMPTABLE', active: true }) },
      invitationAuthority: { findUnique: async () => null },
      mouvementFinance: { groupBy: async () => [] },
      activityLog: {
        findFirst: async ({ where }: any) =>
          [...read('activityLog').values()]
            .filter(
              (row) =>
                row.action === where.action &&
                row.entityType === where.entityType &&
                row.entityId === where.entityId,
            )
            .sort((a, b) => a.seq - b.seq)[0] ?? null,
        create: async ({ data }: any) => {
          if (failNextLog) {
            failNextLog = false;
            throw new Error('journal indisponible');
          }
          const row = {
            id: randomUUID(),
            seq: writes.activityLog++,
            createdAt: new Date(),
            ...data,
            metadata:
              data.metadata === undefined
                ? null
                : JSON.parse(JSON.stringify(data.metadata)),
          };
          stage('activityLog').set(row.id, row);
          return row;
        },
      },
    };
  };
  const prisma: any = {
    user: { findUnique: async ({ where }: any) => ({ id: where.id, role: String(where.id).startsWith('role:') ? String(where.id).slice(5) : 'COMPTABLE', active: true }) },
    invitationAuthority: { findUnique: async () => null },
    $transaction: async (work: (client: any) => Promise<unknown>) => {
      const staged: Record<string, Map<string, Row>> = {};
      const result = await work(tx(staged)); // throws → nothing committed (rollback)
      for (const [model, rows] of Object.entries(staged))
        for (const [id, row] of rows) tables[model].set(id, row);
      return result;
    },
  };
  return {
    prisma,
    tables,
    writes,
    failLog: () => {
      failNextLog = true;
    },
  };
}

function service(db = makeDb()) {
  const prisma = db.prisma;
  const finance = new FinanceService(prisma, new ActivityLogService(prisma), authzFor(prisma));
  return { finance, db };
}
const ACCOUNT = {
  nom: 'Ecobank',
  type: 'BANCAIRE',
  devise: 'xof',
  soldeInitial: 500000,
  institution: 'Ecobank CI',
  moyensOperation: ['VIREMENT', 'CHEQUE'],
} as any;
const KEY = '9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const code = (error: any) =>
  error?.response?.code ?? error?.getResponse?.()?.code;
const conflict = (fn: () => Promise<unknown>, expected: string) =>
  assert.rejects(
    fn,
    (error: any) => error?.status === 409 && code(error) === expected,
  );

// ------------------------------------------------------------------ 1–2 key
test('1–2. Clé UUID v4 obligatoire (stratégie A) : absente, vide ou non v4 → 400, aucune écriture', async () => {
  const { finance, db } = service();
  for (const raw of [
    undefined,
    '',
    'pas-une-cle',
    '3f1c2b8e-4a5d-1e6f-9a7b-1c2d3e4f5a6b',
  ])
    await assert.rejects(
      finance.createCaisse(ACCOUNT, 'u1', 'COMPTABLE' as any, raw),
      (error: any) =>
        error.status === 400 &&
        error.message === IDEMPOTENCY_KEY_REQUIRED_MESSAGE,
    );
  assert.deepEqual([db.tables.caisse.size, db.tables.activityLog.size], [0, 0]);
  // Upper-case key: normalised like every circuit (same intention).
  const created = (await finance.createCaisse(
    ACCOUNT,
    'u1',
    'COMPTABLE' as any,
    KEY.toUpperCase(),
  )) as any;
  assert.equal(created.id, `account-${KEY}`);
});

// ------------------------------------------------------------------ 3–4 creation and replay
test('3. Première création : compte account-<clé>, solde initial dans la colonne (aucun mouvement), journal avec preuve atomique', async () => {
  const { finance, db } = service();
  const created = (await finance.createCaisse(
    ACCOUNT,
    'u1',
    'COMPTABLE' as any,
    KEY,
  )) as any;
  assert.deepEqual(
    [
      created.id,
      created.nom,
      created.devise,
      created.soldeInitialExact,
      created.soldeExact,
      created.rejeu,
    ],
    [`account-${KEY}`, 'Ecobank', 'XOF', '500000.00', '500000.00', false],
  );
  assert.equal(
    db.tables.mouvementFinance.size,
    0,
    'the opening balance is not a movement',
  );
  const [log] = [...db.tables.activityLog.values()];
  assert.deepEqual(
    [log.action, log.entityId, log.userId, log.metadata.soldeInitial],
    ['CAISSE_CREEE', `account-${KEY}`, 'u1', 500000],
  );
  const proof = readAccountProof(log.metadata)!;
  assert.deepEqual(proof.requete, {
    nom: 'Ecobank',
    type: 'BANCAIRE',
    devise: 'XOF',
    soldeInitial: '500000.00',
    institution: 'Ecobank CI',
    identifiant: null,
    titulaire: null,
    moyensOperation: ['CHEQUE', 'VIREMENT'],
    active: true,
  });
  assert.equal(proof.resultat.id, `account-${KEY}`);
});

test('4. Rejeu même clé, mêmes paramètres : résultat historique + état actuel, aucune écriture', async () => {
  const { finance, db } = service();
  const created = (await finance.createCaisse(
    ACCOUNT,
    'u1',
    'COMPTABLE' as any,
    KEY,
  )) as any;
  const replay = (await finance.createCaisse(
    {
      ...ACCOUNT,
      devise: ' XOF ',
      nom: '  Ecobank ',
      moyensOperation: ['CHEQUE', 'VIREMENT', 'CHEQUE'],
    },
    'u1',
    'COMPTABLE' as any,
    KEY,
  )) as any;
  assert.equal(replay.rejeu, true);
  assert.deepEqual(
    [replay.id, replay.nom, replay.soldeInitialExact],
    [created.id, 'Ecobank', '500000.00'],
  );
  assert.equal(replay.etatActuel.id, created.id);
  assert.deepEqual(
    [db.tables.caisse.size, db.tables.activityLog.size, db.writes.caisse],
    [1, 1, 1],
  );
});

// ------------------------------------------------------------------ 5–10 comparison
for (const [label, change] of [
  ['5. montant différent', { soldeInitial: 500000.01 }],
  ['6. type différent', { type: 'EPARGNE' }],
  // 7. (DEV-04.3) a different currency is no longer an idempotency conflict: it is refused before (XOF only), below.
  ['8. moyens différents', { moyensOperation: ['VIREMENT'] }],
  ['nom différent', { nom: 'Ecobank 2' }],
  ['institution différente', { institution: 'Autre' }],
  ['actif différent', { active: false }],
] as const) {
  test(`${label} → 409 CLE_IDEMPOTENCE_REUTILISEE, aucune écriture`, async () => {
    const { finance, db } = service();
    await finance.createCaisse(ACCOUNT, 'u1', 'COMPTABLE' as any, KEY);
    await conflict(
      () =>
        finance.createCaisse(
          { ...ACCOUNT, ...change },
          'u1',
          'COMPTABLE' as any,
          KEY,
        ),
      IDEMPOTENCY_CONFLICT_CODE,
    );
    assert.deepEqual(
      [db.tables.caisse.size, db.tables.activityLog.size],
      [1, 1],
    );
  });
}

test('7. (DEV-04.3) devise autre que XOF → 400, aucune écriture, même avec une clé déjà utilisée ; XOF en minuscules accepté', async () => {
  const { finance, db } = service();
  for (const devise of ['EUR', 'USD', 'FCFA', 'XAF', '']) {
    await assert.rejects(finance.createCaisse({ ...ACCOUNT, devise }, 'u1', 'COMPTABLE' as any, randomUUID()), (e: any) => e.getStatus?.() === 400, devise);
  }
  assert.deepEqual([db.tables.caisse.size, db.tables.activityLog.size], [0, 0]);
  await finance.createCaisse(ACCOUNT, 'u1', 'COMPTABLE' as any, KEY);
  await assert.rejects(finance.createCaisse({ ...ACCOUNT, devise: 'EUR' }, 'u1', 'COMPTABLE' as any, KEY), (e: any) => e.getStatus?.() === 400);
  assert.deepEqual([db.tables.caisse.size, db.tables.activityLog.size], [1, 1]);
  const lower: any = await finance.createCaisse({ ...ACCOUNT, nom: 'Autre', devise: ' xof ' }, 'u1', 'COMPTABLE' as any, randomUUID());
  assert.equal(lower.devise, 'XOF');
});

test('9. Comparaison exacte des montants (décimal, deux places, jamais flottante)', async () => {
  const { finance } = service();
  await finance.createCaisse(
    { ...ACCOUNT, soldeInitial: 0.3 },
    'u1',
    'COMPTABLE' as any,
    KEY,
  );
  const same = (await finance.createCaisse(
    { ...ACCOUNT, soldeInitial: 0.3 },
    'u1',
    'COMPTABLE' as any,
    KEY,
  )) as any;
  assert.equal(same.rejeu, true);
  await conflict(
    () =>
      finance.createCaisse(
        { ...ACCOUNT, soldeInitial: 0.31 },
        'u1',
        'COMPTABLE' as any,
        KEY,
      ),
    IDEMPOTENCY_CONFLICT_CODE,
  );
  await assert.rejects(
    finance.createCaisse(
      { ...ACCOUNT, soldeInitial: 0.305 },
      'u1',
      'COMPTABLE' as any,
      randomUUID(),
    ),
    /deux décimales/,
  );
});

test('10. Normalisation : nom et textes rognés, devise en majuscules, moyens = ensemble (ordre et doublons non significatifs), moyens par défaut résolus', async () => {
  assert.deepEqual(normalizedMeans(['VIREMENT', 'CHEQUE', 'VIREMENT'] as any), [
    'CHEQUE',
    'VIREMENT',
  ]);
  const request = accountRequest({
    nom: 'A',
    type: 'BANCAIRE' as any,
    devise: 'XOF',
    soldeInitial: D('12'),
    institution: null,
    identifiant: null,
    titulaire: null,
    moyensOperation: ['VIREMENT', 'CHEQUE'] as any,
    active: true,
  });
  assert.equal(request.soldeInitial, '12.00');
  const { finance } = service();
  // Omitted means = defaults of the type: the explicit default set is the same intention.
  await finance.createCaisse(
    { nom: 'Banque', type: 'BANCAIRE' } as any,
    'u1',
    'COMPTABLE' as any,
    KEY,
  );
  const explicit = (await finance.createCaisse(
    {
      nom: 'Banque',
      type: 'BANCAIRE',
      moyensOperation: ['CHEQUE', 'VIREMENT'],
      devise: 'xof',
      soldeInitial: 0,
      institution: '   ',
    } as any,
    'u1',
    'COMPTABLE' as any,
    KEY,
  )) as any;
  assert.equal(explicit.rejeu, true);
});

// ------------------------------------------------------------------ 11–12 later changes
test('11–12. Rejeu après modification puis désactivation : intention originale reconnue, rien n’est restauré ni réactivé', async () => {
  const { finance, db } = service();
  await finance.createCaisse(ACCOUNT, 'u1', 'COMPTABLE' as any, KEY);
  const row = db.tables.caisse.get(`account-${KEY}`)!;
  Object.assign(row, {
    nom: 'Ecobank — compte principal',
    moyensOperation: ['VIREMENT'],
    soldeInitial: D('0'),
    active: false,
  }); // later PATCHes
  const replay = (await finance.createCaisse(
    ACCOUNT,
    'u1',
    'COMPTABLE' as any,
    KEY,
  )) as any;
  assert.deepEqual(
    [replay.rejeu, replay.nom, replay.soldeInitialExact],
    [true, 'Ecobank', '500000.00'],
    'historical result',
  );
  assert.deepEqual(
    [
      replay.etatActuel.nom,
      replay.etatActuel.active,
      replay.etatActuel.soldeInitialExact,
    ],
    ['Ecobank — compte principal', false, '0.00'],
    'current state, untouched',
  );
  assert.deepEqual(
    [row.nom, row.active, row.soldeInitial.toFixed(2)],
    ['Ecobank — compte principal', false, '0.00'],
  );
  assert.equal(db.tables.caisse.size, 1);
  // Deleted since (no history, zero balance): the intention is still recognised, never re-created.
  db.tables.caisse.delete(`account-${KEY}`);
  const afterDeletion = (await finance.createCaisse(
    ACCOUNT,
    'u1',
    'COMPTABLE' as any,
    KEY,
  )) as any;
  assert.deepEqual(
    [afterDeletion.rejeu, afterDeletion.etatActuel],
    [true, null],
  );
  assert.equal(
    db.tables.caisse.size,
    0,
    'a deleted account is never re-created by a replay',
  );
});

// ------------------------------------------------------------------ 13–14 permissions, author
test('13. Permission insuffisante : 403 avant toute lecture ou écriture, y compris pour un rejeu', async () => {
  const { finance, db } = service();
  for (const role of ['SECRETARIAT', 'COLLABORATEUR_ASSOCIE', 'JURISTE'])
    await assert.rejects(
      finance.createCaisse(ACCOUNT, `role:${role}`, role as any, KEY),
      (error: any) => error.status === 403,
    );
  await finance.createCaisse(ACCOUNT, 'u1', 'COMPTABLE' as any, KEY);
  await assert.rejects(
    finance.createCaisse(ACCOUNT, 'role:SECRETARIAT', 'SECRETARIAT' as any, KEY),
    (error: any) => error.status === 403,
    'replay never bypasses permissions',
  );
  assert.equal(db.tables.caisse.size, 1);
});

test('14. Rejeu par un autre utilisateur : 409 CLE_IDEMPOTENCE_REUTILISEE, aucune donnée du compte renvoyée', async () => {
  const { finance } = service();
  await finance.createCaisse(ACCOUNT, 'u1', 'COMPTABLE' as any, KEY);
  await assert.rejects(
    finance.createCaisse(ACCOUNT, 'u2', 'AVOCAT' as any, KEY),
    (error: any) => {
      assert.equal(error.status, 409);
      assert.equal(code(error), IDEMPOTENCY_CONFLICT_CODE);
      assert.doesNotMatch(
        JSON.stringify(error.getResponse()),
        /Ecobank|500000/,
      );
      return true;
    },
  );
});

// ------------------------------------------------------------------ 15 historical result unavailable
test('15. Preuve absente ou illisible : 409 RESULTAT_HISTORIQUE_INDISPONIBLE, rien deviné depuis l’état actuel, rien créé', async () => {
  const { finance, db } = service();
  await finance.createCaisse(ACCOUNT, 'u1', 'COMPTABLE' as any, KEY);
  const [log] = [...db.tables.activityLog.values()];
  log.metadata = { nom: 'Ecobank' }; // proof removed or legacy row
  await conflict(
    () => finance.createCaisse(ACCOUNT, 'u1', 'COMPTABLE' as any, KEY),
    'RESULTAT_HISTORIQUE_INDISPONIBLE',
  );
  db.tables.activityLog.clear(); // journal missing, account present
  await conflict(
    () => finance.createCaisse(ACCOUNT, 'u1', 'COMPTABLE' as any, KEY),
    'RESULTAT_HISTORIQUE_INDISPONIBLE',
  );
  log.metadata = { idempotence: { version: 2, requete: {}, resultat: {} } };
  db.tables.activityLog.set(log.id, log);
  db.tables.caisse.clear(); // account deleted AND unreadable proof
  await conflict(
    () => finance.createCaisse(ACCOUNT, 'u1', 'COMPTABLE' as any, KEY),
    'RESULTAT_HISTORIQUE_INDISPONIBLE',
  );
  assert.equal(db.tables.caisse.size, 0);
});

// ------------------------------------------------------------------ 16 codes + atomicity
test('16. Codes métier transmis ; échec de journalisation → aucun compte (atomicité) ; clés différentes et paramètres identiques → deux comptes légitimes', async () => {
  const { finance, db } = service();
  db.failLog();
  await assert.rejects(
    finance.createCaisse(ACCOUNT, 'u1', 'COMPTABLE' as any, KEY),
    /journal indisponible/,
  );
  assert.deepEqual(
    [db.tables.caisse.size, db.tables.activityLog.size],
    [0, 0],
    'no partial creation',
  );
  const first = (await finance.createCaisse(
    ACCOUNT,
    'u1',
    'COMPTABLE' as any,
    KEY,
  )) as any;
  const second = (await finance.createCaisse(
    ACCOUNT,
    'u1',
    'COMPTABLE' as any,
    randomUUID(),
  )) as any;
  assert.notEqual(first.id, second.id);
  assert.equal(
    db.tables.caisse.size,
    2,
    'two legitimate intentions, same name allowed (no name constraint exists)',
  );
  await conflict(
    () =>
      finance.createCaisse(
        { ...ACCOUNT, soldeInitial: 1 },
        'u1',
        'COMPTABLE' as any,
        KEY,
      ),
    IDEMPOTENCY_CONFLICT_CODE,
  );
});
