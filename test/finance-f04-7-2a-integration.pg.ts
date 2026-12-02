// FINANCE F04.7.2a — payment cancellation: targeted reading (one SQL statement) on a REAL PostgreSQL
// (disposable local cluster). NEVER Neon. Oracle: the OLD Prisma tree (PAYMENT_INCLUDE /
// BILLING_INVOICE_INCLUDE) is read on the SAME data and must give the same analysis, balances and fee rule.
// Run: PG_BIN=".../PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/finance-f04-7-2a-integration.pg.ts
import 'reflect-metadata';

const TEST_PORT = process.env.VELARIUM_TEST_PG_PORT ?? '54329';
const TARGET = new RegExp(
  `^postgresql://[^@/]+@127\\.0\\.0\\.1:${TEST_PORT}/velarium_f03_test$`,
);
if (!TARGET.test(process.env.DATABASE_URL ?? '')) {
  throw new Error(
    `Refused: DATABASE_URL must target the disposable local cluster 127.0.0.1:${TEST_PORT}/velarium_f03_test.`,
  );
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createInstrumentedPool, measure as measureStatements } from './helpers/instrumented-pool';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../generated/prisma/client';
import { ActivityLogService } from '../src/modules/activity-log/activity-log.service';
import { FinancePermissionService } from '../src/modules/finance/finance-permission.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import {
  FinanceCancellationService,
  paymentCancellationAnalysis,
} from '../src/modules/finance/finance-cancellation.service';
import { FinanceCancellationPermissionService } from '../src/modules/finance/finance-cancellation-permission.service';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';
import { FacturesService } from '../src/modules/factures/factures.service';
import { ProvisionsService } from '../src/modules/provisions/provisions.service';
import {
  BILLING_INVOICE_INCLUDE,
  readInvoiceBalance,
} from '../src/common/finance/billing';
import { readTreasuryAccounts } from '../src/common/finance/treasury';
import {
  PAYMENT_CANCELLATION_CONTEXT_SQL,
  readAnnulationRecord,
  readPaymentCancellationContext,
} from '../src/common/finance/payment-cancellation-context';

// Instrumented pool (FINANCE F04.7.2d: shared helper). Every statement is counted exactly once, including
// the statements sent outside a transaction through Pool.query (callback form), which the first local version
// of this suite did not count; overlaps = statements sent while the same client is still busy (pg@9 refuses them).
const instrumented = createInstrumentedPool(process.env.DATABASE_URL);
const prisma = new PrismaClient({ adapter: new PrismaPg(instrumented.pool) });
const activityLog = new ActivityLogService(prisma as any);
const financePermissions = new FinancePermissionService();
const cancellationPermissions = new FinanceCancellationPermissionService(
  prisma as any,
  financePermissions,
  new InvitationAuthorizationService(prisma as any),
);
const cancellations = new FinanceCancellationService(
  prisma as any,
  activityLog,
  cancellationPermissions,
  financePermissions,
);
const finance = new FinanceService(
  prisma as any,
  activityLog,
  financePermissions,
);
const factures = new FacturesService(prisma as any, activityLog);
const provisions = new ProvisionsService(
  prisma as any,
  financePermissions,
  cancellationPermissions,
);

const u = { comptable: '', principal: '', avocat: '' };
let clientId = '';
let bank = '';
const MOTIF = 'Règlement saisi sur la mauvaise facture';
const json = (value: unknown) => JSON.parse(JSON.stringify(value));
const account = async (nom: string, soldeInitial = '0.00', devise = 'XOF') =>
  (
    await prisma.caisse.create({
      data: {
        nom,
        type: 'BANCAIRE',
        devise,
        soldeInitial,
        moyensOperation: ['VIREMENT', 'CHEQUE'],
      },
    })
  ).id;
/**
 * TECH-07 (DEV-04.4a) — a non-XOF account can no longer be CREATED since DEV-04.3 (caisse_devise_xof_check), but the
 * cancellation analysis must still block on such legacy data (DEVISE_HISTORIQUE / DEVISES_DIFFERENTES). The row is
 * recreated as legacy data: in ONE transaction the constraint is dropped, the row inserted, and the constraint
 * restored with its EXACT definition read from pg_constraint, NOT VALID — still enforced on every new write (checked
 * after the scenarios), tolerating only this pre-existing row. Disposable test database only.
 */
const XOF_CHECK = 'caisse_devise_xof_check';
let xofCheckDefinition = '';
const legacyAccount = async (devise: 'FCFA' | 'EUR') => {
  const [constraint] = await prisma.$queryRaw<{ def: string; validated: boolean }[]>`
    SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated FROM pg_constraint
    WHERE conname = ${XOF_CHECK} AND conrelid = '"Caisse"'::regclass`;
  assert.ok(constraint, 'contrainte XOF présente');
  assert.match(constraint.def, /^CHECK \(.*devise.*'XOF'.*\)( NOT VALID)?$/);
  // Definition of DEV-04.3 as deployed (first call), kept to prove it is restored unchanged.
  xofCheckDefinition ||= constraint.def;
  assert.equal(constraint.def.replace(/ NOT VALID$/, ''), xofCheckDefinition);
  constraint.def = xofCheckDefinition;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "Caisse" DROP CONSTRAINT "${XOF_CHECK}"`);
    const id = (
      await tx.caisse.create({
        data: { nom: devise, type: 'BANCAIRE', devise, soldeInitial: '1000.00', moyensOperation: ['VIREMENT', 'CHEQUE'] },
      })
    ).id;
    await tx.$executeRawUnsafe(`ALTER TABLE "Caisse" ADD CONSTRAINT "${XOF_CHECK}" ${constraint.def} NOT VALID`);
    return id;
  });
};
const newDossier = async () =>
  (
    await prisma.dossier.create({
      data: {
        reference: `F0472A-${randomUUID().slice(0, 8)}`,
        clientId,
        avocatResponsableId: u.principal,
        natureAffaire: 'Conseil',
        typeDossier: 'CIVIL',
      },
    })
  ).id;
const newInvoice = async (dossierId: string, due = '2999-12-31', ht = 1000) =>
  (
    (await factures.create(
      {
        dossierId,
        dateEcheance: due,
        lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: ht }],
      } as any,
      u.comptable,
      randomUUID(),
    )) as any
  ).id as string;
const pay = async (factureId: string, montant: number, caisseId = bank) => {
  const key = randomUUID();
  await factures.addPaiement(
    factureId,
    {
      montant,
      caisseId,
      moyenPaiement: 'VIREMENT',
      datePaiement: '2026-11-20',
    } as any,
    u.comptable,
    key,
  );
  return `invoice-payment-${key}`;
};
const provisionOn = async (dossierId: string, montant = 600) =>
  (
    (await provisions.create(
      {
        dossierId,
        montant,
        caisseId: bank,
        moyenPaiement: 'VIREMENT',
        datePaiement: '2026-11-17',
      } as any,
      u.comptable,
      randomUUID(),
    )) as any
  ).id as string;
const impute = (provisionId: string, factureId: string, montant: number) =>
  provisions.createImputation(
    provisionId,
    { factureId, montant } as any,
    u.comptable,
    randomUUID(),
  ) as Promise<any>;
const cancel = (
  paiementId: string,
  actor = u.comptable,
  key = randomUUID(),
  motif = MOTIF,
) =>
  cancellations.cancel(
    { cible: 'PAIEMENT', cibleId: paiementId, motif } as any,
    actor,
    key,
  ) as Promise<any>;

/** OLD reading (before F04.7.2a): the Prisma tree, used here as an oracle only. */
const TARGET_INCLUDE = {
  caisse: {
    select: { id: true, nom: true, type: true, devise: true, active: true },
  },
  caisseDestination: {
    select: { id: true, nom: true, type: true, devise: true, active: true },
  },
  dossier: { select: { id: true, reference: true } },
  paiement: { select: { id: true } },
  provision: { select: { id: true } },
  fraisOuvertureDossier: { select: { id: true } },
  recuEncaissement: { select: { id: true, type: true } },
  contrePassation: { select: { id: true } },
  annulationOrigine: { select: { id: true } },
} satisfies Prisma.MouvementFinanceInclude;
const RESULT_SELECT = {
  id: true,
  type: true,
  montant: true,
  categorie: true,
  source: true,
  date: true,
  description: true,
  dossierId: true,
  caisseId: true,
  caisseDestinationId: true,
  contrePasseMouvementId: true,
  annulationId: true,
  createdAt: true,
  caisse: { select: { id: true, nom: true, devise: true } },
  caisseDestination: { select: { id: true, nom: true, devise: true } },
} as const;
const OLD_PAYMENT_INCLUDE = {
  mouvementFinance: { include: TARGET_INCLUDE },
  facture: { include: BILLING_INVOICE_INCLUDE },
} satisfies Prisma.PaiementInclude;

async function bothReadings(paiementId: string) {
  return prisma.$transaction(
    async (tx) => {
      const old: any = await tx.paiement.findUniqueOrThrow({
        where: { id: paiementId },
        include: OLD_PAYMENT_INCLUDE,
      });
      const fresh = (
        await readPaymentCancellationContext(tx, paiementId, u.comptable)
      ).target!;
      const balance = old.mouvementFinance
        ? ((await readTreasuryAccounts(tx, [old.mouvementFinance.caisseId]))[0]
            ?.solde ?? null)
        : null;
      return { old, fresh, balance };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
/** Same analysis, same balances (before / after), same fee rule, same blocks, same invoice summary inputs. */
async function assertOracle(label: string, paiementId: string) {
  const { old, fresh, balance } = await bothReadings(paiementId);
  const a = paymentCancellationAnalysis(old, balance),
    b = paymentCancellationAnalysis(fresh as any, balance);
  assert.deepEqual(json(b), json(a), `${label}: analysis`);
  assert.deepEqual(
    json(readInvoiceBalance(fresh.facture as any)),
    json(readInvoiceBalance(old.facture)),
    `${label}: invoice balance`,
  );
  assert.deepEqual(
    [
      fresh.id,
      fresh.montant.toFixed(2),
      fresh.facture.id,
      fresh.facture.numero,
      fresh.facture.statut,
      fresh.facture.dossier,
    ],
    [
      old.id,
      old.montant.toFixed(2),
      old.facture.id,
      old.facture.numero,
      old.facture.statut,
      old.facture.dossier && {
        id: old.facture.dossier.id,
        reference: old.facture.dossier.reference,
      },
    ],
    `${label}: identification (fields used: id, reference)`,
  );
  if (old.mouvementFinance) {
    const m = old.mouvementFinance,
      n = fresh.mouvementFinance!;
    assert.deepEqual(
      json({ ...n, montant: n.montant.toFixed(2) }),
      json({
        id: m.id,
        type: m.type,
        montant: m.montant.toFixed(2),
        categorie: m.categorie,
        source: m.source,
        date: m.date,
        description: m.description,
        tiers: m.tiers,
        moyenPaiement: m.moyenPaiement,
        dossierId: m.dossierId,
        caisseId: m.caisseId,
        caisseDestinationId: m.caisseDestinationId,
        contrePasseMouvementId: m.contrePasseMouvementId,
        annulationId: m.annulationId,
        createdAt: m.createdAt,
        caisse: m.caisse,
        caisseDestination: m.caisseDestination,
        dossier: m.dossier,
        paiement: m.paiement,
        provision: m.provision,
        fraisOuvertureDossier: m.fraisOuvertureDossier,
        recuEncaissement: m.recuEncaissement,
        contrePassation: m.contrePassation,
        annulationOrigine: m.annulationOrigine,
      }),
      `${label}: movement`,
    );
  } else assert.equal(fresh.mouvementFinance, null);
  const fee = old.facture.fraisOuvertureDossier;
  assert.deepEqual(
    json(
      fresh.facture.fraisOuvertureDossier && {
        id: fresh.facture.fraisOuvertureDossier.id,
        statut: fresh.facture.fraisOuvertureDossier.statut,
        mouvementFinanceId:
          fresh.facture.fraisOuvertureDossier.mouvementFinanceId,
        datePaiement: fresh.facture.fraisOuvertureDossier.datePaiement,
      },
    ),
    json(
      fee && {
        id: fee.id,
        statut: fee.statut,
        mouvementFinanceId: fee.mouvementFinanceId,
        datePaiement: fee.datePaiement,
      },
    ),
    `${label}: opening fee`,
  );
  return { analysis: a };
}
async function measure<T>(work: () => Promise<T>) {
  const { value, total, overlaps } = await measureStatements(instrumented, work);
  return { value, total, overlaps };
}

before(async () => {
  const [db] = await prisma.$queryRaw<
    { db: string }[]
  >`SELECT current_database() AS db`;
  assert.equal(db.db, 'velarium_f03_test');
  const user = (role: string, name: string) =>
    prisma.user.create({
      data: {
        name,
        email: `${name}-${randomUUID()}@f0472a.test`,
        passwordHash: 'x',
        role: role as any,
      },
    });
  u.comptable = (await user('COMPTABLE', 'comptable')).id;
  u.principal = (await user('AVOCAT', 'principal')).id;
  u.avocat = (await user('AVOCAT', 'avocat')).id;
  await prisma.invitationAuthority.create({
    data: {
      id: 'cabinet',
      principalUserId: u.principal,
      version: 1,
      designationReference: 'F04-7-2A',
    },
  });
  clientId = (await prisma.client.create({ data: { nom: 'Client F04.7.2a' } }))
    .id;
  bank = await account('Banque F04.7.2a', '1000000.00');
});
after(async () => {
  await prisma.$disconnect();
});

test('Oracle (mêmes données) : ancienne lecture arborescente = lecture ciblée — 17 situations métier', async () => {
  const cases: [string, () => Promise<string>][] = [
    ['partiel', async () => pay(await newInvoice(await newDossier()), 500)],
    ['soldant', async () => pay(await newInvoice(await newDossier()), 1180)],
    [
      'plusieurs actifs',
      async () => {
        const f = await newInvoice(await newDossier());
        await pay(f, 100);
        await pay(f, 200);
        return pay(f, 300);
      },
    ],
    [
      'règlements annulés',
      async () => {
        const f = await newInvoice(await newDossier());
        await cancel(await pay(f, 100));
        await cancel(await pay(f, 150));
        return pay(f, 400);
      },
    ],
    [
      'imputations actives',
      async () => {
        const d = await newDossier(),
          f = await newInvoice(d);
        await impute(await provisionOn(d), f, 300);
        await impute(await provisionOn(d), f, 100);
        return pay(f, 200);
      },
    ],
    [
      'imputation retirée',
      async () => {
        const d = await newDossier(),
          f = await newInvoice(d);
        const p = await provisionOn(d);
        const i = await impute(p, f, 300);
        await provisions.withdrawImputation(
          p,
          i.id,
          u.comptable,
          { motif: 'Imputation saisie sur la mauvaise facture' } as any,
          randomUUID(),
        );
        return pay(f, 200);
      },
    ],
    [
      'règlements + imputations',
      async () => {
        const d = await newDossier(),
          f = await newInvoice(d);
        await impute(await provisionOn(d), f, 250);
        await pay(f, 130);
        return pay(f, 800);
      },
    ],
    [
      'facture échue',
      async () => pay(await newInvoice(await newDossier(), '2026-01-01'), 1180),
    ],
    [
      'solde insuffisant',
      async () => {
        const poor = await account('Pauvre');
        const p = await pay(await newInvoice(await newDossier()), 1180, poor);
        await finance.createManualMouvement(
          {
            moyenPaiement: 'VIREMENT', type: 'SORTIE',
            montant: 1000,
            categorie: 'ACHAT',
            caisseId: poor,
            source: 'ACHAT',
            date: '2026-11-22',
          } as any,
          u.comptable,
          'COMPTABLE' as any,
          randomUUID(),
        );
        return p;
      },
    ],
    [
      'compte désactivé',
      async () => {
        const acc = await account('Dormant');
        const p = await pay(await newInvoice(await newDossier()), 500, acc);
        await prisma.caisse.update({
          where: { id: acc },
          data: { active: false },
        });
        return p;
      },
    ],
    ...(['FCFA', 'EUR'] as const).map(
      (devise) =>
        [
          `devise ${devise}`,
          async () => {
            const acc = await legacyAccount(devise);
            const f = await newInvoice(await newDossier());
            const dossierId = (
              await prisma.facture.findUniqueOrThrow({ where: { id: f } })
            ).dossierId;
            const move = await prisma.mouvementFinance.create({
              data: {
                type: 'ENTREE',
                montant: '200.00',
                categorie: 'PAIEMENT_FACTURE',
                source: 'PAIEMENT_FACTURE',
                caisseId: acc,
                userId: u.comptable,
                dossierId,
              },
            });
            return (
              await prisma.paiement.create({
                data: {
                  factureId: f,
                  montant: '200.00',
                  mouvementFinanceId: move.id,
                },
              })
            ).id;
          },
        ] as [string, () => Promise<string>],
    ),
    [
      'sans mouvement',
      async () =>
        (
          await prisma.paiement.create({
            data: {
              factureId: await newInvoice(await newDossier()),
              montant: '100.00',
              moyenPaiement: 'ESPECES',
            },
          })
        ).id,
    ],
    [
      'incohérent',
      async () => {
        const odd = await prisma.mouvementFinance.create({
          data: {
            type: 'ENTREE',
            montant: '100.00',
            categorie: 'DEPOT',
            source: 'AUTRE',
            caisseId: bank,
            userId: u.comptable,
          },
        });
        return (
          await prisma.paiement.create({
            data: {
              factureId: await newInvoice(await newDossier()),
              montant: '100.00',
              mouvementFinanceId: odd.id,
            },
          })
        ).id;
      },
    ],
    [
      'frais dépendants',
      async () => {
        const d = await newDossier();
        await prisma.fraisOuvertureDossier.create({
          data: { dossierId: d, montant: '100.00', statut: 'A_PAYER' },
        });
        return pay(await newInvoice(d), 1280);
      },
    ],
    [
      'frais indépendants',
      async () => {
        const d = await newDossier();
        const cash = await prisma.mouvementFinance.create({
          data: {
            type: 'ENTREE',
            montant: '50.00',
            categorie: 'FRAIS_OUVERTURE_DOSSIER',
            source: 'FRAIS_OUVERTURE_DOSSIER',
            caisseId: bank,
            userId: u.comptable,
            dossierId: d,
          },
        });
        await prisma.fraisOuvertureDossier.create({
          data: {
            dossierId: d,
            montant: '50.00',
            statut: 'PAYE',
            datePaiement: new Date('2026-11-01'),
            mouvementFinanceId: cash.id,
          },
        });
        return pay(await newInvoice(d), 1180);
      },
    ],
    [
      'frais ambigus',
      async () => {
        const d = await newDossier();
        await prisma.fraisOuvertureDossier.create({
          data: { dossierId: d, montant: '100.00', statut: 'A_PAYER' },
        });
        const f = await newInvoice(d);
        const p = await pay(f, 500);
        await prisma.fraisOuvertureDossier.updateMany({
          where: { factureId: f },
          data: { statut: 'PAYE', datePaiement: new Date('2026-11-05') },
        });
        return p;
      },
    ],
  ];
  const codes: Record<string, string[]> = {};
  for (const [label, seed] of cases)
    codes[label] = (
      await assertOracle(label, await seed())
    ).analysis.blocks.map((b) => b.code);
  assert.deepEqual(
    [
      codes['solde insuffisant'],
      codes['devise FCFA'],
      codes['devise EUR'],
      codes['sans mouvement'],
      codes['incohérent'],
      codes['frais ambigus'],
      codes['partiel'],
    ],
    [
      ['SOLDE_INSUFFISANT'],
      ['DEVISE_HISTORIQUE'],
      ['DEVISES_DIFFERENTES'],
      ['DONNEE_HISTORIQUE_INCOHERENTE'],
      ['DONNEE_HISTORIQUE_INCOHERENTE'],
      ['FRAIS_OUVERTURE_AMBIGUS'],
      [],
    ],
  );
  // TECH-07 — the XOF constraint is still in force after the legacy rows: any new non-XOF write is refused.
  const [after] = await prisma.$queryRaw<{ def: string }[]>`
    SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = ${XOF_CHECK} AND conrelid = '"Caisse"'::regclass`;
  assert.equal(after.def, `${xofCheckDefinition} NOT VALID`, 'définition DEV-04.3 rétablie à l’identique');
  for (const devise of ['FCFA', 'EUR'])
    await assert.rejects(account(`Nouveau ${devise}`, '0.00', devise), /caisse_devise_xof_check/);
  await assert.rejects(
    prisma.caisse.update({ where: { id: bank }, data: { devise: 'FCFA' } }),
    /caisse_devise_xof_check/,
  );
});

test('Aucun double comptage : 12 règlements (4 annulés) × 6 imputations (2 retirées) — totaux exacts, identiques à l’ancienne lecture et au recalcul SQL', async () => {
  const d = await newDossier(),
    f = await newInvoice(d, '2999-12-31', 200000);
  for (let i = 0; i < 12; i++) {
    const p = await pay(f, 500 + i * 0.01);
    if (i < 4) await cancel(p);
  }
  for (let i = 0; i < 6; i++) {
    const prov = await provisionOn(d, 5000);
    const imp = await impute(prov, f, 1000.05);
    if (i < 2)
      await provisions.withdrawImputation(
        prov,
        imp.id,
        u.comptable,
        { motif: 'Retrait de vérification du comptage' } as any,
        randomUUID(),
      );
  }
  const target = await pay(f, 1234.56);
  const { analysis } = await assertOracle('volumineux', target);
  const [sql] = await prisma.$queryRaw<{ paid: string; imputed: string }[]>`
    SELECT (SELECT COALESCE(sum(p."montant"), 0)::numeric(14,2)::text FROM "Paiement" p JOIN "MouvementFinance" m ON m."id" = p."mouvementFinanceId"
             WHERE p."factureId" = ${f} AND NOT EXISTS (SELECT 1 FROM "MouvementFinance" r WHERE r."contrePasseMouvementId" = m."id")) AS paid,
           (SELECT COALESCE(sum(i."montant"), 0)::numeric(14,2)::text FROM "ImputationProvision" i WHERE i."factureId" = ${f} AND i."active" IS TRUE) AS imputed`;
  assert.equal(analysis.before.totalPaiements, sql.paid);
  assert.equal(analysis.before.totalImputationsProvision, sql.imputed);
  assert.equal(
    analysis.before.totalRegle,
    new Prisma.Decimal(sql.paid).plus(sql.imputed).toFixed(2),
  );
  assert.equal(
    analysis.after.totalRegle,
    new Prisma.Decimal(sql.paid).plus(sql.imputed).minus('1234.56').toFixed(2),
    'Decimal exact, cent precision',
  );
});

test('Réponse de confirmation (construite) = réponse de rejeu (relue en base) ; nombre de requêtes et aucune requête concurrente', async () => {
  const f = await newInvoice(await newDossier());
  await pay(f, 100);
  const target = await pay(f, 700);
  const preview = await measure(() =>
    cancellations.preview('PAIEMENT', target, u.comptable),
  );
  const key = randomUUID();
  const confirmation = await measure(() => cancel(target, u.comptable, key));
  const replay = await measure(() => cancel(target, u.comptable, key));
  const { facture: _a, ...first } = json(confirmation.value);
  const { facture: _b, ...again } = json(replay.value);
  assert.deepEqual(
    first,
    again,
    'annulation, original movement, counter-entry and author identical',
  );
  assert.deepEqual(
    json(confirmation.value).facture,
    { ...json(replay.value).facture },
    'invoice state identical',
  );
  // Oracle: the single-statement record = the old Prisma include record (same data, field by field).
  const ANNULATION_INCLUDE_OLD = {
    auteur: { select: { id: true, name: true } },
    mouvementOrigine: { select: RESULT_SELECT },
    contrePassations: { select: RESULT_SELECT },
  };
  const oldRecord = await prisma.annulationFinanciere.findUniqueOrThrow({
    where: { id: json(confirmation.value).id },
    include: ANNULATION_INCLUDE_OLD as any,
  });
  const newRecord = await prisma.$transaction((tx) =>
    readAnnulationRecord(tx, json(confirmation.value).id),
  );
  assert.deepEqual(json(newRecord), json(oldRecord));
  console.log(
    `  requêtes : aperçu ${preview.total} (concurrentes ${preview.overlaps}), confirmation ${confirmation.total} (${confirmation.overlaps}), rejeu ${replay.total} (${replay.overlaps})`,
  );
  assert.ok(preview.total <= 10, `preview: ${preview.total}`);
  assert.ok(confirmation.total <= 15, `confirmation: ${confirmation.total}`);
  assert.ok(replay.total <= 15, `replay: ${replay.total}`);
  assert.equal(
    preview.overlaps + confirmation.overlaps + replay.overlaps,
    0,
    'no concurrent query on a transaction connection',
  );
  // The statement count does not grow with the number of payments / imputations.
  const d = await newDossier(),
    big = await newInvoice(d, '2999-12-31', 50000);
  for (let i = 0; i < 10; i++) await pay(big, 100 + i);
  for (let i = 0; i < 5; i++)
    await impute(await provisionOn(d, 2000), big, 300);
  const bigTarget = await pay(big, 900);
  const bigPreview = await measure(() =>
    cancellations.preview('PAIEMENT', bigTarget, u.comptable),
  );
  const bigConfirmation = await measure(() => cancel(bigTarget));
  assert.deepEqual(
    [bigPreview.total, bigConfirmation.total],
    [preview.total, confirmation.total],
  );
});

test('Concurrence : annulation simultanée avec un nouveau règlement et avec une imputation sur la même facture — état final cohérent', async () => {
  const d = await newDossier(),
    f = await newInvoice(d);
  const target = await pay(f, 500);
  const prov = await provisionOn(d, 1000);
  const results = await Promise.allSettled([
    cancel(target),
    factures.addPaiement(
      f,
      {
        montant: 300,
        caisseId: bank,
        moyenPaiement: 'VIREMENT',
        datePaiement: '2026-11-21',
      } as any,
      u.comptable,
      randomUUID(),
    ),
    impute(prov, f, 200),
  ]);
  for (const r of results)
    if (r.status === 'rejected')
      assert.ok(
        ['CONFLIT_CONCURRENCE'].includes(
          (r.reason as any)?.getResponse?.()?.code,
        ) || (r.reason as any)?.getStatus?.() === 409,
        String((r.reason as any)?.message),
      );
  const invoice: any = await factures.findOne(f);
  const recomputed = readInvoiceBalance(
    (await prisma.facture.findUniqueOrThrow({
      where: { id: f },
      include: BILLING_INVOICE_INCLUDE,
    })) as any,
  );
  assert.equal(
    invoice.statut,
    recomputed.statutCalcule,
    'stored status = recomputed status',
  );
  assert.equal(
    await prisma.annulationFinanciere.count({ where: { cibleId: target } }),
    results[0].status === 'fulfilled' ? 1 : 0,
  );
});

test(`Concurrence : 8 annulations simultanées (même clé → 1 ; clés différentes → 1, les autres 409)`, async () => {
  const same = await pay(await newInvoice(await newDossier()), 400);
  const key = randomUUID();
  const sameResults = await Promise.allSettled(
    Array.from({ length: 8 }, () => cancel(same, u.comptable, key)),
  );
  assert.equal(
    await prisma.annulationFinanciere.count({ where: { cibleId: same } }),
    1,
  );
  assert.ok(sameResults.some((r) => r.status === 'fulfilled'));
  const other = await pay(await newInvoice(await newDossier()), 400);
  const otherResults = await Promise.allSettled(
    Array.from({ length: 8 }, () => cancel(other)),
  );
  assert.equal(
    await prisma.annulationFinanciere.count({ where: { cibleId: other } }),
    1,
  );
  assert.equal(
    await prisma.mouvementFinance.count({
      where: {
        contrePasseMouvementId: (
          await prisma.paiement.findUniqueOrThrow({ where: { id: other } })
        ).mouvementFinanceId,
      },
    }),
    1,
  );
  for (const r of otherResults)
    if (r.status === 'rejected')
      assert.equal((r.reason as any).getStatus(), 409);
});

test('Échec transactionnel simulé (journal en échec) → aucune écriture partielle : ni annulation, ni contre-passation, ni statut, ni frais modifiés', async () => {
  const d = await newDossier();
  await prisma.fraisOuvertureDossier.create({
    data: { dossierId: d, montant: '100.00', statut: 'A_PAYER' },
  });
  const f = await newInvoice(d);
  const target = await pay(f, 1280);
  const before = json({
    invoice: await prisma.facture.findUniqueOrThrow({ where: { id: f } }),
    fee: await prisma.fraisOuvertureDossier.findFirst({
      where: { factureId: f },
    }),
    balance: (await finance.findCaisse(bank, 'COMPTABLE' as any)).soldeExact,
  });
  const failingLog = new ActivityLogService(prisma as any);
  // The transaction client is forwarded: every journal write stays INSIDE the cancellation transaction.
  failingLog.log = (async (params: any, db: any) => {
    if (params.action === 'ANNULATION_FINANCIERE')
      throw new Error('journal indisponible');
    return activityLog.log(params, db);
  }) as any;
  const failing = new FinanceCancellationService(
    prisma as any,
    failingLog,
    cancellationPermissions,
    financePermissions,
  );
  await assert.rejects(
    failing.cancel(
      { cible: 'PAIEMENT', cibleId: target, motif: MOTIF } as any,
      u.comptable,
      randomUUID(),
    ),
    /journal indisponible/,
  );
  const afterState = json({
    invoice: await prisma.facture.findUniqueOrThrow({ where: { id: f } }),
    fee: await prisma.fraisOuvertureDossier.findFirst({
      where: { factureId: f },
    }),
    balance: (await finance.findCaisse(bank, 'COMPTABLE' as any)).soldeExact,
  });
  assert.deepEqual(afterState, before);
  assert.equal(
    await prisma.annulationFinanciere.count({ where: { cibleId: target } }),
    0,
  );
  assert.equal(
    await prisma.activityLog.count({
      where: {
        action: 'FRAIS_OUVERTURE_REGULARISES',
        entityId: (before.fee as any).id,
      },
    }),
    0,
  );
});

test('Plan d’exécution de la lecture ciblée (EXPLAIN ANALYZE, PostgreSQL local)', async () => {
  const target = await pay(await newInvoice(await newDossier()), 300);
  const plan = await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${PAYMENT_CANCELLATION_CONTEXT_SQL}`,
    target,
    u.comptable,
  );
  const text = plan.map((row) => row['QUERY PLAN']).join('\n');
  const execution = /Execution Time: ([\d.]+) ms/.exec(text)?.[1];
  const seq = [...text.matchAll(/Seq Scan on "?(\w+)"?/g)].map((m) => m[1]);
  console.log(
    `  plan : exécution ${execution} ms ; parcours séquentiels : ${[...new Set(seq)].join(', ') || 'aucun'}`,
  );
  assert.ok(Number(execution) < 200);
});
