// FINANCE F04.5d.2 — secured withdrawal API + idempotent creation of imputations on a REAL PostgreSQL
// (disposable local cluster). NEVER Neon. Every scenario checks the final database state.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-5d-2-integration.pg.ts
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
import { BILLING_INVOICE_INCLUDE, BILLING_PROVISION_INCLUDE, readInvoiceBalance, resolveInvoiceStatus } from '../src/common/finance/billing';
import { readProvisionBalance } from '../src/common/finance/financial-read';
import { readImputationContext } from '../src/common/finance/imputation-context';
import { FINANCE_TRANSACTION_TIMEOUT_CODE, treasuryTransaction } from '../src/common/finance/treasury';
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

const u = { comptable: '', principal: '', avocat: '', juriste: '', delegue: '', inactif: '' };
let clientId = '';
let bank = '';
const MOTIF = 'Imputation saisie sur la mauvaise facture';
const MOTIF_ANNULATION = 'Provision encaissée sur le mauvais dossier';

const user = (role: string, name: string, active = true) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@f045d2.test`, passwordHash: 'x', role: role as any, active } });
const newDossier = async (client = clientId) => (await prisma.dossier.create({ data: { reference: `F045D2-${randomUUID().slice(0, 8)}`, clientId: client, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
/** Invoice of `ht` HT + 18 % TVA (1 000 → 1 180 TTC). */
const newInvoice = async (dossierId: string, ht = 1000, due = '2999-12-31') =>
  (await factures.create({ dossierId, dateEcheance: due, lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: ht }] } as any, u.comptable, randomUUID()) as any).id as string;
const newProvision = async (dossierId: string, montant: number) =>
  (await provisions.create({ dossierId, montant, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-17' } as any, u.comptable, randomUUID()) as any).id as string;
const impute = (provisionId: string, factureId: string, montant: number, actor = u.comptable, key = randomUUID()) =>
  provisions.createImputation(provisionId, { factureId, montant } as any, actor, key) as Promise<any>;
const preview = (provisionId: string, imputationId: string, actor = u.comptable) =>
  provisions.previewImputationWithdrawal(provisionId, imputationId, actor) as Promise<any>;
const withdraw = (provisionId: string, imputationId: string, actor = u.comptable, key = randomUUID(), motif: unknown = MOTIF) =>
  provisions.withdrawImputation(provisionId, imputationId, actor, { motif }, key) as Promise<any>;
const cancel = (provisionId: string, actor = u.comptable) =>
  cancellations.cancel({ cible: 'PROVISION', cibleId: provisionId, motif: MOTIF_ANNULATION } as any, actor, randomUUID()) as Promise<any>;
const pay = (factureId: string, montant: number) =>
  factures.addPaiement(factureId, { montant, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-21' } as any, u.comptable, randomUUID()) as Promise<any>;
const balance = async (id: string) => (await finance.findCaisse(id, 'COMPTABLE' as any, undefined, undefined, await acctId())).soldeExact;
const status = (e: any) => e?.getStatus?.();
const code = (e: any) => e?.getResponse?.()?.code;
const json = (value: unknown) => JSON.parse(JSON.stringify(value));
const historical = (result: any) => { const { rejeu, etatActuel, ...rest } = json(result); return rest; };
const withdrawalLogs = (imputationId: string) => prisma.activityLog.count({ where: { action: 'IMPUTATION_PROVISION_RETIREE', entityId: imputationId } });
const activeSum = async (provisionId: string) => (await prisma.$queryRaw<{ s: string }[]>`
  SELECT COALESCE(sum("montant"), 0)::numeric(14, 2)::text AS s FROM "ImputationProvision" WHERE "provisionId" = ${provisionId} AND "active" IS TRUE`)[0].s;

/** Everything a withdrawal must NOT touch, plus what it may: compared before/after. */
async function snapshot(dossierId: string) {
  return json({
    imputations: await prisma.imputationProvision.findMany({ where: { provision: { dossierId } }, orderBy: { id: 'asc' } }),
    factures: await prisma.facture.findMany({ where: { dossierId }, orderBy: { id: 'asc' }, select: { id: true, statut: true, updatedAt: true } }),
    frais: await prisma.fraisOuvertureDossier.findMany({ where: { dossierId } }),
    provisions: await prisma.provision.findMany({ where: { dossierId }, orderBy: { id: 'asc' } }),
    recus: await prisma.recuEncaissement.findMany({ where: { dossierId }, orderBy: { numero: 'asc' } }),
    mouvements: await prisma.mouvementFinance.count(), annulations: await prisma.annulationFinanciere.count(),
    journaux: await prisma.activityLog.count(), solde: await balance(bank),
  });
}
/** Stored invoice status = the financial reading (no stale status after any concurrent mix). */
async function assertInvoiceCoherent(factureId: string) {
  const invoice: any = await factures.findOne(factureId, await acctId());
  if (invoice.montants.statutCalcule !== null) assert.equal(invoice.statut, invoice.montants.statutCalcule, `${invoice.numero}: stored status`);
  return invoice;
}
/** Provisions put on purpose in the historical AMBIGUE state (cancelled + still imputed, triggers bypassed for the fixture). */
const forcedAmbiguous: string[] = [];
const brokenInvariants = async () => (await prisma.$queryRaw<{ n: bigint }[]>`
  SELECT count(*) AS n FROM "Provision" p
   WHERE NOT (p."id" = ANY(${forcedAmbiguous}::text[])) AND (
         (SELECT COALESCE(sum(i."montant"), 0) FROM "ImputationProvision" i WHERE i."provisionId" = p."id" AND i."active" IS TRUE) > p."montant"
      OR (EXISTS (SELECT 1 FROM "ImputationProvision" i WHERE i."provisionId" = p."id" AND i."active" IS TRUE)
          AND EXISTS (SELECT 1 FROM "MouvementFinance" r WHERE r."contrePasseMouvementId" = p."mouvementFinanceId")))`)[0].n;

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal, avocat, juriste, delegue, inactif] = await Promise.all([user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal'),
    user('AVOCAT', 'avocat'), user('JURISTE', 'juriste'), user('AVOCAT', 'delegue'), user('COMPTABLE', 'inactif', false)]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id, avocat: avocat.id, juriste: juriste.id, delegue: delegue.id, inactif: inactif.id });
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: principal.id, version: 1, designationReference: 'F04-5D2-TEST' } });
  await prisma.invitationDelegation.create({ data: { delegateUserId: delegue.id, grantedById: principal.id, authorityVersion: 1, assignableRoles: ['JURISTE'] } });
  clientId = (await prisma.client.create({ data: { nom: 'Client F04.5d.2' } })).id;
  bank = (await prisma.caisse.create({ data: { nom: 'Banque F04.5d.2', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '100000.00', moyensOperation: ['VIREMENT', 'CHEQUE'] } })).id;
});
after(async () => { await prisma.$disconnect(); });

test('PG — lecture SQL unique ≡ lectures Prisma existantes (readInvoiceBalance, readProvisionBalance) sur des situations variées', async () => {
  const dossier = await newDossier();
  const fee = await prisma.fraisOuvertureDossier.create({ data: { dossierId: dossier, montant: '100.00', statut: 'A_PAYER' } });
  const [f1, f2] = [await newInvoice(dossier), await newInvoice(dossier)];
  const [p1, p2, p3] = [await newProvision(dossier, 900), await newProvision(dossier, 500), await newProvision(dossier, 300)];
  await pay(f1, 100);
  const cancelledPayment = await pay(f1, 50);
  await cancellations.cancel({ cible: 'PAIEMENT', cibleId: cancelledPayment.paiements.at(-1).id, motif: 'Règlement saisi deux fois par erreur' } as any, u.comptable, randomUUID());
  await impute(p1, f1, 300);
  const i2 = await impute(p2, f1, 200);
  await impute(p1, f2, 400);
  await withdraw(p2, i2.id);
  await impute(p3, f2, 300);
  // Legacy allocation on another invoice (ambiguous reading, must be equal too).
  const f3 = await newInvoice(dossier);
  const legacy = await newProvision(dossier, 100);
  await prisma.provision.update({ where: { id: legacy }, data: { factureId: f3 } });
  void fee;
  for (const [provisionId, factureId] of [[p1, f1], [p1, f2], [p2, f1], [p3, f2], [legacy, f3]]) {
    const ctx = await readImputationContext(prisma, { provisionId, factureId, imputationId: null, actorId: u.comptable });
    const invoice = await prisma.facture.findUniqueOrThrow({ where: { id: factureId }, include: BILLING_INVOICE_INCLUDE });
    const provision = await prisma.provision.findUniqueOrThrow({ where: { id: provisionId }, include: BILLING_PROVISION_INCLUDE });
    assert.deepEqual(json(readInvoiceBalance(ctx.invoice!)), json(readInvoiceBalance(invoice)), `invoice ${factureId}`);
    assert.deepEqual(json(readProvisionBalance(ctx.provision!)), json(readProvisionBalance(provision)), `provision ${provisionId}`);
    assert.deepEqual([ctx.invoice!.statut, ctx.invoice!.numero, ctx.provision!.dossierReference], [invoice.statut, invoice.numero, (provision as any).dossier.reference]);
    assert.equal(ctx.invoice!.fraisOuvertureDossier?.id ?? null, invoice.fraisOuvertureDossier?.id ?? null);
  }
});

test('PG — cas de référence 2026-026 : aperçu sans écriture, retrait, rejeu identique, synthèses, trésorerie et reçus inchangés, historique', async () => {
  const ownClient = (await prisma.client.create({ data: { nom: 'Client 2026-026' } })).id;
  const dossier = await newDossier(ownClient);
  // Independent opening fee: 100 000 XOF encashed with its own cash movement.
  const feeCash = await prisma.mouvementFinance.create({ data: { type: 'ENTREE', montant: '100000.00', categorie: 'FRAIS_OUVERTURE_DOSSIER', source: 'FRAIS_OUVERTURE_DOSSIER', caisseId: bank, userId: u.comptable, dossierId: dossier } });
  await prisma.fraisOuvertureDossier.create({ data: { dossierId: dossier, montant: '100000.00', statut: 'PAYE', datePaiement: new Date('2026-11-10'), mouvementFinanceId: feeCash.id } });
  // PERM-03.4 — deterministic clock: the due date is always in the future relative to the run (the case is about amounts and statuses, not about a calendar date).
  const due = new Date(Date.now() + 45 * 86_400_000).toISOString().slice(0, 10);
  const fac = await newInvoice(dossier, 2250000, due); // 2 250 000 HT + 18 % = 2 655 000 TTC
  const p = await newProvision(dossier, 300000);
  const imp = await impute(p, fac, 250000);
  const recu = (await prisma.recuEncaissement.findFirstOrThrow({ where: { mouvementFinance: { provision: { id: p } } } })).numero;
  const ledger0: any = await dossiers.getLivrePaiements(dossier, 'COMPTABLE' as any, await acctId());
  const client0: any = await clients.getLivrePaiements(ownClient, {}, u.principal);
  const dash0: any = await dashboard.getSummary(await acctId(), '2026-01-01', new Date().toISOString().slice(0, 10));
  const s0 = await snapshot(dossier);

  const ap = await preview(p, imp.id);
  assert.deepEqual(await snapshot(dossier), s0, 'the preview writes nothing');
  const expectedStatus = resolveInvoiceStatus('0.00', '2655000.00', new Date(due));
  assert.deepEqual(json(ap), json({
    imputation: { id: imp.id, montantExact: '250000.00', dateImputation: imp.dateImputation, auteurInitial: { id: u.comptable, name: 'comptable' }, etat: 'ACTIVE', retrait: null },
    provision: { id: p, dossierId: dossier, dossierReference: ap.provision.dossierReference, recuNumero: recu, montantInitialExact: '300000.00',
      montantImputeAvantExact: '250000.00', montantImputeApresExact: '0.00', disponibleAvantExact: '50000.00', disponibleApresExact: '300000.00', devise: 'XOF' },
    facture: { id: fac, numero: ap.facture.numero, montantTTCExact: '2655000.00', totalRegleAvantExact: '250000.00', totalRegleApresExact: '0.00',
      resteAPayerAvantExact: '2405000.00', resteAPayerApresExact: '2655000.00', statutAvant: 'PARTIELLEMENT_PAYEE', statutApres: expectedStatus },
    fraisOuverture: null, consequences: ap.consequences, peutRetirer: true, blocages: [], avertissements: ap.avertissements,
  }));
  assert.equal(ap.consequences.length, 5);
  assert.ok(ap.consequences.some((c: string) => c.includes('Aucun mouvement de trésorerie')) && ap.consequences.some((c: string) => c.includes('reçu original')));

  const key = randomUUID();
  const done = await withdraw(p, imp.id, u.comptable, key);
  assert.equal(done.rejeu, false);
  assert.deepEqual(json(done.provision), json(ap.provision));
  assert.deepEqual(json(done.facture), json(ap.facture));
  assert.deepEqual([done.imputation.etat, done.imputation.retrait.motif, done.imputation.retrait.auteur.id], ['RETIREE', MOTIF, u.comptable]);
  const s1 = await snapshot(dossier);
  // Only the imputation (withdrawn), the invoice status and one journal entry changed.
  assert.deepEqual([s1.mouvements, s1.annulations, s1.solde, s1.recus, s1.frais, s1.provisions], [s0.mouvements, s0.annulations, s0.solde, s0.recus, s0.frais, s0.provisions]);
  assert.equal(s1.journaux, s0.journaux + 1);
  const row = await prisma.imputationProvision.findUniqueOrThrow({ where: { id: imp.id } });
  assert.deepEqual([row.active, row.retraitParId, row.motifRetrait, row.retraitId, row.montant.toFixed(2), row.createdById], [null, u.comptable, MOTIF, `imputation-withdrawal-${key}`, '250000.00', u.comptable]);
  assert.equal((await prisma.facture.findUniqueOrThrow({ where: { id: fac } })).statut, expectedStatus);
  // Replay: same historical result, no write.
  const replay = await withdraw(p, imp.id, u.comptable, key);
  assert.deepEqual(historical(replay), historical(done));
  assert.deepEqual([replay.rejeu, replay.etatActuel.imputation.etat, replay.etatActuel.provision.disponibleExact], [true, 'RETIREE', '300000.00']);
  assert.deepEqual(await snapshot(dossier), s1, 'a replay writes nothing');
  // Ledgers: provision 300 000 available, invoice 0 paid / 2 655 000 due, real cash 400 000 unchanged.
  const ledger1: any = await dossiers.getLivrePaiements(dossier, 'COMPTABLE' as any, await acctId());
  const m0 = ledger0.consolidation.montants, m1 = ledger1.consolidation.montants;
  assert.deepEqual([m1.totalProvisionsImputees, m1.totalProvisionsDisponibles, m1.resteAPayer, m1.totalEncaisseGlobal, m0.totalEncaisseGlobal],
    ['0.00', '300000.00', '2655000.00', '400000.00', '400000.00']);
  const invoiceRead = ledger1.consolidation.factures.find((row: any) => row.id === fac);
  assert.deepEqual([invoiceRead.montantRegle, invoiceRead.resteAPayer, invoiceRead.statut], ['0.00', '2655000.00', expectedStatus]);
  assert.deepEqual(ledger1.imputationsRetirees.map((row: any) => [row.id, row.montantExact, row.retrait.motif]), [[imp.id, '250000.00', MOTIF]]);
  const client1: any = await clients.getLivrePaiements(ownClient, {}, u.principal);
  assert.equal(new Prisma.Decimal(client1.solde).minus(client0.solde).toFixed(2), '250000.00');
  assert.equal(client1.totalEncaisse, client0.totalEncaisse);
  const dash1: any = await dashboard.getSummary(await acctId(), '2026-01-01', new Date().toISOString().slice(0, 10));
  if (dash0.impayes !== null && dash1.impayes !== null) assert.equal(new Prisma.Decimal(dash1.impayes).minus(dash0.impayes).toFixed(2), '250000.00');
  const history: any = await factures.findOne(fac, await acctId());
  assert.equal(history.imputationsProvisionRetirees[0].id, imp.id);
  assert.equal(await prisma.annulationFinanciere.count({ where: { cibleId: { in: [imp.id, p] } } }), 0, 'no AnnulationFinanciere');
});

test('PG — fonctionnel : retrait partiel, facture entièrement couverte, autres imputations conservées, nouvelle imputation, annulation après retrait de toutes les imputations', async () => {
  const dossier = await newDossier();
  const [fA, fB] = [await newInvoice(dossier), await newInvoice(dossier)];
  const p = await newProvision(dossier, 2000);
  const iA = await impute(p, fA, 1180); // covers invoice A entirely
  const iB = await impute(p, fB, 300);
  assert.equal((await prisma.facture.findUniqueOrThrow({ where: { id: fA } })).statut, 'PAYEE');
  const out = await withdraw(p, iA.id);
  assert.deepEqual([out.facture.statutAvant, out.facture.statutApres, out.provision.montantImputeApresExact, out.provision.disponibleApresExact], ['PAYEE', 'ENVOYEE', '300.00', '1700.00']);
  assert.equal((await prisma.imputationProvision.findUniqueOrThrow({ where: { id: iB.id } })).active, true, 'the other imputation is kept');
  assert.equal((await assertInvoiceCoherent(fB)).montants.totalRegle, '300.00');
  const again = await impute(p, fA, 500); // new row on the same invoice
  assert.notEqual(again.id, iA.id);
  assert.equal((await assertInvoiceCoherent(fA)).statut, 'PARTIELLEMENT_PAYEE');
  await withdraw(p, again.id);
  await withdraw(p, iB.id);
  assert.equal(await activeSum(p), '0.00');
  const ap: any = await cancellations.preview('PROVISION', p, u.comptable);
  assert.equal(ap.peutAnnuler, true);
  await cancel(p);
  assert.equal(await prisma.imputationProvision.count({ where: { provisionId: p } }), 3, 'history kept');
  await assert.rejects(impute(p, fA, 10), (e: any) => code(e) === 'PROVISION_ANNULEE');
});

test('PG — frais d’ouverture : retour à FACTURE démontré (aperçu puis confirmation, journal) ; ambigus → 422 sans écriture', async () => {
  const dossier = await newDossier();
  const fee = await prisma.fraisOuvertureDossier.create({ data: { dossierId: dossier, montant: '100.00', statut: 'A_PAYER' } });
  const fac = await newInvoice(dossier); // 1 180 + integrated fee 100 = 1 280
  const p = await newProvision(dossier, 1280);
  const imp = await impute(p, fac, 1280);
  assert.equal((await prisma.fraisOuvertureDossier.findUniqueOrThrow({ where: { id: fee.id } })).statut, 'PAYE');
  const ap = await preview(p, imp.id);
  assert.deepEqual(json(ap.fraisOuverture), { id: fee.id, statutAvant: 'PAYE', statutApres: 'FACTURE', impact: 'RETOUR_A_FACTURE' });
  const out = await withdraw(p, imp.id);
  assert.equal(out.fraisOuverture.impact, 'RETOUR_A_FACTURE');
  const after = await prisma.fraisOuvertureDossier.findUniqueOrThrow({ where: { id: fee.id } });
  assert.deepEqual([after.statut, after.datePaiement], ['FACTURE', null]);
  assert.equal(await prisma.activityLog.count({ where: { action: 'FRAIS_OUVERTURE_REGULARISES', entityId: fee.id } }), 1);
  const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'IMPUTATION_PROVISION_RETIREE', entityId: imp.id } });
  assert.equal((log.metadata as any).fraisOuverture.impact, 'RETOUR_A_FACTURE');

  // Ambiguous: fee marked PAYE with its own movement while integrated in the invoice.
  const d2 = await newDossier();
  const fee2 = await prisma.fraisOuvertureDossier.create({ data: { dossierId: d2, montant: '100.00', statut: 'A_PAYER' } });
  const fac2 = await newInvoice(d2);
  const p2 = await newProvision(d2, 1280);
  const imp2 = await impute(p2, fac2, 1280);
  const cash = await prisma.mouvementFinance.create({ data: { type: 'ENTREE', montant: '100.00', categorie: 'FRAIS_OUVERTURE_DOSSIER', source: 'FRAIS_OUVERTURE_DOSSIER', caisseId: bank, userId: u.comptable, dossierId: d2 } });
  await prisma.fraisOuvertureDossier.update({ where: { id: fee2.id }, data: { mouvementFinanceId: cash.id } });
  const ap2 = await preview(p2, imp2.id);
  assert.deepEqual([ap2.peutRetirer, ap2.blocages.map((b: any) => b.code)], [false, ['FRAIS_OUVERTURE_AMBIGUS']]);
  const s0 = await snapshot(d2);
  await assert.rejects(withdraw(p2, imp2.id), (e: any) => status(e) === 422 && code(e) === 'FRAIS_OUVERTURE_AMBIGUS');
  assert.deepEqual(await snapshot(d2), s0, 'nothing written');
});

test('PG — sécurité : permissions d’aperçu, de confirmation, de création et de rejeu ; identifiants incompatibles ; motif ; provision annulée ; facture ambiguë ; aucune donnée exposée', async () => {
  const dossier = await newDossier(), [f1, f2] = [await newInvoice(dossier), await newInvoice(dossier)];
  const p = await newProvision(dossier, 1000), other = await newProvision(dossier, 1000);
  const imp = await impute(p, f1, 100);
  // Preview: comptable and AUTH-02 principal allowed; ordinary AVOCAT and AUTH-02 delegate see a PERMISSION block.
  assert.equal((await preview(p, imp.id, u.comptable)).peutRetirer, true);
  assert.equal((await preview(p, imp.id, u.principal)).peutRetirer, true);
  // PERM-03.3: no informational preview any more — ordinary AVOCAT and delegate get 403.
  for (const actor of [u.avocat, u.delegue]) await assert.rejects(preview(p, imp.id, actor), (e: any) => status(e) === 403);
  // Inactive user or no Finance access: 403, no data at all.
  for (const actor of [u.inactif, u.juriste]) await assert.rejects(preview(p, imp.id, actor), (e: any) => status(e) === 403);
  // Confirmation: 403 for the same profiles, nothing written.
  for (const actor of [u.avocat, u.delegue, u.inactif, u.juriste]) await assert.rejects(withdraw(p, imp.id, actor), (e: any) => status(e) === 403);
  assert.equal((await prisma.imputationProvision.findUniqueOrThrow({ where: { id: imp.id } })).active, true);
  // Creation: canCreateMouvement (JURISTE and inactive refused).
  for (const actor of [u.juriste, u.inactif]) await assert.rejects(impute(other, f2, 10, actor), (e: any) => status(e) === 403);
  // Imputation of another provision: 404 without data, preview and confirmation.
  await assert.rejects(preview(other, imp.id), (e: any) => status(e) === 404 && !JSON.stringify(e.getResponse()).includes('100.00'));
  await assert.rejects(withdraw(other, imp.id), (e: any) => status(e) === 404);
  await assert.rejects(preview(p, 'imputation-inconnue'), (e: any) => status(e) === 404);
  // Reason and key.
  await assert.rejects(withdraw(p, imp.id, u.comptable, randomUUID(), 'court'), (e: any) => status(e) === 400 && /motif du retrait/.test(e.message));
  await assert.rejects(withdraw(p, imp.id, u.comptable, randomUUID(), 'x'.repeat(501)), (e: any) => status(e) === 400);
  await assert.rejects(withdraw(p, imp.id, u.comptable, 'pas-une-cle' as any), (e: any) => status(e) === 400);
  await assert.rejects(provisions.withdrawImputation(p, imp.id, u.comptable, { motif: MOTIF }, undefined), (e: any) => status(e) === 400);
  await assert.rejects(provisions.createImputation(other, { factureId: f2, montant: 10 } as any, u.comptable, undefined), (e: any) => status(e) === 400);
  // Replay after the loss of the right: 403, the historical result is not disclosed.
  const key = randomUUID();
  await withdraw(p, imp.id, u.comptable, key);
  await prisma.user.update({ where: { id: u.comptable }, data: { active: false } });
  try {
    await assert.rejects(withdraw(p, imp.id, u.comptable, key), (e: any) => status(e) === 403 && !('provision' in (e.getResponse() as object)));
  } finally { await prisma.user.update({ where: { id: u.comptable }, data: { active: true } }); }
  // Another authorised user reusing the key: 409, no disclosure.
  await assert.rejects(withdraw(p, imp.id, u.principal, key), (e: any) => status(e) === 409 && code(e) === 'CLE_IDEMPOTENCE_REUTILISEE');
  // Ambiguous invoice (legacy payment without cash) → FACTURE_AMBIGUE, nothing written.
  const f3 = await newInvoice(dossier);
  const imp3 = await impute(other, f3, 100);
  await prisma.paiement.create({ data: { factureId: f3, montant: '10.00' } });
  assert.ok((await preview(other, imp3.id)).blocages.some((b: any) => b.code === 'FACTURE_AMBIGUE'));
  await assert.rejects(withdraw(other, imp3.id), (e: any) => status(e) === 422 && code(e) === 'FACTURE_AMBIGUE');
  assert.equal((await prisma.imputationProvision.findUniqueOrThrow({ where: { id: imp3.id } })).active, true);
  // Cancelled provision still allocated (legacy state forced locally, triggers bypassed only for the fixture) → PROVISION_ANNULEE.
  const d4 = await newDossier(), f4 = await newInvoice(d4), p4 = await newProvision(d4, 500);
  const imp4 = await impute(p4, f4, 100);
  forcedAmbiguous.push(p4);
  await prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
    const m = (await tx.provision.findUniqueOrThrow({ where: { id: p4 } })).mouvementFinanceId!;
    const id = `cancellation-${randomUUID()}`;
    await tx.$executeRaw`INSERT INTO "AnnulationFinanciere" ("id","cible","cibleId","motif","auteurId","dateEffet","mouvementOrigineId") VALUES (${id}, 'PROVISION'::"CibleAnnulation", ${p4}, ${MOTIF_ANNULATION}, ${u.comptable}, now(), ${m})`;
    await tx.$executeRaw`INSERT INTO "MouvementFinance" ("id","type","montant","categorie","source","caisseId","userId","dossierId","contrePasseMouvementId","annulationId","updatedAt")
      VALUES (${'reversal-' + m}, 'SORTIE', 500, 'PROVISION', 'CONTRE_PASSATION', ${bank}, ${u.comptable}, ${d4}, ${m}, ${id}, now())`;
  });
  assert.ok((await preview(p4, imp4.id)).blocages.some((b: any) => b.code === 'PROVISION_ANNULEE'));
  await assert.rejects(withdraw(p4, imp4.id), (e: any) => status(e) === 422 && code(e) === 'PROVISION_ANNULEE');
});

test('PG — idempotence du retrait : même clé, requête différente, clés différentes, erreur réseau, timeout, rejeu après évolution des données', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier), f2 = await newInvoice(dossier);
  const p = await newProvision(dossier, 1000);
  const imp = await impute(p, fac, 400);
  // Timeout (P2028) of a transaction running the real core: 503, nothing written, never retried.
  const timeoutKey = randomUUID();
  let attempts = 0;
  await assert.rejects(treasuryTransaction(prisma, async tx => {
    attempts++;
    const out = await provisions.withdrawImputationInTransaction(tx, { provisionId: p, imputationId: imp.id, actorId: u.comptable, motif: MOTIF, retraitId: `imputation-withdrawal-${timeoutKey}` });
    await new Promise(resolve => setTimeout(resolve, 800));
    return out;
  }, { idempotent: true, timeout: 300 }), (e: any) => status(e) === 503 && code(e) === FINANCE_TRANSACTION_TIMEOUT_CODE);
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(attempts, 1, 'an expired transaction is not retried');
  assert.deepEqual([(await prisma.imputationProvision.findUniqueOrThrow({ where: { id: imp.id } })).active, await withdrawalLogs(imp.id)], [true, 0]);
  // Same key afterwards (the client keeps it): executed once.
  const first = await withdraw(p, imp.id, u.comptable, timeoutKey);
  // "Network error": the answer was lost; the same request returns the same historical result.
  const lost = await withdraw(p, imp.id, u.comptable, timeoutKey);
  assert.deepEqual(historical(lost), historical(first));
  assert.equal(await withdrawalLogs(imp.id), 1, 'one journal entry');
  // Same key, different request → 409; different key → 409 IMPUTATION_RETIREE.
  await assert.rejects(withdraw(p, imp.id, u.comptable, timeoutKey, 'Un autre motif de retrait'), (e: any) => status(e) === 409 && code(e) === 'CLE_IDEMPOTENCE_REUTILISEE');
  await assert.rejects(withdraw(p, imp.id), (e: any) => status(e) === 409 && code(e) === 'IMPUTATION_RETIREE');
  // Replay after later financial changes: the historical result is unchanged, the current state is separate.
  await impute(p, fac, 900);
  await pay(f2, 100);
  const later = await withdraw(p, imp.id, u.comptable, timeoutKey);
  assert.deepEqual(historical(later), historical(first));
  assert.deepEqual([later.provision.disponibleApresExact, later.etatActuel.provision.disponibleExact, later.etatActuel.facture.totalRegleExact], ['1000.00', '100.00', '900.00']);
  assert.equal(await withdrawalLogs(imp.id), 1);
});

test('PG — idempotence de la création : même clé, montant ou facture différents, clés différentes, rejeu après retrait, nouvelle clé après retrait', async () => {
  const dossier = await newDossier(), fac = await newInvoice(dossier), f2 = await newInvoice(dossier);
  const p = await newProvision(dossier, 1000);
  const key = randomUUID();
  const first = await impute(p, fac, 200, u.comptable, key);
  assert.deepEqual([first.id, first.rejeu, first.montantExact, first.provision.montantDisponibleExact, first.facture.statut], [`imputation-creation-${key}`, false, '200.00', '800.00', 'PARTIELLEMENT_PAYEE']);
  const replay = await impute(p, fac, 200, u.comptable, key);
  assert.deepEqual(historical(replay), historical(first));
  assert.equal(replay.rejeu, true);
  assert.equal(await prisma.imputationProvision.count({ where: { provisionId: p } }), 1);
  assert.equal(await prisma.activityLog.count({ where: { action: 'PROVISION_IMPUTEE', entityId: first.id } }), 1);
  await assert.rejects(impute(p, fac, 201, u.comptable, key), (e: any) => status(e) === 409 && code(e) === 'CLE_IDEMPOTENCE_REUTILISEE');
  await assert.rejects(impute(p, f2, 200, u.comptable, key), (e: any) => status(e) === 409 && code(e) === 'CLE_IDEMPOTENCE_REUTILISEE');
  await assert.rejects(impute(p, fac, 200, u.avocat, key), (e: any) => status(e) === 403);
  await assert.rejects(impute(p, fac, 50), (e: any) => status(e) === 400 && /déjà une imputation active/.test(e.message));
  await withdraw(p, first.id);
  const afterWithdrawal = await impute(p, fac, 200, u.comptable, key);
  assert.deepEqual(historical(afterWithdrawal), historical(first), 'replay after withdrawal: historical creation result');
  assert.deepEqual([afterWithdrawal.etatActuel.imputation.etat, await activeSum(p)], ['RETIREE', '0.00'], 'no automatic new imputation');
  const fresh = await impute(p, fac, 200);
  assert.notEqual(fresh.id, first.id);
  assert.deepEqual([await prisma.imputationProvision.count({ where: { provisionId: p } }), await activeSum(p)], [2, '200.00']);
});

test(`PG — concurrence (${PARALLEL}) : même clé, clés différentes, créations, retrait ∥ imputation / règlement / annulation / autre retrait / modification de facture`, async () => {
  const dossier = await newDossier();
  const invoices: string[] = [];
  for (let i = 0; i < PARALLEL + 2; i++) invoices.push(await newInvoice(dossier));
  // 8 withdrawals, SAME key: one withdrawal, one journal entry, identical answers.
  const p1 = await newProvision(dossier, 1000);
  const i1 = await impute(p1, invoices[0], 500);
  const key = randomUUID();
  const same = await Promise.allSettled(Array.from({ length: PARALLEL }, () => withdraw(p1, i1.id, u.comptable, key)));
  const ok = same.filter(r => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
  assert.ok(ok.length >= 1);
  for (const r of same) if (r.status === 'rejected') assert.equal(code(r.reason), 'CONFLIT_CONCURRENCE', String(r.reason));
  for (const r of ok) assert.deepEqual(historical(r.value), historical(ok[0].value));
  assert.deepEqual([await withdrawalLogs(i1.id), await activeSum(p1)], [1, '0.00']);
  // 8 withdrawals, DIFFERENT keys: exactly one, the others 409.
  const i2 = await impute(p1, invoices[1], 300);
  const diff = await Promise.allSettled(Array.from({ length: PARALLEL }, () => withdraw(p1, i2.id)));
  assert.equal(diff.filter(r => r.status === 'fulfilled').length, 1);
  for (const r of diff) if (r.status === 'rejected') assert.ok(['IMPUTATION_RETIREE', 'CONFLIT_CONCURRENCE'].includes(code(r.reason)), String(r.reason));
  assert.equal(await withdrawalLogs(i2.id), 1);
  // 8 creations, SAME key: one row.
  const ckey = randomUUID();
  const creations = await Promise.allSettled(Array.from({ length: PARALLEL }, () => impute(p1, invoices[2], 100, u.comptable, ckey)));
  for (const r of creations) if (r.status === 'rejected') assert.equal(code(r.reason), 'CONFLIT_CONCURRENCE', String(r.reason));
  assert.equal(await prisma.imputationProvision.count({ where: { id: `imputation-creation-${ckey}` } }), 1);
  assert.equal(await prisma.activityLog.count({ where: { action: 'PROVISION_IMPUTEE', entityId: `imputation-creation-${ckey}` } }), 1);
  // Creations exceeding the available amount together.
  const p2 = await newProvision(dossier, 500);
  const many = await Promise.allSettled(invoices.slice(0, PARALLEL).map(f => impute(p2, f, 200)));
  for (const r of many) if (r.status === 'rejected') assert.ok([400, 409].includes(status(r.reason)), String(r.reason));
  assert.ok(new Prisma.Decimal(await activeSum(p2)).lessThanOrEqualTo(500));
  for (let round = 0; round < 3; round++) {
    const [fa, fb] = [await newInvoice(dossier), await newInvoice(dossier)];
    // Withdrawal ∥ new imputation needing the freed amount.
    const q = await newProvision(dossier, 300);
    const qi = await impute(q, fa, 300);
    const [w1, n1] = await Promise.allSettled([withdraw(q, qi.id), impute(q, fb, 300)]);
    assert.equal(w1.status, 'fulfilled', String((w1 as any).reason));
    if (n1.status === 'rejected') assert.ok([400, 409].includes(status(n1.reason)), String(n1.reason));
    // Withdrawal ∥ payment on the same invoice: stored status = reading.
    const r = await newProvision(dossier, 1180);
    const ri = await impute(r, fa, 500);
    const [w2, pay2] = await Promise.allSettled([withdraw(r, ri.id), pay(fa, 100)]);
    assert.equal(w2.status, 'fulfilled', String((w2 as any).reason));
    if (pay2.status === 'rejected') assert.equal(status(pay2.reason), 409);
    await assertInvoiceCoherent(fa);
    // Withdrawal ∥ cancellation of the provision.
    const s = await newProvision(dossier, 300);
    const si = await impute(s, fb, 100);
    const [w3, c3] = await Promise.allSettled([withdraw(s, si.id), cancel(s)]);
    assert.equal(w3.status, 'fulfilled', String((w3 as any).reason));
    if (c3.status === 'rejected') assert.ok(['IMPUTATIONS_ACTIVES', 'CONFLIT_CONCURRENCE'].includes(code(c3.reason)), String(c3.reason));
    // Two withdrawals on the same invoice (two provisions).
    const fc = await newInvoice(dossier);
    const [t1, t2] = [await newProvision(dossier, 400), await newProvision(dossier, 400)];
    const [ti1, ti2] = [await impute(t1, fc, 300), await impute(t2, fc, 300)];
    const both = await Promise.allSettled([withdraw(t1, ti1.id), withdraw(t2, ti2.id)]);
    for (const b of both) if (b.status === 'rejected') assert.equal(code(b.reason), 'CONFLIT_CONCURRENCE', String(b.reason));
    const fcRead = await assertInvoiceCoherent(fc);
    const remaining = both.filter(b => b.status === 'rejected').length;
    assert.equal(fcRead.montants.totalImputationsProvision, new Prisma.Decimal(300).times(remaining).toFixed(2));
    // Withdrawal ∥ modification of the invoice row (no route exists: direct update of its note).
    const fd = await newInvoice(dossier);
    const u1 = await newProvision(dossier, 400);
    const ui = await impute(u1, fd, 200);
    const [w5, m5] = await Promise.allSettled([withdraw(u1, ui.id), prisma.facture.update({ where: { id: fd }, data: { note: 'Note modifiée en parallèle' } })]);
    assert.equal(w5.status, 'fulfilled', String((w5 as any).reason));
    assert.equal(m5.status, 'fulfilled');
    await assertInvoiceCoherent(fd);
    // Cancellation ∥ creation: never both.
    const v = await newProvision(dossier, 300);
    const [c6, i6] = await Promise.allSettled([cancel(v), impute(v, fb, 50)]);
    assert.ok(!(c6.status === 'fulfilled' && i6.status === 'fulfilled'));
  }
  assert.equal(await brokenInvariants(), 0n);
  // One journal entry per withdrawn imputation; no AnnulationFinanciere for an imputation.
  const [withdrawn] = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "ImputationProvision" WHERE "active" IS NULL`;
  const [logs] = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "ActivityLog" WHERE "action" = 'IMPUTATION_PROVISION_RETIREE'`;
  assert.equal(logs.n, withdrawn.n);
});

test('PG — rollback : échec après la neutralisation (cœur dans une transaction, puis journal refusé par la base) → aucune écriture partielle, clé réutilisable', async () => {
  const dossier = await newDossier();
  const fee = await prisma.fraisOuvertureDossier.create({ data: { dossierId: dossier, montant: '100.00', statut: 'A_PAYER' } });
  const fac = await newInvoice(dossier);
  const p = await newProvision(dossier, 1280);
  const imp = await impute(p, fac, 1280);
  const s0 = await snapshot(dossier);
  const key = randomUUID();
  // 1. Failure after the whole core (neutralisation, status, fee, journal) but before the commit.
  await assert.rejects(prisma.$transaction(async tx => {
    await provisions.withdrawImputationInTransaction(tx, { provisionId: p, imputationId: imp.id, actorId: u.comptable, motif: MOTIF, retraitId: `imputation-withdrawal-${key}` });
    throw new Error('panne simulée avant validation');
  }, { isolationLevel: 'Serializable' }), /panne simulée/);
  assert.deepEqual(await snapshot(dossier), s0, 'rolled back');
  // 2. Real confirmation path failing on the journal (after neutralisation, status and fee writes).
  await prisma.$executeRawUnsafe(`CREATE FUNCTION f045d2_refuse_journal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW."action" = 'IMPUTATION_PROVISION_RETIREE' THEN RAISE EXCEPTION 'journal indisponible (test)' USING ERRCODE = 'check_violation'; END IF; RETURN NEW; END; $$`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER f045d2_refuse_journal BEFORE INSERT ON "ActivityLog" FOR EACH ROW EXECUTE FUNCTION f045d2_refuse_journal()`);
  try {
    await assert.rejects(withdraw(p, imp.id, u.comptable, key), (e: any) => /journal indisponible/.test(String(e?.message ?? e)));
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER f045d2_refuse_journal ON "ActivityLog"');
    await prisma.$executeRawUnsafe('DROP FUNCTION f045d2_refuse_journal()');
  }
  assert.deepEqual(await snapshot(dossier), s0, 'imputation, invoice status, opening fee, journal and key untouched');
  assert.equal((await prisma.fraisOuvertureDossier.findUniqueOrThrow({ where: { id: fee.id } })).statut, 'PAYE');
  // The key was not consumed: the same request now succeeds once.
  const done = await withdraw(p, imp.id, u.comptable, key);
  assert.deepEqual([done.rejeu, done.fraisOuverture.impact, await withdrawalLogs(imp.id)], [false, 'RETOUR_A_FACTURE', 1]);
});
