// FINANCE F04.5d.1 — logical withdrawal of imputations: pure rules, read filters, contracts (no database).
// Run: node --import tsx --test test/finance-f04-5d-1-imputations.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { GoneException } from '@nestjs/common';
import { activeImputations, readProvisionBalance } from '../src/common/finance/financial-read';
import { BILLING_INVOICE_INCLUDE, BILLING_PROVISION_INCLUDE, readInvoiceBalance } from '../src/common/finance/billing';
import { ACTIVE_IMPUTATION_WHERE, IMPUTATION_HISTORY_SELECT, WITHDRAWN_IMPUTATION_WHERE, serializeImputationHistory } from '../src/common/finance/imputation-history';
import { readDossierFinance } from '../src/modules/dossiers/dossier-finance-read';
import { ProvisionsController } from '../src/modules/provisions/provisions.controller';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';

const ROOT = join(__dirname, '..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
const cash = { id: 'mvt-p1', montant: '1000.00', type: 'ENTREE', source: 'PROVISION', dossierId: 'dos-1', caisse: { devise: 'XOF' }, provision: { id: 'p1' }, contrePassation: null };
const provision = (imputations: { factureId: string; montant: string; active?: boolean | null }[]) =>
  ({ id: 'p1', dossierId: 'dos-1', montant: '1000.00', factureId: null, mouvementFinance: cash, imputations });

test('Constantes : actives = { active: true }, retirées = { active: null } ; inclusions de calcul filtrées', () => {
  assert.deepEqual(ACTIVE_IMPUTATION_WHERE, { active: true });
  assert.deepEqual(WITHDRAWN_IMPUTATION_WHERE, { active: null });
  assert.deepEqual(BILLING_PROVISION_INCLUDE.imputations.where, ACTIVE_IMPUTATION_WHERE);
  assert.deepEqual(BILLING_INVOICE_INCLUDE.imputationsProvision.where, ACTIVE_IMPUTATION_WHERE);
  // Nested provisions of an invoice reuse the filtered provision include.
  assert.equal(BILLING_INVOICE_INCLUDE.provisions.include, BILLING_PROVISION_INCLUDE);
  assert.equal(BILLING_INVOICE_INCLUDE.imputationsProvision.include.provision.include, BILLING_PROVISION_INCLUDE);
});

test('Défense en profondeur : une ligne retirée transmise par erreur n’entre jamais dans un calcul', () => {
  assert.deepEqual(activeImputations([{ active: true }, { active: null }, { active: false }, {}]), [{ active: true }, {}]);
  const balance = readProvisionBalance(provision([{ factureId: 'f1', montant: '500.00', active: true }, { factureId: 'f2', montant: '300.00', active: null }]));
  assert.deepEqual([balance.montantImpute, balance.montantDisponible, balance.mode], ['500.00', '500.00', 'IMPUTATIONS']);
  const onlyWithdrawn = readProvisionBalance(provision([{ factureId: 'f2', montant: '300.00', active: null }]));
  assert.deepEqual([onlyWithdrawn.montantImpute, onlyWithdrawn.montantDisponible, onlyWithdrawn.mode], ['0.00', '1000.00', 'NON_AFFECTEE']);
  const p = provision([{ factureId: 'f1', montant: '500.00', active: true }]);
  const invoice = { id: 'f1', dossierId: 'dos-1', statut: 'PARTIELLEMENT_PAYEE', montantTTC: '1180.00', dateEcheance: new Date('2999-12-31'),
    paiements: [], provisions: [], imputationsProvision: [{ montant: '500.00', active: true, provision: p }, { montant: '300.00', active: null, provision: p }] };
  const read = readInvoiceBalance(invoice as any);
  assert.deepEqual([read.totalImputationsProvision, read.totalRegle, read.solde, read.statutCalcule], ['500.00', '500.00', '680.00', 'PARTIELLEMENT_PAYEE']);
  assert.ok(!read.avertissements.some(message => message.includes('plusieurs fois')), 'a withdrawn row never looks like a duplicate');
});

test('Livre du dossier : identifiant réel et auteur exposés, imputations retirées exclues des totaux', () => {
  const author = { id: 'u1', name: 'Comptable' };
  const ledger = readDossierFinance({
    id: 'dos-1', reference: 'DOS-1', client: { id: 'c1', nom: 'Client' }, fraisOuverture: null,
    factures: [{ id: 'f1', numero: 'FACT-1', statut: 'PARTIELLEMENT_PAYEE', montantTTC: '1180.00', dateEmission: new Date('2026-11-01'), dateEcheance: new Date('2999-12-31'),
      paiements: [], provisions: [], imputationsProvision: [{ provisionId: 'p1', montant: '500.00' }] }],
    provisions: [{ id: 'p1', dossierId: 'dos-1', montant: '1000.00', factureId: null, datePaiement: new Date('2026-11-01'), moyenPaiement: 'VIREMENT', note: null,
      mouvementFinanceId: 'mvt-p1', mouvementFinance: { ...cash, recuEncaissement: null } as any,
      imputations: [{ id: 'imp-1', factureId: 'f1', montant: '500.00', dateImputation: new Date('2026-11-02'), createdBy: author },
        { id: 'imp-0', factureId: 'f1', montant: '300.00', dateImputation: new Date('2026-11-01'), createdBy: author, active: null }] }],
  });
  assert.deepEqual(ledger.provisions[0].imputations, [{ id: 'imp-1', factureId: 'f1', montant: '500.00', dateImputation: new Date('2026-11-02'), auteur: author }]);
  assert.deepEqual([ledger.montants.totalProvisionsImputees, ledger.montants.totalProvisionsDisponibles], ['500.00', '500.00']);
});

test('Historique : contrat sérialisé (montant, facture, provision, auteur et date initiaux, retrait) sans identifiant interne ni donnée personnelle superflue', () => {
  assert.deepEqual(IMPUTATION_HISTORY_SELECT.createdBy, { select: { id: true, name: true } });
  assert.deepEqual(IMPUTATION_HISTORY_SELECT.retraitPar, { select: { id: true, name: true } });
  assert.ok(!('retraitId' in IMPUTATION_HISTORY_SELECT));
  const row = {
    id: 'imp-0', montant: { toString: () => '300.00', toFixed: () => '300.00' } as any, dateImputation: new Date('2026-11-01'),
    dateRetrait: new Date('2026-11-24'), motifRetrait: 'Imputation saisie sur la mauvaise facture',
    facture: { id: 'f1', numero: 'FACT-1' }, provision: { id: 'p1', dossierId: 'dos-1' },
    createdBy: { id: 'u1', name: 'Comptable' }, retraitPar: { id: 'u2', name: 'Principal' },
  };
  const out = serializeImputationHistory({ ...row, montant: new (require('../generated/prisma/client').Prisma.Decimal)('300.00') });
  assert.deepEqual(Object.keys(out).sort(), ['auteurInitial', 'dateImputation', 'facture', 'id', 'montant', 'montantExact', 'provision', 'retrait']);
  assert.deepEqual([out.montantExact, out.montant, out.auteurInitial, out.retrait], ['300.00', 300, row.createdBy,
    { auteur: row.retraitPar, date: row.dateRetrait, motif: row.motifRetrait }]);
});

test('Ancienne route DELETE : 410 RETRAIT_LOGIQUE_REQUIS, aucun appel au service', () => {
  const service = new Proxy({}, { get: () => { throw new Error('the service must not be called'); } }) as ProvisionsService;
  const controller = new ProvisionsController(service);
  assert.throws(() => controller.removeImputation(), (error: any) => {
    assert.ok(error instanceof GoneException);
    assert.equal(error.getStatus(), 410);
    assert.deepEqual(error.getResponse(), { code: 'RETRAIT_LOGIQUE_REQUIS', message: "Le retrait d'une imputation doit être effectué via la procédure de retrait sécurisée." });
    return true;
  });
  const source = read('src/modules/provisions/provisions.service.ts');
  assert.ok(!/imputationProvision\.delete(Many)?\(/.test(source), 'no physical deletion path left');
  assert.ok(!/\bremoveImputation\b/.test(source), 'the old service entry point is gone');
});

/**
 * The exhaustive scan, as a function of the sources (so that it can also be run on deliberately non-conforming
 * sources, see the next test). `unanalysed`: files where a mention of the table escapes the analysis.
 */
function scanImputationReads(sources: readonly { file: string; source: string }[]) {
  const offenders: string[] = [];
  const unanalysed: string[] = [];
  let checked = 0;
  const inventory: string[] = [];
  for (const { file, source } of sources) {
    // Prisma relation reads: `imputations: {` / `imputationsProvision: {` followed by a query option.
    for (const match of source.matchAll(/\b(imputations|imputationsProvision)\s*:\s*\{/g)) {
      const block = source.slice(match.index!, match.index! + 400);
      if (!/^\w+\s*:\s*\{\s*(\/\/[^\n]*\n\s*)*(where|orderBy|include|select)\s*:/.test(block)) continue; // a type, not a query
      checked++;
      if (!block.includes('where: ACTIVE_IMPUTATION_WHERE')) offenders.push(`${file}: ${block.slice(0, 80)}`);
      inventory.push(`${file}: Prisma ${match[1]}`);
    }
    // Direct model access: only the history reader and the idempotency replays (F04.5d.2: by primary
    // key `imputation-creation-<key>` or by the unique `retraitId`), never feeding a calculation.
    for (const match of source.matchAll(/imputationProvision\.(findMany|findFirst|findUnique|count|aggregate|groupBy|delete|deleteMany|updateMany)\b/g)) {
      const allowed = (file === 'src/common/finance/imputation-history.ts' && match[1] === 'findMany')
        || (file === 'src/modules/provisions/provisions.service.ts' && match[1] === 'findUnique');
      if (!allowed) offenders.push(`${file}: imputationProvision.${match[1]}`);
    }
    // Raw SQL: every read of the table keeps the active rows only, except the read of ONE target
    // imputation by its primary key (it may be withdrawn: shown, never summed).
    // The alias may be a template placeholder (`${a}`) in SQL builders: it is matched too.
    const analysed = [...source.matchAll(/FROM "ImputationProvision" (\$\{a\}|\w+)(?: JOIN [^\n]*)?\s+WHERE ([^\n]*)/g)];
    // Every SQL read of the table is analysed — and (F04.7.2c) every MENTION of the table: a read written
    // `JOIN "ImputationProvision"`, `FROM schema."ImputationProvision"`, an UPDATE… is not silently ignored.
    if (analysed.length !== source.split('FROM "ImputationProvision"').length - 1) unanalysed.push(`${file}: lecture SQL non analysée`);
    if (analysed.length !== source.split('"ImputationProvision"').length - 1) unanalysed.push(`${file}: mention SQL de la table hors forme analysée`);
    for (const match of analysed) {
      checked++;
      const [, alias, where] = match;
      const activeOnly = where.includes(`${alias}."active" IS TRUE`);
      const byPrimaryKey = where.trim().startsWith(`${alias}."id" = $`);
      if (!activeOnly && !byPrimaryKey) offenders.push(`${file}: ${match[0].slice(0, 120)}`);
      inventory.push(`${file}: SQL ${alias}`);
    }
  }
  return { checked, offenders, unanalysed, inventory };
}
const projectSources = () => {
  const files: string[] = [];
  const walk = (dir: string) => { for (const name of readdirSync(join(ROOT, dir))) {
    const path = `${dir}/${name}`;
    if (statSync(join(ROOT, path)).isDirectory()) walk(path);
    else if (path.endsWith('.ts') && !path.endsWith('.spec.ts')) files.push(path);
  } };
  walk('src'); walk('scripts');
  return files.map(file => ({ file, source: read(file) }));
};

test('Recherche exhaustive : toute lecture Prisma ou SQL des imputations dans src/ et scripts/ filtre les actives (ou est l’historique)', () => {
  const { checked, offenders, unanalysed } = scanImputationReads(projectSources());
  assert.deepEqual(unanalysed, [], 'every SQL read / mention of the table is analysed');
  // Prisma: billing (2), provisions.service (1), finance-f5-audit (1) — F04.7.2c: the 2 relation reads of the
  // dossier ledger (dossiers.service) are replaced by SQL reads of billing-tree-read.
  // SQL: readProvisionTarget (1), provisions.service lock by id (1), imputation-context (2 active-only + 2 target-by-id),
  // billing-tree-read (4 active-only: invoice imputations + provision imputations, in the invoice trees and the ledgers;
  // F04.7.2e.1: +1 active-only, the imputations of the provision creation answer).
  assert.equal(checked, 15, `${checked} reads checked`);
  assert.deepEqual(offenders, []);
});

test('Recherche exhaustive — contrôle du contrôle : chaque forme de lecture non conforme introduite volontairement est détectée', () => {
  const clean = projectSources();
  const baseline = scanImputationReads(clean);
  const inject = (source: string) => scanImputationReads([...clean, { file: 'src/injected.ts', source }]);
  const cases: [string, string, 'offender' | 'unanalysed'][] = [
    ['SQL sans filtre actif', 'const SQL = `SELECT i."montant" FROM "ImputationProvision" i\n  WHERE i."factureId" = $1`;', 'offender'],
    ['SQL de l’historique hors imputation-history.ts', 'const SQL = `SELECT h."id" FROM "ImputationProvision" h\n  WHERE h."active" IS NULL`;', 'offender'],
    ['SQL filtré sur un autre alias', 'const SQL = `SELECT i."id" FROM "ImputationProvision" i JOIN "Facture" f ON f."id" = i."factureId"\n  WHERE f."active" IS TRUE`;', 'offender'],
    ['table lue par JOIN (forme non analysée)', 'const SQL = `SELECT i."montant" FROM "Facture" f JOIN "ImputationProvision" i ON i."factureId" = f."id" WHERE i."active" IS TRUE`;', 'unanalysed'],
    ['table qualifiée par le schéma', 'const SQL = `SELECT i."montant" FROM public."ImputationProvision" i WHERE i."active" IS TRUE`;', 'unanalysed'],
    ['relation Prisma sans ACTIVE_IMPUTATION_WHERE', 'const INCLUDE = { imputations: { orderBy: { dateImputation: "asc" } } };', 'offender'],
    ['accès direct au modèle hors lecteurs autorisés', 'await db.imputationProvision.findMany({ where: { factureId } });', 'offender'],
  ];
  for (const [name, source, expected] of cases) {
    const result = inject(source);
    if (expected === 'offender') assert.ok(result.offenders.length > baseline.offenders.length, `${name} : non détecté`);
    else assert.ok(result.unanalysed.length > baseline.unanalysed.length, `${name} : non détecté`);
  }
  // A conforming read is accepted (and counted): the control does not reject everything.
  const conforming = inject('const SQL = `SELECT i."montant" FROM "ImputationProvision" i JOIN "Facture" f ON f."id" = i."factureId"\n  WHERE i."active" IS TRUE`;');
  assert.deepEqual([conforming.offenders, conforming.unanalysed, conforming.checked], [baseline.offenders, baseline.unanalysed, baseline.checked + 1]);
});

test('Schéma et migrations : unicité active, RESTRICT, états documentés ; migration F04.5a non modifiée', () => {
  const schema = read('prisma/schema.prisma');
  const model = schema.slice(schema.indexOf('model ImputationProvision {'), schema.indexOf('model Document {'));
  assert.match(model, /@@unique\(\[provisionId, factureId, active\]\)/);
  assert.doesNotMatch(model, /@@unique\(\[provisionId, factureId\]\)/);
  assert.match(model, /active Boolean\? @default\(true\)/);
  assert.match(model, /provision Provision @relation\(fields: \[provisionId\], references: \[id\], onDelete: Restrict\)/);
  assert.match(model, /facture Facture @relation\(fields: \[factureId\], references: \[id\], onDelete: Restrict\)/);
  assert.match(model, /retraitPar User\? @relation\("ImputationProvisionRetraitPar", fields: \[retraitParId\], references: \[id\], onDelete: Restrict\)/);
  assert.match(schema, /active = false → FORBIDDEN/);
  const m2 = read('prisma/migrations/20261126010000_add_imputation_withdrawal_constraints/migration.sql');
  for (const name of ['ImputationProvision_active_not_false_check', 'ImputationProvision_retrait_state_check', 'ImputationProvision_montant_positive_check',
    'ImputationProvision_insertion_active_check', 'ImputationProvision_surimputation_check', 'ImputationProvision_retrait_immuable',
    'ImputationProvision_suppression_interdite', 'ImputationProvision_truncate_interdit', 'Provision_montant_imputations_check'])
    assert.ok(m2.includes(`"${name}"`), name);
  assert.match(m2, /i\."active" IS TRUE\) THEN\s+RAISE EXCEPTION 'AnnulationFinanciere: provision % still has imputations'/);
  const f045a = read('prisma/migrations/20261125010000_add_provision_cancellation_constraints/migration.sql');
  assert.match(f045a, /CREATE TRIGGER "ImputationProvision_retrait_serialise"/, 'F04.5a migration kept as applied');
  assert.match(f045a, /IF EXISTS \(SELECT 1 FROM "ImputationProvision" i WHERE i\."provisionId" = NEW\."cibleId"\) THEN/);
});
