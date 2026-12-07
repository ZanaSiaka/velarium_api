// DEV-04.4 — indicative display currency of invoices on a REAL PostgreSQL (disposable local cluster).
// Real migrations (incl. 20261201020000: enum, columns, CHECK constraints, append-only trigger), Serializable
// transactions, invoice lock, real AUTH-02 service for the correction right. NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-dev04-4-display-currency.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';
import { authzFor } from './helpers/authz';
import { roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');

const PARALLEL = 8;
const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const permissions = new FinanceCancellationPermissionService(prisma, authzFor(prisma));
const factures = new FacturesService(prisma, activityLog, authzFor(prisma));
const finance = new FinanceService(prisma, activityLog, authzFor(prisma));
const dashboard = new DashboardService(prisma, authzFor(prisma));

const u = { comptable: '', principal: '', avocat: '', delegue: '', juriste: '' };
let clientId = '', bank = '';
const FUTURE = '2999-12-31';
const MOTIF = 'Taux BCEAO du jour de la facture';

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@dev044.test`, passwordHash: 'x', role: role as any } });
const newDossier = async () => (await prisma.dossier.create({ data: { reference: `D044-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
/** 1 000 HT + 18 % TVA = 1 180 TTC. */
const body = (dossierId: string, extra: object = {}) => ({ dossierId, dateEcheance: FUTURE, lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }], ...extra }) as any;
const create = async (extra: object = {}, key = randomUUID(), actor = u.comptable) => (await factures.create(body(await newDossier(), extra), actor, key)) as any;
const correct = (id: string, dto: object, actor = u.comptable, key: string = randomUUID(), service = factures) =>
  service.corrigerTauxAffichage(id, { motif: MOTIF, ...dto } as any, actor, key) as Promise<any>;
const raw = (id: string) => prisma.facture.findUniqueOrThrow({ where: { id } });
const code = (e: any) => e?.getResponse?.()?.code;
/**
 * Established client contract (treasuryTransaction, 3 Serializable attempts): under heavy contention a request may
 * end in 409 CONFLIT_CONCURRENCE WITHOUT any write; the client replays it with the SAME key.
 */
const withRetry = async <T>(run: (key: string) => Promise<T>, key: string = randomUUID()): Promise<{ value: T; conflicts: number }> => {
  for (let conflicts = 0; ; conflicts++) {
    try { return { value: await run(key), conflicts }; }
    catch (e) { if (code(e) !== 'CONFLIT_CONCURRENCE' || conflicts >= 20) throw e; }
  }
};
const statusOf = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? 200 : (r.reason?.getStatus?.() ?? r.reason?.code ?? 'ERR'));
/** Every accounting fact of an invoice that display currency must never touch. */
const accounting = async (id: string) => {
  const row: any = await factures.findOne(id, await acctId());
  return JSON.stringify([row.numero, row.statut, row.montantHTExact, row.montantTVAExact, row.montantTTCExact, row.tauxTVA, row.montants,
    row.paiements.map((p: any) => [p.id, p.montantExact, p.annule]), row.imputationsProvision.length, row.dateEcheance, row.dossierId, row.clientId]);
};

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, avocat, delegue, juriste] = await Promise.all([
    user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'), user('AVOCAT', 'avocat'), user('AVOCAT', 'delegue'), user('JURISTE', 'juriste')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, avocat: avocat.id, delegue: delegue.id, juriste: juriste.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'DEV-04-4-TEST' } });
  await prisma.invitationDelegation.create({ data: { delegateUserId: delegue.id, grantedById: principal.id, authorityVersion: 1, assignableRoles: ['JURISTE'] } });
  clientId = (await prisma.client.create({ data: { nom: 'Client DEV-04.4' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque DEV-04.4', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '0.00', moyensOperation: ['VIREMENT'] } })).id;
});
after(async () => { await prisma.$disconnect(); });

// PERM-05.1 — "ActivityLog" is append-only (trigger). These tests simulate pre-DEV-04.4 rows, which is a deliberate, reviewed
// maintenance operation: the mutation trigger is disabled for the duration of the statement only (never in application code).
async function maintainJournal(work: () => PromiseLike<unknown>) {
  await prisma.$executeRawUnsafe('ALTER TABLE "ActivityLog" DISABLE TRIGGER activity_log_no_mutation');
  try { await work(); } finally { await prisma.$executeRawUnsafe('ALTER TABLE "ActivityLog" ENABLE TRIGGER activity_log_no_mutation'); }
}

test('PG — dernier taux : aucun avant toute saisie', async () => {
  const latest: any = await factures.derniersTauxAffichage(await acctId());
  assert.deepEqual([latest.indicatif, latest.deviseComptable, latest.EUR, latest.USD], [true, 'XOF', null, null]);
});

test('PG — XOF seul : rétrocompatible, colonnes nulles, aucun bloc d’affichage', async () => {
  const inv = await create();
  const row = await raw(inv.id);
  assert.deepEqual([row.deviseAffichage, row.tauxAffichage, row.tauxAffichageAt, row.tauxAffichageParId], [null, null, null, null]);
  assert.deepEqual([inv.affichage, inv.tauxAffichage, inv.montantTTCExact], [null, null, '1180.00']);
  const detail: any = await factures.findOne(inv.id, await acctId());
  assert.deepEqual([detail.affichage, detail.correctionsTauxAffichage], [null, []]);
  const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'FACTURE_CREEE', entityId: inv.id } });
  assert.deepEqual([(log.metadata as any).devise, (log.metadata as any).deviseAffichage, (log.metadata as any).tauxAffichage], ['XOF', null, null]);
  const list: any[] = await factures.findAll(undefined, await acctId());
  assert.equal(list.find(item => item.id === inv.id).affichage, null);
});

test('PG — EUR et USD : stockage exact, date et auteur, équivalent arrondi, montants XOF identiques à une facture XOF seule', async () => {
  const xof = await create();
  const before = Date.now();
  const eur = await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  const usd = await create({ deviseAffichage: 'USD', tauxAffichage: 600.123456 });
  const row = await raw(eur.id);
  assert.deepEqual([row.deviseAffichage, row.tauxAffichage!.toFixed(6), row.tauxAffichageParId], ['EUR', '655.957000', u.comptable]);
  assert.ok(row.tauxAffichageAt!.getTime() >= before - 1000 && row.tauxAffichageAt!.getTime() <= Date.now() + 1000);
  assert.deepEqual([eur.affichage.devise, eur.affichage.taux, eur.affichage.montantTTCEquivalent, eur.affichage.indicatif, eur.tauxAffichage], ['EUR', '655.957000', '1.80', true, '655.957000']);
  // 1180 / 600.123456 = 1.96626…: HALF UP → 1.97, recomputed independently in Decimal.
  assert.equal(usd.affichage.montantTTCEquivalent, new Prisma.Decimal('1180').div('600.123456').toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2));
  assert.equal(usd.affichage.montantTTCEquivalent, '1.97');
  for (const key of ['montantHTExact', 'montantTVAExact', 'montantTTCExact', 'statut', 'montants'])
    assert.deepEqual([eur[key], usd[key]], [xof[key], xof[key]], `${key} identique en XOF`);
  const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'FACTURE_CREEE', entityId: eur.id } });
  assert.deepEqual([(log.metadata as any).devise, (log.metadata as any).deviseAffichage, (log.metadata as any).tauxAffichage], ['XOF', 'EUR', '655.957000']);
  const preview: any = await factures.preview(body(await newDossier(), { deviseAffichage: 'USD', tauxAffichage: '600.123456' }), await acctId());
  assert.deepEqual([preview.montantTTC, preview.affichage.devise, preview.affichage.taux, preview.affichage.montantTTCEquivalent], ['1180.00', 'USD', '600.123456', '1.97']);
  assert.equal((await factures.preview(body(await newDossier()), await acctId())).affichage, null);
});

test('PG — dernier taux en vigueur : le plus récemment fixé (création ou correction), quel que soit l’auteur', async () => {
  await create({ deviseAffichage: 'EUR', tauxAffichage: '655.000001' });
  let latest: any = await factures.derniersTauxAffichage(await acctId());
  assert.equal(latest.EUR.taux, '655.000001');
  const usd = await create({ deviseAffichage: 'USD', tauxAffichage: '601' }, randomUUID(), u.principal);
  latest = await factures.derniersTauxAffichage(await acctId());
  assert.deepEqual([latest.EUR.taux, latest.USD.taux], ['655.000001', '601.000000']);
  // A correction by another author is the new last rate.
  await correct(usd.id, { deviseAffichage: 'USD', tauxAffichage: '602.5' }, u.comptable);
  assert.equal((await factures.derniersTauxAffichage(await acctId()) as any).USD.taux, '602.500000');
  // Withdrawing the display currency of the last invoice never brings back an older rate: the last FIXED rate stays.
  const eur = await create({ deviseAffichage: 'EUR', tauxAffichage: '657' });
  await correct(eur.id, { deviseAffichage: null });
  assert.equal((await factures.derniersTauxAffichage(await acctId()) as any).EUR.taux, '657.000000');
  // It is only proposed: a new invoice may use another rate.
  const other = await create({ deviseAffichage: 'EUR', tauxAffichage: '650' });
  assert.equal(other.affichage.taux, '650.000000');
  assert.equal((await factures.derniersTauxAffichage(await acctId()) as any).EUR.taux, '650.000000');
});

test('PG — taux et couples invalides refusés (service) et contraintes SQL en dernier rempart', async () => {
  for (const extra of [{ deviseAffichage: 'EUR', tauxAffichage: '0' }, { deviseAffichage: 'EUR', tauxAffichage: '-655' }, { deviseAffichage: 'USD', tauxAffichage: '1.1234567' },
    { deviseAffichage: 'EUR' }, { tauxAffichage: '655' }, { deviseAffichage: 'XOF', tauxAffichage: '1' }])
    await assert.rejects(create(extra), BadRequestException, JSON.stringify(extra));
  const inv = await create();
  const sql = (q: Prisma.Sql) => assert.rejects(prisma.$executeRaw(q), (e: any) => /facture_affichage_coherence_check|check constraint|23514/i.test(String(e?.message ?? e)));
  await sql(Prisma.sql`UPDATE "Facture" SET "deviseAffichage" = 'EUR', "tauxAffichage" = 0, "tauxAffichageAt" = now(), "tauxAffichageParId" = ${u.comptable} WHERE id = ${inv.id}`);
  await sql(Prisma.sql`UPDATE "Facture" SET "deviseAffichage" = 'EUR', "tauxAffichage" = -1, "tauxAffichageAt" = now(), "tauxAffichageParId" = ${u.comptable} WHERE id = ${inv.id}`);
  await sql(Prisma.sql`UPDATE "Facture" SET "deviseAffichage" = 'EUR' WHERE id = ${inv.id}`);
  await sql(Prisma.sql`UPDATE "Facture" SET "tauxAffichage" = 655 WHERE id = ${inv.id}`);
  await assert.rejects(prisma.$executeRaw`UPDATE "Facture" SET "deviseAffichage" = 'XOF' WHERE id = ${inv.id}`);
  assert.equal((await raw(inv.id)).deviseAffichage, null);
});

test('PG — idempotence de la création : rejeu identique sans doublon, données différentes → 409, rejeu après correction accepté', async () => {
  const key = randomUUID(), dossierId = await newDossier();
  const first: any = await factures.create(body(dossierId, { deviseAffichage: 'EUR', tauxAffichage: '655.957' }), u.comptable, key);
  const again: any = await factures.create(body(dossierId, { deviseAffichage: 'EUR', tauxAffichage: '655.957000' }), u.comptable, key);
  assert.deepEqual([again.id, again.numero], [first.id, first.numero]);
  assert.equal(await prisma.facture.count({ where: { dossierId } }), 1);
  await assert.rejects(factures.create(body(dossierId, { deviseAffichage: 'EUR', tauxAffichage: '656' }), u.comptable, key), ConflictException);
  await assert.rejects(factures.create(body(dossierId, { deviseAffichage: 'USD', tauxAffichage: '655.957' }), u.comptable, key), ConflictException);
  await assert.rejects(factures.create(body(dossierId), u.comptable, key), ConflictException, 'sans devise ≠ avec devise');
  await correct(first.id, { deviseAffichage: 'EUR', tauxAffichage: '660' });
  const replay: any = await factures.create(body(dossierId, { deviseAffichage: 'EUR', tauxAffichage: '655.957' }), u.comptable, key);
  assert.deepEqual([replay.id, replay.affichage.taux], [first.id, '660.000000'], 'rejeu de la requête d’origine : état courant, aucune nouvelle écriture');
  // A pre-DEV-04.4 invoice (no display keys in its audit entry) replays as "XOF only".
  const oldKey = randomUUID(), oldDossier = await newDossier();
  const old: any = await factures.create(body(oldDossier), u.comptable, oldKey);
  await maintainJournal(() => prisma.$executeRaw`UPDATE "ActivityLog" SET metadata = metadata - 'deviseAffichage' - 'tauxAffichage' WHERE "entityId" = ${old.id} AND action = 'FACTURE_CREEE'`);
  assert.equal((await factures.create(body(oldDossier), u.comptable, oldKey) as any).id, old.id);
});

test('PG — corrections : taux, ajout, retrait ; ancienne et nouvelle valeur, motif, auteur, date ; journal ; comptabilité intacte', async () => {
  const inv = await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  await factures.addPaiement(inv.id, { montant: 500, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, u.comptable, randomUUID());
  const facts = await accounting(inv.id);
  const bankBefore = (await finance.findCaisse(bank, 'COMPTABLE' as any, undefined, undefined, await acctId())).soldeExact;
  const t0 = Date.now();
  const a: any = await correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656.5' }, u.comptable);
  assert.deepEqual([a.affichage.taux, a.affichage.fixeParId, a.affichage.montantTTCEquivalent], ['656.500000', u.comptable, '1.80']);
  const b: any = await correct(inv.id, { deviseAffichage: 'USD', tauxAffichage: '590' }, u.principal, randomUUID(), factures);
  assert.deepEqual([b.affichage.devise, b.affichage.taux, b.affichage.fixeParId, b.affichage.montantTTCEquivalent], ['USD', '590.000000', u.principal, '2.00']);
  const c: any = await correct(inv.id, { deviseAffichage: null, motif: 'Client réglant exclusivement en XOF' });
  assert.equal(c.affichage, null);
  const withdrawn = await raw(inv.id);
  assert.deepEqual([withdrawn.deviseAffichage, withdrawn.tauxAffichage, withdrawn.tauxAffichageAt, withdrawn.tauxAffichageParId], [null, null, null, null]);
  const d: any = await correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '655.957', motif: 'Rétablissement demandé par le client' });
  assert.equal(d.affichage.taux, '655.957000');
  const history = d.correctionsTauxAffichage;
  assert.deepEqual(history.map((h: any) => [h.ancienneDevise, h.ancienTaux, h.nouvelleDevise, h.nouveauTaux]), [
    ['EUR', '655.957000', 'EUR', '656.500000'], ['EUR', '656.500000', 'USD', '590.000000'], ['USD', '590.000000', null, null], [null, null, 'EUR', '655.957000']]);
  assert.deepEqual(history.map((h: any) => h.auteur.id), [u.comptable, u.principal, u.comptable, u.comptable]);
  assert.deepEqual(Object.keys(history[0].auteur).sort(), ['id', 'name'], 'auteur : identifiant et nom uniquement');
  assert.deepEqual([history[0].motif, history[2].motif], [MOTIF, 'Client réglant exclusivement en XOF']);
  assert.ok(history.every((h: any, i: number) => h.createdAt.getTime() >= t0 - 1000 && (i === 0 || h.createdAt >= history[i - 1].createdAt)));
  const logs = await prisma.activityLog.findMany({ where: { action: 'FACTURE_TAUX_AFFICHAGE_CORRIGE', entityId: inv.id }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(logs.map(l => (l.metadata as any).operation), ['CORRECTION', 'CORRECTION', 'RETRAIT', 'AJOUT']);
  assert.deepEqual([(logs[1].metadata as any).ancienTaux, (logs[1].metadata as any).nouveauTaux, (logs[1].metadata as any).correctionId], ['656.500000', '590.000000', history[1].id]);
  assert.equal(await accounting(inv.id), facts, 'statut, montants, paiements, soldes inchangés');
  assert.equal((await finance.findCaisse(bank, 'COMPTABLE' as any, undefined, undefined, await acctId())).soldeExact, bankBefore);
  // Adding a display currency to an XOF-only invoice.
  const xof = await create();
  const added: any = await correct(xof.id, { deviseAffichage: 'USD', tauxAffichage: '600' });
  assert.deepEqual([added.affichage.devise, added.correctionsTauxAffichage[0].ancienneDevise, added.correctionsTauxAffichage[0].ancienTaux], ['USD', null, null]);
});

test('PG — corrections refusées : sans effet, retrait d’une facture XOF seule, motif, facture absente, taux invalide', async () => {
  const inv = await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  await assert.rejects(correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '655.957000' }), BadRequestException, 'sans effet');
  await assert.rejects(correct((await create()).id, { deviseAffichage: null }), BadRequestException, 'retrait sans devise');
  await assert.rejects(correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656', motif: 'abc' }), BadRequestException);
  await assert.rejects(correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '0' }), BadRequestException);
  await assert.rejects(correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '-1' }), BadRequestException);
  await assert.rejects(correct(inv.id, { deviseAffichage: null, tauxAffichage: '656' }), BadRequestException);
  await assert.rejects(correct('facture-inexistante', { deviseAffichage: 'EUR', tauxAffichage: '656' }), (e: any) => e?.getStatus?.() === 404);
  await assert.rejects(factures.corrigerTauxAffichage(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656', motif: MOTIF } as any, u.comptable, undefined), BadRequestException, 'clé requise');
  assert.equal(await prisma.factureCorrectionTauxAffichage.count({ where: { factureId: inv.id } }), 0);
});

test('PG — permissions : COMPTABLE et responsable principal autorisés ; avocat ordinaire, délégué, juriste, service sans droit → 403 sans écriture', async () => {
  const inv = await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  for (const actor of [u.avocat, u.delegue, u.juriste])
    await assert.rejects(correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656' }, actor), ForbiddenException);
  await prisma.user.update({ where: { id: u.juriste }, data: { active: false } });
  await assert.rejects(correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656' }, u.juriste), (e: any) => e?.getStatus?.() === 401); // inactive account: refused before any permission is read
  await prisma.user.update({ where: { id: u.juriste }, data: { active: true } });
  assert.equal(await prisma.factureCorrectionTauxAffichage.count({ where: { factureId: inv.id } }), 0);
  assert.equal((await raw(inv.id)).tauxAffichage!.toFixed(6), '655.957000');
  await correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656' }, u.principal);
  await correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '657' }, u.comptable);
  assert.equal(await prisma.factureCorrectionTauxAffichage.count({ where: { factureId: inv.id } }), 2);
});

test('PG — idempotence des corrections : rejeu identique sans doublon ; autre motif, taux, facture ou auteur → 409', async () => {
  const inv = await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' }), other = await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  const key = randomUUID();
  const first: any = await correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656' }, u.comptable, key);
  const again: any = await correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656.000000' }, u.comptable, key);
  assert.deepEqual(again.correctionsTauxAffichage.map((h: any) => h.id), first.correctionsTauxAffichage.map((h: any) => h.id));
  assert.equal(first.correctionsTauxAffichage[0].id, `display-rate-correction-${key}`);
  for (const [id, dto, actor] of [[inv.id, { deviseAffichage: 'EUR', tauxAffichage: '657' }, u.comptable], [inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656', motif: 'Un autre motif complet' }, u.comptable],
    [other.id, { deviseAffichage: 'EUR', tauxAffichage: '656' }, u.comptable], [inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656' }, u.principal], [inv.id, { deviseAffichage: null }, u.comptable]] as const)
    await assert.rejects(correct(id, dto, actor, key), ConflictException);
  assert.equal(await prisma.factureCorrectionTauxAffichage.count({ where: { factureId: { in: [inv.id, other.id] } } }), 1);
  // Parallel replays of ONE key: exactly one correction, every call 200.
  const k2 = randomUUID();
  const results = await Promise.allSettled(Array.from({ length: PARALLEL }, () => withRetry(key => correct(inv.id, { deviseAffichage: 'USD', tauxAffichage: '600' }, u.comptable, key), k2)));
  assert.deepEqual(results.map(statusOf), Array(PARALLEL).fill(200), 'chaque appel aboutit (création ou rejeu)');
  assert.equal(await prisma.factureCorrectionTauxAffichage.count({ where: { id: `display-rate-correction-${k2}` } }), 1);
});

test('PG — concurrence : corrections parallèles sérialisées, historique chaîné sans trou, état final = dernière correction', async () => {
  const inv = await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  await factures.addPaiement(inv.id, { montant: 180, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-21' } as any, u.comptable, randomUUID());
  const facts = await accounting(inv.id);
  const rates = Array.from({ length: PARALLEL }, (_, i) => (700 + i).toFixed(6));
  // First round without retry: every request either succeeds or is refused with CONFLIT_CONCURRENCE and writes nothing.
  const keys = rates.map(() => randomUUID());
  const run = (i: number) => correct(inv.id, { deviseAffichage: i % 2 ? 'USD' : 'EUR', tauxAffichage: rates[i] }, i % 2 ? u.principal : u.comptable, keys[i]);
  const round = await Promise.allSettled(rates.map((_, i) => run(i)));
  assert.ok(round.every(r => r.status === 'fulfilled' || code(r.reason) === 'CONFLIT_CONCURRENCE'), String(round.map(r => r.status === 'rejected' ? r.reason : '')));
  const failedKeys = keys.filter((_, i) => round[i].status === 'rejected');
  assert.equal(await prisma.factureCorrectionTauxAffichage.count({ where: { id: { in: failedKeys.map(k => `display-rate-correction-${k}`) } } }), 0, 'aucune écriture sur conflit');
  // Then the client replays the refused ones with the SAME key (concurrently): all end in success.
  const replays = await Promise.allSettled(rates.map((_, i) => round[i].status === 'fulfilled' ? Promise.resolve() : withRetry(() => run(i), keys[i])));
  assert.deepEqual(replays.map(statusOf), Array(PARALLEL).fill(200));
  console.log(`  concurrence : ${PARALLEL - failedKeys.length} succès directs, ${failedKeys.length} CONFLIT_CONCURRENCE sans écriture puis rejoués`);
  const chain = await prisma.factureCorrectionTauxAffichage.findMany({ where: { factureId: inv.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  assert.equal(chain.length, PARALLEL);
  let previous: [string | null, string | null] = ['EUR', '655.957000'];
  for (const step of chain) {
    assert.deepEqual([step.ancienneDevise, step.ancienTaux?.toFixed(6) ?? null], previous, 'ancienne valeur = nouvelle valeur précédente');
    previous = [step.nouvelleDevise, step.nouveauTaux?.toFixed(6) ?? null];
  }
  const row = await raw(inv.id);
  assert.deepEqual([row.deviseAffichage, row.tauxAffichage!.toFixed(6)], previous);
  assert.deepEqual([...chain.map(c => c.nouveauTaux!.toFixed(6))].sort(), [...rates].sort());
  assert.equal(await accounting(inv.id), facts);
  // Parallel identical corrections with DIFFERENT keys: one applies, the others are "sans effet" (400), never a duplicate.
  const same = await Promise.allSettled(Array.from({ length: PARALLEL }, () => withRetry(key => correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '999' }, u.comptable, key))));
  assert.equal(same.filter(r => r.status === 'fulfilled').length, 1);
  assert.ok(same.every(r => statusOf(r) === 200 || statusOf(r) === 400));
  assert.equal(await prisma.factureCorrectionTauxAffichage.count({ where: { factureId: inv.id, nouveauTaux: '999' } }), 1);
  // Correction concurrent with payments: both kinds succeed, amounts follow the payments only.
  const ops = await Promise.allSettled([
    withRetry(key => correct(inv.id, { deviseAffichage: 'USD', tauxAffichage: '611' }, u.comptable, key)),
    withRetry(key => factures.addPaiement(inv.id, { montant: 100, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-22' } as any, u.comptable, key)),
    withRetry(key => correct(inv.id, { deviseAffichage: 'USD', tauxAffichage: '612' }, u.comptable, key)),
  ]);
  assert.deepEqual(ops.map(statusOf), [200, 200, 200]);
  const detail: any = await factures.findOne(inv.id, await acctId());
  assert.deepEqual([detail.montants.totalRegle, detail.montants.solde, detail.montantTTCExact], ['280.00', '900.00', '1180.00']);
});

test('PG — historique append-only : modification et suppression refusées par le trigger ; clés étrangères RESTRICT', async () => {
  const inv = await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  const res: any = await correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656' });
  const id = res.correctionsTauxAffichage[0].id;
  await assert.rejects(prisma.factureCorrectionTauxAffichage.update({ where: { id }, data: { motif: 'Motif réécrit après coup' } }));
  await assert.rejects(prisma.factureCorrectionTauxAffichage.delete({ where: { id } }));
  await assert.rejects(prisma.$executeRaw`DELETE FROM "FactureCorrectionTauxAffichage" WHERE "factureId" = ${inv.id}`);
  assert.equal((await prisma.factureCorrectionTauxAffichage.findUniqueOrThrow({ where: { id } })).motif, MOTIF);
  // Correction rows themselves are checked by SQL: no-op and short reasons refused even outside the service.
  await assert.rejects(prisma.factureCorrectionTauxAffichage.create({ data: { factureId: inv.id, ancienneDevise: 'EUR', ancienTaux: '656', nouvelleDevise: 'EUR', nouveauTaux: '656', motif: MOTIF, auteurId: u.comptable } }));
  await assert.rejects(prisma.factureCorrectionTauxAffichage.create({ data: { factureId: inv.id, ancienneDevise: 'EUR', ancienTaux: '656', nouvelleDevise: 'EUR', nouveauTaux: '0', motif: MOTIF, auteurId: u.comptable } }));
  await assert.rejects(prisma.factureCorrectionTauxAffichage.create({ data: { factureId: inv.id, ancienneDevise: 'EUR', ancienTaux: '656', nouvelleDevise: 'EUR', nouveauTaux: '657', motif: '   ab   ', auteurId: u.comptable } }));
  await assert.rejects(prisma.factureCorrectionTauxAffichage.create({ data: { factureId: inv.id, ancienneDevise: 'EUR', ancienTaux: null, nouvelleDevise: 'EUR', nouveauTaux: '657', motif: MOTIF, auteurId: u.comptable } }));
  // Foreign keys of the new columns: all ON DELETE RESTRICT (an author or an invoice with history is never deleted silently).
  const fks = await prisma.$queryRaw<{ name: string; del: string }[]>`
    SELECT conname AS name, confdeltype::text AS del FROM pg_constraint
    WHERE contype = 'f' AND (conrelid = '"FactureCorrectionTauxAffichage"'::regclass OR conname = 'Facture_tauxAffichageParId_fkey') ORDER BY conname`;
  assert.deepEqual(fks.map(f => [f.name, f.del]), [['FactureCorrectionTauxAffichage_auteurId_fkey', 'r'], ['FactureCorrectionTauxAffichage_factureId_fkey', 'r'], ['Facture_tauxAffichageParId_fkey', 'r']]);
});

test('PG — intégrité financière globale : tableaux de bord et soldes identiques avant / après corrections', async () => {
  const inv = await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  await factures.addPaiement(inv.id, { montant: 300, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-23' } as any, u.comptable, randomUUID());
  const day = new Date().toISOString().slice(0, 10);
  const snapshot = async () => JSON.stringify([await finance.getDashboard('COMPTABLE' as any, await acctId()), await dashboard.getSummary(await acctId(), '2026-01-01', day),
    (await finance.findCaisse(bank, 'COMPTABLE' as any, undefined, undefined, await acctId())).soldeExact, await prisma.mouvementFinance.count(), await prisma.paiement.count(), await prisma.provision.count(),
    (await prisma.facture.aggregate({ _sum: { montantTTC: true } }))._sum.montantTTC?.toFixed(2)]);
  const s0 = await snapshot();
  await correct(inv.id, { deviseAffichage: 'USD', tauxAffichage: '605' });
  await correct(inv.id, { deviseAffichage: null });
  await correct((await prisma.facture.findFirstOrThrow({ where: { deviseAffichage: null, source: 'DOSSIER' } })).id, { deviseAffichage: 'EUR', tauxAffichage: '655' });
  assert.equal(await snapshot(), s0);
});

// ------------------------------------------------------------------------------------------ DEV-04.4a — targeted validation

const json = (value: unknown) => JSON.parse(JSON.stringify(value));

/**
 * Fingerprint (md5 of every row, in id order) of every accounting table. "Facture" is read WITHOUT its 4 display
 * columns and WITHOUT "updatedAt" (technical timestamp, see the report): every other column must be unchanged.
 */
const accountingFingerprint = async () => {
  const tables = ['LigneFacture', 'Paiement', 'MouvementFinance', 'Provision', 'ImputationProvision', 'Caisse', 'FraisOuvertureDossier', 'AnnulationFinanciere'];
  const out: Record<string, string> = {};
  const [facture] = await prisma.$queryRaw<{ h: string; n: bigint }[]>`
    SELECT md5(coalesce(string_agg((to_jsonb(f) - 'deviseAffichage' - 'tauxAffichage' - 'tauxAffichageAt' - 'tauxAffichageParId' - 'updatedAt')::text, '|' ORDER BY f."id"), '')) AS h, count(*) AS n FROM "Facture" f`;
  out.Facture = `${facture.n}:${facture.h}`;
  for (const table of tables) {
    const [row] = await prisma.$queryRawUnsafe<{ h: string; n: bigint }[]>(
      `SELECT md5(coalesce(string_agg(to_jsonb(t)::text, '|' ORDER BY t."id"), '')) AS h, count(*) AS n FROM "${table}" t`);
    out[table] = `${row.n}:${row.h}`;
  }
  return out;
};
const amounts = (ids: string[]) => prisma.facture.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' },
  select: { id: true, statut: true, montantHT: true, montantTVA: true, montantTTC: true, tauxTVA: true } });

test('DEV-04.4a — corrections de devise / taux : aucune colonne comptable modifiée (empreinte SQL de toutes les tables financières)', async () => {
  const invoices = [await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' }), await create(), await create({ deviseAffichage: 'USD', tauxAffichage: '600' })];
  const ids = invoices.map(i => i.id as string);
  await factures.addPaiement(ids[0], { montant: 400, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-24' } as any, u.comptable, randomUUID());
  await factures.addPaiement(ids[2], { montant: 1180, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-24' } as any, u.comptable, randomUUID());
  const before = await accountingFingerprint(), statuses = await amounts(ids);
  await correct(ids[0], { deviseAffichage: 'USD', tauxAffichage: '599.5' });
  await correct(ids[0], { deviseAffichage: null });
  await correct(ids[1], { deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  await correct(ids[2], { deviseAffichage: 'USD', tauxAffichage: '601.123456' }, u.principal);
  assert.deepEqual(await accountingFingerprint(), before, 'Facture (hors affichage / updatedAt), lignes, paiements, mouvements, provisions, imputations, comptes, frais, annulations');
  assert.deepEqual(await amounts(ids), statuses);
  assert.equal(statuses.find(s => s.id === ids[2])!.statut, 'PAYEE', 'facture soldée : statut conservé après correction');
});

test('DEV-04.4a — historique protégé contre UPDATE, DELETE et TRUNCATE (direct et en cascade depuis Facture et User)', async () => {
  const inv = await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  await correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656.25' });
  const count = await prisma.factureCorrectionTauxAffichage.count();
  const refused = (sql: string, op: string) =>
    assert.rejects(prisma.$executeRawUnsafe(sql), (e: any) => new RegExp(`append-only \\(${op} refused\\)`).test(String(e?.message ?? e)), sql);
  await refused(`UPDATE "FactureCorrectionTauxAffichage" SET "motif" = 'Motif réécrit après coup' WHERE "factureId" = '${inv.id}'`, 'UPDATE');
  await refused(`UPDATE "FactureCorrectionTauxAffichage" SET "nouveauTaux" = 1`, 'UPDATE');
  await refused(`DELETE FROM "FactureCorrectionTauxAffichage" WHERE "factureId" = '${inv.id}'`, 'DELETE');
  await refused(`DELETE FROM "FactureCorrectionTauxAffichage"`, 'DELETE');
  await refused(`TRUNCATE "FactureCorrectionTauxAffichage"`, 'TRUNCATE');
  // Cascades: refused by the first append-only guard reached (ImputationProvision, LoginChallenge… or this one).
  for (const sql of ['TRUNCATE "Facture" CASCADE', 'TRUNCATE "User" CASCADE'])
    await assert.rejects(prisma.$executeRawUnsafe(sql), (e: any) => /append-only|TRUNCATE is forbidden|cannot be deleted/.test(String(e?.message ?? e)), sql);
  // …and THIS trigger alone is enough: in a transaction that is always rolled back, every OTHER TRUNCATE trigger is
  // disabled, then the cascades must still be refused by the correction history.
  const onlyThisGuard = (sql: string) => prisma.$transaction(async (tx) => {
    const others = await tx.$queryRaw<{ rel: string; name: string }[]>`
      SELECT c.relname AS rel, t.tgname AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND (t.tgtype & 32) <> 0 AND c.relname <> 'FactureCorrectionTauxAffichage'`;
    for (const other of others) await tx.$executeRawUnsafe(`ALTER TABLE "${other.rel}" DISABLE TRIGGER "${other.name}"`);
    await tx.$executeRawUnsafe(sql);
    throw new Error(`TRUNCATE accepted: ${sql}`); // rollback in every case
  });
  for (const sql of ['TRUNCATE "Facture" CASCADE', 'TRUNCATE "User" CASCADE'])
    await assert.rejects(onlyThisGuard(sql), /append-only \(TRUNCATE refused\)/, sql);
  const [disabled] = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM pg_trigger WHERE NOT tgisinternal AND (tgtype & 32) <> 0 AND tgenabled <> 'O'`;
  assert.equal(Number(disabled.n), 0, 'rollback : tous les triggers TRUNCATE de nouveau actifs');
  const triggers = await prisma.$queryRaw<{ name: string; timing: string; event: string; level: string }[]>`
    SELECT trigger_name AS name, action_timing AS timing, event_manipulation AS event, action_orientation AS level
    FROM information_schema.triggers WHERE event_object_table = 'FactureCorrectionTauxAffichage' ORDER BY 1, 3`;
  assert.deepEqual(triggers.map(t => `${t.name}:${t.timing}:${t.event}:${t.level}`), [
    'FactureCorrectionTauxAffichage_append_only:BEFORE:DELETE:ROW', 'FactureCorrectionTauxAffichage_append_only:BEFORE:UPDATE:ROW']);
  // TRUNCATE triggers are not listed by information_schema: pg_trigger, tgtype bits TRUNCATE (32), BEFORE (2), not ROW (1).
  const [truncate] = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM pg_trigger WHERE tgrelid = '"FactureCorrectionTauxAffichage"'::regclass AND tgname = 'FactureCorrectionTauxAffichage_no_truncate'
      AND (tgtype & 32) <> 0 AND (tgtype & 2) <> 0 AND (tgtype & 1) = 0 AND tgenabled = 'O'`;
  assert.equal(Number(truncate.n), 1, 'trigger BEFORE TRUNCATE FOR EACH STATEMENT actif');
  assert.equal(await prisma.factureCorrectionTauxAffichage.count(), count);
  assert.ok(await prisma.facture.findUnique({ where: { id: inv.id } }));
});

test('DEV-04.4a — anciennes preuves d’idempotence : factures antérieures (journal sans champs d’affichage ou sans métadonnées), clés d’autres opérations', async () => {
  // Invoice created before DEV-04.4: its FACTURE_CREEE entry has no display keys.
  const oldKey = randomUUID(), oldDossier = await newDossier();
  const old: any = await factures.create(body(oldDossier), u.comptable, oldKey);
  await maintainJournal(() => prisma.$executeRaw`UPDATE "ActivityLog" SET metadata = metadata - 'deviseAffichage' - 'tauxAffichage' WHERE "entityId" = ${old.id} AND action = 'FACTURE_CREEE'`);
  // A display currency ADDED later by correction does not turn the replay of the original (XOF) request into a conflict.
  await correct(old.id, { deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  const created = await prisma.facture.count();
  const replay: any = await factures.create(body(oldDossier), u.comptable, oldKey);
  assert.deepEqual([replay.id, replay.numero, replay.affichage.devise], [old.id, old.numero, 'EUR'], 'rejeu = état courant, sans écriture');
  await assert.rejects(factures.create(body(oldDossier, { deviseAffichage: 'EUR', tauxAffichage: '655.957' }), u.comptable, oldKey), ConflictException, 'la requête d’origine était sans devise');
  // Entry without any metadata (older format): read as "XOF only".
  const k2 = randomUUID(), d2 = await newDossier();
  const older: any = await factures.create(body(d2), u.comptable, k2);
  await maintainJournal(() => prisma.$executeRaw`UPDATE "ActivityLog" SET metadata = NULL WHERE "entityId" = ${older.id} AND action = 'FACTURE_CREEE'`);
  assert.equal((await factures.create(body(d2), u.comptable, k2) as any).id, older.id);
  assert.equal(await prisma.facture.count(), created + 1, 'seule la facture « older » a été créée');
  // Scopes stay disjoint: the same UUID used for an invoice, a payment and a correction gives distinct ids, no collision.
  const shared = randomUUID(), d3 = await newDossier();
  const inv: any = await factures.create(body(d3, { deviseAffichage: 'USD', tauxAffichage: '600' }), u.comptable, shared);
  const payment = { montant: 100, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-25' } as any;
  await factures.addPaiement(inv.id, payment, u.comptable, shared);
  const res = await correct(inv.id, { deviseAffichage: 'USD', tauxAffichage: '601' }, u.comptable, shared);
  assert.deepEqual([inv.id, res.paiements[0].id, res.correctionTauxAffichage.id], [`invoice-${shared}`, `invoice-payment-${shared}`, `display-rate-correction-${shared}`]);
  // Earlier invoice / payment proofs of the same key still replay unchanged after the correction.
  assert.equal((await factures.create(body(d3, { deviseAffichage: 'USD', tauxAffichage: '600' }), u.comptable, shared) as any).id, inv.id);
  await factures.addPaiement(inv.id, payment, u.comptable, shared);
  assert.equal(await prisma.paiement.count({ where: { factureId: inv.id } }), 1);
});

test('DEV-04.4a — rejeu d’une correction après une correction ultérieure : même correction décrite, état courant, aucune écriture', async () => {
  const inv = await create({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  const kA = randomUUID();
  const a: any = await correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656' }, u.comptable, kA);
  assert.deepEqual([a.correctionTauxAffichage.id, a.correctionTauxAffichage.ancienTaux, a.correctionTauxAffichage.nouveauTaux, a.affichage.taux],
    [`display-rate-correction-${kA}`, '655.957000', '656.000000', '656.000000']);
  const b: any = await correct(inv.id, { deviseAffichage: 'USD', tauxAffichage: '600' }, u.principal);
  const c: any = await correct(inv.id, { deviseAffichage: null, motif: 'Client réglant exclusivement en XOF' });
  const rows = await prisma.factureCorrectionTauxAffichage.count({ where: { factureId: inv.id } });
  const replay: any = await correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656.000' }, u.comptable, kA);
  assert.deepEqual(json(replay.correctionTauxAffichage), json(a.correctionTauxAffichage), 'la correction identifiée par la clé est décrite à l’identique');
  assert.equal(replay.affichage, null, 'état courant (après retrait), comme tout rejeu Finance');
  assert.deepEqual(json(replay.correctionsTauxAffichage), json(c.correctionsTauxAffichage), 'historique complet identique à la dernière réponse');
  assert.deepEqual([replay.montantTTCExact, replay.statut, json(replay.montants)], [a.montantTTCExact, a.statut, json(a.montants)]);
  assert.equal(await prisma.factureCorrectionTauxAffichage.count({ where: { factureId: inv.id } }), rows, 'aucune écriture');
  assert.equal(b.correctionTauxAffichage.ancienTaux, '656.000000');
  // Replay with different data, by another author or on another invoice → 409, never a second correction.
  await assert.rejects(correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '657' }, u.comptable, kA), ConflictException);
  await assert.rejects(correct(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656' }, u.principal, kA), ConflictException);
  await assert.rejects(correct((await create()).id, { deviseAffichage: 'EUR', tauxAffichage: '656' }, u.comptable, kA), ConflictException);
  // A replay never reapplies the old value: the current state stays the one of the LAST correction.
  const current = await raw(inv.id);
  assert.deepEqual([current.deviseAffichage, current.tauxAffichage], [null, null]);
  assert.equal(await prisma.activityLog.count({ where: { action: 'FACTURE_TAUX_AFFICHAGE_CORRIGE', entityId: inv.id } }), 3, 'un journal par correction réelle, aucun pour les rejeux');
});
