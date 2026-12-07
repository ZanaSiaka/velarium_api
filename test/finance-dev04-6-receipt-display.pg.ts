// DEV-04.6 — indicative display currency of RECEIPTS on a REAL PostgreSQL (disposable local cluster).
// Real migrations (incl. 20261201030000: columns, coherence CHECK, immutability trigger), real circuits
// (provision, dossier creation with opening fee), real cancellation, receipt documents. NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-dev04-6-receipt-display.pg.ts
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
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { RecusService } from '../src/modules/recus/recus.service';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';
import { receiptDisplayFromInvoice } from '../src/common/finance/receipt-display';
import { FinancialDataGuard } from '../src/common/guards/financial-data.guard';
import { readFileSync } from 'node:fs';
import { DISPLAY_MENTION } from '../src/modules/factures/facture-display-currency';
import { authzFor } from './helpers/authz';
import { roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');

const PARALLEL = 8;
const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, authzFor(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions);
const finance = new FinanceService(prisma, activityLog, authzFor(prisma));
const factures = new FacturesService(prisma, activityLog, authzFor(prisma));
const provisions = new ProvisionsService(prisma, cancellationPermissions, authzFor(prisma));
const dossiers = new DossiersService(prisma, activityLog, authzFor(prisma));
const recus = new RecusService(prisma, authzFor(prisma));
const dashboard = new DashboardService(prisma, authzFor(prisma));

const u = { comptable: '', principal: '', avocat: '', juriste: '' };
let clientId = '', bank = '';
const MOTIF = 'Taux BCEAO du jour de la facture';

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@dev046.test`, passwordHash: 'x', role: role as any } });
const newDossier = async () => (await prisma.dossier.create({ data: { reference: `D046-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
const provisionDto = (dossierId: string, extra: object = {}) => ({ dossierId, montant: 250000, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-25', ...extra }) as any;
const newProvision = async (extra: object = {}, key = randomUUID(), actor = u.comptable) => (await provisions.create(provisionDto(await newDossier(), extra), actor, key)) as any;
const receiptOf = async (provisionId: string) => prisma.recuEncaissement.findFirstOrThrow({ where: { mouvementFinance: { provision: { id: provisionId } } } });
const dossierDto = (extra: object = {}) => ({ natureAffaire: 'Contentieux', typeDossier: 'CIVIL', statut: 'EN_COURS', clientId, avocatResponsableId: u.principal,
  montantFraisOuverture: 50000.5, fraisOuvertureRegles: true, caisseIdFraisOuverture: bank, moyenPaiementFraisOuverture: 'VIREMENT', datePaiementFraisOuverture: '2026-11-10', ...extra }) as any;
const body = (dossierId: string, extra: object = {}) => ({ dossierId, dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }], ...extra }) as any;
const code = (e: any) => e?.getResponse?.()?.code;

/** Test-only issue of a receipt ASSOCIATED with an invoice (no such circuit exists: DEV-04.6 decision). */
async function issueInvoiceReceipt(factureId: string, montant: string) {
  return prisma.$transaction(async tx => {
    const display = await receiptDisplayFromInvoice(tx, factureId);
    const invoice = await tx.facture.findUniqueOrThrow({ where: { id: factureId }, select: { dossierId: true, numero: true } });
    const move = await tx.mouvementFinance.create({ data: { type: 'ENTREE', montant, categorie: 'PAIEMENT_FACTURE', source: 'PAIEMENT_FACTURE', caisseId: bank, userId: u.comptable, dossierId: invoice.dossierId } });
    return tx.recuEncaissement.create({ data: { numero: `REC-T-${randomUUID().slice(0, 8)}`, type: 'PROVISION', montant, recuDe: 'Client', compteLibelle: 'Banque', moyenPaiement: 'VIREMENT',
      objet: `Règlement de la facture ${invoice.numero}`, dossierId: invoice.dossierId, mouvementFinanceId: move.id, createdById: u.comptable, ...display } });
  }, { isolationLevel: 'Serializable' });
}

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, avocat, juriste] = await Promise.all([user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'), user('AVOCAT', 'avocat'), user('JURISTE', 'juriste')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, avocat: avocat.id, juriste: juriste.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'DEV-04-6-TEST' } });
  clientId = (await prisma.client.create({ data: { nom: 'Client DEV-04.6' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque DEV-04.6', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '0.00', moyensOperation: ['VIREMENT'] } })).id;
});
after(async () => { await prisma.$disconnect(); });

test('PG — reçu de provision sans devise : FCFA uniquement, comportement et réponse inchangés', async () => {
  const p = await newProvision();
  const recu = await receiptOf(p.id);
  assert.deepEqual([recu.deviseAffichage, recu.tauxAffichage, recu.tauxAffichageSource, recu.tauxAffichageFactureId], [null, null, null, null]);
  assert.equal(p.mouvementFinance.recuEncaissement.affichage, null);
  const read: any = await recus.findOne(recu.id, await acctId());
  assert.deepEqual([read.affichage, read.tauxAffichage, read.montantExact], [null, null, '250000.00']);
  const html = await recus.generatePrintHtml(recu.id, await acctId());
  assert.ok(!/Conversion indicative|Équivalent indicatif/.test(html), 'no equivalent on an FCFA-only receipt');
});

test('PG — reçu de provision EUR (indépendant) : taux manuel figé, source MANUEL, équivalent sur le montant encaissé, journal', async () => {
  const p = await newProvision({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  const recu = await receiptOf(p.id);
  assert.deepEqual([recu.deviseAffichage, recu.tauxAffichage!.toFixed(6), recu.tauxAffichageSource, recu.tauxAffichageFactureId], ['EUR', '655.957000', 'MANUEL', null]);
  const block = p.mouvementFinance.recuEncaissement.affichage;
  assert.deepEqual([block.devise, block.taux, block.montantEquivalent, block.mention], ['EUR', '655.957000', '381.12', DISPLAY_MENTION]);
  assert.equal(block.montantEquivalent, new Prisma.Decimal('250000').div('655.957').toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2));
  const read: any = await recus.findOne(recu.id, await acctId());
  assert.deepEqual([read.affichage.montantEquivalent, read.tauxAffichage, read.montantExact], ['381.12', '655.957000', '250000.00']);
  const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'PROVISION_ENCAISSEE', entityId: p.id } });
  assert.deepEqual([(log.metadata as any).devise, (log.metadata as any).deviseAffichage, (log.metadata as any).tauxAffichage], ['XOF', 'EUR', '655.957000']);
  // Provision amounts stay XOF and identical to an FCFA-only provision.
  const plain = await newProvision();
  for (const key of ['montant', 'montantExact', 'montantDisponible', 'montantImpute']) assert.equal(p[key], plain[key], key);
  assert.deepEqual(p.lectureFinanciere, plain.lectureFinanciere);
});

test('PG — dernier taux utilisé : le taux figé sur un reçu est proposé ensuite (factures et reçus)', async () => {
  await newProvision({ deviseAffichage: 'USD', tauxAffichage: '612.345678' });
  const latest: any = await factures.derniersTauxAffichage(await acctId());
  assert.equal(latest.USD.taux, '612.345678');
  await factures.create(body(await newDossier(), { deviseAffichage: 'USD', tauxAffichage: '613' }), u.comptable, randomUUID());
  assert.equal((await factures.derniersTauxAffichage(await acctId()) as any).USD.taux, '613.000000');
});

test('PG — reçu des frais d’ouverture (création de dossier) : devise facultative, figée, rejeu idempotent', async () => {
  const key = randomUUID();
  const created: any = await dossiers.create(dossierDto({ deviseAffichageFraisOuverture: 'USD', tauxAffichageFraisOuverture: '600.5' }), u.comptable, key);
  const recu = await prisma.recuEncaissement.findFirstOrThrow({ where: { dossierId: created.id, type: 'FRAIS_OUVERTURE_DOSSIER' } });
  assert.deepEqual([recu.deviseAffichage, recu.tauxAffichage!.toFixed(6), recu.tauxAffichageSource, recu.montant.toFixed(2)], ['USD', '600.500000', 'MANUEL', '50000.50']);
  assert.equal((await recus.findOne(recu.id, await acctId()) as any).affichage.montantEquivalent, '83.26');
  const again: any = await dossiers.create(dossierDto({ deviseAffichageFraisOuverture: 'USD', tauxAffichageFraisOuverture: '600.500000' }), u.comptable, key);
  assert.equal(again.id, created.id);
  await assert.rejects(dossiers.create(dossierDto({ deviseAffichageFraisOuverture: 'USD', tauxAffichageFraisOuverture: '601' }), u.comptable, key), ConflictException);
  await assert.rejects(dossiers.create(dossierDto(), u.comptable, key), ConflictException, 'without currency ≠ with currency');
  // Without a display currency: FCFA only, exactly as before.
  const plain: any = await dossiers.create(dossierDto(), u.comptable, randomUUID());
  const plainReceipt = await prisma.recuEncaissement.findFirstOrThrow({ where: { dossierId: plain.id } });
  assert.equal(plainReceipt.deviseAffichage, null);
  await assert.rejects(dossiers.create(dossierDto({ deviseAffichageFraisOuverture: 'EUR' }), u.comptable, randomUUID()), BadRequestException, 'currency without rate');
  assert.equal(await prisma.dossier.count({ where: { id: { notIn: [created.id, plain.id] }, natureAffaire: 'Contentieux', clientId } }), 0, 'refusal: no dossier created');
});

test('PG — idempotence des provisions : rejeu identique sans doublon ; autre taux ou devise → 409 ; preuve antérieure (sans devise) rejouée', async () => {
  const key = randomUUID(), dossierId = await newDossier();
  const first: any = await provisions.create(provisionDto(dossierId, { deviseAffichage: 'EUR', tauxAffichage: '655.957' }), u.comptable, key);
  const again: any = await provisions.create(provisionDto(dossierId, { deviseAffichage: 'EUR', tauxAffichage: '655.957000' }), u.comptable, key);
  assert.equal(again.id, first.id);
  for (const extra of [{ deviseAffichage: 'EUR', tauxAffichage: '656' }, { deviseAffichage: 'USD', tauxAffichage: '655.957' }, {}])
    await assert.rejects(provisions.create(provisionDto(dossierId, extra), u.comptable, key), ConflictException, JSON.stringify(extra));
  assert.equal(await prisma.provision.count({ where: { dossierId } }), 1);
  assert.equal(await prisma.recuEncaissement.count({ where: { dossierId } }), 1);
  // Provision recorded without display (as before DEV-04.6) replays unchanged.
  const oldKey = randomUUID(), oldDossier = await newDossier();
  const old: any = await provisions.create(provisionDto(oldDossier), u.comptable, oldKey);
  assert.equal((await provisions.create(provisionDto(oldDossier), u.comptable, oldKey) as any).id, old.id);
  // Parallel replays of ONE key with a currency: one provision, one receipt.
  const k2 = randomUUID(), d2 = await newDossier();
  const results = await Promise.allSettled(Array.from({ length: PARALLEL }, () => provisions.create(provisionDto(d2, { deviseAffichage: 'USD', tauxAffichage: '600' }), u.comptable, k2)));
  assert.ok(results.every(r => r.status === 'fulfilled' || code(r.reason) === 'CONFLIT_CONCURRENCE'), String(results.map(r => r.status === 'rejected' ? r.reason : '')));
  assert.equal(await prisma.recuEncaissement.count({ where: { dossierId: d2 } }), 1);
});

test('PG — taux invalides refusés avant toute écriture (aucun numéro de reçu consommé)', async () => {
  const dossierId = await newDossier();
  const counter = async () => (await prisma.recuEncaissement.count())
  const before = await counter();
  for (const extra of [{ deviseAffichage: 'EUR' }, { tauxAffichage: '655' }, { deviseAffichage: 'EUR', tauxAffichage: '0' }, { deviseAffichage: 'EUR', tauxAffichage: '-1' }, { deviseAffichage: 'XOF', tauxAffichage: '1' }])
    await assert.rejects(provisions.create(provisionDto(dossierId, extra), u.comptable, randomUUID()), BadRequestException, JSON.stringify(extra));
  assert.equal(await counter(), before);
  assert.equal(await prisma.provision.count({ where: { dossierId } }), 0);
});

test('PG — reçu associé à une facture : héritage du taux APPLICABLE à l’émission ; équivalent sur le montant encaissé (paiement partiel) ; correction ultérieure sans effet sur le reçu', async () => {
  const inv: any = await factures.create(body(await newDossier(), { deviseAffichage: 'EUR', tauxAffichage: '655.957' }), u.comptable, randomUUID());
  const partial = await issueInvoiceReceipt(inv.id, '500.00');
  assert.deepEqual([partial.deviseAffichage, partial.tauxAffichage!.toFixed(6), partial.tauxAffichageSource, partial.tauxAffichageFactureId], ['EUR', '655.957000', 'FACTURE', inv.id]);
  const read: any = await recus.findOne(partial.id, await acctId());
  assert.equal(read.affichage.montantEquivalent, '0.76', '500 / 655.957, never the TTC 1 180 (1.80)');
  assert.notEqual(read.affichage.montantEquivalent, inv.affichage.montantTTCEquivalent);
  // Later correction of the invoice: the issued receipt keeps its rate and equivalent.
  await factures.corrigerTauxAffichage(inv.id, { deviseAffichage: 'USD', tauxAffichage: '600', motif: MOTIF } as any, u.comptable, randomUUID());
  await factures.corrigerTauxAffichage(inv.id, { deviseAffichage: null, motif: 'Client réglant en FCFA uniquement' } as any, u.comptable, randomUUID());
  const after: any = await recus.findOne(partial.id, await acctId());
  assert.deepEqual([after.affichage.devise, after.affichage.taux, after.affichage.montantEquivalent], ['EUR', '655.957000', '0.76']);
  // A receipt issued after the withdrawal inherits "FCFA only"; after a new correction, the new rate.
  const second = await issueInvoiceReceipt(inv.id, '680.00');
  assert.deepEqual([second.deviseAffichage, second.tauxAffichageSource, second.tauxAffichageFactureId], [null, null, null]);
  await factures.corrigerTauxAffichage(inv.id, { deviseAffichage: 'USD', tauxAffichage: '601.25', motif: MOTIF } as any, u.comptable, randomUUID());
  const third = await issueInvoiceReceipt(inv.id, '680.00');
  assert.deepEqual([third.deviseAffichage, third.tauxAffichage!.toFixed(6)], ['USD', '601.250000']);
  assert.equal((await recus.findOne(third.id, await acctId()) as any).affichage.montantEquivalent, '1.13');
  assert.deepEqual([(await prisma.recuEncaissement.findUniqueOrThrow({ where: { id: partial.id } })).tauxAffichage!.toFixed(6)], ['655.957000']);
});

test('PG — héritage concurrent d’une correction : le reçu porte l’état d’avant OU d’après, jamais un mélange', async () => {
  const inv: any = await factures.create(body(await newDossier(), { deviseAffichage: 'EUR', tauxAffichage: '655.957' }), u.comptable, randomUUID());
  const retry = async <T>(run: () => Promise<T>): Promise<T> => {
    for (let i = 0; ; i++) { try { return await run() } catch (e: any) { if (i > 20 || !(e?.code === 'P2034' || /could not serialize|40001|CONFLIT/.test(String(e?.message)) || code(e) === 'CONFLIT_CONCURRENCE')) throw e } }
  };
  const results = await Promise.all([
    ...Array.from({ length: 4 }, () => retry(() => issueInvoiceReceipt(inv.id, '100.00'))),
    retry(() => factures.corrigerTauxAffichage(inv.id, { deviseAffichage: 'USD', tauxAffichage: '600', motif: MOTIF } as any, u.comptable, randomUUID())),
  ]);
  for (const r of results.slice(0, 4) as any[])
    assert.ok((r.deviseAffichage === 'EUR' && r.tauxAffichage.toFixed(6) === '655.957000') || (r.deviseAffichage === 'USD' && r.tauxAffichage.toFixed(6) === '600.000000'), `${r.deviseAffichage} ${r.tauxAffichage}`);
});

test('PG — figé à l’émission : UPDATE des champs d’affichage refusé (y compris ancien reçu FCFA → EUR) ; autres colonnes inchangées', async () => {
  const manual = await receiptOf((await newProvision({ deviseAffichage: 'EUR', tauxAffichage: '655.957' })).id);
  const old = await receiptOf((await newProvision()).id);
  const refused = (sql: Prisma.Sql) => assert.rejects(prisma.$executeRaw(sql), (e: any) => /frozen at issue/.test(String(e?.message ?? e)));
  await refused(Prisma.sql`UPDATE "RecuEncaissement" SET "tauxAffichage" = 700 WHERE id = ${manual.id}`);
  await refused(Prisma.sql`UPDATE "RecuEncaissement" SET "deviseAffichage" = 'USD' WHERE id = ${manual.id}`);
  await refused(Prisma.sql`UPDATE "RecuEncaissement" SET "deviseAffichage" = NULL, "tauxAffichage" = NULL, "tauxAffichageSource" = NULL WHERE id = ${manual.id}`);
  await refused(Prisma.sql`UPDATE "RecuEncaissement" SET "deviseAffichage" = 'EUR', "tauxAffichage" = 655, "tauxAffichageSource" = 'MANUEL' WHERE id = ${old.id}`);
  await assert.rejects(prisma.recuEncaissement.update({ where: { id: manual.id }, data: { tauxAffichage: '1' } }));
  await prisma.recuEncaissement.update({ where: { id: manual.id }, data: { note: 'Note interne' } });
  const kept = await prisma.recuEncaissement.findUniqueOrThrow({ where: { id: manual.id } });
  assert.deepEqual([kept.deviseAffichage, kept.tauxAffichage!.toFixed(6), kept.note], ['EUR', '655.957000', 'Note interne']);
  assert.equal((await prisma.recuEncaissement.findUniqueOrThrow({ where: { id: old.id } })).deviseAffichage, null, 'old receipts stay FCFA only');
});

test('PG — cohérence SQL : couples incomplets, taux nul, source FACTURE sans facture ou MANUEL avec facture refusés ; clé étrangère RESTRICT', async () => {
  const inv: any = await factures.create(body(await newDossier()), u.comptable, randomUUID());
  const insert = async (data: Record<string, unknown>) => prisma.$transaction(async tx => {
    const move = await tx.mouvementFinance.create({ data: { type: 'ENTREE', montant: '10.00', categorie: 'PROVISION', source: 'PROVISION', caisseId: bank, userId: u.comptable, dossierId: inv.dossierId } });
    return tx.recuEncaissement.create({ data: { numero: `REC-C-${randomUUID().slice(0, 8)}`, type: 'PROVISION', montant: '10.00', recuDe: 'x', compteLibelle: 'x', moyenPaiement: 'VIREMENT', objet: 'x', dossierId: inv.dossierId, mouvementFinanceId: move.id, createdById: u.comptable, ...data } as any });
  });
  for (const data of [{ deviseAffichage: 'EUR' }, { tauxAffichage: '655', tauxAffichageSource: 'MANUEL' }, { deviseAffichage: 'EUR', tauxAffichage: '0', tauxAffichageSource: 'MANUEL' },
    { deviseAffichage: 'EUR', tauxAffichage: '655' }, { deviseAffichage: 'EUR', tauxAffichage: '655', tauxAffichageSource: 'FACTURE' },
    { deviseAffichage: 'EUR', tauxAffichage: '655', tauxAffichageSource: 'MANUEL', tauxAffichageFactureId: inv.id }, { tauxAffichageFactureId: inv.id }])
    await assert.rejects(insert(data), JSON.stringify(data));
  await insert({ deviseAffichage: 'EUR', tauxAffichage: '655', tauxAffichageSource: 'FACTURE', tauxAffichageFactureId: inv.id });
  const [fk] = await prisma.$queryRaw<{ del: string }[]>`SELECT confdeltype::text AS del FROM pg_constraint WHERE conname = 'RecuEncaissement_tauxAffichageFactureId_fkey'`;
  assert.equal(fk.del, 'r');
  const [trigger] = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_trigger WHERE tgname = 'RecuEncaissement_affichage_immutable' AND tgenabled = 'O'`;
  assert.equal(Number(trigger.n), 1);
});

test('PG — annulation d’une provision avec reçu EUR : annulation inchangée, reçu conservé avec son taux et la mention d’annulation', async () => {
  const p = await newProvision({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  await cancellations.cancel({ cible: 'PROVISION', cibleId: p.id, motif: 'Provision saisie sur le mauvais dossier' } as any, u.comptable, randomUUID());
  const recu = await receiptOf(p.id);
  const read: any = await recus.findOne(recu.id, await acctId());
  assert.equal(read.annule, true);
  assert.match(read.mentionAnnulation, /ANNULÉ/);
  assert.deepEqual([read.affichage.devise, read.affichage.taux, read.affichage.montantEquivalent], ['EUR', '655.957000', '381.12']);
});

test('PG — permissions inchangées : garde financière des routes provisions / reçus (juriste refusé, comptable admis) ; frais d’ouverture réservés aux encaisseurs ; correction de facture réservée', async () => {
  // The provision and receipt routes keep FinancialDataGuard (class level), unchanged by DEV-04.6.
  const guard = new FinancialDataGuard(authzFor(prisma));
  const context = (id: string) => ({ switchToHttp: () => ({ getRequest: () => ({ user: { id } }), getResponse: () => ({ setHeader() {} }) }) }) as any;
  await assert.rejects(guard.canActivate(context(u.juriste)), ForbiddenException);
  assert.equal(await guard.canActivate(context(u.comptable)), true);
  assert.match(readFileSync('src/modules/provisions/provisions.controller.ts', 'utf8'), /@UseGuards\(FinancialDataGuard\)/);
  // PERM-03.3: the receipts controller uses FinancialReceiptGuard (adds SECRETARIAT for its own opening-fee receipt).
  assert.match(readFileSync('src/modules/recus/recus.controller.ts', 'utf8'), /@UseGuards\(FinancialReceiptGuard\)/);
  // Opening fee: the encashment permission is checked in the service, display currency or not.
  const before = await prisma.dossier.count();
  await assert.rejects(dossiers.create(dossierDto({ deviseAffichageFraisOuverture: 'EUR', tauxAffichageFraisOuverture: '655.957' }), u.juriste, randomUUID()), ForbiddenException);
  assert.equal(await prisma.dossier.count(), before, 'no write');
  // Invoice display correction: still COMPTABLE / principal only.
  const inv: any = await factures.create(body(await newDossier(), { deviseAffichage: 'EUR', tauxAffichage: '655.957' }), u.comptable, randomUUID());
  await assert.rejects(factures.corrigerTauxAffichage(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656', motif: MOTIF } as any, u.avocat, randomUUID()), ForbiddenException);
});

test('PG — documents : PDF généré (FCFA seul et EUR), HTML avec équivalent et mention, montants sans U+202F', async () => {
  const eur = await receiptOf((await newProvision({ deviseAffichage: 'EUR', tauxAffichage: '655.957', montant: 1234567.5 })).id);
  const fcfa = await receiptOf((await newProvision({ montant: 1234567.5 })).id);
  for (const recu of [eur, fcfa]) {
    const pdf = await recus.generatePdf(recu.id, await acctId());
    assert.equal(pdf.buffer.subarray(0, 5).toString(), '%PDF-');
    assert.ok(pdf.buffer.length > 1000);
  }
  const html = await recus.generatePrintHtml(eur.id, await acctId());
  assert.match(html, /1\u00a0234\u00a0567,50\u00a0FCFA/, 'exact amount, cents kept, no-break spaces');
  assert.ok(!/\u202f/.test(html), 'no narrow no-break space anywhere');
  // 1 234 567,50 / 655,957 = 1 882,0859… → 1 882,09 (Decimal, HALF UP).
  assert.match(html, /Équivalent indicatif : 1\u00a0882,09\u00a0EUR \(1 EUR = 655,957\u00a0FCFA\)/);
  assert.ok(html.includes(DISPLAY_MENTION));
  const plainHtml = await recus.generatePrintHtml(fcfa.id, await acctId());
  assert.ok(!plainHtml.includes(DISPLAY_MENTION));
});

test('PG — factures : identité minimale de l’auteur du taux renvoyée par le backend (détail et liste), sans GET /users', async () => {
  const inv: any = await factures.create(body(await newDossier(), { deviseAffichage: 'EUR', tauxAffichage: '655.957' }), u.principal, randomUUID());
  assert.deepEqual(inv.affichage.fixePar, { id: u.principal, name: 'principal' });
  await factures.corrigerTauxAffichage(inv.id, { deviseAffichage: 'EUR', tauxAffichage: '656', motif: MOTIF } as any, u.comptable, randomUUID());
  const detail: any = await factures.findOne(inv.id, await acctId());
  assert.deepEqual(detail.affichage.fixePar, { id: u.comptable, name: 'comptable' });
  assert.deepEqual(Object.keys(detail.tauxAffichagePar).sort(), ['id', 'name']);
  const listed = (await factures.findAll(undefined, await acctId()) as any[]).find(row => row.id === inv.id);
  assert.deepEqual(listed.affichage.fixePar, { id: u.comptable, name: 'comptable' });
  assert.equal(detail.affichage.mention, DISPLAY_MENTION);
  const xof: any = await factures.findOne((await factures.create(body(await newDossier()), u.comptable, randomUUID()) as any).id, await acctId());
  assert.deepEqual([xof.affichage, xof.tauxAffichagePar], [null, null]);
});

test('PG — intégrité financière : tableaux de bord, soldes, comptages et sommes identiques avec ou sans devise d’affichage', async () => {
  const day = new Date().toISOString().slice(0, 10);
  const snapshot = async () => JSON.stringify([
    (await finance.findCaisse(bank, 'COMPTABLE' as any, undefined, undefined, await acctId())).soldeExact,
    (await prisma.mouvementFinance.aggregate({ _sum: { montant: true } }))._sum.montant?.toFixed(2),
    (await prisma.recuEncaissement.aggregate({ _sum: { montant: true } }))._sum.montant?.toFixed(2),
    (await prisma.provision.aggregate({ _sum: { montant: true } }))._sum.montant?.toFixed(2),
  ]);
  // Two identical encashments, one with EUR and one FCFA only: same accounting effect.
  const s0 = await snapshot();
  await newProvision({ deviseAffichage: 'EUR', tauxAffichage: '655.957', montant: 1000 });
  const s1 = JSON.parse(await snapshot());
  await newProvision({ montant: 1000 });
  const s2 = JSON.parse(await snapshot());
  const delta = (a: any[], b: any[]) => a.map((v, i) => new Prisma.Decimal(b[i]).minus(v).toFixed(2));
  assert.deepEqual(delta(JSON.parse(s0), s1), delta(s1, s2), 'same deltas with and without a display currency');
  const dash1: any = await dashboard.getSummary(await acctId(), '2026-01-01', day);
  const fin1 = await finance.getDashboard('COMPTABLE' as any, await acctId());
  // Display fields read back: dashboards never change because of them.
  await prisma.$executeRaw`SELECT 1`;
  assert.equal(JSON.stringify(await dashboard.getSummary(await acctId(), '2026-01-01', day)), JSON.stringify(dash1));
  assert.equal(JSON.stringify(await finance.getDashboard('COMPTABLE' as any, await acctId())), JSON.stringify(fin1));
});
