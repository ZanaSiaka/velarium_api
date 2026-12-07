// PERM-03.3 — permissions financières sur une VRAIE base PostgreSQL jetable ; stockage simulé (aucun accès R2).
// NEVER point it at Neon. Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-perm03-3-finance-permissions.pg.ts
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
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { FinanceAttachmentsService } from '../src/modules/finance/finance-attachments.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { PaiementsService } from '../src/modules/paiements/paiements.service';
import { RecusService } from '../src/modules/recus/recus.service';
import { DossiersService } from '../src/modules/dossiers/dossiers.service';
import { authzFor } from './helpers/authz';

const prisma = new PrismaService();
const authz = authzFor(prisma);
const activityLog = new ActivityLogService(prisma);
const cancelPerms = new FinanceCancellationPermissionService(prisma, authz);
const fakeS3 = {
  async getDocumentUploadUrl(key: string) { return `https://signed.test/put/${key}`; },
  async getDocumentReadUrl(key: string) { return `https://signed.test/get/${key}`; },
  async getDocumentObjectInfo() { return { taille: 10, type: 'application/pdf' }; },
};
const finance = new FinanceService(prisma, activityLog, authz);
const attachments = new FinanceAttachmentsService(prisma, fakeS3 as any, activityLog, authz);
const cancellations = new FinanceCancellationService(prisma, activityLog, cancelPerms);
const factures = new FacturesService(prisma, activityLog, authz);
const provisions = new ProvisionsService(prisma, cancelPerms, authz);
const paiements = new PaiementsService(prisma, authz);
const recus = new RecusService(prisma, authz);
const dossiers = new DossiersService(prisma, activityLog, authz);

const OTHERS = ['COLLABORATEUR_ASSOCIE', 'AVOCAT_STAGIAIRE', 'JURISTE', 'ARCHIVISTE'] as const;
const id: Record<string, string> = {};
let clientId = '', dossierA = '', dossierB = '', bank = '', cash = '';
const mk = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@perm033.test`, passwordHash: 'x', role: role as any } });
const code = async (promise: Promise<unknown>) => { try { await promise; return 'ok'; } catch (e: any) { return e?.getStatus?.() ?? String(e); } };
const key = () => randomUUID();
const lines = [{ description: 'Honoraires', quantite: 1, prixUnitaire: 100000 }];
const invoiceDto = (dossierId: string) => ({ dossierId, dateEcheance: '2999-12-31', lignes: lines }) as any;
const payDto = (montant = 1000) => ({ montant, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' }) as any;
const provisionDto = (dossierId: string, montant = 5000) => ({ dossierId, montant, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' }) as any;
const expenseDto = (caisseId: string, montant = 1500) => ({ categorie: 'TRANSPORT', motif: 'Taxi audience', montant, date: '2026-11-20', caisseId }) as any;
const dossier = (reference: string, responsable: string) =>
  prisma.dossier.create({ data: { reference, clientId, avocatResponsableId: responsable, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } as any });
const asComptable = (who: string) => who === 'comptable';

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  id.principal = (await mk('AVOCAT', 'principal')).id;
  id.avocat = (await mk('AVOCAT', 'avocat-responsable')).id;
  id.avocatAssigned = (await mk('AVOCAT', 'avocat-affecte')).id;
  id.avocatOther = (await mk('AVOCAT', 'avocat-etranger')).id;
  id.comptable = (await mk('COMPTABLE', 'comptable')).id;
  id.secretariat = (await mk('SECRETARIAT', 'secretariat')).id;
  for (const role of OTHERS) id[role] = (await mk(role, role.toLowerCase())).id;
  await prisma.invitationAuthority.create({ data: { id: 'cabinet', principalUserId: id.principal, version: 1, designationReference: 'PERM-03-3-TEST' } });
  clientId = (await prisma.client.create({ data: { type: 'PARTICULIER', nom: 'Client Finance' } as any })).id;
  dossierA = (await dossier('P033-A', id.avocat)).id;
  dossierB = (await dossier('P033-B', id.principal)).id;
  await prisma.dossierCollaborateur.create({ data: { dossierId: dossierA, userId: id.avocatAssigned } as any });
  bank = (await prisma.caisse.create({ data: { nom: 'Banque test', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '0.00', institution: 'BANQUE-SECRETE', identifiant: 'IBAN-SECRET', moyensOperation: ['VIREMENT', 'CHEQUE'] } as any })).id;
  cash = (await prisma.caisse.create({ data: { nom: 'Caisse espèces', type: 'ESPECES', devise: 'XOF', soldeInitial: '1000000.00', moyensOperation: ['ESPECES'] } as any })).id;
});
after(async () => { await prisma.$disconnect(); });

test('PG — sélecteur de comptes : id, libellé, type, moyens compatibles ; jamais de solde ni d’identifiant bancaire ; autorisation par opération', async () => {
  for (const who of ['principal', 'comptable', 'avocat', 'avocatAssigned']) {
    const rows = await finance.selectAccounts(id[who], 'PAIEMENT_FACTURE', 'VIREMENT') as any[];
    assert.ok(rows.some(r => r.id === bank), who);
    assert.ok(!rows.some(r => r.id === cash), 'espèces : pas de virement');
    for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ['id', 'libelle', 'moyensOperation', 'nom', 'type'], who);
    assert.ok(!JSON.stringify(rows).includes('SECRET'), 'aucun identifiant bancaire');
  }
  const expenses = await finance.selectAccounts(id.avocatAssigned, 'DEPENSE_DOSSIER') as any[];
  assert.deepEqual(expenses.map(r => [r.id, r.moyensOperation]), [[cash, ['ESPECES']]]);
  // Secrétariat : uniquement l’encaissement des frais d’ouverture.
  assert.equal(await code(finance.selectAccounts(id.secretariat, 'FRAIS_OUVERTURE_DOSSIER', 'VIREMENT')), 'ok');
  for (const op of ['PAIEMENT_FACTURE', 'PROVISION', 'DEPENSE_DOSSIER']) assert.equal(await code(finance.selectAccounts(id.secretariat, op)), 403, op);
  for (const role of OTHERS) assert.equal(await code(finance.selectAccounts(id[role], 'PAIEMENT_FACTURE')), 403, role);
  assert.equal(await code(finance.selectAccounts(id.avocat, 'N_IMPORTE_QUOI')), 400);
  assert.equal(await code(finance.selectAccounts(id.avocat, 'PAIEMENT_FACTURE', 'CARTE')), 400, 'ancienne valeur refusée');
});

test('PG — sélecteur de dossiers : comptable global (financier seulement), avocat selon l’action, aucune donnée juridique', async () => {
  const ids = async (who: string, action: string) => ((await finance.selectDossiers(id[who], action)) as any).items.map((r: any) => r.id).sort();
  assert.deepEqual(await ids('comptable', 'FACTURE'), [dossierA, dossierB].sort());
  assert.deepEqual(await ids('principal', 'PAIEMENT'), [dossierA, dossierB].sort());
  assert.deepEqual(await ids('avocat', 'FACTURE'), [dossierA], 'responsable : facturer');
  assert.deepEqual(await ids('avocatAssigned', 'FACTURE'), [], 'affecté non responsable : ne facture pas');
  assert.deepEqual(await ids('avocatAssigned', 'PAIEMENT'), [dossierA]);
  assert.deepEqual(await ids('avocatAssigned', 'PROVISION'), [dossierA]);
  assert.deepEqual(await ids('avocatAssigned', 'DEPENSE'), [dossierA]);
  assert.deepEqual(await ids('avocatOther', 'PAIEMENT'), []);
  const sample = (await finance.selectDossiers(id.comptable, 'FACTURE')) as any;
  for (const row of sample.items) assert.deepEqual(Object.keys(row).sort(), ['clientNom', 'id', 'reference']);
  assert.equal(await code(finance.selectDossiers(id.secretariat, 'FACTURE')), 403);
  for (const role of OTHERS) assert.equal(await code(finance.selectDossiers(id[role], 'PAIEMENT')), 403, role);
  assert.equal(await code(finance.selectDossiers(id.avocat, 'X')), 400);
  // Le comptable n’obtient PAS d’accès juridique global : la liste des dossiers reste limitée à ses affectations.
  assert.deepEqual(((await dossiers.findAll(id.comptable)) as any[]).map(d => d.id), []);
});

test('PG — comptes, mouvements manuels, transferts, tableau de bord : principal et comptable seulement', async () => {
  for (const who of ['principal', 'comptable']) {
    assert.equal(await code(finance.findCaisses('AVOCAT' as any, id[who])), 'ok', who);
    assert.equal(await code(finance.findCaisse(bank, 'AVOCAT' as any, undefined, undefined, id[who])), 'ok', who);
    assert.equal(await code(finance.getDashboard('AVOCAT' as any, id[who])), 'ok', who);
  }
  for (const who of ['avocat', 'avocatAssigned', 'avocatOther']) {
    assert.equal(await code(finance.findCaisses('AVOCAT' as any, id[who])), 403, who);
    assert.equal(await code(finance.findCaisse(bank, 'AVOCAT' as any, undefined, undefined, id[who])), 403, who);
    assert.equal(await code(finance.getDashboard('AVOCAT' as any, id[who])), 403, who);
    assert.equal(await code(finance.createCaisse({ nom: 'X', type: 'ESPECES' } as any, id[who], 'AVOCAT' as any, key())), 403, who);
    assert.equal(await code(finance.updateCaisse(bank, { nom: 'Y' } as any, id[who], 'AVOCAT' as any)), 403, who);
    assert.equal(await code(finance.deleteCaisse(bank, id[who], 'AVOCAT' as any)), 403, who);
    const transfer = { type: 'TRANSFERT', montant: 10, categorie: 'AUTRE', caisseId: cash, caisseDestinationId: bank, date: '2026-11-20' } as any;
    assert.equal(await code(finance.createManualMouvement(transfer, id[who], 'AVOCAT' as any, key())), 403, who);
  }
  for (const who of [...OTHERS, 'secretariat'] as string[]) {
    const role = who === 'secretariat' ? 'SECRETARIAT' : who;
    assert.equal(await code(finance.findCaisses(role as any, id[who])), 403, who);
    assert.equal(await code(finance.getDashboard(role as any, id[who])), 403, who);
  }
  const transfer = { type: 'TRANSFERT', montant: 10, categorie: 'AUTRE', caisseId: cash, caisseDestinationId: bank, date: '2026-11-20' } as any;
  assert.equal(await code(finance.createManualMouvement(transfer, id.comptable, 'COMPTABLE' as any, key())), 'ok');
  assert.equal(await code(finance.createCaisse({ nom: 'Nouveau compte', type: 'ESPECES' } as any, id.principal, 'AVOCAT' as any, key())), 'ok');
});

test('PG — factures : création = principal, comptable, avocat RESPONSABLE ; lecture = affectés ; accès horizontal par identifiant', async () => {
  const byComptable: any = await factures.create(invoiceDto(dossierA), id.comptable, key());
  const byResponsible: any = await factures.create(invoiceDto(dossierA), id.avocat, key());
  assert.ok(byComptable.numero && byResponsible.numero);
  assert.equal(await code(factures.create(invoiceDto(dossierA), id.avocatAssigned, key())), 403, 'affecté non responsable');
  assert.equal(await code(factures.create(invoiceDto(dossierA), id.avocatOther, key())), 404, 'non affecté : existence non révélée');
  assert.equal(await code(factures.create(invoiceDto(dossierB), id.avocat, key())), 404, 'autre dossier');
  for (const role of OTHERS) assert.equal(await code(factures.create(invoiceDto(dossierA), id[role], key())), 403, role);
  assert.equal(await code(factures.create(invoiceDto(dossierA), id.secretariat, key())), 403);
  assert.equal(await code(factures.preview(invoiceDto(dossierA), id.avocatAssigned)), 403);
  assert.equal(await code(factures.preview(invoiceDto(dossierA), id.avocat)), 'ok');
  // Lecture
  assert.equal(await code(factures.findOne(byComptable.id, id.avocatAssigned)), 'ok');
  assert.equal(await code(factures.findOne(byComptable.id, id.avocatOther)), 404);
  assert.equal(await code(factures.generatePdf(byComptable.id, id.avocatOther)), 404);
  assert.equal(await code(factures.generatePdf(byComptable.id, id.avocatAssigned)), 'ok');
  for (const role of OTHERS) assert.equal(await code(factures.findOne(byComptable.id, id[role])), 403, role);
  assert.equal(await code(factures.findOne(byComptable.id, id.secretariat)), 403);
  const onB: any = await factures.create(invoiceDto(dossierB), id.principal, key());
  const listed = async (who: string) => ((await factures.findAll(undefined, id[who])) as any[]).map(row => row.id);
  assert.ok((await listed('comptable')).includes(onB.id));
  assert.ok(!(await listed('avocat')).includes(onB.id) && (await listed('avocat')).includes(byComptable.id));
  assert.deepEqual(await listed('avocatOther'), []);
  assert.equal(await code(factures.findAll(undefined, id.JURISTE)), 403);
  // Idempotence + atomicité : même clé, une seule facture.
  const replayKey = key();
  const [one, two] = await Promise.all([factures.create(invoiceDto(dossierA), id.comptable, replayKey), factures.create(invoiceDto(dossierA), id.comptable, replayKey)].map(p => p.catch(e => e)));
  assert.ok(!(one instanceof Error && two instanceof Error));
  assert.equal(await prisma.facture.count({ where: { id: `invoice-${replayKey}` } }), 1);
});

test('PG — paiements : avocat affecté autorisé, non affecté 404, secrétariat refusé ; révocation d’affectation immédiate', async () => {
  const invoice: any = await factures.create(invoiceDto(dossierA), id.comptable, key());
  const paid: any = await factures.addPaiement(invoice.id, payDto(), id.avocatAssigned, key());
  assert.ok(paid);
  assert.equal(await code(factures.addPaiement(invoice.id, payDto(), id.avocat, key())), 'ok');
  assert.equal(await code(factures.addPaiement(invoice.id, payDto(), id.comptable, key())), 'ok');
  assert.equal(await code(factures.addPaiement(invoice.id, payDto(), id.avocatOther, key())), 404);
  assert.equal(await code(factures.addPaiement('inexistante', payDto(), id.avocatOther, key())), 404);
  assert.equal(await code(factures.addPaiement(invoice.id, payDto(), id.secretariat, key())), 403);
  for (const role of OTHERS) assert.equal(await code(factures.addPaiement(invoice.id, payDto(), id[role], key())), 403, role);
  // Le paiement n’a créé qu’UN mouvement + UN reçu par encaissement (atomicité).
  assert.equal(await prisma.recuEncaissement.count({ where: { dossierId: dossierA, type: 'PAIEMENT_FACTURE' } }), 3);
  // Rejeu idempotent : même clé, aucun nouvel encaissement.
  const sameKey = key();
  await factures.addPaiement(invoice.id, payDto(500), id.avocatAssigned, sameKey);
  const before = await prisma.mouvementFinance.count();
  await factures.addPaiement(invoice.id, payDto(500), id.avocatAssigned, sameKey);
  assert.equal(await prisma.mouvementFinance.count(), before);
  // Révocation d’affectation : la requête suivante est refusée.
  await prisma.dossierCollaborateur.deleteMany({ where: { dossierId: dossierA, userId: id.avocatAssigned } });
  assert.equal(await code(factures.addPaiement(invoice.id, payDto(), id.avocatAssigned, key())), 404);
  assert.equal(await code(factures.findOne(invoice.id, id.avocatAssigned)), 404);
  await prisma.dossierCollaborateur.create({ data: { dossierId: dossierA, userId: id.avocatAssigned } as any });
});

test('PG — provisions : enregistrement par avocat affecté, imputation et retrait réservés au principal et au comptable', async () => {
  const provision: any = await provisions.create(provisionDto(dossierA), id.avocatAssigned, key());
  assert.ok(provision.id);
  assert.equal(await code(provisions.create(provisionDto(dossierA), id.avocatOther, key())), 404);
  assert.equal(await code(provisions.create(provisionDto(dossierA), id.secretariat, key())), 403);
  for (const role of OTHERS) assert.equal(await code(provisions.create(provisionDto(dossierA), id[role], key())), 403, role);
  assert.equal(await code(provisions.create(provisionDto(dossierB), id.comptable, key())), 'ok');
  assert.ok(((await provisions.findAll(undefined, id.avocat)) as any[]).every(row => row.dossierId === dossierA));
  assert.equal(((await provisions.findAll(undefined, id.avocatOther)) as any[]).length, 0);
  assert.ok(((await provisions.findAll(undefined, id.comptable)) as any[]).some(row => row.dossierId === dossierB));
  const invoice: any = await factures.create(invoiceDto(dossierA), id.comptable, key());
  // Imputation : avocat (même responsable) refusé ; comptable autorisé.
  for (const who of ['avocat', 'avocatAssigned', 'avocatOther']) assert.equal(await code(provisions.createImputation(provision.id, { factureId: invoice.id, montant: 1000 } as any, id[who], key())), 403, who);
  const imputation: any = await provisions.createImputation(provision.id, { factureId: invoice.id, montant: 1000 } as any, id.comptable, key());
  assert.ok(imputation.id);
  // Retrait d’imputation et son aperçu : avocats refusés, comptable autorisé.
  for (const who of ['avocat', 'avocatAssigned']) {
    assert.equal(await code(provisions.previewImputationWithdrawal(provision.id, imputation.id, id[who])), 403, who);
    assert.equal(await code(provisions.withdrawImputation(provision.id, imputation.id, id[who], { motif: 'Erreur de saisie constatée' }, key())), 403, who);
  }
  assert.equal(await code(provisions.withdrawImputation(provision.id, imputation.id, id.comptable, { motif: 'Erreur de saisie constatée' }, key())), 'ok');
});

test('PG — annulations, corrections de taux : principal et comptable exclusivement', async () => {
  const invoice: any = await factures.create(invoiceDto(dossierA), id.comptable, key());
  await factures.addPaiement(invoice.id, payDto(), id.comptable, key());
  const payment = await prisma.paiement.findFirstOrThrow({ where: { factureId: invoice.id } });
  for (const who of ['avocat', 'avocatAssigned', 'avocatOther']) {
    assert.equal(await code(cancellations.preview('PAIEMENT', payment.id, id[who])), 403, who);
    assert.equal(await code(cancellations.cancel({ cible: 'PAIEMENT', cibleId: payment.id, motif: 'Paiement saisi par erreur' } as any, id[who], key())), 403, who);
    assert.equal(await code(cancellations.list(id[who], {})), 403, who);
    assert.equal(await code(factures.corrigerTauxAffichage(invoice.id, { deviseAffichage: 'EUR', tauxAffichage: '655.957', motif: 'Correction du taux' } as any, id[who], key())), 403, who);
  }
  assert.equal(await code(cancellations.list(id.comptable, {})), 'ok');
  assert.equal(await code(factures.corrigerTauxAffichage(invoice.id, { deviseAffichage: 'EUR', tauxAffichage: '655.957', motif: 'Correction du taux' } as any, id.principal, key())), 'ok');
  assert.equal(await code(cancellations.cancel({ cible: 'PAIEMENT', cibleId: payment.id, motif: 'Paiement saisi par erreur' } as any, id.comptable, key())), 'ok');
  assert.equal(await prisma.paiement.count({ where: { id: payment.id } }), 1, 'aucune suppression physique');
});

test('PG — dépenses de dossier : avocat affecté autorisé (caisse espèces XOF, moyen ESPECES), autres refusés, idempotence', async () => {
  const requestKey = key();
  const first: any = await finance.createDossierExpense(dossierA, expenseDto(cash), id.avocatAssigned, 'AVOCAT' as any, requestKey);
  const again: any = await finance.createDossierExpense(dossierA, expenseDto(cash), id.avocatAssigned, 'AVOCAT' as any, requestKey);
  assert.equal(first.id, again.id);
  const row = await prisma.mouvementFinance.findUniqueOrThrow({ where: { id: first.id } });
  assert.equal(row.moyenPaiement, 'ESPECES');
  assert.equal(row.dossierId, dossierA);
  assert.equal(await code(finance.createDossierExpense(dossierB, expenseDto(cash), id.avocatAssigned, 'AVOCAT' as any, key())), 404);
  assert.equal(await code(finance.createDossierExpense(dossierA, expenseDto(cash), id.avocatOther, 'AVOCAT' as any, key())), 404);
  assert.equal(await code(finance.createDossierExpense(dossierA, expenseDto(bank), id.avocatAssigned, 'AVOCAT' as any, key())), 400, 'caisse non espèces');
  assert.equal(await code(finance.createDossierExpense(dossierA, expenseDto(cash, 99999999), id.avocat, 'AVOCAT' as any, key())), 400, 'solde insuffisant');
  assert.equal(await code(finance.createDossierExpense(dossierB, expenseDto(cash), id.comptable, 'COMPTABLE' as any, key())), 'ok');
  assert.equal(await code(finance.createDossierExpense(dossierA, expenseDto(cash), id.secretariat, 'SECRETARIAT' as any, key())), 403);
  for (const role of OTHERS) assert.equal(await code(finance.createDossierExpense(dossierA, expenseDto(cash), id[role], role as any, key())), 403, role);
});

test('PG — mouvements : avocat = ceux de ses dossiers affectés, sans transferts ; comptable et principal = tous', async () => {
  const dossiersOf = async (who: string, extra: object = {}) => ((await finance.findMouvements('AVOCAT' as any, { ...extra }, id[who])) as any[]).map(row => row.dossier?.id ?? null);
  const all = await dossiersOf('comptable');
  assert.ok(all.includes(null) && all.includes(dossierA) && all.includes(dossierB));
  const mine = await dossiersOf('avocatAssigned');
  assert.ok(mine.length > 0 && mine.every(d => d === dossierA), 'uniquement son dossier');
  assert.deepEqual(await dossiersOf('avocatAssigned', { dossierId: dossierB }), [], 'filtre par identifiant hors périmètre');
  assert.deepEqual(await dossiersOf('avocatOther'), []);
  const paged: any = await finance.findMouvements('AVOCAT' as any, { page: { limit: '10' }, avecTotaux: true }, id.avocatAssigned);
  assert.ok(paged.items.every((row: any) => row.dossier?.id === dossierA));
  assert.equal(paged.counts.total, paged.counts.totalSansRecherche, 'compteurs bornés au périmètre');
  assert.equal(await code(finance.findMouvements('SECRETARIAT' as any, {}, id.secretariat)), 403);
  assert.equal(await code(finance.findMouvements('JURISTE' as any, {}, id.JURISTE)), 403);
  assert.equal(await code(finance.findMouvements('AVOCAT' as any, {}, id.principal)), 'ok');
});

test('PG — paiements listés, livre du dossier et frais d’ouverture : même périmètre, comptes réduits pour les avocats', async () => {
  const list = async (who: string) => (await paiements.findAll(id[who])) as any[];
  assert.ok((await list('comptable')).some(row => row.dossier.id === dossierB || row.dossier.id === dossierA));
  const mine = await list('avocatAssigned');
  assert.ok(mine.length > 0 && mine.every(row => row.dossier.id === dossierA));
  assert.ok(!JSON.stringify(mine).includes('IBAN-SECRET') && !JSON.stringify(mine).includes('BANQUE-SECRETE'), 'compte réduit');
  assert.ok(JSON.stringify(await list('comptable')).includes('IBAN-SECRET'));
  assert.deepEqual(await list('avocatOther'), []);
  assert.equal(await code(paiements.findAll(id.secretariat)), 403);
  assert.equal(await code(dossiers.getLivrePaiements(dossierA, 'AVOCAT' as any, id.avocatAssigned)), 'ok');
  assert.equal(await code(dossiers.getLivrePaiements(dossierA, 'AVOCAT' as any, id.avocatOther)), 404);
  assert.equal(await code(dossiers.getLivrePaiements(dossierB, 'COMPTABLE' as any, id.comptable)), 'ok');
  assert.equal(await code(dossiers.getLivrePaiements(dossierA, 'JURISTE' as any, id.JURISTE)), 403);
  assert.equal(await code(dossiers.findFraisOuverture('AVOCAT' as any, id.avocatOther)), 'ok');
  assert.deepEqual(((await dossiers.findFraisOuverture('AVOCAT' as any, id.avocatOther)) as any).items, []);
  assert.equal(await code(dossiers.findFraisOuverture('SECRETARIAT' as any, id.secretariat)), 403);
});

test('PG — frais d’ouverture : encaissés par le secrétariat à la création ; son reçu seulement, rien d’autre', async () => {
  const dto = (reference: string) => ({ natureAffaire: 'Conseil', typeDossier: 'CIVIL', statut: 'EN_COURS', clientId, avocatResponsableId: id.avocat,
    montantFraisOuverture: 50000, fraisOuvertureRegles: true, caisseIdFraisOuverture: bank, moyenPaiementFraisOuverture: 'VIREMENT', datePaiementFraisOuverture: '2026-11-10', reference }) as any;
  const created: any = await dossiers.create(dto('SEC'), id.secretariat, key());
  assert.ok(created.id);
  const mine = await recus.findAll(undefined, id.secretariat) as any[];
  assert.equal(mine.length, 1);
  assert.equal(mine[0].type, 'FRAIS_OUVERTURE_DOSSIER');
  assert.equal(await code(recus.findOne(mine[0].id, id.secretariat)), 'ok');
  assert.equal(await code(recus.generatePdf(mine[0].id, id.secretariat)), 'ok');
  // Un reçu qu’il n’a pas émis (paiement de facture, ou frais encaissés par un autre) est introuvable pour lui.
  const other = await prisma.recuEncaissement.findFirstOrThrow({ where: { type: 'PAIEMENT_FACTURE' } });
  assert.equal(await code(recus.findOne(other.id, id.secretariat)), 404);
  assert.equal(await code(recus.generatePrintHtml(other.id, id.secretariat)), 404);
  // Pas de registre financier ni de mouvement pour lui.
  assert.equal(await code(finance.findMouvements('SECRETARIAT' as any, {}, id.secretariat)), 403);
  assert.equal(await code(finance.createManualMouvement({ type: 'ENTREE', montant: 10, categorie: 'DEPOT', caisseId: bank, moyenPaiement: 'VIREMENT', source: 'AUTRE', sourceLibelle: 'x', date: '2026-11-20' } as any, id.secretariat, 'SECRETARIAT' as any, key())), 403);
  assert.equal(await code(factures.findAll(undefined, id.secretariat)), 403);
  // Stagiaire et autres profils : aucun reçu.
  for (const role of OTHERS) assert.equal(await code(recus.findAll(undefined, id[role])), 403, role);
});

test('PG — reçus : périmètre des dossiers affectés, compte réduit, identifiants modifiés sans effet', async () => {
  const all = await recus.findAll(undefined, id.comptable) as any[];
  const onA = all.find(row => row.dossierId === dossierA && row.type === 'PAIEMENT_FACTURE');
  assert.ok(onA);
  assert.equal(await code(recus.findOne(onA.id, id.avocatAssigned)), 'ok');
  assert.equal(await code(recus.findOne(onA.id, id.avocatOther)), 404);
  assert.equal(await code(recus.generatePdf(onA.id, id.avocatOther)), 404);
  const seen: any = await recus.findOne(onA.id, id.avocatAssigned);
  assert.ok(!JSON.stringify(seen.mouvementFinance?.caisse ?? {}).includes('IBAN-SECRET'));
  assert.deepEqual(await recus.findAll(undefined, id.avocatOther), []);
  assert.deepEqual((await recus.findAll(dossierB, id.avocatAssigned)) as any[], [], 'filtre par dossier hors périmètre');
});

test('PG — justificatifs financiers : aucun accès pour les avocats, même assignés ou responsables ; comptable et principal autorisés', async () => {
  const movement = await prisma.mouvementFinance.findFirstOrThrow({ where: { dossierId: dossierA } });
  const piece = await prisma.pieceJointeFinance.create({ data: { nom: 'justif.pdf', storageKey: `finance/mouvements/${movement.id}/${randomUUID()}-justif.pdf`, mouvementId: movement.id, uploadedById: id.comptable } as any });
  for (const who of ['avocat', 'avocatAssigned', 'principal'].filter(name => name !== 'principal')) {
    assert.equal(await code(attachments.findAll(movement.id, 'AVOCAT' as any, id[who])), 403, who);
    assert.equal(await code(attachments.presignUpload(movement.id, { filename: 'a.pdf', contentType: 'application/pdf', taille: 10 } as any, 'AVOCAT' as any, id[who])), 403, who);
    assert.equal(await code(attachments.getViewUrl(piece.id, id[who], 'AVOCAT' as any)), 403, who);
    assert.equal(await code(attachments.getDownloadUrl(piece.id, id[who], 'AVOCAT' as any)), 403, who);
    assert.equal(await code(attachments.remove(piece.id, id[who], 'AVOCAT' as any)), 403, who);
  }
  assert.equal(await code(attachments.findAll(movement.id, 'SECRETARIAT' as any, id.secretariat)), 403);
  assert.equal(await code(attachments.findAll(movement.id, 'AVOCAT' as any, id.comptable)), 'ok');
  assert.equal(await code(attachments.getDownloadUrl(piece.id, id.comptable, 'COMPTABLE' as any)), 'ok');
  assert.equal(await code(attachments.findAll(movement.id, 'AVOCAT' as any, id.principal)), 'ok');
});

test('PG — contrat de permissions du frontend : huit profils', async () => {
  const contract = async (who: string) => (await finance.permissionsContract(id[who])) as any;
  const principal = await contract('principal'), comptable = await contract('comptable'), avocat = await contract('avocat');
  for (const c of [principal, comptable]) {
    assert.equal(c.portee, 'GLOBAL');
    for (const flag of ['canViewCaisses', 'canCreateCaisse', 'canViewMouvements', 'canCreateMouvement', 'canImputeProvision', 'canCancelFinancialOperation', 'canCorrectDisplayRate', 'canManagePieceJointes', 'canExportFinance']) assert.equal(c[flag], true, flag);
  }
  assert.equal(avocat.portee, 'DOSSIERS_AFFECTES');
  for (const flag of ['canViewCaisses', 'canCreateCaisse', 'canViewMouvements', 'canCreateMouvement', 'canImputeProvision', 'canCancelFinancialOperation', 'canCorrectDisplayRate', 'canViewPieceJointes', 'canManagePieceJointes', 'canExportFinance', 'canViewDashboard']) assert.equal(avocat[flag], false, flag);
  for (const flag of ['canViewDossierMouvements', 'canCreateDossierExpense', 'canViewInvoices', 'canRecordInvoicePayment', 'canCreateProvision', 'canSelectAccounts']) assert.equal(avocat[flag], true, flag);
  const secretariat = await contract('secretariat');
  assert.equal(secretariat.portee, 'FRAIS_OUVERTURE_SEULEMENT');
  assert.equal(secretariat.canCollectOpeningFee, true);
  for (const flag of ['canViewFinance', 'canViewCaisses', 'canViewInvoices', 'canCreateDossierExpense', 'canRecordInvoicePayment', 'canViewMouvements']) assert.equal(secretariat[flag], false, flag);
  for (const role of OTHERS) {
    const c = await contract(role);
    assert.equal(c.portee, 'AUCUN', role);
    assert.equal(Object.entries(c).some(([k, v]) => k.startsWith('can') && k !== 'canViewAudit' && v === true), false, role);
  }
});
