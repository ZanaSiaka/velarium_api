// FINANCE F03 — idempotency of financial creations (node:test, no Jest, no network, no Neon).
// In-memory Prisma with per-transaction staging, primary-key uniqueness across concurrent
// transactions (P2002) and rollback on error. It is NOT a proof of PostgreSQL concurrency: see
// test/finance-f03-integration.pg.ts for the real database check.
// Run: node --import tsx --test test/finance-f03-idempotency.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma/client';
import { FinanceService } from '../src/modules/finance/finance.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { INVOICE_TREE_SQL, PROVISION_RESULT_SQL } from '../src/common/finance/billing-tree-read';
import { FacturesService } from '../src/modules/factures/factures.service';
import { IDEMPOTENCY_CONFLICT_MESSAGE, IDEMPOTENCY_KEY_REQUIRED_MESSAGE } from '../src/common/finance/idempotency';
import { authzFor } from './helpers/authz';

const D = (value: string | number) => new Prisma.Decimal(value);
const tick = () => new Promise(resolve => setImmediate(resolve));
type Row = Record<string, any>;

/** Minimal transactional store: committed tables + staged writes per transaction. */
class Store {
  tables: Record<string, Map<string, Row>> = {};
  pending = new Map<string, string>(); // "model:id" → transaction token
  commits = 0;
  table(model: string) { return (this.tables[model] ??= new Map()); }
  count(model: string) { return this.table(model).size; }
  rows(model: string) { return [...this.table(model).values()]; }
}

function uniqueViolation(model: string) {
  return Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { modelName: model, target: ['id'] } });
}

function makePrisma(store: Store) {
  let txSeq = 0;
  // Like PostgreSQL REPEATABLE READ/SERIALIZABLE: a transaction reads the snapshot taken at its start
  // (plus its own writes); uniqueness is checked against live committed and in-flight rows.
  const client = (token: string, staged: Map<string, Map<string, Row>>, snapshot: Record<string, Map<string, Row>>) => {
    const read = (model: string) => new Map([...(snapshot[model] ?? new Map()), ...(staged.get(model) ?? new Map())]);
    const relations = (model: string, row: Row | undefined): Row | null => {
      if (!row) return null;
      const all = (m: string) => [...read(m).values()];
      if (model === 'mouvementFinance') return { ...row,
        caisse: read('caisse').get(row.caisseId) ?? null, caisseDestination: row.caisseDestinationId ? read('caisse').get(row.caisseDestinationId) ?? null : null,
        user: { id: row.userId, name: 'U', email: 'u@test' }, dossier: row.dossierId ? read('dossier').get(row.dossierId) ?? null : null,
        paiement: all('paiement').find(p => p.mouvementFinanceId === row.id) ?? null, provision: all('provision').find(p => p.mouvementFinanceId === row.id) ?? null,
        fraisOuvertureDossier: null, recuEncaissement: all('recuEncaissement').find(r => r.mouvementFinanceId === row.id) ?? null };
      if (model === 'provision') return { ...row, imputations: [], facture: null, dossier: read('dossier').get(row.dossierId) ?? null,
        mouvementFinance: relations('mouvementFinance', read('mouvementFinance').get(row.mouvementFinanceId)) };
      if (model === 'paiement') return { ...row, mouvementFinance: relations('mouvementFinance', read('mouvementFinance').get(row.mouvementFinanceId)) };
      // Prisma returns Decimal for every Decimal column, whatever was written.
      if (model === 'facture') return { ...row, tauxTVA: D(row.tauxTVA), client: { id: row.clientId, nom: 'Client' }, dossier: read('dossier').get(row.dossierId) ?? null,
        lignes: all('ligneFacture').filter(l => l.factureId === row.id),
        paiements: all('paiement').filter(p => p.factureId === row.id).map(p => relations('paiement', p)),
        provisions: [], imputationsProvision: [], fraisOuvertureDossier: null };
      return { ...row };
    };
    const insert = (model: string, data: Row) => {
      const id = data.id ?? `${model}-${randomUUID()}`;
      const owner = store.pending.get(`${model}:${id}`);
      if (store.table(model).has(id) || (owner && owner !== token)) throw uniqueViolation(model);
      store.pending.set(`${model}:${id}`, token);
      const row = { createdAt: new Date(), updatedAt: new Date(), ...data, id };
      if (!staged.has(model)) staged.set(model, new Map());
      staged.get(model)!.set(id, row);
      return row;
    };
    const api = (model: string) => ({
      findUnique: async ({ where }: any) => { await tick(); return relations(model, read(model).get(where.id)); },
      findUniqueOrThrow: async ({ where }: any) => { const row = relations(model, read(model).get(where.id)); if (!row) throw new Error('not found'); return row; },
      findFirst: async ({ where }: any) => [...read(model).values()].find(row => Object.entries(where).every(([k, v]) => row[k] === v)) ?? null,
      findMany: async ({ where }: any = {}) => [...read(model).values()].filter(row => {
        if (!where) return true;
        if (where.id?.in) return where.id.in.includes(row.id);
        if (where.numero?.startsWith) return String(row.numero).startsWith(where.numero.startsWith);
        return true;
      }),
      create: async ({ data }: any) => {
        await tick();
        if (model === 'facture') {
          const { lignes, ...rest } = data;
          const row = insert(model, rest);
          for (const line of lignes?.create ?? []) insert('ligneFacture', { ...line, factureId: row.id });
          return row;
        }
        return insert(model, data);
      },
      update: async ({ where, data }: any) => { const row = { ...read(model).get(where.id), ...data };
        if (!staged.has(model)) staged.set(model, new Map()); staged.get(model)!.set(where.id, row); return row; },
      groupBy: async ({ by, where }: any) => {
        const groups = new Map<string, Row>();
        for (const row of read('mouvementFinance').values()) {
          const accountKey = by[0];
          if (where?.[accountKey]?.in && !where[accountKey].in.includes(row[accountKey])) continue;
          if (accountKey === 'caisseDestinationId' && !row.caisseDestinationId) continue;
          if (where?.type?.in && !where.type.in.includes(row.type)) continue;
          const key = `${row[accountKey]}|${row.type}`;
          const group = groups.get(key) ?? { [accountKey]: row[accountKey], type: row.type, _sum: { montant: D(0) }, _count: { _all: 0 } };
          group._sum.montant = group._sum.montant.plus(row.montant); group._count._all++;
          groups.set(key, group);
        }
        return [...groups.values()];
      },
    });
    // FINANCE F04.7.2e.1 — targeted tree reads (ONE statement each) served from the same fake relations as the former
    // includes, in their JSON form (what PostgreSQL returns); any other raw query is unexpected.
    const $queryRawUnsafe = async (sql: string, id: string) => {
      await tick();
      const [column, model] = sql === INVOICE_TREE_SQL ? ['invoice', 'facture'] : sql === PROVISION_RESULT_SQL ? ['provision', 'provision'] : [null, null];
      if (!column || !model) throw new Error('Unexpected raw query');
      const row = relations(model, read(model).get(id));
      return row ? [{ [column]: JSON.parse(JSON.stringify(row)) as unknown }] : [];
    };
    return new Proxy({ $queryRaw: async () => [], $queryRawUnsafe } as any, { get: (target, prop: string) => prop in target ? target[prop] : api(prop) });
  };
  return {
    // PERM-03.4: the actor is read from the (fake) database on the global client too.
    user: { findUnique: async ({ where }: { where: { id: string } }) => store.table('user').get(where.id) ?? null },
    invitationAuthority: { findUnique: async () => null },
    async $transaction(work: (tx: any) => Promise<unknown>) {
      const token = `tx-${++txSeq}`;
      const staged = new Map<string, Map<string, Row>>();
      const snapshot = Object.fromEntries(Object.entries(store.tables).map(([model, rows]) => [model, new Map(rows)]));
      try {
        const result = await work(client(token, staged, snapshot));
        for (const [model, rows] of staged) for (const [id, row] of rows) store.table(model).set(id, row);
        store.commits++;
        return result;
      } finally {
        for (const [key, owner] of store.pending) if (owner === token) store.pending.delete(key);
      }
    },
  };
}

const NOW = new Date('2026-11-22T10:00:00Z');
function seed(store: Store) {
  store.table('caisse').set('acc-a', { id: 'acc-a', nom: 'Banque', type: 'BANCAIRE', devise: 'XOF', active: true, soldeInitial: D('1000.00'), institution: null,
    identifiant: null, titulaire: null, moyensOperation: ['VIREMENT', 'CHEQUE'], createdAt: NOW, updatedAt: NOW });
  store.table('caisse').set('acc-b', { ...store.table('caisse').get('acc-a'), id: 'acc-b', nom: 'Caisse' });
  // DEV-11 — dossier expenses are paid from a physical cash account only.
  store.table('caisse').set('acc-cash', { ...store.table('caisse').get('acc-a'), id: 'acc-cash', nom: 'Caisse espèces', type: 'ESPECES', moyensOperation: ['ESPECES'] });
  store.table('dossier').set('dos-1', { id: 'dos-1', reference: 'D-001', clientId: 'cli-1', client: { id: 'cli-1', nom: 'Client' }, avocatResponsableId: 'u1', collaborateurs: [] });
  // FINANCE F04.7.2d — the authors referenced by the movements (a foreign key in the real database): the
  // relations of a created movement are now read after the write instead of being returned by the fake include.
  for (const id of ['u1', 'u2']) store.table('user').set(id, { id, name: 'U', email: 'u@test', active: true, role: 'COMPTABLE' });
  store.table('user').set('u3', { id: 'u3', name: 'J', email: 'j@test', active: true, role: 'JURISTE' });
}

function services(store: Store) {
  const prisma: any = makePrisma(store);
  const activityLog: any = { log: async (entry: Row, tx?: any) => (tx ?? prisma).activityLog?.create
    ? (tx).activityLog.create({ data: entry }) : undefined };
  return { prisma, finance: new FinanceService(prisma, activityLog, authzFor(prisma)),
    provisions: new ProvisionsService(prisma, {} as any, authzFor(prisma)), factures: new FacturesService(prisma, activityLog, authzFor(prisma)) };
}

const entry = (over: Row = {}) => ({ type: 'ENTREE', montant: 150, categorie: 'DEPOT', caisseId: 'acc-a', moyenPaiement: 'VIREMENT', source: 'AUTRE', sourceLibelle: 'Apport', date: '2026-11-20', ...over }) as any;
const isConflict = (e: any) => e?.getStatus?.() === 409 && e.message === IDEMPOTENCY_CONFLICT_MESSAGE;
const balance = async (finance: FinanceService, id: string) => (await finance.findCaisse(id, 'COMPTABLE' as any, undefined as any, undefined, 'u1')).soldeExact;

// ---------------------------------------------------------------- manual movement
test('Mouvement manuel : deux soumissions identiques → une seule écriture, même résultat', async () => {
  const store = new Store(); seed(store); const { finance } = services(store); const key = randomUUID();
  const first = await finance.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, key);
  const second = await finance.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, key);
  assert.equal(first.id, `manual-movement-${key}`);
  assert.equal(second.id, first.id);
  assert.equal(store.count('mouvementFinance'), 1);
  assert.equal(store.count('activityLog'), 1);
});

test('Mouvement manuel : dix soumissions concurrentes → une seule écriture (P2002 puis relecture)', async () => {
  const store = new Store(); seed(store); const { finance } = services(store); const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 10 }, () => finance.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, key)));
  assert.equal(new Set(results.map(r => r.id)).size, 1);
  assert.equal(store.count('mouvementFinance'), 1);
  assert.equal(store.count('activityLog'), 1);
});

test('Mouvement manuel : même clé avec données différentes, ou autre auteur → 409, aucune écriture', async () => {
  const store = new Store(); seed(store); const { finance } = services(store); const key = randomUUID();
  await finance.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, key);
  await assert.rejects(finance.createManualMouvement(entry({ montant: 151 }), 'u1', 'COMPTABLE' as any, key), isConflict);
  await assert.rejects(finance.createManualMouvement(entry({ caisseId: 'acc-b' }), 'u1', 'COMPTABLE' as any, key), isConflict);
  await assert.rejects(finance.createManualMouvement(entry(), 'u2', 'COMPTABLE' as any, key), isConflict);
  assert.equal(store.count('mouvementFinance'), 1);
});

test('Mouvement manuel : nouvelle tentative après réponse perdue (erreur réseau) puis après redémarrage simulé', async () => {
  const store = new Store(); seed(store); const key = randomUUID();
  await services(store).finance.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, key); // response "lost"
  const retry = await services(store).finance.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, key); // new instances = restart
  assert.equal(retry.id, `manual-movement-${key}`);
  assert.equal(store.count('mouvementFinance'), 1);
});

test('Mouvement manuel : échec en cours de transaction → rien n’est conservé, la même clé reste utilisable', async () => {
  const store = new Store(); seed(store); const key = randomUUID();
  const { prisma } = services(store);
  const failing = new FinanceService(prisma, { log: async () => { throw new Error('audit indisponible'); } } as any, authzFor(prisma));
  await assert.rejects(failing.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, key), /audit indisponible/);
  assert.equal(store.count('mouvementFinance'), 0);
  const ok = await services(store).finance.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, key);
  assert.equal(ok.id, `manual-movement-${key}`);
  assert.equal(store.count('mouvementFinance'), 1);
});

test('Mouvement manuel : refus de validation ou de solde → rien n’est enregistré ; la clé n’est pas consommée', async () => {
  const store = new Store(); seed(store); const { finance } = services(store); const key = randomUUID();
  await assert.rejects(finance.createManualMouvement(entry({ categorie: 'PROVISION' }), 'u1', 'COMPTABLE' as any, key), (e: any) => e.getStatus() === 400);
  await assert.rejects(finance.createManualMouvement(entry({ type: 'SORTIE', source: 'ACHAT', montant: 5000 }), 'u1', 'COMPTABLE' as any, key), (e: any) => e.getStatus() === 400);
  assert.equal(store.count('mouvementFinance'), 0);
  await finance.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, key);
  assert.equal(store.count('mouvementFinance'), 1);
});

test('Mouvement manuel : permission refusée (403) avant tout accès ; clé absente ou invalide → 400', async () => {
  const store = new Store(); seed(store); const { finance } = services(store);
  await assert.rejects(finance.createManualMouvement(entry(), 'u3', 'JURISTE' as any, randomUUID()), (e: any) => e.getStatus() === 403);
  for (const bad of [undefined, '', 'abc', '3f1c2b8e-4a5d-1e6f-9a7b-1c2d3e4f5a6b']) {
    await assert.rejects(finance.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, bad), (e: any) => e.getStatus() === 400 && e.message === IDEMPOTENCY_KEY_REQUIRED_MESSAGE);
  }
  assert.equal(store.count('mouvementFinance'), 0);
});

test('Soldes : une relecture ne change pas le solde ; transfert et sortie calculés comme avant', async () => {
  const store = new Store(); seed(store); const { finance } = services(store); const key = randomUUID();
  await finance.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, key);
  await finance.createManualMouvement(entry(), 'u1', 'COMPTABLE' as any, key);
  assert.equal(await balance(finance, 'acc-a'), '1150.00');
  await finance.createManualMouvement(entry({ type: 'TRANSFERT', categorie: 'AUTRE', caisseDestinationId: 'acc-b', montant: 200, source: undefined, sourceLibelle: undefined }), 'u1', 'COMPTABLE' as any, randomUUID());
  await finance.createManualMouvement(entry({ type: 'SORTIE', categorie: 'FOURNITURES', source: 'ACHAT', montant: 50 }), 'u1', 'COMPTABLE' as any, randomUUID());
  assert.equal(await balance(finance, 'acc-a'), '900.00');
  assert.equal(await balance(finance, 'acc-b'), '1200.00');
});

test('Dépenses de dossier : mécanisme existant inchangé (même clé → une seule dépense)', async () => {
  const store = new Store(); seed(store); const { finance } = services(store); const key = randomUUID();
  store.table('user').set('u1', { id: 'u1', active: true, role: 'COMPTABLE' });
  const dto = { categorie: 'TRANSPORT', motif: 'Taxi', montant: 20, date: '2026-11-20', caisseId: 'acc-cash' } as any;
  const a = await finance.createDossierExpense('dos-1', dto, 'u1', 'COMPTABLE' as any, key);
  const b = await finance.createDossierExpense('dos-1', dto, 'u1', 'COMPTABLE' as any, key);
  assert.equal(a.id, `dossier-expense-${key}`);
  assert.equal(b.id, a.id);
  assert.equal(store.count('mouvementFinance'), 1);
});

// ---------------------------------------------------------------- provision
const provisionDto = (over: Row = {}) => ({ dossierId: 'dos-1', montant: 250, caisseId: 'acc-a', moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20', ...over }) as any;

test('Provision : soumissions identiques et concurrentes → une provision, un mouvement, un reçu', async () => {
  const store = new Store(); seed(store); const { provisions } = services(store); const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 6 }, () => provisions.create(provisionDto(), 'u1', key)));
  await provisions.create(provisionDto(), 'u1', key);
  assert.equal(new Set(results.map((r: any) => r.id)).size, 1);
  assert.equal(store.count('provision'), 1);
  assert.equal(store.count('mouvementFinance'), 1);
  assert.equal(store.count('recuEncaissement'), 1);
  assert.equal(store.rows('recuEncaissement')[0].numero, 'REC-2026-0001');
  assert.equal(store.count('activityLog'), 1);
});

test('Provision : même clé avec un autre montant → 409 ; clé absente → 400', async () => {
  const store = new Store(); seed(store); const { provisions } = services(store); const key = randomUUID();
  await provisions.create(provisionDto(), 'u1', key);
  await assert.rejects(provisions.create(provisionDto({ montant: 300 }), 'u1', key), isConflict);
  await assert.rejects(provisions.create(provisionDto(), 'u1', undefined), (e: any) => e.getStatus() === 400);
  assert.equal(store.count('provision'), 1);
  assert.equal(store.count('recuEncaissement'), 1);
});

// ---------------------------------------------------------------- invoice and payment
const invoiceDto = (over: Row = {}) => ({ dossierId: 'dos-1', dateEcheance: '2026-12-31', note: 'Note', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }], ...over }) as any;

test('Facture : soumissions identiques et concurrentes → une facture, un seul numéro', async () => {
  const store = new Store(); seed(store); const { factures } = services(store); const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 5 }, () => factures.create(invoiceDto(), 'u1', key)));
  await factures.create(invoiceDto(), 'u1', key);
  assert.equal(new Set(results.map((r: any) => r.id)).size, 1);
  assert.equal(store.count('facture'), 1);
  assert.equal(store.rows('facture')[0].numero, 'FACT-2026-001');
  assert.equal(store.count('ligneFacture'), 1);
});

test('Facture : même clé avec d’autres lignes, ou autre auteur → 409', async () => {
  const store = new Store(); seed(store); const { factures } = services(store); const key = randomUUID();
  await factures.create(invoiceDto(), 'u1', key);
  await assert.rejects(factures.create(invoiceDto({ lignes: [{ description: 'Conseil', quantite: 2, prixUnitaire: 1000 }] }), 'u1', key), isConflict);
  await assert.rejects(factures.create(invoiceDto(), 'u2', key), isConflict);
  assert.equal(store.count('facture'), 1);
});

test('Paiement : relecture après solde soldé → résultat initial (pas d’erreur « dépasse le reste à payer »), un seul paiement', async () => {
  const store = new Store(); seed(store); const { factures } = services(store);
  const invoice: any = await factures.create(invoiceDto(), 'u1', randomUUID());
  const key = randomUUID();
  const dto = { montant: 1180, caisseId: 'acc-a', moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any;
  // DEV-05 — the receipt number is allocated under a PostgreSQL advisory lock that this in-memory fake does not have: a
  // losing concurrent request ends in the documented CONFLIT_CONCURRENCE and is replayed with the same key (the real
  // concurrency is proven on PostgreSQL by finance-dev05-payment-receipts.pg.ts).
  const retried = () => factures.addPaiement(invoice.id, dto, 'u1', key).catch(() => factures.addPaiement(invoice.id, dto, 'u1', key));
  const results = await Promise.all(Array.from({ length: 4 }, retried));
  const replay: any = await factures.addPaiement(invoice.id, dto, 'u1', key);
  assert.equal(store.count('paiement'), 1);
  assert.equal(store.count('mouvementFinance'), 1);
  assert.equal(store.rows('paiement')[0].id, `invoice-payment-${key}`);
  assert.ok(results.every((r: any) => r.id === invoice.id));
  assert.equal(replay.statut, 'PAYEE');
  await assert.rejects(factures.addPaiement(invoice.id, { ...dto, montant: 1000 }, 'u1', key), isConflict);
  // A NEW key for the same amount is a new operation: refused by the balance rule, not deduplicated.
  await assert.rejects(factures.addPaiement(invoice.id, dto, 'u1', randomUUID()), (e: any) => e.getStatus() === 400);
});

// ---------------------------------------------------------------- conflict detection (Prisma 7 adapter shape)
test('Conflits PostgreSQL : 40001/40P01 reconnus aussi au format des adaptateurs Prisma 7 ; autres erreurs non', async () => {
  const { isTreasuryConflict } = await import('../src/common/finance/treasury');
  const adapter = (originalCode: string, kind = 'TransactionWriteConflict') => ({ code: 'P2010', meta: { driverAdapterError: { name: 'DriverAdapterError', cause: { originalCode, kind } } } });
  assert.equal(isTreasuryConflict(adapter('40001')), true);
  assert.equal(isTreasuryConflict(adapter('40P01', 'Other')), true);
  assert.equal(isTreasuryConflict({ code: 'P2010', meta: { code: '40001' } }), true);
  assert.equal(isTreasuryConflict({ code: 'P2034' }), true);
  assert.equal(isTreasuryConflict(adapter('23505', 'UniqueConstraintViolation')), false);
  assert.equal(isTreasuryConflict({ code: 'P2002' }), false);
  assert.equal(isTreasuryConflict(new Error('x')), false);
});

test('F04.4b.1 — codes 409 distincts, messages inchangés : clé réutilisée vs conflit de concurrence épuisé', async () => {
  const { assertSameRequest, IDEMPOTENCY_CONFLICT_CODE, CONCURRENCY_CONFLICT_CODE } = await import('../src/common/finance/idempotency');
  const { treasuryTransaction } = await import('../src/common/finance/treasury');
  assert.throws(() => assertSameRequest([true, false]), (e: any) =>
    e.getStatus() === 409 && e.message === IDEMPOTENCY_CONFLICT_MESSAGE && e.getResponse().code === IDEMPOTENCY_CONFLICT_CODE);
  let attempts = 0;
  const conflicting = { $transaction: async () => { attempts++; throw { code: 'P2034' }; } } as any;
  await assert.rejects(treasuryTransaction(conflicting, async () => 1), (e: any) =>
    e.getStatus() === 409 && /Opération concurrente non finalisée/.test(e.message) && e.getResponse().code === CONCURRENCY_CONFLICT_CODE);
  assert.equal(attempts, 3);
});
