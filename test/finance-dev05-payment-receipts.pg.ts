// DEV-05 — receipts for invoice settlements on a REAL PostgreSQL (disposable local cluster).
// Real migrations (incl. 20261204000000: PAIEMENT_FACTURE), Serializable treasury transactions, real cancellation,
// receipt documents. NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-dev05-payment-receipts.pg.ts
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
import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { RecusService } from '../src/modules/recus/recus.service';
import { FinancialDataGuard } from '../src/common/guards/financial-data.guard';
import { authzFor } from './helpers/authz';
import { roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');

const PARALLEL = 8;
const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, authzFor(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions);
const factures = new FacturesService(prisma, activityLog, authzFor(prisma));
const provisions = new ProvisionsService(prisma, cancellationPermissions, authzFor(prisma));
const recus = new RecusService(prisma, authzFor(prisma));

const u = { comptable: '', principal: '', juriste: '' };
let clientId = '', bank = '';

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@dev05.test`, passwordHash: 'x', role: role as any } });
const newDossier = async () => (await prisma.dossier.create({ data: { reference: `D05-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
/** 1 000 HT + 18 % TVA = 1 180 TTC. */
const newInvoice = async (extra: object = {}) =>
  (await factures.create({ dossierId: await newDossier(), dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }], ...extra } as any, u.comptable, randomUUID()) as any).id as string;
const payDto = (montant: number, extra: object = {}) => ({ montant, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20', reference: 'VIR-05', ...extra }) as any;
const pay = (factureId: string, montant: number, key = randomUUID(), extra: object = {}) => factures.addPaiement(factureId, payDto(montant, extra), u.comptable, key) as Promise<any>;
const receiptOfKey = (key: string) => prisma.recuEncaissement.findMany({ where: { mouvementFinanceId: `invoice-payment-${key}` } });
const code = (e: any) => e?.getResponse?.()?.code;
const withRetry = async <T>(run: () => Promise<T>): Promise<T> => {
  for (let n = 0; ; n++) { try { return await run(); } catch (e) { if (code(e) !== 'CONFLIT_CONCURRENCE' || n >= 20) throw e; } }
};

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, juriste] = await Promise.all([user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'), user('JURISTE', 'juriste')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, juriste: juriste.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'DEV-05-TEST' } });
  clientId = (await prisma.client.create({ data: { nom: 'Client DEV-05' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque DEV-05', institution: 'Banque Test', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '0.00', moyensOperation: ['VIREMENT'] } })).id;
});
after(async () => { await prisma.$disconnect(); });

test('PG — paiements partiel puis intégral : un reçu par paiement, numéros distincts, contenu exact, fiche facture et journal', async () => {
  const id = await newInvoice();
  const k1 = randomUUID(), k2 = randomUUID();
  await pay(id, 400, k1);
  const inv: any = await pay(id, 780, k2);
  const [r1] = await receiptOfKey(k1), [r2] = await receiptOfKey(k2);
  assert.ok(r1 && r2 && r1.id !== r2.id && r1.numero !== r2.numero);
  assert.match(r1.numero, /^REC-\d{4}-\d{4}$/);
  assert.deepEqual([r1.type, r1.montant.toFixed(2), r2.montant.toFixed(2), r1.recuDe, r1.moyenPaiement, r1.referencePaiement, r1.createdById, r1.compteLibelle],
    ['PAIEMENT_FACTURE', '400.00', '780.00', 'Client DEV-05', 'VIREMENT', 'VIR-05', u.comptable, 'Banque DEV-05 - Banque Test']);
  assert.equal(r1.objet, `Règlement de la facture ${inv.numero}`);
  assert.equal(r1.dateEmission.toISOString().slice(0, 10), '2026-11-20');
  assert.equal(inv.statut, 'PAYEE');
  // Invoice sheet: every payment exposes its receipt (id + numero) for consult / download / print.
  const detail: any = await factures.findOne(id, await acctId());
  const byPayment = new Map<string, any>(detail.paiements.map((p: any) => [p.id, p.mouvementFinance.recuEncaissement]));
  assert.deepEqual([byPayment.get(`invoice-payment-${k1}`).numero, byPayment.get(`invoice-payment-${k2}`).numero], [r1.numero, r2.numero]);
  assert.equal(byPayment.get(`invoice-payment-${k1}`).id, r1.id);
  // Journal: same transaction, carries the receipt.
  const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'PAIEMENT_ENREGISTRE', entityId: id }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual([(log.metadata as any).recuId, (log.metadata as any).numeroRecu], [r1.id, r1.numero]);
  // Documents: label, invoice number, no cancellation mention.
  const html = await recus.generatePrintHtml(r1.id, await acctId());
  assert.ok(html.includes('Règlement de facture') && html.includes(inv.numero) && !html.includes('ANNULÉ'));
  assert.equal((await recus.generatePdf(r1.id, await acctId())).buffer.subarray(0, 5).toString(), '%PDF-');
  const shown: any = await recus.findOne(r1.id, await acctId());
  assert.deepEqual([shown.annule, shown.mentionAnnulation, shown.affichage], [false, null, null], 'FCFA only without a display rate');
});

test('PG — idempotence : même clé en séquence et en parallèle = un paiement, un mouvement, un reçu ; clé réutilisée avec un autre contenu refusée', async () => {
  const id = await newInvoice();
  const key = randomUUID();
  const settled = await Promise.allSettled(Array.from({ length: PARALLEL }, () => withRetry(() => pay(id, 300, key))));
  assert.ok(settled.every(r => r.status === 'fulfilled'), JSON.stringify(settled.filter(r => r.status === 'rejected')));
  await pay(id, 300, key);
  assert.equal(await prisma.paiement.count({ where: { id: `invoice-payment-${key}` } }), 1);
  assert.equal(await prisma.mouvementFinance.count({ where: { id: `invoice-payment-${key}` } }), 1);
  assert.equal((await receiptOfKey(key)).length, 1);
  assert.equal(await prisma.activityLog.count({ where: { action: 'PAIEMENT_ENREGISTRE', entityId: id } }), 1);
  await assert.rejects(pay(id, 301, key));
  assert.equal((await receiptOfKey(key)).length, 1);
  // Concurrent distinct payments: gap-free-by-uniqueness numbering, one receipt each, never a duplicate number.
  const other = await newInvoice();
  const keys = Array.from({ length: 4 }, () => randomUUID());
  await Promise.all(keys.map(k => withRetry(() => pay(other, 200, k))));
  const numbers = (await Promise.all(keys.map(receiptOfKey))).flat().map(r => r.numero);
  assert.equal(numbers.length, 4);
  assert.equal(new Set(numbers).size, 4);
});

test('PG — atomicité : l’échec de l’émission du reçu annule paiement, mouvement, statut et journal ; un refus métier ne consomme rien', async () => {
  const id = await newInvoice();
  const before = { receipts: await prisma.recuEncaissement.count(), logs: await prisma.activityLog.count({ where: { entityId: id } }) };
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION dev05_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."montant" = 13.13 THEN RAISE EXCEPTION 'dev05 simulated failure'; END IF; RETURN NEW; END $$`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER dev05_fail BEFORE INSERT ON "RecuEncaissement" FOR EACH ROW EXECUTE FUNCTION dev05_fail()`);
  try {
    const key = randomUUID();
    await assert.rejects(pay(id, 13.13, key), /dev05 simulated failure/);
    assert.deepEqual([await prisma.paiement.count({ where: { id: `invoice-payment-${key}` } }), await prisma.mouvementFinance.count({ where: { id: `invoice-payment-${key}` } })], [0, 0]);
    assert.equal((await prisma.facture.findUniqueOrThrow({ where: { id } })).statut, 'ENVOYEE');
  } finally {
    await prisma.$executeRawUnsafe(`DROP TRIGGER dev05_fail ON "RecuEncaissement"`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION dev05_fail()`);
  }
  // Business refusals (overpayment, unknown account) leave nothing behind.
  await assert.rejects(pay(id, 5000));
  await assert.rejects(pay(id, 100, randomUUID(), { caisseId: 'inconnue' }));
  assert.deepEqual({ receipts: await prisma.recuEncaissement.count(), logs: await prisma.activityLog.count({ where: { entityId: id } }) }, before);
  // The same payment then succeeds with its receipt (retry after the failure).
  const key = randomUUID();
  await pay(id, 13.13, key);
  assert.equal((await receiptOfKey(key)).length, 1);
});

test('PG — conversion : taux hérité de la facture, figé, équivalent sur le montant encaissé (jamais le TTC) ; correction ultérieure sans effet rétroactif', async () => {
  const id = await newInvoice({ deviseAffichage: 'EUR', tauxAffichage: '655.957' });
  const k1 = randomUUID(), k2 = randomUUID();
  await pay(id, 600, k1);
  const [r1] = await receiptOfKey(k1);
  assert.deepEqual([r1.deviseAffichage, r1.tauxAffichage?.toFixed(6), r1.tauxAffichageSource, r1.tauxAffichageFactureId], ['EUR', '655.957000', 'FACTURE', id]);
  const view: any = await recus.findOne(r1.id, await acctId());
  // 600 / 655.957 = 0.9147… → 0.91 (HALF UP) ; the TTC 1 180 would give 1.80.
  assert.equal(view.affichage.montantEquivalent, '0.91');
  assert.notEqual(view.affichage.montantEquivalent, '1.80');
  assert.match(await recus.generatePrintHtml(r1.id, await acctId()), /Équivalent indicatif : 0,91 EUR/);
  // Invoice rate corrected afterwards: issued receipt unchanged, the next receipt inherits the new rate.
  await factures.corrigerTauxAffichage(id, { deviseAffichage: 'USD', tauxAffichage: '600', motif: 'Taux du jour de règlement' } as any, u.comptable, randomUUID());
  await pay(id, 580, k2);
  const [r2] = await receiptOfKey(k2);
  assert.deepEqual([r2.deviseAffichage, r2.tauxAffichage?.toFixed(6), r2.tauxAffichageSource], ['USD', '600.000000', 'FACTURE']);
  const again = (await receiptOfKey(k1))[0];
  assert.deepEqual([again.deviseAffichage, again.tauxAffichage?.toFixed(6)], ['EUR', '655.957000']);
  // Database freeze: the display fields can no longer be updated.
  await assert.rejects(prisma.$executeRaw(Prisma.sql`UPDATE "RecuEncaissement" SET "tauxAffichage" = 1 WHERE id = ${r1.id}`));
  // Invoice with the display currency withdrawn: FCFA only.
  const none = await newInvoice({ deviseAffichage: 'EUR', tauxAffichage: '650' });
  await factures.corrigerTauxAffichage(none, { deviseAffichage: null, motif: 'Retrait de la devise' } as any, u.comptable, randomUUID());
  const k3 = randomUUID();
  await pay(none, 100, k3);
  assert.deepEqual([(await receiptOfKey(k3))[0].deviseAffichage, (await receiptOfKey(k3))[0].tauxAffichage], [null, null]);
});

test('PG — annulation : le reçu est conservé, marqué annulé (fiche, PDF, HTML), aucun nouveau reçu ; paiement ancien sans reçu annulable et jamais rétroactif', async () => {
  const id = await newInvoice();
  const key = randomUUID();
  await pay(id, 500, key);
  const paymentId = `invoice-payment-${key}`;
  const [receipt] = await receiptOfKey(key);
  const receiptsBefore = await prisma.recuEncaissement.count();
  await cancellations.cancel({ cible: 'PAIEMENT', cibleId: paymentId, motif: 'Règlement saisi sur la mauvaise facture' } as any, u.comptable, randomUUID());
  assert.equal(await prisma.recuEncaissement.count(), receiptsBefore, 'cancellation issues no receipt and deletes none');
  const shown: any = await recus.findOne(receipt.id, await acctId());
  assert.equal(shown.annule, true);
  assert.match(shown.mentionAnnulation, /^ANNULÉ le \d{2}\/\d{2}\/\d{4} par contre-passation/);
  assert.equal(shown.montantExact, '500.00');
  assert.ok((await recus.generatePrintHtml(receipt.id, await acctId())).includes('ANNULÉ le'));
  assert.equal((await recus.generatePdf(receipt.id, await acctId())).buffer.subarray(0, 5).toString(), '%PDF-');
  const detail: any = await factures.findOne(id, await acctId());
  const row = detail.paiements.find((p: any) => p.id === paymentId);
  assert.deepEqual([row.annule, row.mouvementFinance.recuEncaissement.id], [true, receipt.id]);
  // Legacy payment (recorded before DEV-05: movement + payment, no receipt): still cancellable, no receipt created.
  const legacyInvoice = await newInvoice();
  const inv = await prisma.facture.findUniqueOrThrow({ where: { id: legacyInvoice } });
  const legacyId = `invoice-payment-${randomUUID()}`;
  await prisma.$transaction(async tx => {
    await tx.mouvementFinance.create({ data: { id: legacyId, type: 'ENTREE', montant: '300.00', categorie: 'PAIEMENT_FACTURE', source: 'PAIEMENT_FACTURE', caisseId: bank, moyenPaiement: 'VIREMENT', userId: u.comptable, dossierId: inv.dossierId, date: new Date('2026-10-01') } });
    await tx.paiement.create({ data: { id: legacyId, factureId: legacyInvoice, montant: '300.00', datePaiement: new Date('2026-10-01'), moyenPaiement: 'VIREMENT', mouvementFinanceId: legacyId } });
  });
  const legacyView: any = await factures.findOne(legacyInvoice, await acctId());
  assert.equal(legacyView.paiements[0].mouvementFinance.recuEncaissement, null, 'no retroactive receipt');
  const count = await prisma.recuEncaissement.count();
  await cancellations.cancel({ cible: 'PAIEMENT', cibleId: legacyId, motif: 'Règlement saisi sur la mauvaise facture' } as any, u.comptable, randomUUID());
  assert.equal(await prisma.recuEncaissement.count(), count);
});

test('PG — provisions : l’imputation d’une provision sur une facture n’émet aucun reçu (seul l’encaissement de la provision en a un)', async () => {
  const id = await newInvoice();
  const dossierId = (await prisma.facture.findUniqueOrThrow({ where: { id } })).dossierId;
  const provision: any = await provisions.create({ dossierId, montant: 1000, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-25' } as any, u.comptable, randomUUID());
  const before = await prisma.recuEncaissement.findMany({ where: { dossierId } });
  assert.deepEqual(before.map(r => r.type), ['PROVISION']);
  await provisions.createImputation(provision.id, { factureId: id, montant: 400 } as any, u.comptable, randomUUID());
  const after = await prisma.recuEncaissement.findMany({ where: { dossierId } });
  assert.deepEqual(after.map(r => r.id), before.map(r => r.id));
  assert.equal(await prisma.recuEncaissement.count({ where: { type: 'PAIEMENT_FACTURE', mouvementFinance: { provision: { isNot: null } } } }), 0);
  // A real payment after the imputation still has its own receipt, for the amount encashed only.
  const key = randomUUID();
  await pay(id, 200, key);
  assert.equal((await receiptOfKey(key))[0].montant.toFixed(2), '200.00');
});

test('PG — confidentialité : routes reçus sous garde financière, reçu limité au client et au dossier de la facture, aucune donnée d’un autre dossier', async () => {
  const guard = new FinancialDataGuard(authzFor(prisma));
  const context = (userId: string) => ({ switchToHttp: () => ({ getRequest: () => ({ user: { id: userId } }), getResponse: () => ({ setHeader() {} }) }) }) as any;
  await assert.rejects(guard.canActivate(context(u.juriste)), ForbiddenException);
  assert.equal(await guard.canActivate(context(u.comptable)), true);
  assert.match(readFileSync('src/modules/recus/recus.controller.ts', 'utf8'), /FinancialReceiptGuard/); // PERM-03.3
  assert.match(readFileSync('src/modules/factures/factures.controller.ts', 'utf8'), /FinancialDataGuard/);
  const other = await prisma.client.create({ data: { nom: 'Autre client secret' } });
  const otherDossier = await prisma.dossier.create({ data: { reference: 'D05-SECRET-9', clientId: other.id, avocatResponsableId: u.principal, natureAffaire: 'Secret', typeDossier: 'CIVIL' } });
  const id = await newInvoice();
  const key = randomUUID();
  await pay(id, 250, key);
  const [receipt] = await receiptOfKey(key);
  const html = await recus.generatePrintHtml(receipt.id, await acctId());
  assert.ok(!html.includes('Autre client secret') && !html.includes(otherDossier.reference));
  assert.equal(receipt.dossierId, (await prisma.facture.findUniqueOrThrow({ where: { id } })).dossierId);
  assert.ok(html.includes('Client DEV-05'));
});
