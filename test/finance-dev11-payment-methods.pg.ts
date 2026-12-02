// DEV-11 — central account / payment-method compatibility and manual movement rules on a REAL PostgreSQL
// (disposable local cluster). NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-dev11-payment-methods.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinancePermissionService } from '../src/modules/finance/finance-permission.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { allowedPaymentMethods } from '../src/common/finance/payment-methods';

const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const financePermissions = new FinancePermissionService();
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, financePermissions, new InvitationAuthorizationService(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions, financePermissions);
const finance = new FinanceService(prisma, activityLog, financePermissions);
const factures = new FacturesService(prisma, activityLog, cancellationPermissions);
const provisions = new ProvisionsService(prisma, financePermissions, cancellationPermissions);
const dossiers = new DossiersService(prisma, activityLog, financePermissions);

const u = { comptable: '', principal: '' };
let clientId = '';
const acc: Record<string, string> = {};

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@dev11.test`, passwordHash: 'x', role: role as any } });
const account = async (key: string, type: string, moyensOperation: string[], soldeInitial = '1000000.00') =>
  (acc[key] = (await prisma.caisse.create({ data: { nom: `Compte ${key}`, type: type as any, devise: 'XOF', soldeInitial, moyensOperation: moyensOperation as any } })).id);
const newDossier = async () => (await prisma.dossier.create({ data: { reference: `D11-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
const manual = (over: object = {}, key = randomUUID()) => finance.createManualMouvement({ type: 'ENTREE', montant: 100, categorie: 'DEPOT', caisseId: acc.bank, moyenPaiement: 'VIREMENT',
  source: 'AUTRE', sourceLibelle: 'Apport', date: '2026-11-20', ...over } as any, u.comptable, 'COMPTABLE' as any, key) as Promise<any>;
const bad = (promise: Promise<unknown>, pattern: RegExp) => assert.rejects(promise, (e: any) => e instanceof BadRequestException && pattern.test(String((e.getResponse() as { message: string }).message)));
const movements = () => prisma.mouvementFinance.count();

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal] = await Promise.all([user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'DEV-11-TEST' } });
  clientId = (await prisma.client.create({ data: { nom: 'Client DEV-11' } })).id;
  await account('bank', 'BANCAIRE', ['VIREMENT', 'CHEQUE']);
  await account('bankDefault', 'BANCAIRE', []);
  await account('savings', 'EPARGNE', []);
  await account('savingsCfg', 'EPARGNE', ['VIREMENT']);
  await account('wallet', 'MOBILE_MONEY', []);
  await account('card', 'CARTE_BANCAIRE', []);
  await account('cash', 'ESPECES', ['ESPECES']);
  await account('other', 'AUTRE', []);
  await account('pettyCash', 'ESPECES', [], '5000.00');
  await account('legacyCard', 'CARTE_BANCAIRE', ['CARTE']);
  await account('legacyWallet', 'MOBILE_MONEY', ['MOBILE_MONEY']);
});
after(async () => { await prisma.$disconnect(); });

test('PG — matrice par défaut conservée, EPARGNE/VIREMENT, moyens historiques lus sans réécriture, liste renvoyée par l’API', async () => {
  const methods = async (key: string) => allowedPaymentMethods((await prisma.caisse.findUniqueOrThrow({ where: { id: acc[key] } })) as any);
  assert.deepEqual(await methods('bankDefault'), ['VIREMENT', 'CHEQUE']);
  assert.deepEqual(await methods('savings'), ['VIREMENT']);
  assert.deepEqual(await methods('wallet'), ['ORANGE_MONEY', 'WAVE', 'MTN_MONEY', 'MOOV_MONEY']);
  assert.deepEqual(await methods('card'), ['PAIEMENT_CARTE']);
  assert.deepEqual(await methods('cash'), ['ESPECES']);
  assert.deepEqual(await methods('other'), []);
  assert.deepEqual(await methods('legacyCard'), ['PAIEMENT_CARTE']);
  assert.deepEqual(await methods('legacyWallet'), ['ORANGE_MONEY', 'WAVE', 'MTN_MONEY', 'MOOV_MONEY']);
  // Stored data untouched.
  assert.deepEqual((await prisma.caisse.findUniqueOrThrow({ where: { id: acc.legacyCard } })).moyensOperation, ['CARTE']);
  assert.deepEqual((await prisma.caisse.findUniqueOrThrow({ where: { id: acc.legacyWallet } })).moyensOperation, ['MOBILE_MONEY']);
  // The front consumes the list returned by the API.
  const listed: any[] = await finance.findCaisses('COMPTABLE' as any);
  assert.deepEqual(listed.find(row => row.id === acc.savings).moyensAutorises, ['VIREMENT']);
  assert.deepEqual(listed.find(row => row.id === acc.legacyCard).moyensAutorises, ['PAIEMENT_CARTE']);
  const expenseAccounts: any[] = await finance.listDossierExpenseAccounts('COMPTABLE' as any);
  // Dossier expenses: physical cash accounts only (active, XOF).
  assert.deepEqual(expenseAccounts.map(row => row.id).sort(), [acc.cash, acc.pettyCash].sort());
  assert.ok(expenseAccounts.every(row => row.type === 'ESPECES'));
});

test('PG — EPARGNE/VIREMENT autorisé pour provisions, frais d’ouverture et règlements ; moyen incompatible refusé partout, rien d’écrit', async () => {
  const dossierId = await newDossier();
  const provision: any = await provisions.create({ dossierId, montant: 1000, caisseId: acc.savings, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-25' } as any, u.comptable, randomUUID());
  assert.ok(provision.id);
  const withFee = await dossiers.create({ natureAffaire: 'Contentieux', typeDossier: 'CIVIL', statut: 'EN_COURS', clientId, avocatResponsableId: u.principal,
    montantFraisOuverture: 50000, fraisOuvertureRegles: true, caisseIdFraisOuverture: acc.savings, moyenPaiementFraisOuverture: 'VIREMENT', datePaiementFraisOuverture: '2026-11-10' } as any, u.comptable, randomUUID()) as any;
  assert.ok(withFee.id);
  const invoice: any = await factures.create({ dossierId, dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }] } as any, u.comptable, randomUUID());
  await factures.addPaiement(invoice.id, { montant: 100, caisseId: acc.savings, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, u.comptable, randomUUID());
  // CHEQUE is not allowed on a savings account: French label, no write, in every circuit.
  const before = { provisions: await prisma.provision.count(), paiements: await prisma.paiement.count(), dossiers: await prisma.dossier.count(), mouvements: await movements() };
  await bad(provisions.create({ dossierId, montant: 1000, caisseId: acc.savings, moyenPaiement: 'CHEQUE', datePaiement: '2026-11-25' } as any, u.comptable, randomUUID()), /« Chèque » n’est pas autorisé/);
  await bad(factures.addPaiement(invoice.id, { montant: 100, caisseId: acc.savings, moyenPaiement: 'CHEQUE', datePaiement: '2026-11-20' } as any, u.comptable, randomUUID()), /« Chèque » n’est pas autorisé/);
  await bad(dossiers.create({ natureAffaire: 'X', typeDossier: 'CIVIL', statut: 'EN_COURS', clientId, avocatResponsableId: u.principal, montantFraisOuverture: 1000, fraisOuvertureRegles: true,
    caisseIdFraisOuverture: acc.savings, moyenPaiementFraisOuverture: 'CHEQUE', datePaiementFraisOuverture: '2026-11-10' } as any, u.comptable, randomUUID()), /« Chèque » n’est pas autorisé/);
  await bad(manual({ caisseId: acc.savings, moyenPaiement: 'CHEQUE' }), /« Chèque » n’est pas autorisé/);
  assert.deepEqual({ provisions: await prisma.provision.count(), paiements: await prisma.paiement.count(), dossiers: await prisma.dossier.count(), mouvements: await movements() }, before);
  // Legacy generic methods stay usable through their expansion.
  const pr: any = await provisions.create({ dossierId, montant: 500, caisseId: acc.legacyCard, moyenPaiement: 'PAIEMENT_CARTE', datePaiement: '2026-11-25' } as any, u.comptable, randomUUID());
  assert.ok(pr.id);
  await bad(provisions.create({ dossierId, montant: 500, caisseId: acc.other, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-25' } as any, u.comptable, randomUUID()), /n’est pas autorisé/);
});

test('PG — mouvements manuels : moyen obligatoire et compatible, catégories par sens, « Autre » précisé, réservées interdites, transfert inchangé', async () => {
  const before = await movements();
  await bad(manual({ moyenPaiement: undefined }), /moyen de paiement est obligatoire/);
  await bad(manual({ moyenPaiement: 'WAVE' }), /« Wave » n’est pas autorisé/);
  // ENTREE: DEPOT / REMBOURSEMENT / AUTRE only.
  await manual({ categorie: 'DEPOT' });
  await manual({ categorie: 'REMBOURSEMENT', source: 'REMBOURSEMENT' });
  await manual({ categorie: 'AUTRE', description: 'Intérêts créditeurs' });
  for (const categorie of ['FOURNITURES', 'LOYER', 'SALAIRES', 'ACHAT', 'TRANSPORT']) await bad(manual({ categorie }), /entrée ne peut être enregistrée/);
  // SORTIE: every manual category except DEPOT.
  for (const categorie of ['RETRAIT', 'ACHAT', 'FOURNITURES', 'SALAIRES', 'LOYER', 'ELECTRICITE', 'INTERNET', 'TRANSPORT', 'RESTAURATION', 'COMMUNICATION', 'IMPRESSION_PHOTOCOPIE', 'FRAIS_BANCAIRES', 'IMPOTS_TAXES', 'REMBOURSEMENT'])
    await manual({ type: 'SORTIE', categorie, montant: 10, source: 'ACHAT' });
  await bad(manual({ type: 'SORTIE', categorie: 'DEPOT', source: 'ACHAT' }), /dépôt est une entrée/);
  // AUTRE: nature required, both ways.
  await bad(manual({ categorie: 'AUTRE' }), /préciser la nature/);
  await bad(manual({ type: 'SORTIE', categorie: 'AUTRE', source: 'ACHAT', description: '   ' }), /préciser la nature/);
  await manual({ type: 'SORTIE', categorie: 'AUTRE', source: 'AUTRE', sourceLibelle: 'Divers', description: 'Frais de coursier', montant: 10 });
  // Reserved categories stay forbidden.
  for (const categorie of ['HONORAIRES', 'PAIEMENT_FACTURE', 'PROVISION', 'FRAIS_OUVERTURE_DOSSIER']) await bad(manual({ categorie }), /réservée aux opérations générées/);
  const written = (await movements()) - before;
  assert.equal(written, 3 + 14 + 1, 'only the valid movements were written');
  // Transfer circuit: distinct, no payment method required, unchanged.
  const transfer: any = await finance.createManualMouvement({ type: 'TRANSFERT', montant: 50, categorie: 'AUTRE', caisseId: acc.bank, caisseDestinationId: acc.cash, date: '2026-11-20' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  assert.equal(transfer.type, 'TRANSFERT');
});

test('PG — idempotence, annulation et dépenses de dossier préservées', async () => {
  const key = randomUUID();
  const first = await manual({ montant: 321 }, key), second = await manual({ montant: 321 }, key);
  assert.equal(first.id, second.id);
  assert.equal(await prisma.mouvementFinance.count({ where: { id: first.id } }), 1);
  const cancelled: any = await cancellations.cancel({ cible: 'MOUVEMENT', cibleId: first.id, motif: 'Saisie en double du dépôt' } as any, u.comptable, randomUUID());
  assert.ok(cancelled);
  // Dossier expense (DEV-11 decision): active XOF physical cash accounts only, the method is always ESPECES.
  const dossierId = await newDossier();
  const dto = (caisseId: string, montant = 7500) => ({ categorie: 'TRANSPORT', motif: 'Taxi audience', montant, date: '2026-11-20', caisseId }) as any;
  const cashExpense: any = await finance.createDossierExpense(dossierId, dto(acc.cash), u.comptable, 'COMPTABLE' as any, randomUUID());
  assert.equal((await prisma.mouvementFinance.findUniqueOrThrow({ where: { id: cashExpense.id } })).moyenPaiement, 'ESPECES');
  const before = await movements();
  for (const key of ['bank', 'savings', 'wallet', 'card', 'other'])
    await bad(finance.createDossierExpense(dossierId, dto(acc[key]), u.comptable, 'COMPTABLE' as any, randomUUID()), /caisse espèces active en XOF/);
  // Balance control preserved: 5 000 available, 7 500 requested.
  await bad(finance.createDossierExpense(dossierId, dto(acc.pettyCash), u.comptable, 'COMPTABLE' as any, randomUUID()), /solde/i);
  await prisma.caisse.update({ where: { id: acc.pettyCash }, data: { active: false } });
  await bad(finance.createDossierExpense(dossierId, dto(acc.pettyCash, 100), u.comptable, 'COMPTABLE' as any, randomUUID()), /inactif/);
  assert.equal(await movements(), before, 'nothing written by the refusals');
  assert.ok(!(await finance.listDossierExpenseAccounts('COMPTABLE' as any) as any[]).some(row => row.id === acc.pettyCash));
  // Idempotent replay, regular cancellation of a recent cash expense and of a HISTORICAL bank expense.
  const expenseKey = randomUUID();
  const firstExpense: any = await finance.createDossierExpense(dossierId, dto(acc.cash, 100), u.comptable, 'COMPTABLE' as any, expenseKey);
  const againExpense: any = await finance.createDossierExpense(dossierId, dto(acc.cash, 100), u.comptable, 'COMPTABLE' as any, expenseKey);
  assert.equal(firstExpense.id, againExpense.id);
  await cancellations.cancel({ cible: 'MOUVEMENT', cibleId: firstExpense.id, motif: 'Dépense saisie en double' } as any, u.comptable, randomUUID());
  const historical = await prisma.mouvementFinance.create({ data: { type: 'SORTIE', montant: '40.00', categorie: 'TRANSPORT', source: 'ACHAT', caisseId: acc.bank, userId: u.comptable, dossierId, description: 'Taxi (historique)' } });
  await cancellations.cancel({ cible: 'MOUVEMENT', cibleId: historical.id, motif: 'Dépense historique saisie par erreur' } as any, u.comptable, randomUUID());
  assert.equal((await prisma.mouvementFinance.findUniqueOrThrow({ where: { id: historical.id } })).caisseId, acc.bank, 'historical expense untouched');
});
