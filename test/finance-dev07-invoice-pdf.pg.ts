// DEV-07 — native invoice PDF on a REAL PostgreSQL (disposable local cluster). NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-dev07-invoice-pdf.pg.ts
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
import { inflateSync } from 'node:zlib';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { FinancialDataGuard } from '../src/common/guards/financial-data.guard';
import { isPrintableReference } from '../src/modules/factures/facture-pdf';
import { authzFor } from './helpers/authz';
import { roleUserId } from './helpers/authz';
const acctId = () => roleUserId(prisma, 'COMPTABLE');

const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, authzFor(prisma));
const factures = new FacturesService(prisma, activityLog, authzFor(prisma));

const u = { comptable: '', principal: '', juriste: '' };
let clientId = '', bank = '';

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@dev07.test`, passwordHash: 'x', role: role as any } });
const newDossier = async () => (await prisma.dossier.create({ data: { reference: `D07-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
const newInvoice = async (lignes: { description: string; quantite: number; prixUnitaire: number }[], extra: object = {}) =>
  (await factures.create({ dossierId: await newDossier(), dateEcheance: '2999-12-31', lignes, ...extra } as any, u.comptable, randomUUID()) as any);

/** Text of a generated PDF (streams inflated, hexadecimal strings of the standard fonts decoded), per page. */
function pdfPages(buffer: Buffer): { count: number; pages: string[] } {
  const raw = buffer.toString('latin1');
  const count = (raw.match(/\/Type \/Page\b(?!s)/g) ?? []).length;
  const streams: string[] = [];
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length, end = raw.indexOf('endstream', start);
    try { streams.push(inflateSync(buffer.subarray(start, end)).toString('latin1')); } catch { /* font / image stream */ }
  }
  const text = (content: string) => [...content.matchAll(/\[((?:<[0-9a-fA-F]*>|-?[\d.]+|\s)*)\]\s*TJ|<([0-9a-fA-F]*)>\s*Tj/g)]
    .map((hit) => [...(hit[1] ?? `<${hit[2]}>`).matchAll(/<([0-9a-fA-F]*)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join(''))
    .join('\n');
  return { count, pages: streams.filter((s) => /BT/.test(s)).map(text) };
}

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, juriste] = await Promise.all([user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'), user('JURISTE', 'juriste')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, juriste: juriste.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'DEV-07-TEST' } });
  clientId = (await prisma.client.create({ data: { nom: 'Client DEV-07' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque DEV-07', institution: 'Banque Test', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '0.00', moyensOperation: ['VIREMENT'] } })).id;
});
after(async () => { await prisma.$disconnect(); });

test('PG — PDF d’une facture : montants exacts, identité du cabinet, aucune mention fiscale inventée, aucune écriture', async () => {
  const inv = await newInvoice([{ description: 'Consultation juridique', quantite: 1, prixUnitaire: 1000 }, { description: 'Rédaction d’acte', quantite: 2.5, prixUnitaire: 1234567.89 }]);
  const before = await prisma.facture.findUniqueOrThrow({ where: { id: inv.id }, include: { lignes: true } });
  const counts = async () => [await prisma.activityLog.count(), await prisma.mouvementFinance.count(), await prisma.recuEncaissement.count(), await prisma.facture.count()];
  const snapshot = await counts();
  const { buffer, filename } = await factures.generatePdf(inv.id, await acctId());
  assert.equal(buffer.subarray(0, 5).toString(), '%PDF-');
  assert.equal(filename, `Facture-${inv.numero}.pdf`);
  const { count, pages } = pdfPages(buffer);
  assert.equal(count, 1);
  const text = pages.join('\n');
  // Exact amounts, from the stored decimals (2.5 × 1 234 567,89 = 3 086 419,725 → 3 086 419,73 HALF UP at line level).
  const f = await factures.findOne(inv.id, await acctId()) as any;
  const fmt = (exact: string) => exact.replace(/\B(?=(\d{3})+(?!\d))/g, ' ').replace('.', ',');
  const group = (exact: string) => { const [w, c] = exact.split('.'); return `${w.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${c}`; };
  void fmt;
  for (const exact of [f.montantHTExact, f.montantTVAExact, f.montantTTCExact, ...f.lignes.map((l: any) => l.montantExact)]) assert.ok(text.includes(group(exact)), `montant ${exact}`);
  assert.ok(text.includes(`Total TTC`) && text.includes('Total HT') && text.includes('TVA (18 %)'));
  assert.ok(text.includes(inv.numero) && text.includes('Client DEV-07') && text.includes('Cabinet de Maître Bah-Leroux'.replace('î', 'î')));
  // Placeholder references of the configuration are never printed as if they were real.
  assert.ok(!text.includes('RCCM') && !text.includes('NCC') && !text.includes('00000'));
  assert.equal(isPrintableReference('CI-ABJ-2020-B-00000'), false);
  assert.equal(isPrintableReference('0000000 A'), false);
  assert.equal(isPrintableReference('CI-ABJ-2021-B-12345'), true);
  assert.equal(isPrintableReference(null), false);
  // Read only: the invoice and every ledger are unchanged.
  assert.deepEqual(await counts(), snapshot);
  const after = await prisma.facture.findUniqueOrThrow({ where: { id: inv.id }, include: { lignes: true } });
  assert.equal(after.montantTTC.toFixed(2), before.montantTTC.toFixed(2));
  assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime());
});

test('PG — conversion indicative DEV-04 : équivalent et mention sur le montant TTC, seul le FCFA fait foi ; absente sans devise', async () => {
  const inv = await newInvoice([{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }], { deviseAffichage: 'EUR', tauxAffichage: 655.957 });
  const text = pdfPages((await factures.generatePdf(inv.id, await acctId())).buffer).pages.join('\n');
  assert.ok(text.includes('1 180,00 FCFA'), 'TTC');
  assert.ok(text.includes('Équivalent indicatif : 1,80 EUR (1 EUR = 655,957 FCFA)'));
  assert.ok(text.includes('Conversion indicative. Seul le montant en FCFA fait foi.'));
  const plain = await newInvoice([{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }]);
  assert.ok(!pdfPages((await factures.generatePdf(plain.id, await acctId())).buffer).pages.join('\n').includes('quivalent indicatif'));
});

test('PG — règlement partiel : « Déjà réglé » et « Solde à payer » reprennent les montants enregistrés', async () => {
  const inv = await newInvoice([{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }]);
  await factures.addPaiement(inv.id, { montant: 400, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20', reference: 'VIR-07' } as any, u.comptable, randomUUID());
  const text = pdfPages((await factures.generatePdf(inv.id, await acctId())).buffer).pages.join('\n');
  assert.ok(text.includes('Déjà réglé') && text.includes('400,00 FCFA'));
  assert.ok(text.includes('Solde à payer') && text.includes('780,00 FCFA'));
  assert.ok(text.includes('Partiellement payée'));
});

test('PG — facture longue : plusieurs pages, en-tête et tableau répétés, pagination « Page i / n », aucune ligne perdue', async () => {
  const lignes = Array.from({ length: 70 }, (_, i) => ({ description: `Prestation ${String(i + 1).padStart(2, '0')} — ${'analyse détaillée du dossier '.repeat(i % 4 === 0 ? 3 : 1)}`.trim(), quantite: 1 + (i % 3), prixUnitaire: 10000 + i * 137.5 }));
  const inv = await newInvoice(lignes);
  const { buffer } = await factures.generatePdf(inv.id, await acctId());
  const { count, pages } = pdfPages(buffer);
  assert.ok(count >= 3, `pages: ${count}`);
  assert.equal(pages.length, count);
  pages.forEach((page, index) => {
    assert.ok(page.includes('FACTURE') && page.includes(inv.numero), `en-tête page ${index + 1}`);
    assert.ok(page.includes(`Page ${index + 1} / ${count}`), `pagination page ${index + 1}`);
    if (index > 0 && page.includes('Prestation')) assert.ok(page.includes('Désignation') && page.includes('Prix unitaire'), `tableau répété page ${index + 1}`);
  });
  const all = pages.join('\n');
  for (let i = 1; i <= 70; i += 1) assert.ok(all.includes(`Prestation ${String(i).padStart(2, '0')}`), `ligne ${i}`);
  const f = await factures.findOne(inv.id, await acctId()) as any;
  assert.ok(all.includes(`${f.montantTTCExact.split('.')[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${f.montantTTCExact.split('.')[1]} FCFA`));
  // The totals block is the last thing on the last page, never split from its amounts.
  assert.ok(pages[count - 1].includes('Total TTC'));
});

test('PG — permissions et confidentialité : garde financière sur la route PDF, facture inconnue refusée, aucune donnée d’un autre dossier', async () => {
  const guard = new FinancialDataGuard(authzFor(prisma));
  const context = (userId: string) => ({ switchToHttp: () => ({ getRequest: () => ({ user: { id: userId } }), getResponse: () => ({ setHeader() {} }) }) }) as any;
  await assert.rejects(guard.canActivate(context(u.juriste)), ForbiddenException);
  assert.equal(await guard.canActivate(context(u.comptable)), true);
  const source = readFileSync('src/modules/factures/factures.controller.ts', 'utf8');
  assert.match(source, /@UseGuards\(FinancialDataGuard\)\s*\r?\n@ApiTags\('factures'\)/);
  assert.match(source, /@Get\(':id\/pdf'\)/);
  assert.ok(source.indexOf(`@Get(':id/pdf')`) < source.indexOf(`@Get(':id')`));
  await assert.rejects(factures.generatePdf('inconnue', await acctId()), NotFoundException);
  const other = await prisma.client.create({ data: { nom: 'Autre client secret' } });
  await prisma.dossier.create({ data: { reference: 'D07-SECRET-9', clientId: other.id, avocatResponsableId: u.principal, natureAffaire: 'Secret', typeDossier: 'CIVIL' } });
  const inv = await newInvoice([{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }]);
  const text = pdfPages((await factures.generatePdf(inv.id, await acctId())).buffer).pages.join('\n');
  assert.ok(!text.includes('Autre client secret') && !text.includes('D07-SECRET-9'));
});

test('PG — mentions fiscales : une facture créée sans RCCM ni NCC les enregistre vides ; les anciennes valeurs fictives restent masquées ; une vraie valeur s’imprime', async () => {
  const inv = await newInvoice([{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }]);
  const stored = await prisma.facture.findUniqueOrThrow({ where: { id: inv.id } });
  assert.deepEqual([stored.mentionRCCM, stored.mentionNCC], [null, null]);
  assert.ok(!pdfPages((await factures.generatePdf(inv.id, await acctId())).buffer).pages.join('\n').includes('RCCM'));
  // Historical invoice carrying the former placeholder values (written on the disposable database only).
  const old = await newInvoice([{ description: 'Ancienne', quantite: 1, prixUnitaire: 1000 }]);
  await prisma.facture.update({ where: { id: old.id }, data: { mentionRCCM: 'CI-ABJ-2020-B-00000', mentionNCC: '0000000 A' } });
  const oldText = pdfPages((await factures.generatePdf(old.id, await acctId())).buffer).pages.join('\n');
  assert.ok(!oldText.includes('RCCM') && !oldText.includes('NCC') && !oldText.includes('00000'));
  assert.equal((await prisma.facture.findUniqueOrThrow({ where: { id: old.id } })).mentionRCCM, 'CI-ABJ-2020-B-00000', 'historical row untouched');
  await prisma.facture.update({ where: { id: old.id }, data: { mentionRCCM: 'CI-ABJ-2021-B-12345', mentionNCC: '1234567 B' } });
  const realText = pdfPages((await factures.generatePdf(old.id, await acctId())).buffer).pages.join('\n');
  assert.ok(realText.includes('RCCM : CI-ABJ-2021-B-12345') && realText.includes('NCC : 1234567 B'));
  // The firm configuration holds no placeholder any more.
  const config = readFileSync('src/config/cabinet.config.ts', 'utf8');
  assert.ok(!/rccm|ncc|adresse|00000/i.test(config.replace(/\/\/.*$/gm, '')));
});
