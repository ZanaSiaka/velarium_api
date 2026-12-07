// FINANCE F04.5a — cancellation of provisions on a REAL PostgreSQL (disposable local cluster).
// Real migrations (incl. 20261125000000/20261125010000: enum value, CHECK, triggers), Serializable
// transactions, account → provision locks, real AUTH-02 service. NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-5-integration.pg.ts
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
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { ClientsService } from '../src/modules/clients/clients.service';
import { PaiementsService } from '../src/modules/paiements/paiements.service';
import { RecusService } from '../src/modules/recus/recus.service';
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
const dashboard = new DashboardService(prisma, authzFor(prisma));
const dossiers = new DossiersService(prisma, activityLog, authzFor(prisma));
const clients = new ClientsService(prisma, activityLog, authzFor(prisma));
const paiementsList = new PaiementsService(prisma, authzFor(prisma));
const recus = new RecusService(prisma, authzFor(prisma));

const u = { comptable: '', principal: '', avocat: '', juriste: '' };
let clientId = '';
const MOTIF = 'Provision encaissée sur le mauvais dossier';

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@f045.test`, passwordHash: 'x', role: role as any } });
const account = async (nom: string, soldeInitial = '0.00') =>
  (await prisma.caisse.create({ data: { nom, type: 'BANCAIRE', devise: 'XOF', soldeInitial, moyensOperation: ['VIREMENT', 'CHEQUE'] } })).id;
const newDossier = async () => (await prisma.dossier.create({ data: { reference: `F045-${randomUUID().slice(0, 8)}`, clientId, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
/** Invoice of 1 000 HT (+ 18 % TVA) = 1 180 TTC (+ untaxed opening fee if A_PAYER). */
const newInvoice = async (dossierId: string) =>
  (await factures.create({ dossierId, dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }] } as any, u.comptable, randomUUID()) as any).id as string;
const newProvision = async (dossierId: string, montant: number, caisseId: string) =>
  (await provisions.create({ dossierId, montant, caisseId, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, u.comptable, randomUUID()) as any).id as string;
const impute = (provisionId: string, factureId: string, montant: number, actor = u.comptable) =>
  provisions.createImputation(provisionId, { factureId, montant } as any, actor, randomUUID()) as Promise<any>;
const cancel = (provisionId: string, actor = u.comptable, key = randomUUID(), motif = MOTIF) =>
  cancellations.cancel({ cible: 'PROVISION', cibleId: provisionId, motif } as any, actor, key) as Promise<any>;
// FINANCE F04.5d.1 — withdrawal is LOGICAL (the row is kept, active NULL); no route yet (F04.5d.2).
const withdraw = (provisionId: string, imputationId: string, actor = u.comptable) =>
  provisions.withdrawImputation(provisionId, imputationId, actor, { motif: 'Imputation saisie sur la mauvaise facture' }, randomUUID()) as Promise<any>;
const preview = (provisionId: string, actor = u.comptable) => cancellations.preview('PROVISION', provisionId, actor) as Promise<any>;
const balance = async (id: string) => (await finance.findCaisse(id, 'COMPTABLE' as any, undefined, undefined, await acctId())).soldeExact;
const movementOf = async (provisionId: string) => (await prisma.provision.findUniqueOrThrow({ where: { id: provisionId } })).mouvementFinanceId!;
const statusOf = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? 200 : (r.reason?.getStatus?.() ?? r.reason?.code ?? 'ERR'));
const codeOf = (r: PromiseSettledResult<unknown>) => (r.status === 'rejected' ? r.reason?.getResponse?.()?.code : undefined);
const json = (value: unknown) => JSON.parse(JSON.stringify(value));
/** Invariant: no cancelled provision keeps an ACTIVE imputation (withdrawn ones are history, F04.5d). */
const brokenInvariant = async () => (await prisma.$queryRaw<{ n: bigint }[]>`
  SELECT count(*) AS n FROM "ImputationProvision" i JOIN "Provision" p ON p."id" = i."provisionId"
   WHERE i."active" IS TRUE AND (EXISTS (SELECT 1 FROM "AnnulationFinanciere" a WHERE a."cible" = 'PROVISION' AND a."cibleId" = p."id")
      OR EXISTS (SELECT 1 FROM "MouvementFinance" r WHERE r."contrePasseMouvementId" = p."mouvementFinanceId"))`)[0].n;

let bank = '';
before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, avocat, juriste] = await Promise.all([
    user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'), user('AVOCAT', 'avocat'), user('JURISTE', 'juriste')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, avocat: avocat.id, juriste: juriste.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'F04-5-TEST' } });
  clientId = (await prisma.client.create({ data: { nom: 'Client F04.5' } })).id;
  bank = await account('Banque F04.5', '100000.00');
});
after(async () => { await prisma.$disconnect(); });

test('PG — provision jamais imputée : aperçu complet, annulation, provision/mouvement/reçu conservés, disponible 0, solde exact, journal, rejeu, 409', async () => {
  const dossier = await newDossier();
  const b0 = await balance(bank);
  const p = await newProvision(dossier, 750.5, bank);
  const movementId = await movementOf(p);
  const recu0 = await prisma.recuEncaissement.findUniqueOrThrow({ where: { mouvementFinanceId: movementId } });
  assert.equal(await balance(bank), new Prisma.Decimal(b0).plus('750.50').toFixed(2));

  const ap = await preview(p);
  assert.deepEqual([ap.cible, ap.cibleId, ap.nature, ap.peutAnnuler, ap.blocages], ['PROVISION', p, 'PROVISION', true, []]);
  assert.deepEqual([ap.operation.moyenPaiement, ap.operation.montantExact, ap.operation.devise, ap.operation.dossier.id], ['VIREMENT', '750.50', 'XOF', dossier]);
  assert.deepEqual([ap.compte.id, ap.soldeActuelExact, ap.soldeApresExact], [bank, new Prisma.Decimal(b0).plus('750.50').toFixed(2), b0]);
  assert.deepEqual(ap.contrePassation, { type: 'SORTIE', caisseId: bank, caisseDestinationId: null, montantExact: '750.50', categorie: 'PROVISION', date: 'DATE_DU_JOUR' });
  assert.deepEqual([ap.provision.id, ap.provision.recu, ap.provision.montantInitialExact, ap.provision.montantImputeExact, ap.provision.montantDisponibleExact, ap.provision.mode, ap.provision.devise, ap.provision.imputations],
    [p, { id: recu0.id, numero: recu0.numero }, '750.50', '0.00', '750.50', 'NON_AFFECTEE', 'XOF', []]);
  assert.equal(ap.facture, null);
  assert.ok(ap.consequences.some((c: string) => c.includes(recu0.numero)));

  const key = randomUUID();
  const done = await cancel(p, u.comptable, key);
  assert.deepEqual([done.cible, done.cibleId, done.mouvementOrigine.id, done.provision.montantDisponibleExact, done.provision.mode], ['PROVISION', p, movementId, '0.00', 'ANNULEE']);
  const reversal = await prisma.mouvementFinance.findUniqueOrThrow({ where: { id: done.contrePassations[0].id } });
  const original = await prisma.mouvementFinance.findUniqueOrThrow({ where: { id: movementId } });
  assert.deepEqual([reversal.type, reversal.source, reversal.categorie, reversal.caisseId, reversal.dossierId, reversal.moyenPaiement, reversal.contrePasseMouvementId, reversal.annulationId, reversal.montant.toFixed(2)],
    ['SORTIE', 'CONTRE_PASSATION', 'PROVISION', bank, dossier, original.moyenPaiement, movementId, done.id, '750.50']);
  assert.ok(Math.abs(reversal.date.getTime() - Date.now()) < 60_000, 'server-side effective date');
  // Nothing deleted or modified.
  const kept = await prisma.provision.findUniqueOrThrow({ where: { id: p } });
  assert.deepEqual([kept.montant.toFixed(2), kept.mouvementFinanceId, kept.factureId], ['750.50', movementId, null]);
  assert.deepEqual([original.type, original.source, original.montant.toFixed(2)], ['ENTREE', 'PROVISION', '750.50']);
  const recu1 = await prisma.recuEncaissement.findUniqueOrThrow({ where: { id: recu0.id } });
  assert.deepEqual([recu1.numero, recu1.montant.toFixed(2), recu1.mouvementFinanceId], [recu0.numero, '750.50', movementId]);
  assert.equal(await balance(bank), b0, 'balance back to its value before the provision');
  const listed: any = (await provisions.findAll(dossier, await acctId())).find((row: any) => row.id === p);
  assert.deepEqual([listed.annule, listed.annulation.motif, listed.montantDisponible, listed.montantImpute, listed.lectureFinanciere.mode, listed.encaissementConfirme],
    [true, MOTIF, 0, 0, 'ANNULEE', false]);
  const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'ANNULATION_FINANCIERE', entityId: done.id } });
  const meta = log.metadata as Record<string, any>;
  assert.deepEqual([meta.cible, meta.provisionId, meta.recuNumero, meta.mouvementOrigineId, meta.contrePassationId, meta.montantExact, meta.devise, meta.motif],
    ['PROVISION', p, recu0.numero, movementId, reversal.id, '750.50', 'XOF', MOTIF]);
  // Idempotency: same key → same answer (re-read); other key → 409 DEJA_ANNULEE; same key, other data → 409.
  assert.deepEqual(json(await cancel(p, u.comptable, key)), json(done), 'replay = first answer (built in the transaction)');
  await assert.rejects(cancel(p), (e: any) => e.getStatus() === 409 && e.getResponse().code === 'DEJA_ANNULEE');
  await assert.rejects(cancel(p, u.comptable, key, 'Un autre motif de correction'), (e: any) => e.getStatus() === 409 && e.getResponse().code === 'CLE_IDEMPOTENCE_REUTILISEE');
  assert.equal(await prisma.mouvementFinance.count({ where: { contrePasseMouvementId: movementId } }), 1);
  const again = await preview(p);
  assert.deepEqual([again.peutAnnuler, again.blocages.map((b: any) => b.code), again.provision.mode], [false, ['DEJA_ANNULEE'], 'ANNULEE']);
});

test('PG — imputations partielle et totale → IMPUTATIONS_ACTIVES (aucune écriture) ; retrait puis annulation ; aucune imputation après annulation (service et déclencheur)', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier), fac2 = await newInvoice(dossier);
  const numero = (await prisma.facture.findUniqueOrThrow({ where: { id: fac } })).numero;
  const partial = await newProvision(dossier, 500, bank);
  const imp = await impute(partial, fac, 200);
  const ap = await preview(partial);
  assert.deepEqual([ap.peutAnnuler, ap.blocages.map((b: any) => b.code)], [false, ['IMPUTATIONS_ACTIVES']]);
  assert.deepEqual(ap.provision.imputations, [{ id: imp.id, factureId: fac, factureNumero: numero, montantExact: '200.00' }]);
  assert.deepEqual([ap.provision.montantImputeExact, ap.provision.montantDisponibleExact], ['200.00', '300.00']);
  await assert.rejects(cancel(partial), (e: any) => e.getStatus() === 422 && e.getResponse().code === 'IMPUTATIONS_ACTIVES');
  const full = await newProvision(dossier, 1180, bank);
  await impute(full, fac2, 1180);
  await assert.rejects(cancel(full), (e: any) => e.getResponse().code === 'IMPUTATIONS_ACTIVES');
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: { in: [partial, full] } } }), 0);
  // D — every imputation withdrawn: the provision can be cancelled.
  await withdraw(partial, imp.id, u.comptable);
  assert.equal((await factures.findOne(fac, await acctId()) as any).statut, 'ENVOYEE');
  await cancel(partial);
  await assert.rejects(impute(partial, fac, 100), (e: any) => e.getStatus() === 422 && e.getResponse().code === 'PROVISION_ANNULEE');
  // Database trigger, independent of the application.
  await assert.rejects(prisma.imputationProvision.create({ data: { provisionId: partial, factureId: fac, montant: '10.00', createdById: u.comptable } }),
    /is cancelled and cannot be imputed/);
  // F04.5d — the withdrawn imputation is kept as history; no active imputation remains.
  assert.deepEqual([await prisma.imputationProvision.count({ where: { provisionId: partial, active: true } }), await prisma.imputationProvision.count({ where: { provisionId: partial, active: null } })], [0, 1]);
});

test('PG — affectation historique, provision sans mouvement, solde insuffisant → refus explicites, rien d’écrit', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier);
  const legacy = await newProvision(dossier, 300, bank);
  await prisma.provision.update({ where: { id: legacy }, data: { factureId: fac } });
  assert.deepEqual((await preview(legacy)).blocages.map((b: any) => b.code), ['AFFECTATION_HISTORIQUE']);
  await assert.rejects(cancel(legacy), (e: any) => e.getStatus() === 422 && e.getResponse().code === 'AFFECTATION_HISTORIQUE');
  const orphan = (await prisma.provision.create({ data: { dossierId: dossier, montant: '200.00', moyenPaiement: 'ESPECES' } })).id;
  const ap = await preview(orphan);
  assert.deepEqual([ap.blocages.map((b: any) => b.code), ap.contrePassation, ap.compte], [['DONNEE_HISTORIQUE_INCOHERENTE'], null, null]);
  await assert.rejects(cancel(orphan), (e: any) => e.getResponse().code === 'DONNEE_HISTORIQUE_INCOHERENTE');
  const poor = await account('Pauvre F04.5');
  const drained = await newProvision(dossier, 400, poor);
  await finance.createManualMouvement({ moyenPaiement: 'VIREMENT', type: 'SORTIE', montant: 150, categorie: 'FOURNITURES', caisseId: poor, source: 'ACHAT', date: '2026-11-21' } as any, u.comptable, 'COMPTABLE' as any, randomUUID());
  const ins = await preview(drained);
  assert.deepEqual([ins.blocages.map((b: any) => b.code), ins.soldeActuelExact], [['SOLDE_INSUFFISANT'], '250.00']);
  await assert.rejects(cancel(drained), (e: any) => e.getStatus() === 422 && e.getResponse().code === 'SOLDE_INSUFFISANT');
  assert.equal(await balance(poor), '250.00');
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: { in: [legacy, orphan, drained] } } }), 0);
  // A provision movement can never be cancelled directly with cible MOUVEMENT.
  await assert.rejects(cancellations.cancel({ cible: 'MOUVEMENT', cibleId: await movementOf(drained), motif: MOTIF } as any, u.comptable, randomUUID()),
    (e: any) => e.getResponse().code === 'OPERATION_AUTOMATIQUE');
});

test('PG — compte désactivé : avertissement, annulation autorisée, compte toujours désactivé', async () => {
  const dossier = await newDossier(), closed = await account('Fermé F04.5');
  const p = await newProvision(dossier, 120, closed);
  await prisma.caisse.update({ where: { id: closed }, data: { active: false } });
  const ap = await preview(p);
  assert.deepEqual([ap.peutAnnuler, ap.avertissements.map((w: any) => w.code)], [true, ['COMPTE_DESACTIVE']]);
  await cancel(p);
  assert.equal((await prisma.caisse.findUniqueOrThrow({ where: { id: closed } })).active, false);
  assert.equal(await balance(closed), '0.00');
});

test('PG — permissions (D7) : annuler = canCancelFinancialOperation ; imputer = canCreateMouvement ; retirer = canCancelFinancialOperation', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier);
  const p = await newProvision(dossier, 600, bank);
  await assert.rejects(cancel(p, u.avocat), (e: any) => e.getStatus() === 403);
  await assert.rejects(cancel(p, u.juriste), (e: any) => e.getStatus() === 403);
  await assert.rejects(preview(p, u.avocat), (e: any) => e.getStatus() === 403); // PERM-03.3: preview reserved to principal / accountant
  await assert.rejects(impute(p, fac, 100, u.juriste), (e: any) => e.getStatus() === 403);
  await assert.rejects(impute(p, fac, 100, u.avocat), (e: any) => e.getStatus() === 403); // PERM-03.4: no fallback, an ordinary lawyer cannot impute
  const imp = await impute(p, fac, 100, u.comptable); // PROVISION_IMPUTE: principal and accountant only (PERM-03.3 contract)
  await assert.rejects(withdraw(p, imp.id, u.avocat), (e: any) => e.getStatus() === 403);
  assert.equal(await prisma.imputationProvision.count({ where: { id: imp.id } }), 1);
  await withdraw(p, imp.id, u.principal); // AUTH-02 principal
  const done = await cancel(p, u.principal);
  assert.equal(done.auteur.id, u.principal);
});

test('PG — retrait d’imputation : frais d’ouverture PAYE → FACTURE (date vidée, journal) ; frais encaissés à part jamais modifiés ; situations ambiguës refusées', async () => {
  // Fee integrated in the invoice (1 180 + 100), settled only by the imputation.
  const dossier = await newDossier();
  const fee = await prisma.fraisOuvertureDossier.create({ data: { dossierId: dossier, montant: '100.00', statut: 'A_PAYER' } });
  const fac = await newInvoice(dossier);
  const p = await newProvision(dossier, 1280, bank);
  const imp = await impute(p, fac, 1280);
  assert.deepEqual([(await factures.findOne(fac, await acctId()) as any).statut, (await prisma.fraisOuvertureDossier.findUniqueOrThrow({ where: { id: fee.id } })).statut], ['PAYEE', 'PAYE']);
  const out: any = await withdraw(p, imp.id, u.comptable);
  assert.equal(out.facture.statutApres, 'ENVOYEE'); // F04.5d.2 contract (was factureMiseAJour.statut)
  const after = await prisma.fraisOuvertureDossier.findUniqueOrThrow({ where: { id: fee.id } });
  assert.deepEqual([after.statut, after.datePaiement, after.factureId], ['FACTURE', null, fac]);
  assert.ok(await prisma.activityLog.findFirst({ where: { action: 'FRAIS_OUVERTURE_REGULARISES', entityId: fee.id } }));
  const retire = await prisma.activityLog.findFirstOrThrow({ where: { action: 'IMPUTATION_PROVISION_RETIREE', entityId: imp.id } });
  assert.deepEqual([(retire.metadata as any).fraisOuverture?.statutApres, (retire.metadata as any).effetTresorerie], ['FACTURE', false]);
  assert.equal(await prisma.mouvementFinance.count({ where: { dossierId: dossier, source: { not: 'PROVISION' } } }), 0, 'no treasury movement');

  // Fee paid independently (own cash movement, not integrated): never touched.
  const dossier2 = await newDossier();
  const feeCash = await prisma.mouvementFinance.create({ data: { type: 'ENTREE', montant: '50.00', categorie: 'FRAIS_OUVERTURE_DOSSIER', source: 'FRAIS_OUVERTURE_DOSSIER', caisseId: bank, userId: u.comptable, dossierId: dossier2 } });
  const independent = await prisma.fraisOuvertureDossier.create({ data: { dossierId: dossier2, montant: '50.00', statut: 'PAYE', datePaiement: new Date('2026-11-01'), mouvementFinanceId: feeCash.id } });
  const fac2 = await newInvoice(dossier2);
  const p2 = await newProvision(dossier2, 1180, bank);
  const imp2 = await impute(p2, fac2, 1180);
  await withdraw(p2, imp2.id, u.comptable);
  const kept = await prisma.fraisOuvertureDossier.findUniqueOrThrow({ where: { id: independent.id } });
  assert.deepEqual([kept.statut, kept.factureId, kept.datePaiement?.toISOString()], ['PAYE', null, '2026-11-01T00:00:00.000Z']);

  // Fee marked PAYE without proof (own movement AND integrated in the invoice) → FRAIS_OUVERTURE_AMBIGUS.
  const dossier3 = await newDossier();
  const fee3 = await prisma.fraisOuvertureDossier.create({ data: { dossierId: dossier3, montant: '100.00', statut: 'A_PAYER' } });
  const fac3 = await newInvoice(dossier3);
  const p3 = await newProvision(dossier3, 1280, bank);
  const imp3 = await impute(p3, fac3, 1280);
  const cash3 = await prisma.mouvementFinance.create({ data: { type: 'ENTREE', montant: '100.00', categorie: 'FRAIS_OUVERTURE_DOSSIER', source: 'FRAIS_OUVERTURE_DOSSIER', caisseId: bank, userId: u.comptable, dossierId: dossier3 } });
  await prisma.fraisOuvertureDossier.update({ where: { id: fee3.id }, data: { mouvementFinanceId: cash3.id } });
  await assert.rejects(withdraw(p3, imp3.id, u.comptable), (e: any) => e.getStatus() === 422 && e.getResponse().code === 'FRAIS_OUVERTURE_AMBIGUS');
  assert.equal(await prisma.imputationProvision.count({ where: { id: imp3.id } }), 1, 'nothing changed');

  // Ambiguous invoice (legacy payment without cash) → FACTURE_AMBIGUE before any change.
  const dossier4 = await newDossier(), fac4 = await newInvoice(dossier4);
  const p4 = await newProvision(dossier4, 500, bank);
  const imp4 = await impute(p4, fac4, 500);
  await prisma.paiement.create({ data: { factureId: fac4, montant: '10.00' } });
  await assert.rejects(withdraw(p4, imp4.id, u.comptable), (e: any) => e.getResponse().code === 'FACTURE_AMBIGUE');
  assert.equal(await prisma.imputationProvision.count({ where: { id: imp4.id } }), 1);
});

test('PG — lectures : dossier, client, liste des paiements, reçus (API, PDF, impression), mouvements, comptes, tableaux de bord — sans double comptage', async () => {
  const dossier = await newDossier();
  const day = new Date().toISOString().slice(0, 10);
  const fin0 = await finance.getDashboard('COMPTABLE' as any, await acctId()), gen0: any = await dashboard.getSummary(await acctId(), '2026-01-01', day);
  const kept = await newProvision(dossier, 400, bank);
  const p = await newProvision(dossier, 900, bank);
  const movementId = await movementOf(p);
  await prisma.mouvementFinance.update({ where: { id: movementId }, data: { date: new Date() } }); // inside the dashboard period
  const recu0 = await prisma.recuEncaissement.findUniqueOrThrow({ where: { mouvementFinanceId: movementId } });
  const done = await cancel(p);
  const reversalId = done.contrePassations[0].id;

  const ledger: any = await dossiers.getLivrePaiements(dossier, 'COMPTABLE' as any, await acctId());
  const m = ledger.consolidation.montants;
  assert.deepEqual([m.totalProvisionsEncaissees, m.totalProvisionsDisponibles, m.totalProvisions, m.totalEncaisse], ['400.00', '400.00', '0.00', '400.00'], 'cancelled provision excluded, never "unavailable"');
  const row = ledger.consolidation.provisions.find((r: any) => r.id === p);
  assert.deepEqual([row.annule, row.annulation.motif, row.montantInitial, row.montantDisponible, row.mode, row.encaissementConfirme], [true, MOTIF, '900.00', '0.00', 'ANNULEE', false]);
  assert.equal(ledger.consolidation.provisions.find((r: any) => r.id === kept).annule, false);
  const situation: any = await clients.getLivrePaiements(clientId, { limit: 50 } as any, u.principal);
  assert.ok(situation.historique.operations.some((op: any) => op.id === 'PROVISION:' + p && op.type === 'PROVISION' && op.statut === 'ANNULE'));
  assert.ok(situation.historique.operations.some((op: any) => op.id === 'ANNULATION:PROVISION:' + p && op.motif === MOTIF));
  const list: any[] = await paiementsList.findAll(await acctId());
  assert.deepEqual([list.find(r => r.id === p)?.annule, list.find(r => r.id === kept)?.annule], [true, false]);
  // Receipts: kept, flagged, mention in the API, the PDF and the print HTML.
  const recu: any = await recus.findOne(recu0.id, await acctId());
  assert.deepEqual([recu.numero, recu.montantExact, recu.annule, recu.annulation.contrePassationId, recu.annulation.motif, recu.mouvementFinance.id], [recu0.numero, '900.00', true, reversalId, MOTIF, movementId]);
  assert.match(recu.mentionAnnulation, /^ANNULÉ le \d{2}\/\d{2}\/\d{4} par contre-passation — ne constitue plus un encaissement actif\.$/);
  assert.ok((await recus.generatePrintHtml(recu0.id, await acctId()) as any).includes(recu.mentionAnnulation));
  const pdf: any = await recus.generatePdf(recu0.id, await acctId());
  assert.ok(pdf.buffer.length > 1000);
  const activeRecu: any = await recus.findOne((await prisma.recuEncaissement.findUniqueOrThrow({ where: { mouvementFinanceId: await movementOf(kept) } })).id, await acctId());
  assert.deepEqual([activeRecu.annule, activeRecu.annulation, activeRecu.mentionAnnulation], [false, null, null]);
  // Movement lists: structured provision on the original AND its counter-entry (real relations).
  const mvts: any[] = await finance.findMouvements('COMPTABLE' as any, { caisseId: bank }, await acctId()) as any[];
  const detail: any = await finance.findCaisse(bank, 'COMPTABLE' as any, undefined, undefined, await acctId());
  for (const rows of [mvts, detail.mouvements]) {
    const byId = (id: string) => rows.find((r: any) => r.id === id);
    const expected = { id: p, dossierId: dossier, recu: { id: recu0.id, numero: recu0.numero } };
    assert.deepEqual([byId(movementId).provision, byId(movementId).facture], [expected, null]);
    assert.deepEqual(byId(reversalId).provision, expected);
    assert.ok(rows.every((r: any) => !('recuEncaissement' in r)));
  }
  // Dashboards: raw movements kept, the pair nets to zero; the other provision is counted once.
  const fin1 = await finance.getDashboard('COMPTABLE' as any, await acctId()), gen1: any = await dashboard.getSummary(await acctId(), '2026-01-01', day);
  const xof = (d: any) => d.totauxParDevise.find((t: any) => t.devise === 'XOF');
  assert.equal(xof(fin1).solde, new Prisma.Decimal(xof(fin0).solde).plus(400).toFixed(2));
  assert.equal(gen1.totalEntrees, gen0.totalEntrees, 'cancelled provision: entry and counter-entry net to zero in the period');
});

// ----------------------------------------------------------------------------------- concurrency
test(`PG — concurrence applicative : imputation ∥ annulation (${PARALLEL} tours) — jamais les deux ; invariant tenu`, async () => {
  const dossier = await newDossier();
  for (let round = 0; round < PARALLEL; round++) {
    const fac = await newInvoice(dossier);
    const p = await newProvision(dossier, 300, bank);
    const results = await Promise.allSettled(round % 2 ? [cancel(p), impute(p, fac, 100)] : [impute(p, fac, 100), cancel(p)]);
    const ok = results.filter(r => r.status === 'fulfilled').length;
    assert.equal(ok, 1, `round ${round}: ${results.map(r => `${statusOf(r)}/${codeOf(r) ?? ''}`).join(', ')}`);
    for (const r of results) if (r.status === 'rejected') assert.ok(['IMPUTATIONS_ACTIVES', 'PROVISION_ANNULEE'].includes(codeOf(r)), String(r.reason));
  }
  assert.equal(await brokenInvariant(), 0n);
});

test('PG — concurrence applicative : retrait d’imputation ∥ annulation — jamais d’annulation avec imputation ; retrait toujours appliqué', async () => {
  const dossier = await newDossier();
  for (let round = 0; round < 4; round++) {
    const fac = await newInvoice(dossier);
    const p = await newProvision(dossier, 300, bank);
    const imp = await impute(p, fac, 100);
    const [removed, cancelled] = await Promise.allSettled([withdraw(p, imp.id, u.comptable), cancel(p)]);
    assert.equal(removed.status, 'fulfilled', String((removed as any).reason));
    if (cancelled.status === 'rejected') assert.equal(codeOf(cancelled), 'IMPUTATIONS_ACTIVES');
  }
  assert.equal(await brokenInvariant(), 0n);
});

test(`PG — ${PARALLEL} annulations concurrentes (clés différentes → 1 + 409 ; même clé → même réponse) : une seule contre-passation`, async () => {
  const dossier = await newDossier();
  const p1 = await newProvision(dossier, 200, bank);
  const r1 = await Promise.allSettled(Array.from({ length: PARALLEL }, () => cancel(p1)));
  assert.deepEqual([r1.filter(r => statusOf(r) === 200).length, r1.filter(r => statusOf(r) === 409).length], [1, PARALLEL - 1]);
  const p2 = await newProvision(dossier, 200, bank), key = randomUUID();
  const r2 = await Promise.allSettled(Array.from({ length: PARALLEL }, () => cancel(p2, u.comptable, key)));
  assert.ok(r2.every(r => r.status === 'fulfilled'), r2.map(r => statusOf(r)).join(','));
  assert.equal(new Set(r2.map(r => (r as any).value.id)).size, 1);
  for (const p of [p1, p2]) assert.equal(await prisma.mouvementFinance.count({ where: { contrePasseMouvementId: await movementOf(p) } }), 1);
});

/**
 * Controlled interleaving straight on the triggers (no application code): T1 writes first and waits,
 * T2 already holds its snapshot, then writes. With only SELECT ... FOR UPDATE, a REPEATABLE READ T2
 * would continue on its stale snapshot; the no-op UPDATE of the provision row makes it fail (40001),
 * and a READ COMMITTED T2 re-reads and is refused by the check.
 */
async function interleave(firstWrite: (tx: Prisma.TransactionClient) => Promise<unknown>, secondWrite: (tx: Prisma.TransactionClient) => Promise<unknown>, secondIsolation: Prisma.TransactionIsolationLevel) {
  let firstWritten!: () => void, secondReady!: () => void;
  const written = new Promise<void>(resolve => { firstWritten = resolve; });
  const ready = new Promise<void>(resolve => { secondReady = resolve; });
  const t1 = prisma.$transaction(async tx => {
    await ready; // T2 holds its snapshot before T1 writes
    await firstWrite(tx);
    firstWritten();
    await new Promise(resolve => setTimeout(resolve, 400)); // T2 now blocks on the provision row
  }, { isolationLevel: 'RepeatableRead', timeout: 15_000 });
  const t2 = prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1`; // snapshot taken (REPEATABLE READ) before T1's write
    secondReady();
    await written;
    await secondWrite(tx);
  }, { isolationLevel: secondIsolation, timeout: 15_000 });
  return Promise.allSettled([t1, t2]);
}
const rawImputation = (provisionId: string, factureId: string) => (tx: Prisma.TransactionClient) =>
  tx.$executeRaw`INSERT INTO "ImputationProvision" ("id", "provisionId", "factureId", "montant", "createdById") VALUES (${randomUUID()}, ${provisionId}, ${factureId}, 10.00, ${u.comptable})`;
const rawCancellation = (provisionId: string, movementId: string) => (tx: Prisma.TransactionClient) =>
  tx.$executeRaw`INSERT INTO "AnnulationFinanciere" ("id", "cible", "cibleId", "motif", "auteurId", "dateEffet", "mouvementOrigineId")
                 VALUES (${'cancellation-' + randomUUID()}, 'PROVISION'::"CibleAnnulation", ${provisionId}, ${MOTIF}, ${u.comptable}, now(), ${movementId})`;
const sqlState = (r: PromiseSettledResult<unknown>) => r.status === 'rejected' ? String((r.reason as any)?.meta?.driverAdapterError?.cause?.originalCode ?? (r.reason as any)?.meta?.code ?? (r.reason as any)?.message) : 'OK';

test('PG — déclencheurs sous entrelacement contrôlé (sans code applicatif) : imputation puis annulation, et l’inverse, en REPEATABLE READ et READ COMMITTED', async () => {
  for (const isolation of ['RepeatableRead', 'ReadCommitted'] as const) {
    // Imputation committed first → the concurrent cancellation must fail.
    const dossier = await newDossier(), fac = await newInvoice(dossier);
    const p = await newProvision(dossier, 300, bank);
    const [t1, t2] = await interleave(rawImputation(p, fac), rawCancellation(p, await movementOf(p)), isolation);
    assert.equal(t1.status, 'fulfilled', String((t1 as any).reason));
    assert.equal(t2.status, 'rejected', `${isolation}: cancellation must fail`);
    assert.equal(sqlState(t2), isolation === 'RepeatableRead' ? '40001' : '23514', `${isolation}: ${sqlState(t2)}`);
    // Cancellation committed first → the concurrent imputation must fail.
    const q = await newProvision(dossier, 300, bank);
    const [c1, c2] = await interleave(rawCancellation(q, await movementOf(q)), rawImputation(q, fac), isolation);
    assert.equal(c1.status, 'fulfilled', String((c1 as any).reason));
    assert.equal(c2.status, 'rejected', `${isolation}: imputation must fail`);
    assert.equal(sqlState(c2), isolation === 'RepeatableRead' ? '40001' : '23514', `${isolation}: ${sqlState(c2)}`);
  }
  assert.equal(await brokenInvariant(), 0n);
});

test('PG — contraintes et déclencheurs : mouvement obligatoire et exact, imputations, relations gelées d’une provision annulée ; F04.2/F04.4 intacts', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier);
  const p = await newProvision(dossier, 300, bank);
  const other = await newProvision(dossier, 300, bank);
  const insert = (data: Record<string, unknown>) => prisma.annulationFinanciere.create({ data: { id: `cancellation-${randomUUID()}`, cible: 'PROVISION', cibleId: p, motif: MOTIF, auteurId: u.comptable, dateEffet: new Date(), ...data } as any });
  // The BEFORE trigger fires before the CHECK: either refuses a cancellation without movement.
  await assert.rejects(insert({}), /AnnulationFinanciere_provision_mouvement_check|is not the cash movement of provision/);
  await assert.rejects(insert({ mouvementOrigineId: await movementOf(other) }), /is not the cash movement of provision/);
  const imp = await impute(p, fac, 50);
  await assert.rejects(insert({ mouvementOrigineId: await movementOf(p) }), /still has imputations/);
  await withdraw(p, imp.id, u.comptable);
  await cancel(p);
  // Frozen links of a cancelled provision; imputation moved onto it refused.
  await assert.rejects(prisma.provision.update({ where: { id: p }, data: { factureId: fac } }), /links of cancelled provision/);
  await assert.rejects(prisma.provision.update({ where: { id: p }, data: { mouvementFinanceId: null } }), /links of cancelled provision/);
  const imp2 = await impute(other, fac, 20);
  await assert.rejects(prisma.imputationProvision.update({ where: { id: imp2.id }, data: { provisionId: p } }), /is cancelled and cannot be imputed/);
  // Earlier constraints still in force.
  const names = (await prisma.$queryRaw<{ conname: string }[]>`SELECT conname FROM pg_constraint WHERE conrelid = '"AnnulationFinanciere"'::regclass`).map(r => r.conname);
  for (const name of ['AnnulationFinanciere_motif_check', 'AnnulationFinanciere_mouvement_target_check', 'AnnulationFinanciere_paiement_mouvement_check', 'AnnulationFinanciere_provision_mouvement_check'])
    assert.ok(names.includes(name), name);
  const triggers = (await prisma.$queryRaw<{ tgname: string }[]>`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal`).map(r => r.tgname);
  for (const name of ['AnnulationFinanciere_paiement_check', 'AnnulationFinanciere_provision_check', 'ImputationProvision_provision_annulee_check', 'ImputationProvision_retrait_immuable', 'ImputationProvision_suppression_interdite', 'Provision_annulee_relations_check'])
    assert.ok(triggers.includes(name), name);
});

test('PG — cohérence finale : invariant tenu, soldes = recalcul SQL, aucun solde négatif, une contre-passation par provision annulée', async () => {
  assert.equal(await brokenInvariant(), 0n);
  const doubles = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM (SELECT "contrePasseMouvementId" FROM "MouvementFinance" WHERE "contrePasseMouvementId" IS NOT NULL GROUP BY 1 HAVING count(*) > 1) d`;
  assert.equal(doubles[0].n, 0n);
  for (const acc of await finance.findCaisses('COMPTABLE' as any, await acctId()) as any[]) {
    const [sql] = await prisma.$queryRaw<{ solde: string }[]>`
      SELECT (c."soldeInitial"
        + COALESCE((SELECT sum(m."montant") FROM "MouvementFinance" m WHERE m."caisseId" = c."id" AND m."type" = 'ENTREE'), 0)
        - COALESCE((SELECT sum(m."montant") FROM "MouvementFinance" m WHERE m."caisseId" = c."id" AND m."type" IN ('SORTIE', 'TRANSFERT')), 0)
        + COALESCE((SELECT sum(m."montant") FROM "MouvementFinance" m WHERE m."caisseDestinationId" = c."id" AND m."type" = 'TRANSFERT'), 0))::text AS solde
      FROM "Caisse" c WHERE c."id" = ${acc.id}`;
    assert.equal(acc.soldeExact, new Prisma.Decimal(sql.solde).toFixed(2), acc.nom);
    assert.ok(!new Prisma.Decimal(acc.soldeExact).isNegative(), acc.nom);
  }
});
