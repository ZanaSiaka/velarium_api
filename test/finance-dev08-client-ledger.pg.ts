// DEV-08 — consolidated client payment ledger on a REAL PostgreSQL (disposable local cluster). NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-dev08-client-ledger.pg.ts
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
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinancePermissionService } from '../src/modules/finance/finance-permission.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { ClientsService } from '../src/modules/clients/clients.service';
import { FinancialDataGuard } from '../src/common/guards/financial-data.guard';
import { parseLedgerQuery } from '../src/common/finance/client-ledger';

const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const financePermissions = new FinancePermissionService();
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, financePermissions, new InvitationAuthorizationService(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions, financePermissions);
const factures = new FacturesService(prisma, activityLog, cancellationPermissions);
const provisions = new ProvisionsService(prisma, financePermissions, cancellationPermissions);
const dossiers = new DossiersService(prisma, activityLog, financePermissions);
const clients = new ClientsService(prisma, activityLog);

const u = { comptable: '', principal: '', juriste: '' };
let clientId = '', otherClientId = '', bank = '', d1 = '', d2 = '', otherDossier = '';

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@dev08.test`, passwordHash: 'x', role: role as any } });
const ledger = (query: Record<string, string | number> = {}, id = clientId) => clients.getLivrePaiements(id, query as any) as Promise<any>;
const everything = async (extra: Record<string, string | number> = {}) => (await ledger({ limit: 50, ...extra })).historique.operations as any[];
const bad = (promise: Promise<unknown>, type: any) => assert.rejects(promise, type);

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, juriste] = await Promise.all([user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'), user('JURISTE', 'juriste')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, juriste: juriste.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'DEV-08-TEST' } });
  clientId = (await prisma.client.create({ data: { nom: 'Client DEV-08' } })).id;
  otherClientId = (await prisma.client.create({ data: { nom: 'Autre client DEV-08' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque DEV-08', institution: 'Banque Test', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '0.00', moyensOperation: ['VIREMENT'] } })).id;
  const dossier = (reference: string, owner = clientId) => prisma.dossier.create({ data: { reference, clientId: owner, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } }).then((row) => row.id);
  d1 = await dossier('D08-A');
  otherDossier = await dossier('D08-X', otherClientId);
  // D2 carries a directly paid opening fee (50 000 XOF).
  d2 = ((await dossiers.create({ natureAffaire: 'Contentieux', typeDossier: 'CIVIL', statut: 'EN_COURS', clientId, avocatResponsableId: u.principal,
    montantFraisOuverture: 50000, fraisOuvertureRegles: true, caisseIdFraisOuverture: bank, moyenPaiementFraisOuverture: 'VIREMENT', datePaiementFraisOuverture: '2026-11-10' } as any, u.comptable, randomUUID())) as any).id;

  // D1: invoice 1 180 TTC; payments 400 (kept) and 300 (cancelled); provisions 1 000 (kept) and 300 (cancelled);
  // imputations 500 (active) and 200 (withdrawn).
  const invoice: any = await factures.create({ dossierId: d1, dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }] } as any, u.comptable, randomUUID());
  const pay = (montant: number, key: string, datePaiement: string) => factures.addPaiement(invoice.id, { montant, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement, reference: 'VIR-08' } as any, u.comptable, key);
  await pay(400, randomUUID(), '2026-11-20');
  const cancelledKey = randomUUID();
  await pay(300, cancelledKey, '2026-11-21');
  await cancellations.cancel({ cible: 'PAIEMENT', cibleId: `invoice-payment-${cancelledKey}`, motif: 'Règlement saisi sur la mauvaise facture' } as any, u.comptable, randomUUID());
  const keep: any = await provisions.create({ dossierId: d1, montant: 1000, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-22' } as any, u.comptable, randomUUID());
  const lost: any = await provisions.create({ dossierId: d1, montant: 300, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-23' } as any, u.comptable, randomUUID());
  await cancellations.cancel({ cible: 'PROVISION', cibleId: lost.id, motif: 'Provision enregistrée deux fois' } as any, u.comptable, randomUUID());
  await provisions.createImputation(keep.id, { factureId: invoice.id, montant: 200 } as any, u.comptable, randomUUID());
  const second = await prisma.imputationProvision.findFirstOrThrow({ where: { provisionId: keep.id, montant: '200.00' } });
  await provisions.withdrawImputation(keep.id, second.id, u.comptable, { motif: 'Imputation sur la mauvaise facture' }, randomUUID());
  await provisions.createImputation(keep.id, { factureId: invoice.id, montant: 500 } as any, u.comptable, randomUUID());
  // Another client's operations, never to appear.
  await provisions.create({ dossierId: otherDossier, montant: 777, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-24' } as any, u.comptable, randomUUID());
});
after(async () => { await prisma.$disconnect(); });

test('PG — agrégats : facturé, encaissements nets sans double comptage, reste à payer, provisions disponibles, annulé pour mémoire', async () => {
  const data = await ledger();
  assert.deepEqual(
    [data.synthese.totalFacture, data.synthese.totalEncaissementsNets, data.synthese.resteAPayer, data.synthese.provisionsDisponibles, data.synthese.totalAnnule, data.synthese.devise],
    ['1180.00', '51400.00', '280.00', '500.00', '600.00', 'XOF'],
  );
  assert.deepEqual([data.synthese.totalPaiements, data.synthese.totalProvisionsEncaissees, data.synthese.totalFraisOuvertureEncaisse, data.synthese.totalImputationsActives],
    ['400.00', '1000.00', '50000.00', '500.00']);
  // No double counting: the rows that are real encashments add up to the net total, and nothing else does.
  const rows = await everything();
  const counted = rows.filter((row) => row.compteDansEncaissements);
  assert.equal(counted.reduce((sum, row) => sum + Number(row.montant), 0).toFixed(2), data.synthese.totalEncaissementsNets);
  assert.deepEqual(counted.map((row) => row.type).sort(), ['FRAIS_OUVERTURE', 'PAIEMENT', 'PROVISION']);
  assert.ok(rows.filter((row) => ['IMPUTATION', 'RETRAIT_IMPUTATION', 'ANNULATION'].includes(row.type)).every((row) => row.compteDansEncaissements === false));
  // The historical envelope is kept for existing consumers.
  assert.equal(data.montants.totalFacture, '1180.00');
  assert.equal(data.operations, undefined, 'the unpaginated list no longer exists');
  assert.ok(data.historique.operations.length <= data.historique.pagination.limit);
  // Incomplete history is reported, never turned into zero: D1 has no opening-fee record.
  assert.deepEqual(data.synthese.historiqueIncomplet, { dossiersSansFraisEnregistres: 1, operationsAVerifier: 0, montantsIndisponibles: 0 });
});

test('PG — historique : tous les types distingués, annulations et retraits liés à leur opération, justificatifs existants, statuts', async () => {
  const rows = await everything();
  assert.equal(rows.length, 10);
  const byType = (type: string) => rows.filter((row) => row.type === type);
  assert.deepEqual(Object.fromEntries(['PAIEMENT', 'PROVISION', 'FRAIS_OUVERTURE', 'IMPUTATION', 'RETRAIT_IMPUTATION', 'ANNULATION'].map((t) => [t, byType(t).length])),
    { PAIEMENT: 2, PROVISION: 2, FRAIS_OUVERTURE: 1, IMPUTATION: 2, RETRAIT_IMPUTATION: 1, ANNULATION: 2 });
  assert.deepEqual(byType('PAIEMENT').map((row) => [row.montant, row.statut]).sort(), [['300.00', 'ANNULE'], ['400.00', 'CONFIRME']]);
  assert.deepEqual(byType('PROVISION').map((row) => [row.montant, row.statut]).sort(), [['1000.00', 'CONFIRME'], ['300.00', 'ANNULE']]);
  assert.deepEqual(byType('IMPUTATION').map((row) => [row.montant, row.statut]).sort(), [['200.00', 'RETIRE'], ['500.00', 'ACTIVE']]);
  const cancellation = byType('ANNULATION').find((row) => row.nature.includes('règlement'));
  assert.deepEqual([cancellation.montant, cancellation.statut, cancellation.motif], ['-300.00', 'ANNULATION', 'Règlement saisi sur la mauvaise facture']);
  const withdrawal = byType('RETRAIT_IMPUTATION')[0];
  assert.deepEqual([withdrawal.montant, withdrawal.motif], ['-200.00', 'Imputation sur la mauvaise facture']);
  // Receipts: every encashment keeps its existing receipt; allocations have none.
  for (const row of [...byType('PAIEMENT'), ...byType('PROVISION'), ...byType('FRAIS_OUVERTURE')]) assert.ok(row.recu?.id && row.recu.numero, `${row.type} reçu`);
  assert.ok(byType('IMPUTATION').every((row) => row.recu === null && row.facture?.numero));
  const fee = byType('FRAIS_OUVERTURE')[0];
  assert.deepEqual([fee.montant, fee.statut, fee.dossier.reference === (await prisma.dossier.findUniqueOrThrow({ where: { id: d2 } })).reference], ['50000.00', 'CONFIRME', true]);
  // Chronological (most recent first), reference and dossier on every row, XOF only.
  assert.ok(rows.every((row, index) => index === 0 || rows[index - 1].date >= row.date));
  assert.ok(rows.every((row) => row.dossier.id && row.dossier.reference && row.devise === 'XOF' && row.nature));
});

test('PG — pagination backend : 10 par défaut, pages sans chevauchement ni trou, « voir plus » jusqu’au bout', async () => {
  const first = await ledger();
  assert.deepEqual(first.historique.pagination, { total: 10, limit: 10, hasMore: false, nextCursor: null });
  // DEV-12 — keyset cursor (date, id): pages of 4 until the end.
  const seen: string[] = [];
  let cursor: string | undefined, guard = 0;
  for (;;) {
    const page = (await ledger({ limit: 4, ...(cursor ? { cursor } : {}) })).historique;
    assert.ok(page.operations.length <= 4);
    seen.push(...page.operations.map((row: any) => row.id));
    assert.equal(page.pagination.total, 10);
    assert.equal(page.pagination.hasMore, page.pagination.nextCursor !== null);
    if (!page.pagination.hasMore) break;
    cursor = page.pagination.nextCursor;
    assert.ok(++guard < 5);
  }
  assert.equal(seen.length, 10);
  assert.equal(new Set(seen).size, 10, 'no row twice');
  assert.deepEqual(seen, (await everything()).map((row) => row.id), 'same order as the full list');
  await bad(ledger({ cursor: 'pas-un-curseur' }), BadRequestException);
  await bad(ledger({ limit: 0 }), BadRequestException);
  await bad(ledger({ limit: 51 }), BadRequestException);
  await bad(ledger({ limit: 'abc' }), BadRequestException);
});

test('PG — filtres : dossier, période et type ; agrégats suivent le dossier seulement ; entrées invalides refusées', async () => {
  const onlyFee = await ledger({ dossierId: d2 });
  assert.deepEqual(onlyFee.historique.operations.map((row: any) => row.type), ['FRAIS_OUVERTURE']);
  assert.deepEqual([onlyFee.synthese.portee, onlyFee.synthese.totalFacture, onlyFee.synthese.totalEncaissementsNets], ['DOSSIER', '0.00', '50000.00']);
  const first = await ledger({ dossierId: d1 });
  assert.equal(first.synthese.totalEncaissementsNets, '1400.00', 'known encashments only');
  assert.equal(first.synthese.totalFraisOuvertureEncaisse, null, 'unknown fee is not zero');
  assert.deepEqual(first.synthese.historiqueIncomplet.dossiersSansFraisEnregistres, 1);
  assert.ok(!first.synthese.avertissements.some((m: string) => m.startsWith('Frais d’ouverture non enregistrés')));
  assert.equal(onlyFee.synthese.historiqueIncomplet.dossiersSansFraisEnregistres, 0);
  assert.equal(first.historique.pagination.total, 9);
  assert.deepEqual((await everything({ type: 'ANNULATION' })).map((row) => row.type), ['ANNULATION', 'ANNULATION']);
  const all = await everything();
  const day = (row: any) => new Date(row.date).toISOString().slice(0, 10);
  const window = (await everything({ du: '2026-11-20', au: '2026-11-22' })).map((row) => row.id).sort();
  assert.deepEqual(window, all.filter((row) => day(row) >= '2026-11-20' && day(row) <= '2026-11-22').map((row) => row.id).sort());
  assert.ok(window.length >= 3);
  // Period and type never change the situation figures.
  assert.equal((await ledger({ du: '2026-11-20', au: '2026-11-20', type: 'PAIEMENT' })).synthese.totalEncaissementsNets, '51400.00');
  assert.deepEqual((await everything({ du: '2026-11-20', au: '2026-11-20', type: 'PROVISION' })), []);
  await bad(ledger({ du: '20/11/2026' }), BadRequestException);
  await bad(ledger({ du: '2026-02-31' }), BadRequestException);
  await bad(ledger({ du: '2026-12-01', au: '2026-11-01' }), BadRequestException);
  await bad(ledger({ type: 'AUTRE' }), BadRequestException);
  await bad(ledger({ dossierId: otherDossier }), NotFoundException);
  await bad(ledger({}, 'inconnu'), NotFoundException);
  assert.equal(parseLedgerQuery({}).limit, 10);
});

test('PG — permissions et confidentialité : garde financière sur la route, aucune donnée d’un autre client, aucune écriture', async () => {
  const guard = new FinancialDataGuard(prisma, financePermissions);
  const context = (userId: string) => ({ switchToHttp: () => ({ getRequest: () => ({ user: { id: userId } }), getResponse: () => ({ setHeader() {} }) }) }) as any;
  await assert.rejects(guard.canActivate(context(u.juriste)), ForbiddenException);
  assert.equal(await guard.canActivate(context(u.comptable)), true);
  const source = readFileSync('src/modules/clients/clients.controller.ts', 'utf8');
  assert.match(source, /@UseGuards\(FinancialDataGuard\)\s*\r?\n\s*@Get\(':id\/livre-paiements'\)/);
  const text = JSON.stringify(await everything());
  assert.ok(!text.includes('D08-X') && !text.includes('777.00') && !text.includes('Autre client DEV-08'));
  const counts = async () => [await prisma.activityLog.count(), await prisma.mouvementFinance.count(), await prisma.recuEncaissement.count(), await prisma.imputationProvision.count()];
  const before = await counts();
  await ledger(); await everything({ type: 'PAIEMENT' });
  assert.deepEqual(await counts(), before);
});
