// FINANCE F04.3 — cancellation of transfers on a REAL PostgreSQL (disposable local cluster only).
// Real Serializable transactions, two-account row locks, unique indexes and CHECK constraints of the
// F04.2 migration, real AUTH-02 InvitationAuthorizationService. NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-3-integration.pg.ts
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
import { FinancePermissionService } from '../src/modules/finance/finance-permission.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';

const PARALLEL = 8;
const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const financePermissions = new FinancePermissionService();
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, financePermissions, new InvitationAuthorizationService(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions, financePermissions);
const finance = new FinanceService(prisma, activityLog, financePermissions);
const dashboard = new DashboardService(prisma, financePermissions);

const u = { comptable: '', principal: '', avocat: '', delegue: '', juriste: '' };
const MOTIF = 'Transfert saisi sur le mauvais compte';

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@f043.test`, passwordHash: 'x', role: role as any } });
const account = async (nom: string, soldeInitial = '0.00', devise = 'XOF') =>
  (await prisma.caisse.create({ data: { nom, type: 'BANCAIRE', devise, soldeInitial, moyensOperation: ['VIREMENT', 'CHEQUE'] } })).id;
const transferTo = (from: string, to: string, montant: number) =>
  finance.createManualMouvement({ type: 'TRANSFERT', montant, categorie: 'AUTRE', caisseId: from, caisseDestinationId: to, moyenPaiement: 'VIREMENT', date: '2026-11-22' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
const exitFrom = (caisseId: string, montant: number) =>
  finance.createManualMouvement({ type: 'SORTIE', montant, categorie: 'ACHAT', caisseId, source: 'ACHAT', date: '2026-11-22' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
const cancel = (cibleId: string, actor = u.comptable, key = randomUUID(), motif = MOTIF) => cancellations.cancel({ cible: 'MOUVEMENT', cibleId, motif }, actor, key);
const balance = async (id: string) => (await finance.findCaisse(id, 'COMPTABLE' as any)).soldeExact;
const statusOf = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? 200 : (r.reason?.getStatus?.() ?? r.reason?.code ?? 'ERR'));

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, avocat, delegue, juriste] = await Promise.all([
    user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'), user('AVOCAT', 'avocat'), user('AVOCAT', 'delegue'), user('JURISTE', 'juriste')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, avocat: avocat.id, delegue: delegue.id, juriste: juriste.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'F04-3-TEST' } });
  await prisma.invitationDelegation.create({ data: { delegateUserId: delegue.id, grantedById: principal.id, authorityVersion: 1, assignableRoles: ['JURISTE'] } });
});

after(async () => { await prisma.$disconnect(); });

test('PG — transfert XOF annulé : un seul TRANSFERT inverse B→A, soldes des deux comptes restaurés, original conservé, journal', async () => {
  const A = await account('Banque A', '500000.00'), B = await account('Caisse B');
  const [a0, b0] = [await balance(A), await balance(B)];
  const original = await transferTo(A, B, 180000);
  assert.deepEqual([await balance(A), await balance(B)], ['320000.00', '180000.00']);
  const preview = await cancellations.preview('MOUVEMENT', original.id, u.comptable);
  assert.equal(preview.nature, 'TRANSFERT');
  assert.equal(preview.peutAnnuler, true);
  assert.equal(preview.compte!.id, B, 'F04.2 compte = compte qui restitue');
  assert.equal(preview.compteDestination!.id, B);
  assert.deepEqual(preview.soldes.map(s => [s.role, s.avantExact, s.apresExact]), [['ORIGINE', '320000.00', '500000.00'], ['DESTINATION', '180000.00', '0.00']]);
  assert.deepEqual([preview.contrePassation!.caisseId, preview.contrePassation!.caisseDestinationId, preview.contrePassation!.type], [B, A, 'TRANSFERT']);

  const result = await cancel(original.id);
  assert.deepEqual([await balance(A), await balance(B)], [a0, b0]);
  assert.equal(result.contrePassations.length, 1);
  const reversal = await prisma.mouvementFinance.findUniqueOrThrow({ where: { id: result.contrePassations[0].id } });
  assert.deepEqual([reversal.type, reversal.source, reversal.caisseId, reversal.caisseDestinationId], ['TRANSFERT', 'CONTRE_PASSATION', B, A]);
  assert.equal(reversal.montant.toFixed(2), '180000.00');
  assert.equal(reversal.categorie, 'AUTRE');
  assert.equal(reversal.moyenPaiement, 'VIREMENT');
  assert.equal(reversal.contrePasseMouvementId, original.id);
  assert.ok(Math.abs(reversal.date.getTime() - Date.now()) < 60_000, 'date serveur du jour (D7/T4)');
  const kept = await prisma.mouvementFinance.findUniqueOrThrow({ where: { id: original.id } });
  assert.deepEqual([kept.caisseId, kept.caisseDestinationId, kept.source, kept.montant.toFixed(2)], [A, B, 'TRANSFERT', '180000.00']);
  const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'ANNULATION_FINANCIERE', entityId: result.id } });
  const meta = log.metadata as Record<string, unknown>;
  assert.deepEqual([meta.nature, meta.caisseId, meta.caisseDestinationId, meta.contrePassationCaisseId, meta.contrePassationCaisseDestinationId], ['TRANSFERT', A, B, B, A]);
  assert.equal(meta.motif, MOTIF);
  const list: any = await finance.findMouvements('COMPTABLE' as any, { caisseId: A });
  assert.ok(list.some((row: any) => row.id === original.id && row.annulationOrigine) && list.some((row: any) => row.contrePasseMouvementId === original.id), 'les deux lignes visibles');
});

test('PG — statistiques : un transfert et sa contre-passation ne changent ni recettes ni dépenses', async () => {
  const A = await account('Stat A', '100000.00'), B = await account('Stat B');
  const day = new Date().toISOString().slice(0, 10);
  const fin0 = await finance.getDashboard('COMPTABLE' as any), gen0: any = await dashboard.getSummary('COMPTABLE' as any, '2026-01-01', day);
  const original = await transferTo(A, B, 40000);
  await cancel(original.id);
  const fin1 = await finance.getDashboard('COMPTABLE' as any), gen1: any = await dashboard.getSummary('COMPTABLE' as any, '2026-01-01', day);
  const xof = (d: any) => d.totauxParDevise.find((t: any) => t.devise === 'XOF');
  assert.deepEqual([xof(fin1).totalEntrees, xof(fin1).totalSorties], [xof(fin0).totalEntrees, xof(fin0).totalSorties]);
  assert.equal(xof(fin1).solde, xof(fin0).solde, 'solde global inchangé (comptes créés avant la mesure)');
  assert.notEqual(gen0.totalEntrees, null);
  assert.deepEqual([gen1.totalEntrees, gen1.totalSorties], [gen0.totalEntrees, gen0.totalSorties]);
});

test('PG — solde insuffisant sur le compte de destination → 422, aucune écriture, aucun solde négatif', async () => {
  const A = await account('Insuff A', '100000.00'), B = await account('Insuff B');
  const original = await transferTo(A, B, 50000);
  await exitFrom(B, 30000);
  const preview = await cancellations.preview('MOUVEMENT', original.id, u.comptable);
  assert.deepEqual(preview.blocages.map(b => b.code), ['SOLDE_INSUFFISANT']);
  await assert.rejects(cancel(original.id), (e: any) => e.getStatus() === 422 && e.getResponse().code === 'SOLDE_INSUFFISANT' && /compte de destination/.test(e.getResponse().message));
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: original.id } }), 0);
  assert.deepEqual([await balance(A), await balance(B)], ['50000.00', '20000.00']);
});

test('PG — devise historique FCFA et devises différentes → 422 (T3/T6)', async () => {
  const F1 = await account('Hist 1', '5000.00', 'FCFA'), F2 = await account('Hist 2', '0.00', 'FCFA');
  const legacy = await prisma.mouvementFinance.create({ data: { type: 'TRANSFERT', montant: '5000.00', categorie: 'AUTRE', source: 'TRANSFERT', caisseId: F1, caisseDestinationId: F2, userId: u.comptable, date: new Date('2026-09-10') } });
  await assert.rejects(cancel(legacy.id), (e: any) => e.getStatus() === 422 && e.getResponse().code === 'DEVISE_HISTORIQUE');
  const X = await account('Mixte XOF', '10000.00'), E = await account('Mixte EUR', '10000.00', 'EUR');
  const mixed = await prisma.mouvementFinance.create({ data: { type: 'TRANSFERT', montant: '100.00', categorie: 'AUTRE', source: 'TRANSFERT', caisseId: X, caisseDestinationId: E, userId: u.comptable } });
  await assert.rejects(cancel(mixed.id), (e: any) => e.getStatus() === 422 && e.getResponse().code === 'DEVISES_DIFFERENTES');
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: { in: [legacy.id, mixed.id] } } }), 0);
});

test('PG — T2 : compte receveur (origine) désactivé → avertissement, annulation autorisée, compte toujours désactivé', async () => {
  const A = await account('Recev A', '60000.00'), B = await account('Recev B');
  const original = await transferTo(A, B, 60000);
  await prisma.caisse.update({ where: { id: A }, data: { active: false } });
  const preview = await cancellations.preview('MOUVEMENT', original.id, u.comptable);
  assert.equal(preview.peutAnnuler, true);
  assert.deepEqual(preview.avertissements.map(w => [w.code, w.compteId]), [['COMPTE_RECEVEUR_DESACTIVE', A]]);
  const result = await cancel(original.id);
  assert.equal((await prisma.caisse.findUniqueOrThrow({ where: { id: A } })).active, false);
  assert.equal(await balance(A), '60000.00');
  const log = await prisma.activityLog.findFirstOrThrow({ where: { entityId: result.id } });
  assert.deepEqual((log.metadata as any).avertissements, ['COMPTE_RECEVEUR_DESACTIVE']);
  await assert.rejects(exitFrom(A, 10), /désactivé/, 'aucune opération ordinaire sur le compte désactivé');
});

test('PG — compte qui restitue (destination) désactivé → annulation autorisée, sans avertissement, compte toujours désactivé', async () => {
  const A = await account('Rest A', '30000.00'), B = await account('Rest B');
  const original = await transferTo(A, B, 30000);
  await prisma.caisse.update({ where: { id: B }, data: { active: false } });
  const preview = await cancellations.preview('MOUVEMENT', original.id, u.comptable);
  assert.deepEqual(preview.avertissements, []);
  await cancel(original.id);
  assert.equal((await prisma.caisse.findUniqueOrThrow({ where: { id: B } })).active, false);
  assert.deepEqual([await balance(A), await balance(B)], ['30000.00', '0.00']);
});

test(`PG — double annulation et ${PARALLEL} requêtes concurrentes (même clé → 1 ; clés différentes → 1 succès + 409)`, async () => {
  const A = await account('Conc A', '100000.00'), B = await account('Conc B');
  const first = await transferTo(A, B, 1000);
  const key = randomUUID();
  const same = await Promise.allSettled(Array.from({ length: PARALLEL }, () => cancel(first.id, u.comptable, key)));
  assert.deepEqual(same.map(statusOf), Array(PARALLEL).fill(200));
  assert.equal(new Set(same.map(r => (r as any).value.id)).size, 1);
  const replay = await cancel(first.id, u.comptable, key);
  assert.equal(replay.id, `cancellation-${key}`);
  await assert.rejects(cancel(first.id), (e: any) => e.getStatus() === 409);
  await assert.rejects(cancel(first.id, u.comptable, key, 'Autre motif différent'), (e: any) => e.getStatus() === 409);
  const second = await transferTo(A, B, 2000);
  const distinct = await Promise.allSettled(Array.from({ length: PARALLEL }, () => cancel(second.id)));
  const statuses = distinct.map(statusOf);
  assert.equal(statuses.filter(s => s === 200).length, 1, JSON.stringify(statuses));
  assert.equal(statuses.filter(s => s === 409).length, PARALLEL - 1, JSON.stringify(statuses));
  for (const id of [first.id, second.id]) assert.equal(await prisma.mouvementFinance.count({ where: { contrePasseMouvementId: id } }), 1);
  assert.deepEqual([await balance(A), await balance(B)], ['100000.00', '0.00']);
});

test('PG — annulations croisées simultanées (A→B et B→A) et créations concurrentes : aucun interblocage, soldes cohérents', async () => {
  const A = await account('Croix A', '100000.00'), B = await account('Croix B', '100000.00');
  // Setup is sequential: concurrent CREATIONS on the same two accounts may also exhaust the
  // bounded retries (pre-existing treasuryTransaction behaviour, out of F04.3 scope).
  const ab: Awaited<ReturnType<typeof transferTo>>[] = [], ba: Awaited<ReturnType<typeof transferTo>>[] = [];
  for (let i = 0; i < 4; i++) ab.push(await transferTo(A, B, 1000));
  for (let i = 0; i < 4; i++) ba.push(await transferTo(B, A, 1000));
  const results = await Promise.allSettled([
    ...ab.map(t => cancel(t.id)), ...ba.map(t => cancel(t.id)),
    transferTo(A, B, 500), transferTo(B, A, 500),
  ]);
  // Never a raw deadlock (40P01) or serialization error: each request either succeeds or gets the
  // clean, fully rolled-back 409 of treasuryTransaction after its bounded retries (3 attempts).
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  for (const r of rejected) {
    assert.equal(r.reason?.getStatus?.(), 409, String(r.reason?.message));
    assert.match(r.reason.message, /Opération concurrente non finalisée/);
  }
  // Rejected requests wrote nothing: replaying them sequentially now succeeds.
  const calls = [...ab.map(t => () => cancel(t.id)), ...ba.map(t => () => cancel(t.id)), () => transferTo(A, B, 500), () => transferTo(B, A, 500)];
  for (let i = 0; i < results.length; i++) if (results[i].status === 'rejected') await calls[i]();
  for (const t of [...ab, ...ba]) assert.equal(await prisma.mouvementFinance.count({ where: { contrePasseMouvementId: t.id } }), 1);
  assert.deepEqual([await balance(A), await balance(B)], ['100000.00', '100000.00']);
  console.log();
});

test('PG — permissions : AVOCAT ordinaire, délégué AUTH-02, JURISTE → 403 ; COMPTABLE et responsable principal autorisés', async () => {
  const A = await account('Perm A', '10000.00'), B = await account('Perm B');
  const t1 = await transferTo(A, B, 100), t2 = await transferTo(A, B, 200);
  for (const actor of [u.avocat, u.delegue, u.juriste]) await assert.rejects(cancel(t1.id, actor), (e: any) => e.getStatus() === 403);
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: t1.id } }), 0);
  const byPrincipal = await cancel(t1.id, u.principal);
  assert.equal(byPrincipal.auteur.id, u.principal);
  await cancel(t2.id, u.comptable);
  const preview = await cancellations.preview('MOUVEMENT', (await transferTo(A, B, 300)).id, u.avocat);
  assert.ok(preview.blocages.some(b => b.code === 'PERMISSION'));
});

test('PG — contre-passation d’un transfert non annulable ; seconde contre-passation refusée par la base', async () => {
  const A = await account('Rev A', '10000.00'), B = await account('Rev B');
  const original = await transferTo(A, B, 700);
  const done = await cancel(original.id);
  await assert.rejects(cancel(done.contrePassations[0].id), (e: any) => e.getResponse().code === 'CONTRE_PASSATION');
  await assert.rejects(prisma.mouvementFinance.create({ data: { type: 'TRANSFERT', montant: '700.00', categorie: 'AUTRE', source: 'CONTRE_PASSATION', caisseId: B, caisseDestinationId: A, userId: u.comptable, contrePasseMouvementId: original.id, annulationId: done.id } }), /Unique constraint|unique/i);
});

test('PG — non-régression F04.2 / F03 : annulation d’entrée et idempotence de création de transfert inchangées', async () => {
  const A = await account('Reg A', '0.00'), B = await account('Reg B');
  const entry = await finance.createManualMouvement({ type: 'ENTREE', montant: 900, categorie: 'DEPOT', caisseId: A, source: 'AUTRE', sourceLibelle: 'Apport', date: '2026-11-22' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  const cancelled = await cancel(entry.id);
  assert.equal(cancelled.contrePassations[0].type, 'SORTIE');
  assert.equal(await balance(A), '0.00');
  await finance.createManualMouvement({ type: 'ENTREE', montant: 900, categorie: 'DEPOT', caisseId: A, source: 'AUTRE', sourceLibelle: 'Apport', date: '2026-11-22' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  const key = randomUUID();
  const dto = { type: 'TRANSFERT', montant: 100, categorie: 'AUTRE', caisseId: A, caisseDestinationId: B, date: '2026-11-22' } as any;
  const [x, y] = await Promise.all([finance.createManualMouvement(dto, u.comptable, 'COMPTABLE' as any, key), finance.createManualMouvement(dto, u.comptable, 'COMPTABLE' as any, key)]);
  assert.equal(x.id, y.id);
  assert.deepEqual([await balance(A), await balance(B)], ['800.00', '100.00']);
});

test('PG — cohérence finale : soldes de l’application = recalcul SQL ; aucun solde négatif', async () => {
  for (const row of await finance.findCaisses('COMPTABLE' as any)) {
    const [sql] = await prisma.$queryRaw<{ solde: string }[]>`
      SELECT (c."soldeInitial"
        + coalesce((SELECT sum(CASE WHEN m."type" = 'ENTREE' THEN m."montant" ELSE -m."montant" END) FROM "MouvementFinance" m WHERE m."caisseId" = c."id"), 0)
        + coalesce((SELECT sum(m."montant") FROM "MouvementFinance" m WHERE m."caisseDestinationId" = c."id" AND m."type" = 'TRANSFERT'), 0))::text AS solde
      FROM "Caisse" c WHERE c."id" = ${row.id}`;
    assert.equal(Number(sql.solde).toFixed(2), row.soldeExact, row.nom);
    assert.ok(Number(row.soldeExact) >= 0, row.nom);
  }
});
