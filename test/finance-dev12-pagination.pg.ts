// DEV-12 — keyset pagination of the histories on a REAL PostgreSQL (disposable local cluster). NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-dev12-pagination.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { roleUserId } from './helpers/authz';
import { ActivityJournalService } from '../src/modules/activity-log/activity-journal.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { decodeCursor, encodeCursor, parsePageQuery } from '../src/common/pagination/keyset';

import { authzFor } from './helpers/authz';
const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const journal = new ActivityJournalService(prisma, authzFor(prisma), activityLog);
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, authzFor(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions);
const finance = new FinanceService(prisma, activityLog, authzFor(prisma));

const u = { comptable: '', principal: '', juriste: '', secretaire: '' };
let bank = '', cash = '', dossierA = '', dossierB = '';
const COMPTABLE = 'COMPTABLE' as any, AVOCAT = 'AVOCAT' as any, JURISTE = 'JURISTE' as any;

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@dev12.test`, passwordHash: 'x', role: role as any } });
const code = async (promise: Promise<unknown>) => { try { await promise; return 'ok'; } catch (e: any) { return e?.getStatus?.() ?? String(e); } };

/** Every page of a paginated read, following the cursor; asserts the page contract on the way. */
async function walk<T extends { id: string }>(read: (cursor?: string) => Promise<{ items: T[]; pagination: { limit: number; hasMore: boolean; nextCursor: string | null } }>, limit: number) {
  const rows: T[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 200; guard += 1) {
    const page = await read(cursor);
    assert.ok(page.items.length <= limit, 'page never larger than the limit');
    assert.equal(page.pagination.limit, limit);
    assert.equal(page.pagination.hasMore, page.pagination.nextCursor !== null);
    rows.push(...page.items);
    if (!page.pagination.hasMore) return rows;
    assert.equal(page.items.length, limit, 'a page that has more is full');
    cursor = page.pagination.nextCursor!;
  }
  throw new Error('pagination does not terminate');
}

const day = (index: number) => new Date(Date.UTC(2026, 10, 1 + Math.floor(index / 3), 9, 0, 0)); // 3 movements share each timestamp → ties
const makeMovement = (index: number, over: object = {}) => ({
  id: `dev12-mv-${String(index).padStart(4, '0')}`, type: (['ENTREE', 'SORTIE', 'TRANSFERT'] as const)[index % 3], montant: '100.00', categorie: 'FOURNITURES' as any, source: 'ACHAT' as any,
  caisseId: bank, caisseDestinationId: index % 3 === 2 ? cash : null, userId: u.comptable, date: day(index), description: `Achat ${index}`, ...over,
});

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, juriste, secretaire] = await Promise.all([user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'), user('JURISTE', 'juriste'), user('SECRETARIAT', 'secretaire')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, juriste: juriste.id, secretaire: secretaire.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'DEV-12-TEST' } });
  const clientId = (await prisma.client.create({ data: { nom: 'Client DEV-12' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque DEV-12', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '5000000.00', moyensOperation: ['VIREMENT'] } })).id;
  cash = (await prisma.caisse.create({ data: { nom: 'Caisse DEV-12', type: 'ESPECES', devise: 'XOF', soldeInitial: '500000.00', moyensOperation: ['ESPECES'] } })).id;
  const dossier = (reference: string) => prisma.dossier.create({ data: { reference, clientId, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } }).then((row) => row.id);
  dossierA = await dossier('D12-A');
  dossierB = await dossier('D12-B');
  // 27 movements: 9 entries, 9 exits, 9 transfers; dates shared by 3 consecutive rows (ties).
  await prisma.mouvementFinance.createMany({ data: Array.from({ length: 27 }, (_, i) => makeMovement(i, { dossierId: i % 2 === 0 ? dossierA : dossierB })) });
});
after(async () => { await prisma.$disconnect(); });

test('PG — curseur : encodage opaque, limites et refus des valeurs invalides', () => {
  const at = new Date('2026-11-20T09:00:00.000Z');
  assert.deepEqual(decodeCursor(encodeCursor(at, 'abc')), { at, id: 'abc' });
  assert.equal(parsePageQuery({}).limit, 10, '10 par défaut');
  assert.equal(parsePageQuery({ limit: '50' }).limit, 50);
  for (const limit of ['0', '51', '-1', 'abc', '1.5']) assert.throws(() => parsePageQuery({ limit }), BadRequestException);
  for (const cursor of ['x', 'bm9wZQ', Buffer.from('[1,2]').toString('base64url'), Buffer.from('["2026-13-45T00:00:00.000Z","a"]').toString('base64url')]) assert.throws(() => parsePageQuery({ cursor }), BadRequestException);
});

test('PG — mouvements : 10 par défaut, pages sans doublon ni omission malgré les dates identiques, ordre chronologique stable, croissant et décroissant', async () => {
  const first: any = await finance.findMouvements(COMPTABLE, { page: {} }, u.comptable);
  assert.equal(first.items.length, 10);
  assert.equal(first.pagination.limit, 10);
  assert.equal(first.pagination.hasMore, true);
  for (const order of ['desc', 'asc'] as const) {
    const rows = await walk<any>((cursor) => finance.findMouvements(COMPTABLE, { ordre: order, page: { limit: '10', ...(cursor ? { cursor } : {}) } }, u.comptable) as any, 10);
    assert.equal(rows.length, 27, `${order}: aucune omission`);
    assert.equal(new Set(rows.map((r) => r.id)).size, 27, `${order}: aucun doublon`);
    const expected = (await prisma.mouvementFinance.findMany({ orderBy: [{ date: order }, { id: order }], select: { id: true } })).map((r) => r.id);
    assert.deepEqual(rows.map((r) => r.id), expected, `${order}: même ordre que la base`);
  }
  // Another page size walks the same sequence.
  const small = await walk<any>((cursor) => finance.findMouvements(COMPTABLE, { page: { limit: '4', ...(cursor ? { cursor } : {}) } }, u.comptable) as any, 4);
  assert.deepEqual(small.map((r) => r.id), (await walk<any>((cursor) => finance.findMouvements(COMPTABLE, { page: { limit: '10', ...(cursor ? { cursor } : {}) } }, u.comptable) as any, 10)).map((r) => r.id));
  // A movement recorded BETWEEN two pages neither repeats nor skips a row (an OFFSET would shift by one).
  const page1: any = await finance.findMouvements(COMPTABLE, { page: { limit: '10' } }, u.comptable);
  await prisma.mouvementFinance.create({ data: makeMovement(900, { date: new Date('2030-01-01T00:00:00Z') }) });
  const page2: any = await finance.findMouvements(COMPTABLE, { page: { limit: '10', cursor: page1.pagination.nextCursor } }, u.comptable);
  assert.deepEqual(page2.items.map((r: any) => r.id), small.slice(10, 20).map((r) => r.id), 'page 2 inchangée par une écriture récente');
  assert.ok(!page2.items.some((r: any) => page1.items.some((p: any) => p.id === r.id)));
  await prisma.mouvementFinance.delete({ where: { id: 'dev12-mv-0900' } });
});

test('PG — mouvements : la requête de page est bornée (take = limite + 1, jamais illimitée) ; la lecture complète historique reste inchangée', async () => {
  const seen: number[] = [];
  const original = prisma.mouvementFinance.findMany.bind(prisma.mouvementFinance);
  (prisma.mouvementFinance as any).findMany = (args: any) => { seen.push(args.take ?? -1); return original(args); };
  try {
    await finance.findMouvements(COMPTABLE, { page: { limit: '10' } }, u.comptable);
    await finance.findMouvements(COMPTABLE, { type: 'SORTIE', page: { limit: '5' } }, u.comptable);
    await finance.findMouvements(COMPTABLE, {}, u.comptable);
  } finally { (prisma.mouvementFinance as any).findMany = original; }
  assert.deepEqual(seen, [11, 6, -1], 'page : take = limite + 1 ; sans page : lecture complète historique (tests et outils internes)');
  const legacy: any = await finance.findMouvements(COMPTABLE, {}, u.comptable);
  assert.ok(Array.isArray(legacy) && legacy.length === 27);
});

test('PG — filtres conservés côté PostgreSQL : type, compte (source ou destination), catégorie, période, dossier, recherche, statut ; décomptes de TOUT le périmètre', async () => {
  const all = async (options: object) => walk<any>((cursor) => finance.findMouvements(COMPTABLE, { ...options, page: { limit: '10', ...(cursor ? { cursor } : {}) } }, u.comptable) as any, 10);
  assert.equal((await all({ type: 'SORTIE' })).length, 9);
  assert.equal((await all({ caisseId: cash })).length, 9, 'compte destination d’un transfert');
  assert.equal((await all({ caisseId: bank })).length, 27);
  assert.equal((await all({ categorie: 'FOURNITURES' })).length, 27);
  assert.equal((await all({ dossierId: dossierA })).length, 14);
  const window = await all({ dateDebut: '2026-11-02', dateFin: '2026-11-03' });
  const expected = await prisma.mouvementFinance.count({ where: { date: { gte: new Date('2026-11-02T00:00:00'), lte: new Date('2026-11-03T23:59:59.999') } } });
  assert.equal(window.length, expected);
  assert.ok(window.length > 0 && window.length < 27);
  assert.equal((await all({ q: 'zzz-absent' })).length, 0, 'terme absent : aucune ligne');
  assert.equal((await all({ q: 'ACHAT 7' })).length, 1, 'insensible à la casse');
  assert.equal((await all({ q: 'Achat 1' })).length, 11, '« Achat 1 », « Achat 10 »…« Achat 19 » : insensible à la casse');
  assert.equal((await all({ q: 'd12-a' })).length, 14, 'référence du dossier');
  assert.equal((await all({ q: 'caisse dev-12' })).length, 9, 'nom du compte destination');
  assert.equal((await all({ q: 'fourniture' })).length, 27, 'catégorie');
  assert.equal((await all({ q: 'comptable' })).length, 27, 'auteur');
  // Counts describe the whole filtered scope, whatever the page.
  const page: any = await finance.findMouvements(COMPTABLE, { type: 'SORTIE', page: { limit: '5' } }, u.comptable);
  assert.equal(page.items.length, 5);
  assert.deepEqual([page.counts.total, page.counts.SORTIE, page.counts.ENTREE, page.counts.TRANSFERT, page.counts.totalSansRecherche], [9, 9, 0, 0, 9]);
  const unfiltered: any = await finance.findMouvements(COMPTABLE, { page: {} }, u.comptable);
  assert.deepEqual([unfiltered.counts.total, unfiltered.counts.ENTREE, unfiltered.counts.SORTIE, unfiltered.counts.TRANSFERT, unfiltered.counts.annules, unfiltered.counts.contrePassations], [27, 9, 9, 9, 0, 0]);
  await assert.rejects(finance.findMouvements(COMPTABLE, { statut: 'INCONNU' as any, page: {} }, u.comptable), BadRequestException);
  await assert.rejects(finance.findMouvements(COMPTABLE, { ordre: 'x' as any, page: {} }, u.comptable), BadRequestException);
  await assert.rejects(finance.findMouvements(COMPTABLE, { q: 'x'.repeat(101), page: {} }, u.comptable), BadRequestException);
});

test('PG — statuts : annulation par contre-passation, « Annulé » et « Contre-passation » filtrés par PostgreSQL, décomptes exacts', async () => {
  const entry: any = await finance.createManualMouvement({ type: 'ENTREE', montant: 321, categorie: 'DEPOT', caisseId: bank, moyenPaiement: 'VIREMENT', source: 'AUTRE', sourceLibelle: 'Apport DEV-12', description: 'Dépôt à annuler', date: '2026-11-20' } as any, u.comptable, COMPTABLE, randomUUID());
  await cancellations.cancel({ cible: 'MOUVEMENT', cibleId: entry.id, motif: 'Saisie en double du dépôt' } as any, u.comptable, randomUUID());
  const status = async (statut: string) => walk<any>((cursor) => finance.findMouvements(COMPTABLE, { statut: statut as any, page: { limit: '10', ...(cursor ? { cursor } : {}) } }, u.comptable) as any, 10);
  const cancelled = await status('ANNULE'), counter = await status('CONTRE_PASSATION'), live = await status('EN_VIGUEUR');
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].id, entry.id);
  assert.equal(counter.length, 1);
  assert.equal(counter[0].source, 'CONTRE_PASSATION');
  assert.equal(live.length, 27, 'les 27 mouvements ordinaires restent en vigueur');
  const page: any = await finance.findMouvements(COMPTABLE, { page: {} }, u.comptable);
  assert.deepEqual([page.counts.total, page.counts.annules, page.counts.contrePassations], [29, 1, 1]);
  // The justificatif / cancellation data of every row is still returned (original keeps its cancellation).
  const original = (await walk<any>((cursor) => finance.findMouvements(COMPTABLE, { page: { limit: '10', ...(cursor ? { cursor } : {}) } }, u.comptable) as any, 10)).find((r) => r.id === entry.id);
  assert.equal(original.annulationOrigine.motif, 'Saisie en double du dépôt');
});

test('PG — dépenses du dossier : totaux par devise calculés par PostgreSQL sur TOUTES les dépenses filtrées, identiques à la lecture complète, annulées exclues', async () => {
  const dto = (montant: number, categorie = 'TRANSPORT') => ({ categorie, motif: `Dépense ${montant}`, montant, date: '2026-11-20', caisseId: cash }) as any;
  const created: any[] = [];
  for (let i = 1; i <= 14; i += 1) created.push(await finance.createDossierExpense(dossierA, dto(100 * i, i % 2 ? 'TRANSPORT' : 'FOURNITURES'), u.comptable, COMPTABLE, randomUUID()));
  await cancellations.cancel({ cible: 'MOUVEMENT', cibleId: created[0].id, motif: 'Dépense saisie par erreur' } as any, u.comptable, randomUUID());
  const read = (options: object = {}) => finance.findMouvements(COMPTABLE, { dossierId: dossierA, type: 'SORTIE', avecTotaux: true, ...options }, u.comptable) as any;
  const firstPage = await read({ page: {} });
  const legacy = await read();
  assert.equal(firstPage.items.length, 10);
  assert.equal(firstPage.pagination.hasMore, true);
  assert.deepEqual(firstPage.totauxParDevise, legacy.totauxParDevise, 'mêmes totaux que la lecture complète');
  assert.equal(firstPage.sansDevise, legacy.sansDevise);
  // 100..1400 = 10 500, minus the cancelled 100 → 10 400 (plus the 14 historical exits of dossierA from the base data).
  const base = (await prisma.mouvementFinance.aggregate({ where: { dossierId: dossierA, type: 'SORTIE', source: { not: 'CONTRE_PASSATION' }, contrePassation: null, caisse: { devise: 'XOF' } }, _sum: { montant: true } }))._sum.montant!.toFixed(2);
  assert.deepEqual(firstPage.totauxParDevise, [{ devise: 'XOF', montant: base }]);
  const rows = await walk<any>((cursor) => read({ page: { limit: '10', ...(cursor ? { cursor } : {}) } }), 10);
  assert.equal(rows.length, legacy.items.length);
  assert.deepEqual(rows.map((r) => r.id), legacy.items.map((r: any) => r.id), 'même ordre que la lecture complète');
  // The totals follow the filters, never the page: one category.
  const transport = await read({ categorie: 'TRANSPORT', page: { limit: '5' } });
  const transportLegacy = await read({ categorie: 'TRANSPORT' });
  assert.deepEqual(transport.totauxParDevise, transportLegacy.totauxParDevise);
  assert.equal(transport.items.length, 5);
  // Another dossier is never mixed in.
  assert.ok(rows.every((r) => r.dossier?.id === dossierA));
});

test('PG — fiche d’un compte : première page de 10, décomptes de tous les mouvements (dont transferts émis / reçus), lecture complète historique conservée', async () => {
  const sheet: any = await finance.findCaisse(cash, COMPTABLE, undefined, { movementsLimit: 10 }, u.comptable);
  assert.equal(sheet.mouvements.length, 10);
  assert.equal(sheet.mouvementsPagination.hasMore, true);
  const expected = await prisma.mouvementFinance.count({ where: { OR: [{ caisseId: cash }, { caisseDestinationId: cash }] } });
  assert.equal(sheet.mouvementsCounts.ALL, expected);
  assert.equal(sheet.mouvementsCounts.transfertsRecus, 9);
  assert.equal(sheet.mouvementsCounts.transfertsEmis, 0);
  assert.equal(sheet.mouvementsCounts.ENTREE + sheet.mouvementsCounts.SORTIE + sheet.mouvementsCounts.TRANSFERT, expected);
  const rest = await walk<any>((cursor) => finance.findMouvements(COMPTABLE, { caisseId: cash, page: { limit: '10', ...(cursor ? { cursor } : {}) } }, u.comptable) as any, 10);
  assert.deepEqual(rest.slice(0, 10).map((r) => r.id), sheet.mouvements.map((r: any) => r.id), 'la suite continue la même séquence');
  assert.equal(rest.length, expected);
  const full: any = await finance.findCaisse(cash, COMPTABLE, undefined, undefined, u.comptable);
  assert.equal(full.mouvements.length, expected);
  assert.equal(full.mouvementsPagination, undefined);
});

test('PG — journal d’activité : 10 par défaut, curseur stable avec horodatages identiques, filtres utilisateur et dossier conservés, aucun doublon ni omission', async () => {
  const stamp = (i: number) => new Date(Date.UTC(2026, 9, 1 + Math.floor(i / 4), 8, 0, 0));
  await prisma.activityLog.createMany({ data: Array.from({ length: 31 }, (_, i) => ({
    id: `dev12-log-${String(i).padStart(3, '0')}`, userId: i % 2 ? u.principal : u.comptable, action: 'DOSSIER_MODIFIE', entityType: 'Dossier', entityId: dossierA, dossierId: dossierA, createdAt: stamp(i),
  })) });
  const mine = async (viewer: string, filters: object = {}) => walk<any>((cursor) => journal.findAll(viewer, { ...filters, limit: '10', ...(cursor ? { cursor } : {}) }) as any, 10);
  const first: any = await journal.findAll(u.principal, {});
  assert.equal(first.items.length, 10, '10 par défaut');
  const rows = (await mine(u.principal)).filter((r) => r.id.startsWith('dev12-log-'));
  assert.equal(rows.length, 31);
  assert.equal(new Set(rows.map((r) => r.id)).size, 31);
  const expected = (await prisma.activityLog.findMany({ where: { id: { startsWith: 'dev12-log-' } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } })).map((r) => r.id);
  assert.deepEqual(rows.map((r) => r.id), expected, 'même ordre que la base (date, identifiant décroissants)');
  const own = (await mine(u.principal, { userId: u.comptable })).filter((r) => r.id.startsWith('dev12-log-'));
  assert.equal(own.length, 16);
  assert.ok(own.every((r) => r.user.id === u.comptable));
  const forDossier = (await mine(u.principal, { dossierId: dossierA })).filter((r) => r.id.startsWith('dev12-log-'));
  assert.equal(forDossier.length, 31);
  // A row written between two pages neither repeats nor skips.
  const p1: any = await journal.findAll(u.principal, { limit: '10' });
  const beforeIds = (await mine(u.principal)).map((r) => r.id);
  await prisma.activityLog.create({ data: { userId: u.principal, action: 'DOSSIER_MODIFIE', entityType: 'Dossier', entityId: dossierA, dossierId: dossierA, createdAt: new Date('2031-01-01T00:00:00Z') } });
  const p2: any = await journal.findAll(u.principal, { limit: '10', cursor: p1.pagination.nextCursor });
  assert.ok(!p2.items.some((r: any) => p1.items.some((p: any) => p.id === r.id)));
  assert.deepEqual(p2.items.map((r: any) => r.id), beforeIds.slice(10, 20), 'page 2 inchangée par une écriture récente');
  assert.equal(await code(journal.findAll(u.principal, { limit: '0' })), 400);
  assert.equal(await code(journal.findAll(u.principal, { cursor: 'nope' })), 400);
});

test('PG — confidentialité du journal : rôle sans droit financier ou dossier ne reçoit JAMAIS ces lignes, sur aucune page ; historique du dossier réservé aux avocats', async () => {
  await prisma.activityLog.createMany({ data: [
    { id: 'dev12-secret-1', userId: u.comptable, action: 'MOUVEMENT_FINANCIER_CREE', entityType: 'MouvementFinance', entityId: 'x', createdAt: new Date('2026-12-01T00:00:00Z') },
    { id: 'dev12-secret-2', userId: u.comptable, action: 'PAIEMENT_ENREGISTRE', entityType: 'Paiement', entityId: 'y', dossierId: dossierA, createdAt: new Date('2026-12-01T00:00:01Z') },
    { id: 'dev12-secret-3', userId: u.comptable, action: 'KYC_MODIFIE', entityType: 'KycDossier', entityId: 'z', createdAt: new Date('2026-12-01T00:00:02Z') },
    { id: 'dev12-public-1', userId: u.comptable, action: 'CLIENT_CREE', entityType: 'Client', entityId: 'c', createdAt: new Date('2026-12-01T00:00:03Z') },
  ] });
  // PERM-03.4: the general journal is principal-only; finance rows live in the financial journal (principal / accountant).
  const walkAs = (viewer: string, read: 'findAll' | 'findFinance' = 'findAll') => walk<any>((cursor) => journal[read](viewer, { limit: '5', ...(cursor ? { cursor } : {}) }) as any, 5);
  assert.equal(await code(journal.findAll(u.juriste, {})), 403);
  assert.equal(await code(journal.findAll(u.comptable, {})), 403);
  assert.equal(await code(journal.findFinance(u.juriste, {})), 403);
  const asPrincipal = (await walkAs(u.principal)).map((r) => r.id);
  assert.ok(asPrincipal.includes('dev12-public-1'));
  assert.ok(!asPrincipal.includes('dev12-secret-3'), 'KYC jamais dans le journal générique, même pour le principal');
  const asComptable = (await walkAs(u.comptable, 'findFinance')).map((r) => r.id);
  assert.ok(asComptable.includes('dev12-secret-1') && !asComptable.includes('dev12-secret-3'), 'finance visible, KYC jamais dans le journal');
  assert.ok(!asComptable.includes('dev12-public-1'), 'le journal financier ne contient que la finance');
  assert.equal(await code(journal.findAll(u.juriste, { dossierId: dossierA })), 403);
  assert.equal(await code(journal.findAll(undefined as any, {})), 401);
  // Dossier history: lawyers only, 10 by default, keyset.
  await prisma.activityLog.createMany({ data: Array.from({ length: 23 }, (_, i) => ({
    id: `dev12-hist-${String(i).padStart(3, '0')}`, userId: u.principal, action: i % 2 ? 'DOSSIER_MODIFIE' : 'DOSSIER_ARCHIVE', entityType: 'Dossier', entityId: dossierB, dossierId: dossierB, createdAt: new Date(Date.UTC(2026, 8, 1 + Math.floor(i / 5))),
  })) });
  const history = (cursor?: string) => journal.findDossierHistory(dossierB, u.principal, { limit: '10', ...(cursor ? { cursor } : {}) } as any) as any;
  const rows = await walk<any>(history, 10);
  assert.equal(rows.length, 23);
  assert.equal(new Set(rows.map((r) => r.id)).size, 23);
  assert.equal(((await journal.findDossierHistory(dossierB, u.principal, {} as any)) as any).items.length, 10);
  // Not assigned → the dossier does not exist for them (404), never an existence leak.
  assert.equal(await code(journal.findDossierHistory(dossierB, u.juriste, {} as any)), 404);
  assert.equal(await code(journal.findDossierHistory(dossierB, u.secretaire, {} as any)), 404);
});

test('PG — permissions financières préservées : sans droit de consultation, aucun mouvement, aucun décompte, aucune page', async () => {
  for (const role of [JURISTE, 'SECRETARIAT' as any]) {
    assert.equal(await code(finance.findMouvements(role, { page: {} }, await roleUserId(prisma, role))), 403);
    assert.equal(await code(finance.findCaisse(cash, role, undefined, { movementsLimit: 10 }, await roleUserId(prisma, role))), 403);
  }
  assert.equal(await code(finance.findMouvements(AVOCAT, { page: {} }, u.principal)), 'ok');
});

test('PG — volume : une page de 10 ne lit que 11 lignes et reste bien plus rapide que la lecture complète sur 3 000 mouvements ; index de pagination présents', async () => {
  await prisma.mouvementFinance.createMany({ data: Array.from({ length: 3000 }, (_, i) => makeMovement(1000 + i, { date: new Date(Date.UTC(2025, 0, 1, 0, 0, 0) + i * 60_000) })) });
  const time = async (fn: () => Promise<unknown>) => { const start = process.hrtime.bigint(); await fn(); return Number(process.hrtime.bigint() - start) / 1e6; };
  await finance.findMouvements(COMPTABLE, { page: {} }, u.comptable);
  const pageMs = await time(() => finance.findMouvements(COMPTABLE, { page: {} }, u.comptable));
  const fullMs = await time(() => finance.findMouvements(COMPTABLE, {}, u.comptable));
  const deepCursor = ((await finance.findMouvements(COMPTABLE, { page: { limit: '50' } }, u.comptable)) as any).pagination.nextCursor;
  const deepMs = await time(() => finance.findMouvements(COMPTABLE, { page: { cursor: deepCursor } }, u.comptable));
  console.log(`PERF mouvements : page de 10 = ${pageMs.toFixed(1)} ms, lecture complète (3 000+) = ${fullMs.toFixed(1)} ms, page suivante = ${deepMs.toFixed(1)} ms`);
  assert.ok(pageMs < fullMs, 'la page est plus rapide que la lecture complète');
  const rows = await walk<any>((cursor) => finance.findMouvements(COMPTABLE, { page: { limit: '50', ...(cursor ? { cursor } : {}) } }, u.comptable) as any, 50);
  assert.equal(rows.length, await prisma.mouvementFinance.count());
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, 'aucun doublon sur 3 000 mouvements');
  const indexes = (await prisma.$queryRaw<{ indexname: string }[]>`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('ActivityLog_createdAt_id_idx','ActivityLog_dossierId_createdAt_id_idx','ActivityLog_userId_createdAt_id_idx','MouvementFinance_date_id_idx')`).map((r) => r.indexname).sort();
  assert.equal(indexes.length, 4);
  // The pagination query walks an index: no sort node over the whole table.
  const plan = (await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN SELECT id FROM "MouvementFinance" ORDER BY "date" DESC, "id" DESC LIMIT 11`)).map((r) => r['QUERY PLAN']).join('\n');
  assert.match(plan, /MouvementFinance_date_id_idx/);
  assert.ok(!/Sort/.test(plan), plan);
});

test('PG — aucune écriture et aucune règle métier modifiée : la lecture paginée ne touche ni mouvements, ni soldes, ni journal', async () => {
  const state = async () => [await prisma.mouvementFinance.count(), await prisma.activityLog.count(), (await finance.findCaisse(bank, COMPTABLE, undefined, undefined, u.comptable)).soldeExact, (await finance.findCaisse(cash, COMPTABLE, undefined, undefined, u.comptable)).soldeExact];
  const before = await state();
  await finance.findMouvements(COMPTABLE, { page: {} }, u.comptable);
  await finance.findMouvements(COMPTABLE, { q: 'achat', statut: 'EN_VIGUEUR', page: {} }, u.comptable);
  await journal.findAll(u.principal, {});
  assert.deepEqual(await state(), before);
  const source = readFileSync('src/modules/finance/finance.controller.ts', 'utf8');
  assert.match(source, /@Query\('limit'\) limit\?: string/);
  assert.match(source, /page: \{ limit, cursor \}/);
  void ForbiddenException;
});
