// FINANCE F02 — reserved categories (node:test, no Jest, no database: Prisma is simulated in memory).
// Run: node --import tsx --test test/finance-f02-reserved-categories.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { FinanceService } from '../src/modules/finance/finance.service';
import { RESERVED_FINANCE_CATEGORIES, RESERVED_FINANCE_CATEGORY_MESSAGE } from '../src/modules/finance/finance-categories';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { INVOICE_TREE_SQL, PROVISION_RESULT_SQL } from '../src/common/finance/billing-tree-read';
import { authzFor } from './helpers/authz';

const D = (value: string | number) => new Prisma.Decimal(value);
const NOW = new Date('2026-11-22T10:00:00Z');

type Call = { model: string; method: string; args: unknown };

/** In-memory transaction client: records every call; answers with the configured handlers. */
/** PERM-03.4 — the actor is read from the database: fixed accounts, no invitation authority (nobody is principal). */
const FAKE_USERS: Record<string, any> = { u1: { id: 'u1', role: 'COMPTABLE', active: true }, u2: { id: 'u2', role: 'COMPTABLE', active: true }, ujur: { id: 'ujur', role: 'JURISTE', active: true } };
const AUTHORIZATION_DEFAULTS: Record<string, (args: any) => unknown> = {
  'user.findUnique': ({ where }) => FAKE_USERS[where.id] ?? null,
  'invitationAuthority.findUnique': () => null,
  'dossier.findUnique': () => ({ id: 'dos-1', avocatResponsableId: 'u1', collaborateurs: [] }),
};
function fakePrisma(handlers: Record<string, (args: any) => unknown>) {
  const calls: Call[] = [];
  const tx: any = new Proxy({}, {
    get(_target, model: string) {
      if (model === '$queryRaw') return (...args: unknown[]) => { calls.push({ model, method: 'raw', args }); return Promise.resolve([]); };
      // FINANCE F04.7.2e.1 — the targeted tree reads (ONE statement each) are served from the SAME fake rows as the
      // former includes, in their JSON form (what PostgreSQL returns); any other raw query is unexpected.
      if (model === '$queryRawUnsafe') return (sql: string, ...params: unknown[]) => {
        calls.push({ model, method: 'raw', args: [sql, ...params] });
        const [column, handler] = sql === INVOICE_TREE_SQL ? ['invoice', handlers['facture.findUniqueOrThrow'] ?? handlers['facture.findUnique']]
          : sql === PROVISION_RESULT_SQL ? ['provision', handlers['provision.findUniqueOrThrow']] : [null, undefined];
        if (!column || !handler) throw new Error('Unexpected raw query');
        const row = handler({ where: { id: params[0] } });
        return Promise.resolve(row ? [{ [column]: JSON.parse(JSON.stringify(row)) as unknown }] : []);
      };
      return new Proxy({}, {
        get(_t, method: string) {
          return (args: unknown) => {
            calls.push({ model, method, args });
            const handler = handlers[`${model}.${method}`] ?? AUTHORIZATION_DEFAULTS[`${model}.${method}`];
            if (!handler) throw new Error(`Unexpected database call ${model}.${method}`);
            const result: any = handler(args);
            // PERM-03.4: the dossier assignment facts the central authorization reads (no assignment fixture needed here).
            return Promise.resolve(model === 'dossier' && method === 'findUnique' && result && !('collaborateurs' in result) ? { ...result, avocatResponsableId: 'u1', collaborateurs: [] } : result);
          };
        },
      });
    },
  });
  const prisma: any = { $transaction: (work: (client: unknown) => unknown) => work(tx), user: tx.user, invitationAuthority: tx.invitationAuthority, dossier: tx.dossier };
  return { prisma, tx, calls };
}

const ACCOUNT = { id: 'acc-a', nom: 'Banque', type: 'BANCAIRE', devise: 'XOF', active: true, soldeInitial: D('1000.00'),
  institution: null, identifiant: null, titulaire: null, moyensOperation: ['VIREMENT', 'CHEQUE'], createdAt: NOW, updatedAt: NOW };
const ACCOUNT_B = { ...ACCOUNT, id: 'acc-b', nom: 'Caisse' };

function financeHarness() {
  const created: any[] = [];
  const logs: any[] = [];
  const { prisma, calls } = fakePrisma({
    'caisse.findUnique': ({ where }) => [ACCOUNT, ACCOUNT_B].find(row => row.id === where.id) ?? null,
    'caisse.findMany': ({ where }) => [ACCOUNT, ACCOUNT_B].filter(row => !where || where.id.in.includes(row.id)),
    'mouvementFinance.groupBy': () => [],
    'dossier.findUnique': () => ({ id: 'dos-1', reference: 'D-001' }),
    // FINANCE F04.7.2d — the relations returned with a movement are read after the write (no include).
    'user.findUniqueOrThrow': () => ({ id: 'u1', name: 'U', email: 'u@x' }),
    'mouvementFinance.create': ({ data }) => { const row = { id: 'mvt-' + (created.length + 1), ...data, createdAt: NOW, updatedAt: NOW,
      caisse: ACCOUNT, caisseDestination: data.caisseDestinationId ? ACCOUNT_B : null, user: { id: 'u1', name: 'U', email: 'u@x' }, dossier: null };
      created.push(row); return row; },
  });
  const activityLog: any = { log: (entry: unknown) => { logs.push(entry); return Promise.resolve(); } };
  const service = new FinanceService(prisma, activityLog, authzFor(prisma));
  return { service, calls, created, logs };
}

const manual = (over: Record<string, unknown> = {}) => ({ type: 'ENTREE', montant: 150, categorie: 'DEPOT', caisseId: 'acc-a',
  source: 'AUTRE', sourceLibelle: 'Apport', ...over }) as any;

for (const categorie of RESERVED_FINANCE_CATEGORIES) {
  for (const type of ['ENTREE', 'SORTIE', 'TRANSFERT'] as const) {
    test(`Manuel ${type} avec catégorie réservée ${categorie} : 400 explicite, aucune lecture ni écriture`, async () => {
      const { service, calls, created, logs } = financeHarness();
      await assert.rejects(service.createMouvement(manual({ type, categorie, ...(type === 'TRANSFERT' ? { caisseDestinationId: 'acc-b' } : {}) }), 'u1', 'COMPTABLE' as any),
        (error: unknown) => error instanceof BadRequestException && error.getStatus() === 400 && error.message === RESERVED_FINANCE_CATEGORY_MESSAGE);
      // PERM-03.4: the permission is decided first (account + principal authority read); no business read, no write.
      assert.equal(calls.filter(call => !['user', 'invitationAuthority'].includes(call.model)).length, 0);
      assert.equal(created.length, 0);
      assert.equal(logs.length, 0);
    });
  }
}

test('La permission reste vérifiée avant la catégorie (rôle non Finance → 403)', async () => {
  const { service, calls } = financeHarness();
  await assert.rejects(service.createMouvement(manual({ categorie: 'PROVISION' }), 'ujur', 'JURISTE' as any), (error: any) => error.getStatus() === 403);
  assert.equal(calls.filter(call => !['user', 'invitationAuthority'].includes(call.model)).length, 0, 'aucune écriture ni lecture métier');
});

test('Entrée manuelle légitime (DEPOT) : enregistrée et journalisée', async () => {
  const { service, created, logs } = financeHarness();
  const result = await service.createMouvement(manual(), 'u1', 'COMPTABLE' as any);
  assert.equal(created.length, 1);
  assert.equal(created[0].type, 'ENTREE');
  assert.equal(created[0].categorie, 'DEPOT');
  assert.equal(created[0].montant.toFixed(2), '150.00');
  assert.equal(result.montant, 150);
  assert.equal(logs[0].action, 'MOUVEMENT_FINANCIER_CREE');
});

test('Sortie manuelle légitime (FOURNITURES) : enregistrée', async () => {
  const { service, created } = financeHarness();
  await service.createMouvement(manual({ type: 'SORTIE', categorie: 'FOURNITURES', source: 'ACHAT', montant: 99.5 }), 'u1', 'AVOCAT' as any);
  assert.equal(created.length, 1);
  assert.equal(created[0].type, 'SORTIE');
  assert.equal(created[0].categorie, 'FOURNITURES');
});

test('Transfert légitime (AUTRE) : source TRANSFERT et compte destination', async () => {
  const { service, created } = financeHarness();
  await service.createMouvement(manual({ type: 'TRANSFERT', categorie: 'AUTRE', caisseDestinationId: 'acc-b', source: undefined, sourceLibelle: undefined, montant: 200 }), 'u1', 'COMPTABLE' as any);
  assert.equal(created.length, 1);
  assert.equal(created[0].source, 'TRANSFERT');
  assert.equal(created[0].caisseDestinationId, 'acc-b');
});

test('Provision depuis Honoraires : toujours enregistrée avec la catégorie PROVISION (flux automatique)', async () => {
  const written: Record<string, any> = {};
  const { prisma } = fakePrisma({
    'provision.findUnique': () => null,
    'dossier.findUnique': () => ({ id: 'dos-1', reference: 'D-001', clientId: 'cli-1', client: { id: 'cli-1', nom: 'Client' } }),
    'caisse.findUnique': () => ACCOUNT,
    'recuEncaissement.findMany': () => [],
    'mouvementFinance.create': ({ data }) => (written.movement = { id: 'mvt-p', ...data }),
    'provision.create': ({ data }) => (written.provision = { id: 'prov-1', ...data }),
    'recuEncaissement.create': ({ data }) => (written.receipt = { id: 'rec-1', ...data }),
    'activityLog.create': ({ data }) => (written.log = data),
    'provision.findUniqueOrThrow': () => ({ id: 'prov-1', dossierId: 'dos-1', montant: D('250.00'), factureId: null, facture: null, imputations: [],
      datePaiement: NOW, moyenPaiement: 'VIREMENT', note: null, createdAt: NOW, mouvementFinanceId: 'mvt-p',
      dossier: { id: 'dos-1', reference: 'D-001', clientId: 'cli-1' },
      mouvementFinance: { id: 'mvt-p', montant: D('250.00'), type: 'ENTREE', source: 'PROVISION', dossierId: 'dos-1', caisse: { devise: 'XOF' },
        paiement: null, provision: { id: 'prov-1' }, fraisOuvertureDossier: null, recuEncaissement: { montant: D('250.00') } } }),
  });
  const result: any = await new ProvisionsService(prisma, {} as any, authzFor(prisma)).create({ dossierId: 'dos-1', montant: 250, caisseId: 'acc-a', moyenPaiement: 'VIREMENT' } as any, 'u1', '7b2e4c6a-8d0f-4a1b-9c3d-5e7f9a1b3c5d');
  assert.equal(written.movement.categorie, 'PROVISION');
  assert.equal(written.movement.source, 'PROVISION');
  assert.ok(written.provision && written.receipt);
  assert.equal(result.encaissementConfirme, true);
});

test('Paiement de facture : toujours enregistré avec la catégorie PAIEMENT_FACTURE (flux automatique)', async () => {
  const invoice = { id: 'fac-1', numero: 'FACT-2026-001', dossierId: 'dos-1', clientId: 'cli-1', statut: 'ENVOYEE', source: 'DOSSIER', sourceLibelle: null,
    dateEmission: NOW, dateEcheance: new Date('2026-12-31T00:00:00Z'), montantHT: D('1000.00'), tauxTVA: D('18'), montantTVA: D('180.00'), montantTTC: D('1180.00'),
    note: null, mentionRCCM: null, mentionNCC: null, createdAt: NOW, updatedAt: NOW, client: { id: 'cli-1', nom: 'Client' }, dossier: { id: 'dos-1', reference: 'D-001' },
    lignes: [{ id: 'l1', factureId: 'fac-1', type: 'HONORAIRES', description: 'Conseil', quantite: D('1'), prixUnitaire: D('1000.00'), montant: D('1000.00') }],
    paiements: [], provisions: [], imputationsProvision: [], fraisOuvertureDossier: null };
  const written: Record<string, any> = {};
  const logs: any[] = [];
  const { prisma } = fakePrisma({
    'paiement.findUnique': () => null,
    'facture.findUnique': () => invoice,
    'caisse.findUnique': () => ACCOUNT,
    'mouvementFinance.create': ({ data }) => (written.movement = { id: 'mvt-f', ...data }),
    'paiement.create': ({ data }) => (written.payment = { id: 'pay-1', ...data }),
    'facture.update': ({ data }) => (written.status = data.statut),
    'facture.findUniqueOrThrow': () => invoice,
    // DEV-05 — the receipt of the payment is issued in the same transaction.
    'recuEncaissement.findMany': () => [],
    'recuEncaissement.create': ({ data }) => (written.receipt = { id: 'rec-1', ...data }),
  });
  await new FacturesService(prisma, { log: (entry: unknown) => { logs.push(entry); return Promise.resolve(); } } as any, authzFor(prisma))
    .addPaiement('fac-1', { montant: 500, caisseId: 'acc-a', moyenPaiement: 'VIREMENT' } as any, 'u1', '7b2e4c6a-8d0f-4a1b-9c3d-5e7f9a1b3c5d');
  assert.equal(written.movement.categorie, 'PAIEMENT_FACTURE');
  assert.equal(written.movement.source, 'PAIEMENT_FACTURE');
  assert.equal(written.payment.mouvementFinanceId, written.movement.id);
  assert.deepEqual([written.receipt.type, written.receipt.mouvementFinanceId, String(written.receipt.montant)], ['PAIEMENT_FACTURE', written.movement.id, '500']);
  assert.equal(written.movement.id, 'invoice-payment-7b2e4c6a-8d0f-4a1b-9c3d-5e7f9a1b3c5d');
  assert.equal(written.status, 'PARTIELLEMENT_PAYEE');
  assert.equal(logs[0].action, 'PAIEMENT_ENREGISTRE');
});

test('Frais d’ouverture, provisions et factures n’appellent pas le contrôle manuel (écriture directe conservée)', () => {
  const root = join(__dirname, '..', 'src', 'modules');
  const read = (file: string) => readFileSync(join(root, file), 'utf8');
  const sources = { dossiers: read('dossiers/dossiers.service.ts'), provisions: read('provisions/provisions.service.ts'), factures: read('factures/factures.service.ts') };
  for (const [name, source] of Object.entries(sources)) {
    assert.doesNotMatch(source, /createMouvement\(|assertManualFinanceCategory|finance-categories/, name);
  }
  assert.match(sources.dossiers, /categorie:\s*'FRAIS_OUVERTURE_DOSSIER'/);
  assert.match(sources.provisions, /categorie:\s*'PROVISION'/);
  assert.match(sources.factures, /categorie: 'PAIEMENT_FACTURE'/);
});
