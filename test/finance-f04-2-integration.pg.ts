// FINANCE F04.2 — cancellation (contre-passation) on a REAL PostgreSQL (disposable local cluster only).
// Real Serializable transactions, row locks, unique indexes and CHECK constraints of the migration,
// and the real AUTH-02 InvitationAuthorizationService. NEVER point it at Neon or a shared database.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-2-integration.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';
import { authzFor } from './helpers/authz';
import { roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');

const PARALLEL = 8;
const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const invitations = new InvitationAuthorizationService(prisma);
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, authzFor(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions);
const finance = new FinanceService(prisma, activityLog, authzFor(prisma));
const provisions = new ProvisionsService(prisma, cancellationPermissions, authzFor(prisma));
const dashboard = new DashboardService(prisma, authzFor(prisma));

const u = { comptable: '', principal: '', avocat: '', delegue: '', juriste: '' };
const acc = { main: '', poor: '', inactive: '', cash: '' };
/** DEV-04.3 — a non-XOF account is refused by the database (caisse_devise_xof_check). */
const xofOnly = (e: any) => /caisse_devise_xof_check/.test(`${e?.message ?? ''} ${JSON.stringify(e?.meta ?? {})}`);
let dossierId = '';
const MOTIF = 'Correction d’une erreur de saisie';

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@f04.test`, passwordHash: 'x', role: role as any } });
const account = (data: Partial<Prisma.CaisseUncheckedCreateInput>) => prisma.caisse.create({ data: { nom: 'Compte', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '0.00', moyensOperation: ['VIREMENT', 'CHEQUE'], ...data } as any });
const entry = (caisseId: string, montant: number, extra: Record<string, unknown> = {}) =>
  finance.createManualMouvement({ moyenPaiement: 'VIREMENT', type: 'ENTREE', montant, categorie: 'DEPOT', caisseId, source: 'AUTRE', sourceLibelle: 'Apport', date: '2026-11-20', ...extra } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
const cancel = (cibleId: string, actor = u.comptable, key = randomUUID(), motif = MOTIF) => cancellations.cancel({ cible: 'MOUVEMENT', cibleId, motif }, actor, key);
const balance = async (id: string) => (await finance.findCaisse(id, 'COMPTABLE' as any, undefined, undefined, await acctId())).soldeExact;
const settle = <T>(calls: Promise<T>[]) => Promise.allSettled(calls);
const statusOf = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? 200 : (r.reason?.getStatus?.() ?? r.reason?.code ?? 'ERR'));

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, avocat, delegue, juriste] = await Promise.all([
    user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'), user('AVOCAT', 'avocat'), user('AVOCAT', 'delegue'), user('JURISTE', 'juriste')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, avocat: avocat.id, delegue: delegue.id, juriste: juriste.id });
  // AUTH-02 authority and delegation, as the real service reads them (local disposable data only).
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'F04-2-TEST' } });
  await prisma.invitationDelegation.create({ data: { delegateUserId: delegue.id, grantedById: principal.id, authorityVersion: 1, assignableRoles: ['JURISTE'] } });
  const client = await prisma.client.create({ data: { nom: 'Client F04' } });
  dossierId = (await prisma.dossier.create({ data: { reference: `F04-${Date.now()}`, clientId: client.id, avocatResponsableId: principal.id, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
  acc.main = (await account({ nom: 'Banque F04', soldeInitial: '1000000.00' })).id;
  acc.poor = (await account({ nom: 'Mobile F04' })).id;
  acc.cash = (await account({ nom: 'Caisse espèces F04', type: 'ESPECES', moyensOperation: ['ESPECES'], soldeInitial: '1000000.00' })).id;
  acc.inactive = (await account({ nom: 'Ancien compte' })).id;
});

after(async () => { await prisma.$disconnect(); });

// ---------------------------------------------------------------- 1–7: the three natures, balances, original kept
test('PG — entrée manuelle annulée : 1 contre-passation (sortie), original conservé, solde neutralisé, journal', async () => {
  const before = await balance(acc.main);
  const original = await entry(acc.main, 180000);
  assert.equal(await balance(acc.main), (Number(before) + 180000).toFixed(2));
  const result = await cancel(original.id);
  assert.equal(await balance(acc.main), before);
  assert.equal(result.contrePassations.length, 1);
  const reversal = await prisma.mouvementFinance.findUniqueOrThrow({ where: { id: result.contrePassations[0].id } });
  assert.equal(reversal.type, 'SORTIE');
  assert.equal(reversal.source, 'CONTRE_PASSATION');
  assert.equal(reversal.montant.toFixed(2), '180000.00');
  assert.equal(reversal.categorie, 'DEPOT');
  assert.equal(reversal.caisseId, acc.main);
  assert.equal(reversal.contrePasseMouvementId, original.id);
  assert.equal(reversal.userId, u.comptable);
  assert.ok(Math.abs(reversal.date.getTime() - Date.now()) < 60_000, 'date du jour (D7)');
  const kept = await prisma.mouvementFinance.findUniqueOrThrow({ where: { id: original.id } });
  assert.equal(kept.montant.toFixed(2), '180000.00');
  assert.equal(kept.source, 'AUTRE');
  const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'ANNULATION_FINANCIERE', entityId: result.id } });
  const meta = log.metadata as Record<string, unknown>;
  assert.equal(meta.mouvementOrigineId, original.id);
  assert.equal(meta.contrePassationId, reversal.id);
  assert.equal(meta.motif, MOTIF);
  assert.equal(meta.montantExact, '180000.00');
  assert.equal(meta.caisseId, acc.main);
});

test('PG — sortie manuelle annulée : contre-passation en entrée, solde restauré', async () => {
  const before = await balance(acc.main);
  const exit = await finance.createManualMouvement({ moyenPaiement: 'VIREMENT', type: 'SORTIE', montant: 25000.5, categorie: 'FOURNITURES', caisseId: acc.main, source: 'ACHAT', date: '2026-11-20' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  const result = await cancel(exit.id, u.principal);
  assert.equal(result.contrePassations[0].type, 'ENTREE');
  assert.equal(await balance(acc.main), before);
});

test('PG — dépense de dossier annulée : dossier conservé sur la contre-passation, total des dépenses du dossier net', async () => {
  const expense = await finance.createDossierExpense(dossierId, { categorie: 'TRANSPORT', motif: 'Taxi audience', montant: 7500, date: '2026-11-20', caisseId: acc.cash } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  const kept = await finance.createDossierExpense(dossierId, { categorie: 'RESTAURATION', motif: 'Repas client', montant: 12000, date: '2026-11-20', caisseId: acc.cash } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  const preview = await cancellations.preview('MOUVEMENT', expense.id, u.comptable);
  assert.equal(preview.nature, 'DEPENSE_DOSSIER');
  const result = await cancel(expense.id);
  const reversal = await prisma.mouvementFinance.findUniqueOrThrow({ where: { id: result.contrePassations[0].id } });
  assert.equal(reversal.dossierId, dossierId);
  const list: any = await finance.findMouvements('COMPTABLE' as any, { dossierId, type: 'SORTIE', avecTotaux: true }, await acctId());
  assert.deepEqual(list.totauxParDevise, [{ devise: 'XOF', montant: '12000.00' }]);
  assert.ok(list.items.some((row: any) => row.id === expense.id && row.annulationOrigine?.motif === MOTIF), 'dépense d’origine visible, marquée annulée');
  assert.ok(list.items.some((row: any) => row.id === kept.id && !row.annulationOrigine));
});

// ---------------------------------------------------------------- 5: statistics
test('PG — statistiques : +180 000 puis contre-passation → recettes et dépenses inchangées (tableau Finance et tableau général)', async () => {
  const fin0 = await finance.getDashboard('COMPTABLE' as any, await acctId());
  const day = new Date().toISOString().slice(0, 10);
  const gen0: any = await dashboard.getSummary(await acctId(), '2026-01-01', day);
  const original = await entry(acc.main, 180000, { date: new Date().toISOString() });
  await cancel(original.id);
  const fin1 = await finance.getDashboard('COMPTABLE' as any, await acctId());
  const gen1: any = await dashboard.getSummary(await acctId(), '2026-01-01', day);
  const xof = (d: any) => d.totauxParDevise.find((t: any) => t.devise === 'XOF');
  assert.equal(xof(fin1).totalEntrees, xof(fin0).totalEntrees);
  assert.equal(xof(fin1).totalSorties, xof(fin0).totalSorties);
  assert.equal(xof(fin1).solde, xof(fin0).solde);
  assert.notEqual(gen0.totalEntrees, null, 'tableau général : totaux disponibles (sinon le test ne prouverait rien)');
  assert.equal(gen1.totalEntrees, gen0.totalEntrees);
  assert.equal(gen1.totalSorties, gen0.totalSorties);
  const all: any = await finance.findMouvements('COMPTABLE' as any, { caisseId: acc.main, avecTotaux: true }, await acctId());
  assert.ok(all.items.some((row: any) => row.id === original.id) && all.items.some((row: any) => row.contrePasseMouvementId === original.id), 'original et contre-passation visibles');
});

// ---------------------------------------------------------------- 8–11: idempotency and concurrency
test(`PG — ${PARALLEL} requêtes concurrentes, même clé → 1 annulation, 1 contre-passation, réponses identiques`, async () => {
  const original = await entry(acc.main, 1000);
  const key = randomUUID();
  const results = await settle(Array.from({ length: PARALLEL }, () => cancel(original.id, u.comptable, key)));
  assert.deepEqual(results.map(statusOf), Array(PARALLEL).fill(200));
  assert.equal(new Set(results.map(r => (r as any).value.id)).size, 1);
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: original.id } }), 1);
  assert.equal(await prisma.mouvementFinance.count({ where: { contrePasseMouvementId: original.id } }), 1);
  // Retry after success (and after a simulated restart: new service instances, same database).
  const restarted = new FinanceCancellationService(new PrismaService(), activityLog, cancellationPermissions);
  const replay = await restarted.cancel({ cible: 'MOUVEMENT', cibleId: original.id, motif: MOTIF }, u.comptable, key);
  assert.equal(replay.id, `cancellation-${key}`);
  assert.equal(await prisma.mouvementFinance.count({ where: { contrePasseMouvementId: original.id } }), 1);
});

test(`PG — ${PARALLEL} requêtes concurrentes, clés différentes → 1 succès, les autres 409 « déjà annulée »`, async () => {
  const original = await entry(acc.main, 2000);
  const results = await settle(Array.from({ length: PARALLEL }, () => cancel(original.id)));
  const statuses = results.map(statusOf);
  assert.equal(statuses.filter(s => s === 200).length, 1, JSON.stringify(statuses));
  assert.equal(statuses.filter(s => s === 409).length, PARALLEL - 1, JSON.stringify(statuses));
  assert.equal(await prisma.mouvementFinance.count({ where: { contrePasseMouvementId: original.id } }), 1);
  await assert.rejects(cancel(original.id), (e: any) => e.getStatus() === 409);
});

test('PG — même clé avec un autre motif ou un autre auteur → 409, aucune écriture', async () => {
  const original = await entry(acc.main, 3000);
  const key = randomUUID();
  await cancel(original.id, u.comptable, key);
  await assert.rejects(cancel(original.id, u.comptable, key, 'Autre motif différent'), (e: any) => e.getStatus() === 409);
  await assert.rejects(cancel(original.id, u.principal, key), (e: any) => e.getStatus() === 409);
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: original.id } }), 1);
});

// ---------------------------------------------------------------- 12–14: balance and accounts
test('PG — solde insuffisant → 422 SOLDE_INSUFFISANT, aucune écriture ; jamais de solde négatif', async () => {
  const original = await entry(acc.poor, 50000);
  await finance.createManualMouvement({ moyenPaiement: 'VIREMENT', type: 'SORTIE', montant: 30000, categorie: 'ACHAT', caisseId: acc.poor, source: 'ACHAT', date: '2026-11-20' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  const preview = await cancellations.preview('MOUVEMENT', original.id, u.comptable);
  assert.deepEqual(preview.blocages.map(b => b.code), ['SOLDE_INSUFFISANT']);
  await assert.rejects(cancel(original.id), (e: any) => e.getStatus() === 422 && e.getResponse().code === 'SOLDE_INSUFFISANT');
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: original.id } }), 0);
  assert.equal(await balance(acc.poor), '20000.00');
});

test('PG — compte désactivé : contre-passation autorisée, le compte reste désactivé et refuse les opérations ordinaires', async () => {
  const original = await finance.createManualMouvement({ moyenPaiement: 'VIREMENT', type: 'SORTIE', montant: 0.01, categorie: 'FRAIS_BANCAIRES', caisseId: acc.main, source: 'AUTRE', sourceLibelle: 'Frais', date: '2026-11-20' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  // Move an exit onto the inactive account through a dedicated movement created while active.
  const exit = await entry(acc.inactive, 100);
  await prisma.caisse.update({ where: { id: acc.inactive }, data: { active: false } });
  await cancel(exit.id);
  assert.equal((await prisma.caisse.findUniqueOrThrow({ where: { id: acc.inactive } })).active, false);
  assert.equal(await balance(acc.inactive), '0.00');
  await assert.rejects(entry(acc.inactive, 10), /désactivé/);
  await cancel(original.id); // cleanup of the 0.01 exit on the main account
});

// DEV-04.3 — an account in the historical label FCFA (or any non-XOF currency) can no longer exist: the database
// refuses it. The application guard DEVISE_HISTORIQUE stays covered by finance-f04-2-cancellation.test.ts.
test('PG — compte non XOF (FCFA, EUR) refusé par la base (caisse_devise_xof_check), à la création comme à la modification', async () => {
  for (const devise of ['FCFA', 'EUR']) {
    await assert.rejects(prisma.caisse.create({ data: { nom: `Historique ${devise}`, type: 'BANCAIRE', devise, soldeInitial: '0.00', moyensOperation: ['VIREMENT'] } }), xofOnly, devise);
  }
  await assert.rejects(prisma.caisse.update({ where: { id: acc.main }, data: { devise: 'FCFA' } }), xofOnly);
  assert.equal((await prisma.caisse.findUniqueOrThrow({ where: { id: acc.main } })).devise, 'XOF');
});

// ---------------------------------------------------------------- 15–19: permissions with the real AUTH-02 service
test('PG — permissions : AVOCAT ordinaire 403, délégué AUTH-02 403, JURISTE 403 ; COMPTABLE et principal AVOCAT autorisés', async () => {
  const original = await entry(acc.main, 4000);
  for (const actor of [u.avocat, u.delegue, u.juriste]) {
    await assert.rejects(cancel(original.id, actor), (e: any) => e.getStatus() === 403);
  }
  assert.equal((await cancellationPermissions.evaluate(u.comptable)).allowed, true);
  assert.equal((await cancellationPermissions.evaluate(u.principal)).allowed, true);
  assert.equal((await cancellationPermissions.evaluate(u.delegue)).allowed, false);
  // PERM-03.3: the preview itself is reserved to the principal / accountant (no informational preview for lawyers).
  await assert.rejects(cancellations.preview('MOUVEMENT', original.id, u.avocat), (e: any) => e.getStatus() === 403);
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: original.id } }), 0);
});

test('PG — responsable principal sans rôle Finance (devenu JURISTE) : refusé ; rétabli AVOCAT : autorisé', async () => {
  await prisma.user.update({ where: { id: u.principal }, data: { role: 'JURISTE' } });
  try {
    assert.deepEqual(await cancellationPermissions.evaluate(u.principal), { allowed: false, reason: 'SANS_ACCES_FINANCE' });
    // Inoperative authority (principal no longer AVOCAT) never grants anything to another AVOCAT either.
    assert.equal((await cancellationPermissions.evaluate(u.avocat)).allowed, false);
  } finally {
    await prisma.user.update({ where: { id: u.principal }, data: { role: 'AVOCAT' } });
  }
  assert.equal((await cancellationPermissions.evaluate(u.principal)).allowed, true);
});

// ---------------------------------------------------------------- 20–22: refused targets and reason
test('PG — mouvement automatique (provision), contre-passation, transfert : refusés', async () => {
  const provision: any = await provisions.create({ dossierId, montant: 10000, caisseId: acc.main, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, u.comptable, randomUUID());
  await assert.rejects(cancel(provision.mouvementFinanceId), (e: any) => e.getResponse().code === 'OPERATION_AUTOMATIQUE');
  const original = await entry(acc.main, 5000);
  const done = await cancel(original.id);
  await assert.rejects(cancel(done.contrePassations[0].id), (e: any) => e.getResponse().code === 'CONTRE_PASSATION');
  const transfer = await finance.createManualMouvement({ type: 'TRANSFERT', montant: 100, categorie: 'AUTRE', caisseId: acc.main, caisseDestinationId: acc.poor, date: '2026-11-20' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  // FINANCE F04.3 — a coherent XOF transfer is now cancellable (detailed tests: finance-f04-3-integration.pg.ts).
  const reversedTransfer = await cancel(transfer.id);
  assert.equal(reversedTransfer.contrePassations[0].type, 'TRANSFERT');
  await assert.rejects(cancel('inexistant'), (e: any) => e.getStatus() === 404);
});

test('PG — motif absent ou invalide → 400 ; clé absente → 400', async () => {
  const original = await entry(acc.main, 6000);
  for (const motif of ['', 'court', 'x'.repeat(501)]) await assert.rejects(cancel(original.id, u.comptable, randomUUID(), motif), (e: any) => e.getStatus() === 400);
  await assert.rejects(cancellations.cancel({ cible: 'MOUVEMENT', cibleId: original.id, motif: MOTIF }, u.comptable, undefined), (e: any) => e.getStatus() === 400);
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: original.id } }), 0);
});

// ---------------------------------------------------------------- 23: atomicity
test('PG — échec transactionnel (journal indisponible) → aucune annulation ni contre-passation ; la même clé reste utilisable', async () => {
  const original = await entry(acc.main, 7000);
  const key = randomUUID();
  const failing = new FinanceCancellationService(prisma, { log: async () => { throw new Error('journal indisponible'); } } as any, cancellationPermissions);
  await assert.rejects(failing.cancel({ cible: 'MOUVEMENT', cibleId: original.id, motif: MOTIF }, u.comptable, key), /journal indisponible/);
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: original.id } }), 0);
  assert.equal(await prisma.mouvementFinance.count({ where: { contrePasseMouvementId: original.id } }), 0);
  const ok = await cancel(original.id, u.comptable, key);
  assert.equal(ok.id, `cancellation-${key}`);
});

// ---------------------------------------------------------------- database-level guarantees
test('PG — contraintes SQL : seconde contre-passation, motif court, source CONTRE_PASSATION sans lien → refusés par la base', async () => {
  const original = await entry(acc.main, 8000);
  const done = await cancel(original.id);
  await assert.rejects(prisma.mouvementFinance.create({ data: { type: 'SORTIE', montant: '8000.00', categorie: 'DEPOT', source: 'CONTRE_PASSATION', caisseId: acc.main, userId: u.comptable, contrePasseMouvementId: original.id, annulationId: done.id } }), /Unique constraint|unique/i);
  await assert.rejects(prisma.annulationFinanciere.create({ data: { id: `cancellation-${randomUUID()}`, cible: 'MOUVEMENT', cibleId: 'x', motif: 'court', auteurId: u.comptable, dateEffet: new Date(), mouvementOrigineId: 'x' } }), /check|violates|constraint/i);
  await assert.rejects(prisma.mouvementFinance.create({ data: { type: 'ENTREE', montant: '1.00', categorie: 'DEPOT', source: 'CONTRE_PASSATION', caisseId: acc.main, userId: u.comptable } }), /check|violates|constraint/i);
});

// ---------------------------------------------------------------- 24: F02 / F03 preserved
test('PG — F02/F03 préservés : source CONTRE_PASSATION et catégorie réservée refusées en saisie manuelle ; idempotence F03 intacte', async () => {
  await assert.rejects(finance.createManualMouvement({ moyenPaiement: 'VIREMENT', type: 'ENTREE', montant: 10, categorie: 'DEPOT', caisseId: acc.main, source: 'CONTRE_PASSATION', sourceLibelle: 'x' } as any, u.comptable, 'COMPTABLE' as any, randomUUID()), (e: any) => e.getStatus() === 400);
  await assert.rejects(finance.createManualMouvement({ moyenPaiement: 'VIREMENT', type: 'ENTREE', montant: 10, categorie: 'PROVISION', caisseId: acc.main, source: 'AUTRE', sourceLibelle: 'x' } as any, u.comptable, 'COMPTABLE' as any, randomUUID()), (e: any) => e.getStatus() === 400);
  const key = randomUUID();
  const dto = { moyenPaiement: 'VIREMENT', type: 'ENTREE', montant: 10, categorie: 'DEPOT', caisseId: acc.main, source: 'AUTRE', sourceLibelle: 'x', date: '2026-11-20' } as any;
  const [a, b] = await Promise.all([finance.createManualMouvement(dto, u.comptable, 'COMPTABLE' as any, key), finance.createManualMouvement(dto, u.comptable, 'COMPTABLE' as any, key)]);
  assert.equal(a.id, b.id);
});

test('PG — cohérence finale : soldes de l’application = recalcul SQL ; aucun solde négatif', async () => {
  for (const account of await finance.findCaisses('COMPTABLE' as any, await acctId())) {
    const [row] = await prisma.$queryRaw<{ solde: string }[]>`
      SELECT (c."soldeInitial"
        + coalesce((SELECT sum(CASE WHEN m."type" = 'ENTREE' THEN m."montant" ELSE -m."montant" END) FROM "MouvementFinance" m WHERE m."caisseId" = c."id"), 0)
        + coalesce((SELECT sum(m."montant") FROM "MouvementFinance" m WHERE m."caisseDestinationId" = c."id" AND m."type" = 'TRANSFERT'), 0))::text AS solde
      FROM "Caisse" c WHERE c."id" = ${account.id}`;
    assert.equal(Number(row.solde).toFixed(2), account.soldeExact);
    assert.ok(Number(account.soldeExact) >= 0, account.nom);
  }
});
