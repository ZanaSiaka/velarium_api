// DASH-01 — unpaid balance and monthly entries/exits of the dashboard on a REAL PostgreSQL (disposable
// local cluster), with movements written by the real services. NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-dash01-integration.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';
import { businessMonth } from '../src/common/finance/treasury-flows';
import { authzFor } from './helpers/authz';
import { roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');

const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, authzFor(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions);
const finance = new FinanceService(prisma, activityLog, authzFor(prisma));
const factures = new FacturesService(prisma, activityLog, authzFor(prisma));
const provisions = new ProvisionsService(prisma, cancellationPermissions, authzFor(prisma));
const dashboard = new DashboardService(prisma, authzFor(prisma));

const NOW = businessMonth(new Date());
const Y = NOW.year;
const MOTIF = 'Opération saisie par erreur (DASH-01)';
let comptable = '', principal = '', clientId = '', bank = '', second = '';
/** Expected [entries, exits] per month of the current year, filled by the scenario. */
const expected = Array.from({ length: 12 }, () => [0, 0]);
const expectFlow = (month: number, side: 0 | 1, amount: number) => { expected[month - 1][side] += amount; };

const at = (month: number, day = 10) => `${Y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T12:00:00.000Z`;
const account = async (nom: string, devise = 'XOF') =>
  (await prisma.caisse.create({ data: { nom, type: 'BANCAIRE', devise, soldeInitial: '100000.00', moyensOperation: ['VIREMENT', 'CHEQUE'] } })).id;
const manual = async (type: 'ENTREE' | 'SORTIE' | 'TRANSFERT', montant: number, date: string) =>
  (await finance.createManualMouvement({ type, montant, date, caisseId: bank, categorie: 'AUTRE', moyenPaiement: 'VIREMENT', description: 'Mouvement DASH-01',
    ...(type === 'TRANSFERT' ? { caisseDestinationId: second } : { source: type === 'ENTREE' ? 'REMBOURSEMENT' : 'ACHAT' }) } as any, comptable, 'COMPTABLE' as any, randomUUID())).id;
const newDossier = async () => (await prisma.dossier.create({ data: { reference: `DASH-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
/** 1 000 HT + 18 % = 1 180 TTC. */
const newInvoice = async (dossierId: string) =>
  (await factures.create({ dossierId, dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }] } as any, comptable, randomUUID()) as any).id as string;
const pay = async (factureId: string, montant: number, date: string) => {
  const key = randomUUID();
  await factures.addPaiement(factureId, { montant, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: date } as any, comptable, key);
  return `invoice-payment-${key}`;
};
const cancel = (cible: string, cibleId: string) => cancellations.cancel({ cible, cibleId, motif: MOTIF } as any, comptable, randomUUID()) as Promise<any>;
const flows = async (year?: string, role = 'COMPTABLE') => dashboard.getAnnualFlows(await roleUserId(prisma, role), year);
const summary = async () => dashboard.getSummary(await acctId()) as Promise<any>;

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const user = (role: string) => prisma.user.create({ data: { name: role, email: `${role}-${randomUUID()}@dash01.test`, passwordHash: 'x', role: role as any } });
  comptable = (await user('COMPTABLE')).id;
  principal = (await user('AVOCAT')).id;
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal, version: 1, designationReference: 'DASH-01-TEST' } });
  clientId = (await prisma.client.create({ data: { nom: 'Client DASH-01' } })).id;
  bank = await account('Banque DASH-01');
  second = await account('Banque DASH-01 bis');
});
after(async () => { await prisma.$disconnect(); });

test('PG — base sans facture ni mouvement : impayés 0 (et non « indisponible »), 12 mois à 0', async () => {
  const s = await summary();
  assert.equal(s.impayes, 0);
  assert.deepEqual(s.impayesDetail, { montantExact: '0.00', facturesPrisesEnCompte: 0, facturesNonDeterminables: 0, complet: true });
  const f = await flows();
  assert.equal(f.annee, Y);
  assert.deepEqual(f.mois.map(m => m.mois), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.ok(f.mois.every(m => m.entreesExact === '0.00' && m.sortiesExact === '0.00'));
  assert.deepEqual([f.totalEntreesExact, f.totalSortiesExact, f.devise, f.fuseau], ['0.00', '0.00', 'XOF', 'Africa/Abidjan']);
  assert.deepEqual(f.anneesDisponibles, [Y]);
});

test('PG — impayés : paiement partiel, paiement annulé, imputation de provision, brouillon exclu, sans double compte', async () => {
  const partial = await newInvoice(await newDossier());
  await pay(partial, 400, at(1)); expectFlow(1, 0, 400);
  assert.equal((await summary()).impayes, 780);

  const cancelled = await newInvoice(await newDossier());
  const payment = await pay(cancelled, 1180, at(2)); expectFlow(2, 0, 1180);
  assert.equal((await summary()).impayes, 780, 'facture soldée : rien de plus');
  await cancel('PAIEMENT', payment); expectFlow(NOW.month, 0, -1180);
  assert.equal((await summary()).impayes, 780 + 1180, 'paiement annulé : le reste à payer revient');

  const dossier = await newDossier(), imputed = await newInvoice(dossier);
  const provision = (await provisions.create({ dossierId: dossier, montant: 500, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: at(3) } as any, comptable, randomUUID()) as any).id as string;
  expectFlow(3, 0, 500);
  const beforeAllocation = await flows();
  await provisions.createImputation(provision, { factureId: imputed, montant: 300 } as any, comptable, randomUUID());
  assert.deepEqual(await flows(), beforeAllocation, 'une imputation ne crée aucun encaissement');

  const draft = await newInvoice(dossier);
  await prisma.facture.update({ where: { id: draft }, data: { statut: 'BROUILLON' } });

  const s = await summary();
  assert.equal(s.impayes, 780 + 1180 + 880);
  assert.deepEqual(s.impayesDetail, { montantExact: '2840.00', facturesPrisesEnCompte: 3, facturesNonDeterminables: 0, complet: true });
});

test('PG — flux mensuels : transferts exclus, annulations en négatif à leur date, bornes d’année, mois vides', async () => {
  await manual('ENTREE', 2000.5, at(4)); expectFlow(4, 0, 2000.5);
  await manual('SORTIE', 700.25, at(4, 20)); expectFlow(4, 1, 700.25);
  const wrongExit = await manual('SORTIE', 90, at(5)); expectFlow(5, 1, 90);
  await cancel('MOUVEMENT', wrongExit); expectFlow(NOW.month, 1, -90);
  const transfer = await manual('TRANSFERT', 5000, at(6));
  await cancel('MOUVEMENT', transfer);
  await manual('TRANSFERT', 1234, at(6, 12));
  await manual('ENTREE', 11, `${Y - 1}-12-31T23:59:59.999Z`);
  await manual('ENTREE', 13, `${Y}-01-01T00:00:00.000Z`); expectFlow(1, 0, 13);

  const f = await flows(String(Y));
  assert.deepEqual(f.mois.map(m => [Number(m.entreesExact), Number(m.sortiesExact)]), expected.map(row => row.map(value => Math.round(value * 100) / 100)));
  assert.equal(Number(f.totalEntreesExact), Math.round(expected.reduce((t, row) => t + row[0], 0) * 100) / 100);
  assert.equal(Number(f.totalSortiesExact), Math.round(expected.reduce((t, row) => t + row[1], 0) * 100) / 100);
  if (NOW.month !== 6) assert.deepEqual([f.mois[5].entreesExact, f.mois[5].sortiesExact], ['0.00', '0.00'], 'juin : transferts seuls');

  const previous = await flows(String(Y - 1));
  assert.deepEqual([previous.mois[11].entreesExact, previous.totalEntreesExact], ['11.00', '11.00']);
  assert.deepEqual(previous.anneesDisponibles, [Y, Y - 1]);
  const empty = await flows(String(Y - 5));
  assert.equal(empty.mois.length, 12);
  assert.deepEqual([empty.totalEntreesExact, empty.totalSortiesExact], ['0.00', '0.00']);

  // Independent oracle: plain SQL on the same movements.
  const oracle = await prisma.$queryRaw<{ m: number; e: string; s: string }[]>`
    SELECT EXTRACT(MONTH FROM ("date" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Abidjan')::int AS m,
      SUM(CASE WHEN "type" = 'ENTREE' AND "source" <> 'CONTRE_PASSATION' THEN "montant" WHEN "type" = 'SORTIE' AND "source" = 'CONTRE_PASSATION' THEN -"montant" ELSE 0 END)::numeric(18,2)::text AS e,
      SUM(CASE WHEN "type" = 'SORTIE' AND "source" <> 'CONTRE_PASSATION' THEN "montant" WHEN "type" = 'ENTREE' AND "source" = 'CONTRE_PASSATION' THEN -"montant" ELSE 0 END)::numeric(18,2)::text AS s
    FROM "MouvementFinance" WHERE "type" <> 'TRANSFERT' AND "date" >= make_date(${Y}::int, 1, 1) AND "date" < make_date(${Y}::int + 1, 1, 1) GROUP BY 1`;
  for (const row of oracle) assert.deepEqual([f.mois[row.m - 1].entreesExact, f.mois[row.m - 1].sortiesExact], [row.e, row.s], `mois ${row.m}`);
});

test('PG — lecture ambiguë : total complet indisponible, total partiel annoncé ; historique sans mouvement non ajouté', async () => {
  const before = await flows(), s0 = await summary();
  const legacy = await newInvoice(await newDossier());
  await prisma.paiement.create({ data: { factureId: legacy, montant: '100.00', moyenPaiement: 'VIREMENT', datePaiement: new Date(at(7)) } as any });
  const s = await summary();
  assert.equal(s.impayes, null);
  assert.deepEqual(s.impayesDetail, { montantExact: s0.impayesDetail.montantExact, facturesPrisesEnCompte: s0.impayesDetail.facturesPrisesEnCompte, facturesNonDeterminables: 1, complet: false });
  const f = await flows();
  assert.deepEqual(f.mois, before.mois, 'aucun flux ajouté sans mouvement');
  assert.deepEqual(f.historiqueSansMouvement, { paiements: 1, provisions: 0 });
});

test('PG — permissions et paramètres : mêmes rôles que les finances, année invalide refusée', async () => {
  for (const role of ['JURISTE', 'SECRETARIAT', 'AVOCAT_STAGIAIRE']) {
    await assert.rejects(async () => flows(undefined, role), (error: any) => error.getStatus?.() === 403, role);
  }
  assert.equal((await flows(undefined, 'AVOCAT')).annee, Y);
  for (const year of ['', 'abc', '26', '1999', '2101', '2026-01']) {
    await assert.rejects(flows(year), (error: any) => error.getStatus?.() === 400, year);
  }
});

