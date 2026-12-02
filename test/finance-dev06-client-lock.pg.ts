// DEV-06 — protection of the client of a dossier on a REAL PostgreSQL (disposable local cluster). NEVER point it at Neon.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-dev06-client-lock.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(`^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(`Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinancePermissionService } from '../src/modules/finance/finance-permission.service';
import { FinanceCancellationService } from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import { DossiersService, CLIENT_LOCK_MESSAGE } from '../src/modules/dossiers/dossiers.service';

const prisma = new PrismaService();
const activityLog = new ActivityLogService(prisma);
const financePermissions = new FinancePermissionService();
const cancellationPermissions = new FinanceCancellationPermissionService(prisma, financePermissions, new InvitationAuthorizationService(prisma));
const cancellations = new FinanceCancellationService(prisma, activityLog, cancellationPermissions, financePermissions);
const factures = new FacturesService(prisma, activityLog, cancellationPermissions);
const provisions = new ProvisionsService(prisma, financePermissions, cancellationPermissions);
const dossiers = new DossiersService(prisma, activityLog, financePermissions);

const u = { comptable: '', principal: '' };
let clientA = '', clientB = '', clientC = '', bank = '';

const user = (role: string, name: string) => prisma.user.create({ data: { name, email: `${name}-${randomUUID()}@dev06.test`, passwordHash: 'x', role: role as any } });
const newDossier = async () => (await prisma.dossier.create({ data: { reference: `D06-${randomUUID().slice(0, 8)}`, clientId: clientA, avocatResponsableId: u.principal, natureAffaire: 'Conseil', typeDossier: 'CIVIL' } })).id;
const clientOf = async (id: string) => (await prisma.dossier.findUniqueOrThrow({ where: { id } })).clientId;
const change = (id: string, clientId: string, extra: object = {}) => dossiers.update(id, { clientId, ...extra } as any, u.principal) as Promise<any>;
const invoice = (dossierId: string) => factures.create({ dossierId, dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }] } as any, u.comptable, randomUUID()) as Promise<any>;
const provision = (dossierId: string) => provisions.create({ dossierId, montant: 1000, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-25' } as any, u.comptable, randomUUID()) as Promise<any>;
const code = (e: any) => e?.getResponse?.()?.code;
const withRetry = async <T>(run: () => Promise<T>): Promise<T> => {
  for (let n = 0; ; n++) { try { return await run(); } catch (e) { if (!['CONFLIT_CONCURRENCE'].includes(code(e)) && !(e instanceof ConflictException && code(e) !== 'CLIENT_VERROUILLE') || n >= 20) throw e; } }
};
async function refused(id: string, target = clientB) {
  const before = await prisma.dossier.findUniqueOrThrow({ where: { id } });
  await assert.rejects(change(id, target, { natureAffaire: 'Ne doit pas changer' }), (e: any) => e instanceof ConflictException && code(e) === 'CLIENT_VERROUILLE' && (e.getResponse() as { message: string }).message === CLIENT_LOCK_MESSAGE);
  const after = await prisma.dossier.findUniqueOrThrow({ where: { id } });
  assert.deepEqual([after.clientId, after.natureAffaire, after.updatedAt.getTime()], [before.clientId, before.natureAffaire, before.updatedAt.getTime()], 'nothing written');
  assert.deepEqual([(await dossiers.findOne(id)).clientModifiable, (await dossiers.findOne(id)).clientVerrouMotif], [false, CLIENT_LOCK_MESSAGE]);
}

before(async () => {
  const [db] = await prisma.$queryRaw<{ db: string; port: number }[]>`SELECT current_database() AS db, inet_server_port() AS port`;
  assert.equal(db.db, 'velarium_f03_test');
  assert.equal(Number(db.port), Number(TEST_PORT));
  const [comptable, principal] = await Promise.all([user('COMPTABLE', 'comptable'), user('AVOCAT', 'principal')]);
  Object.assign(u, { comptable: comptable.id, principal: principal.id });
  [clientA, clientB, clientC] = (await Promise.all(['Client A', 'Client B', 'Client C'].map(nom => prisma.client.create({ data: { nom } })))).map(c => c.id);
  bank = (await prisma.caisse.create({ data: { nom: 'Banque DEV-06', type: 'BANCAIRE', devise: 'XOF', soldeInitial: '0.00', moyensOperation: ['VIREMENT'] } })).id;
});
after(async () => { await prisma.$disconnect(); });

test('PG — sans historique financier : changement de client autorisé, indicateur du formulaire, même client renvoyé = pas un changement', async () => {
  const id = await newDossier();
  const view: any = await dossiers.findOne(id);
  assert.deepEqual([view.clientModifiable, view.clientVerrouMotif], [true, null]);
  await change(id, clientB, { natureAffaire: 'Nouvelle nature' });
  assert.equal(await clientOf(id), clientB);
  await change(id, clientB);
  await assert.rejects(change(id, 'client-inconnu'), NotFoundException);
  assert.equal(await clientOf(id), clientB);
});

test('PG — chaque trace financière verrouille le client : facture seule, provision, mouvement, reçu, frais d’ouverture ; rien n’est écrit, message explicite', async () => {
  const withInvoice = await newDossier(); await invoice(withInvoice); await refused(withInvoice);
  const withProvision = await newDossier(); await provision(withProvision); await refused(withProvision);
  const withMovement = await newDossier();
  await prisma.mouvementFinance.create({ data: { type: 'SORTIE', montant: '10.00', categorie: 'RETRAIT', source: 'ACHAT', caisseId: bank, userId: u.comptable, dossierId: withMovement } });
  await refused(withMovement);
  const withFee = (await dossiers.create({ natureAffaire: 'Contentieux', typeDossier: 'CIVIL', statut: 'EN_COURS', clientId: clientA, avocatResponsableId: u.principal,
    montantFraisOuverture: 50000, fraisOuvertureRegles: true, caisseIdFraisOuverture: bank, moyenPaiementFraisOuverture: 'VIREMENT', datePaiementFraisOuverture: '2026-11-10' } as any, u.comptable, randomUUID()) as any).id;
  assert.ok(await prisma.fraisOuvertureDossier.count({ where: { dossierId: withFee } }) && await prisma.recuEncaissement.count({ where: { dossierId: withFee } }));
  await refused(withFee);
  // Receipt alone (rows that only a receipt links): still a financial trace.
  const withReceiptOnly = await newDossier();
  const move = await prisma.mouvementFinance.create({ data: { type: 'ENTREE', montant: '5.00', categorie: 'PROVISION', source: 'PROVISION', caisseId: bank, userId: u.comptable } });
  await prisma.recuEncaissement.create({ data: { numero: `REC-T-${randomUUID().slice(0, 8)}`, type: 'PROVISION', montant: '5.00', recuDe: 'X', compteLibelle: 'B', moyenPaiement: 'VIREMENT', objet: 'x', dossierId: withReceiptOnly, mouvementFinanceId: move.id, createdById: u.comptable } });
  await refused(withReceiptOnly);
});

test('PG — historique annulé : provision et paiement annulés verrouillent encore le client', async () => {
  const dossierId = await newDossier();
  const p = await provision(dossierId);
  await cancellations.cancel({ cible: 'PROVISION', cibleId: p.id, motif: 'Provision saisie sur le mauvais dossier' } as any, u.comptable, randomUUID());
  await refused(dossierId);
  const other = await newDossier();
  const inv = await invoice(other);
  const key = randomUUID();
  await factures.addPaiement(inv.id, { montant: 300, caisseId: bank, moyenPaiement: 'VIREMENT', datePaiement: '2026-11-20' } as any, u.comptable, key);
  await cancellations.cancel({ cible: 'PAIEMENT', cibleId: `invoice-payment-${key}`, motif: 'Règlement saisi sur la mauvaise facture' } as any, u.comptable, randomUUID());
  await refused(other);
});

test('PG — autres modifications du dossier jamais bloquées, y compris avec historique ; le client renvoyé identique est accepté', async () => {
  const id = await newDossier(); await invoice(id);
  const updated: any = await dossiers.update(id, { natureAffaire: 'Nature modifiée', juridiction: 'Tribunal X', statut: 'EN_ATTENTE' } as any, u.principal);
  assert.deepEqual([updated.natureAffaire, updated.juridiction, updated.statut], ['Nature modifiée', 'Tribunal X', 'EN_ATTENTE']);
  const same: any = await dossiers.update(id, { clientId: clientA, natureAffaire: 'Encore' } as any, u.principal);
  assert.deepEqual([same.clientId, same.natureAffaire], [clientA, 'Encore']);
});

test('PG — concurrence : changement de client contre création de facture / provision, et contre lui-même ; jamais de client changé après une trace financière', async () => {
  for (let round = 0; round < 6; round++) {
    const id = await newDossier();
    const results = await Promise.allSettled([
      change(id, clientB),
      withRetry(() => (round % 2 ? invoice(id) : provision(id))),
    ]);
    const finalClient = await clientOf(id);
    const history = (await prisma.facture.count({ where: { dossierId: id } })) + (await prisma.provision.count({ where: { dossierId: id } }));
    if (results[0].status === 'rejected') assert.equal(code((results[0] as any).reason), 'CLIENT_VERROUILLE', 'only refusal allowed for the change: ' + String((results[0] as any).reason));
    if (results[0].status === 'rejected') assert.equal(finalClient, clientA);
    // The trace was created either BEFORE the change (then the change is refused) or AFTER it (against the new client):
    // snapshots taken at creation (invoice client, movement counterparty) always equal the final client.
    if (round % 2) for (const f of await prisma.facture.findMany({ where: { dossierId: id } })) assert.equal(f.clientId, finalClient, 'invoice client = dossier client');
    else for (const m of await prisma.mouvementFinance.findMany({ where: { dossierId: id } }))
      assert.equal(m.tiers, finalClient === clientB ? 'Client B' : 'Client A', 'movement counterparty = dossier client');
    assert.ok(history <= 1);
  }
  // Competing changes on a clean dossier: all valid, final client is one of the requested ones.
  const clean = await newDossier();
  const all = await Promise.allSettled([clientB, clientC, clientB, clientC, clientB, clientC].map(c => withRetry(() => change(clean, c))));
  assert.ok(all.every(r => r.status === 'fulfilled'), JSON.stringify(all.filter(r => r.status === 'rejected')));
  assert.ok([clientB, clientC].includes(await clientOf(clean)));
});
