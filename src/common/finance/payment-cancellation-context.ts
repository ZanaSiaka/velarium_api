import {
  CategorieFinance,
  MoyenOperationCompte,
  Prisma,
  SourceMouvementFinance,
  TypeMouvementFinance,
} from '../../../generated/prisma/client';
import type { BillingCash } from './billing';
import {
  invoiceJsonSql,
  parseJson,
  SQL_TIMESTAMP,
  toContextInvoice,
  userJsonSql,
  type ContextInvoice,
  type RawContextInvoice,
} from './imputation-context';

/**
 * FINANCE F04.7.2a — everything the cancellation of an invoice payment needs (preview, confirmation,
 * replay), read in ONE SQL statement instead of the PAYMENT_INCLUDE / BILLING_INVOICE_INCLUDE tree
 * (63 statements for a preview, 79 for a confirmation, ~1 per relation level, partly concurrent on the
 * transaction connection). The invoice part is the SAME SQL as the imputation context (invoiceJsonSql),
 * mapped to the inputs of the EXISTING rules (readInvoiceBalance, recognizedCash,
 * openingFeeRegularisation, paymentCancellationAnalysis): no financial rule is re-implemented here or in
 * SQL. Amounts are read as text (exact decimals); timestamps as UTC ISO strings. Every one-to-one
 * relation read here is unique in the schema (Paiement / Provision / FraisOuvertureDossier /
 * RecuEncaissement.mouvementFinanceId, MouvementFinance.contrePasseMouvementId,
 * AnnulationFinanciere.mouvementOrigineId) and every collection is aggregated in its own correlated
 * subquery: no join multiplies rows, nothing can be counted twice. The account balance is NOT computed
 * here: it stays readTreasuryAccounts (unchanged rule). Values are bound parameters ($1, $2), never
 * concatenated.
 */

const account = (idExpr: string, a: string) =>
  `(SELECT json_build_object('id', ${a}."id", 'nom', ${a}."nom", 'type', ${a}."type"::text, 'devise', ${a}."devise", 'active', ${a}."active") FROM "Caisse" ${a} WHERE ${a}."id" = ${idExpr})`;
const idOf = (table: string, column: string, a: string) =>
  `(SELECT json_build_object('id', ${a}."id") FROM "${table}" ${a} WHERE ${a}."${column}" = m."id")`;

/** Original cash movement: the TARGET_INCLUDE relations used by the rules + the RESULT_MOVEMENT_SELECT fields. */
const MOVEMENT_SQL = `(SELECT json_build_object('id', m."id", 'type', m."type"::text, 'montant', m."montant"::text, 'categorie', m."categorie"::text,
    'source', m."source"::text, 'date', ${SQL_TIMESTAMP('m."date"')}, 'description', m."description", 'tiers', m."tiers",
    'moyenPaiement', m."moyenPaiement"::text, 'dossierId', m."dossierId", 'caisseId', m."caisseId", 'caisseDestinationId', m."caisseDestinationId",
    'contrePasseMouvementId', m."contrePasseMouvementId", 'annulationId', m."annulationId", 'createdAt', ${SQL_TIMESTAMP('m."createdAt"')},
    'caisse', ${account('m."caisseId"', 'mk')}, 'caisseDestination', ${account('m."caisseDestinationId"', 'md')},
    'dossier', (SELECT json_build_object('id', dd."id", 'reference', dd."reference") FROM "Dossier" dd WHERE dd."id" = m."dossierId"),
    'paiement', ${idOf('Paiement', 'mouvementFinanceId', 'mp')}, 'provision', ${idOf('Provision', 'mouvementFinanceId', 'mv')},
    'fraisOuvertureDossier', ${idOf('FraisOuvertureDossier', 'mouvementFinanceId', 'mf')}, 'recuEncaissement', (SELECT json_build_object('id', mr."id", 'type', mr."type"::text) FROM "RecuEncaissement" mr WHERE mr."mouvementFinanceId" = m."id"),
    'contrePassation', ${idOf('MouvementFinance', 'contrePasseMouvementId', 'mc')}, 'annulationOrigine', ${idOf('AnnulationFinanciere', 'mouvementOrigineId', 'ma')})
  FROM "Paiement" tp JOIN "MouvementFinance" m ON m."id" = tp."mouvementFinanceId" WHERE tp."id" = $1)`;

const PAYMENT_SQL = `(SELECT json_build_object('id', p."id", 'montant', p."montant"::text, 'factureId', p."factureId", 'mouvementFinanceId', p."mouvementFinanceId",
    'datePaiement', ${SQL_TIMESTAMP('p."datePaiement"')}, 'note', p."note", 'moyenPaiement', p."moyenPaiement"::text)
  FROM "Paiement" p WHERE p."id" = $1)`;

const DOSSIER_SQL = `(SELECT json_build_object('id', d."id", 'reference', d."reference")
  FROM "Paiement" pd JOIN "Facture" fd ON fd."id" = pd."factureId" JOIN "Dossier" d ON d."id" = fd."dossierId" WHERE pd."id" = $1)`;

/** Exported for EXPLAIN in the integration test only. */
export const PAYMENT_CANCELLATION_CONTEXT_SQL = `SELECT ${PAYMENT_SQL} AS "payment", ${MOVEMENT_SQL} AS "movement",
  ${invoiceJsonSql('(SELECT pf."factureId" FROM "Paiement" pf WHERE pf."id" = $1)')} AS "invoice",
  ${DOSSIER_SQL} AS "dossier", ${userJsonSql('$2', 'au')} AS "actor"`;

/** The account fields read for the cancellation (TARGET_INCLUDE ACCOUNT_SELECT). */
export type PaymentAccount = {
  id: string;
  nom: string;
  type: string;
  devise: string;
  active: boolean;
};
/** Original movement: what paymentCancellationAnalysis, the preview, the counter-entry and the result use. */
export type PaymentMovement = {
  id: string;
  type: TypeMouvementFinance;
  montant: Prisma.Decimal;
  categorie: CategorieFinance;
  source: SourceMouvementFinance;
  date: Date;
  description: string | null;
  tiers: string | null;
  moyenPaiement: MoyenOperationCompte | null;
  dossierId: string | null;
  caisseId: string;
  caisseDestinationId: string | null;
  contrePasseMouvementId: string | null;
  annulationId: string | null;
  createdAt: Date;
  caisse: PaymentAccount;
  caisseDestination: PaymentAccount | null;
  dossier: { id: string; reference: string } | null;
  paiement: { id: string } | null;
  provision: { id: string } | null;
  fraisOuvertureDossier: { id: string } | null;
  recuEncaissement: { id: string; type: string } | null;
  contrePassation: { id: string } | null;
  annulationOrigine: { id: string } | null;
};
/** The invoice of the context; its payments carry their id (read by the SQL, used to find the target payment). */
export type PaymentInvoice = Omit<ContextInvoice, 'paiements'> & {
  paiements: {
    id: string;
    montant: string;
    mouvementFinance: BillingCash | null;
  }[];
  dossier: { id: string; reference: string } | null;
};
/** Payment + movement + invoice: the input of paymentCancellationAnalysis (same fields as the old tree). */
export type PaymentCancellationTarget = {
  id: string;
  montant: Prisma.Decimal;
  factureId: string;
  mouvementFinanceId: string | null;
  datePaiement: Date;
  note: string | null;
  moyenPaiement: string | null;
  mouvementFinance: PaymentMovement | null;
  facture: PaymentInvoice;
};
export type PaymentCancellationContext = {
  target: PaymentCancellationTarget | null;
  actor: { id: string; name: string } | null;
};

type RawMovement = Omit<PaymentMovement, 'montant' | 'date' | 'createdAt'> & {
  montant: string;
  date: string;
  createdAt: string;
};
type RawPayment = {
  id: string;
  montant: string;
  factureId: string;
  mouvementFinanceId: string | null;
  datePaiement: string;
  note: string | null;
  moyenPaiement: string | null;
};

/** One statement: payment, original movement, invoice (balance inputs + opening fee), dossier, actor. */
export async function readPaymentCancellationContext(
  db: Prisma.TransactionClient,
  paiementId: string,
  actorId: string,
): Promise<PaymentCancellationContext> {
  const [row] = await db.$queryRawUnsafe<
    {
      payment: unknown;
      movement: unknown;
      invoice: unknown;
      dossier: unknown;
      actor: unknown;
    }[]
  >(PAYMENT_CANCELLATION_CONTEXT_SQL, paiementId, actorId);
  const payment = parseJson<RawPayment>(row.payment);
  const invoice = parseJson<RawContextInvoice>(row.invoice);
  const actor = parseJson<{ id: string; name: string }>(row.actor);
  if (!payment || !invoice) return { target: null, actor };
  const movement = parseJson<RawMovement>(row.movement);
  const mapped = toContextInvoice(invoice);
  return {
    actor,
    target: {
      id: payment.id,
      montant: new Prisma.Decimal(payment.montant),
      factureId: payment.factureId,
      mouvementFinanceId: payment.mouvementFinanceId,
      datePaiement: new Date(payment.datePaiement),
      note: payment.note,
      moyenPaiement: payment.moyenPaiement,
      mouvementFinance: movement
        ? {
            ...movement,
            montant: new Prisma.Decimal(movement.montant),
            date: new Date(movement.date),
            createdAt: new Date(movement.createdAt),
          }
        : null,
      facture: {
        ...mapped,
        paiements: mapped.paiements as PaymentInvoice['paiements'],
        dossier: parseJson<{ id: string; reference: string }>(row.dossier),
      },
    },
  };
}

/** Lock targets of a payment (account of its movement, invoice), in ONE statement before locking. */
export async function locatePayment(
  db: Prisma.TransactionClient,
  paiementId: string,
) {
  const [row] = await db.$queryRawUnsafe<
    { factureId: string; caisseId: string | null }[]
  >(
    `SELECT p."factureId", m."caisseId" FROM "Paiement" p LEFT JOIN "MouvementFinance" m ON m."id" = p."mouvementFinanceId" WHERE p."id" = $1`,
    paiementId,
  );
  return row ?? null;
}

// ------------------------------------------------------------------------------------------ result

const resultAccount = (idExpr: string, a: string) =>
  `(SELECT json_build_object('id', ${a}."id", 'nom', ${a}."nom", 'devise', ${a}."devise") FROM "Caisse" ${a} WHERE ${a}."id" = ${idExpr})`;
/** RESULT_MOVEMENT_SELECT of the cancellation service, as JSON (alias `r`). */
const resultMovement = (
  a: string,
) => `json_build_object('id', ${a}."id", 'type', ${a}."type"::text, 'montant', ${a}."montant"::text, 'categorie', ${a}."categorie"::text,
    'source', ${a}."source"::text, 'date', ${SQL_TIMESTAMP(`${a}."date"`)}, 'description', ${a}."description", 'dossierId', ${a}."dossierId",
    'caisseId', ${a}."caisseId", 'caisseDestinationId', ${a}."caisseDestinationId", 'contrePasseMouvementId', ${a}."contrePasseMouvementId",
    'annulationId', ${a}."annulationId", 'createdAt', ${SQL_TIMESTAMP(`${a}."createdAt"`)},
    'caisse', ${resultAccount(`${a}."caisseId"`, `${a}k`)}, 'caisseDestination', ${resultAccount(`${a}."caisseDestinationId"`, `${a}d`)})`;

/**
 * FINANCE F04.7.2a — the cancellation record (ANNULATION_INCLUDE: author, original movement, counter-entries)
 * in ONE statement, instead of Prisma's nested include (one statement per relation level, issued
 * concurrently on the transaction connection: 12 overlapping statements on a payment replay).
 */
export const ANNULATION_RECORD_SQL = `SELECT json_build_object('id', a."id", 'cible', a."cible"::text, 'cibleId', a."cibleId", 'motif', a."motif",
    'auteurId', a."auteurId", 'dateEffet', ${SQL_TIMESTAMP('a."dateEffet"')}, 'mouvementOrigineId', a."mouvementOrigineId",
    'createdAt', ${SQL_TIMESTAMP('a."createdAt"')}, 'auteur', ${userJsonSql('a."auteurId"', 'au')},
    'mouvementOrigine', (SELECT ${resultMovement('o')} FROM "MouvementFinance" o WHERE o."id" = a."mouvementOrigineId"),
    'contrePassations', COALESCE((SELECT json_agg(${resultMovement('c')} ORDER BY c."createdAt", c."id") FROM "MouvementFinance" c WHERE c."annulationId" = a."id"), '[]'::json)
  ) AS "record" FROM "AnnulationFinanciere" a WHERE a."id" = $1`;

export type ResultMovementRow = {
  id: string;
  type: TypeMouvementFinance;
  montant: Prisma.Decimal;
  categorie: CategorieFinance;
  source: SourceMouvementFinance;
  date: Date;
  description: string | null;
  dossierId: string | null;
  caisseId: string;
  caisseDestinationId: string | null;
  contrePasseMouvementId: string | null;
  annulationId: string | null;
  createdAt: Date;
  caisse: { id: string; nom: string; devise: string };
  caisseDestination: { id: string; nom: string; devise: string } | null;
};
export type AnnulationRecordRow = {
  id: string;
  cible: 'MOUVEMENT' | 'PAIEMENT' | 'PROVISION';
  cibleId: string;
  motif: string;
  auteurId: string;
  dateEffet: Date;
  mouvementOrigineId: string | null;
  createdAt: Date;
  auteur: { id: string; name: string };
  mouvementOrigine: ResultMovementRow | null;
  contrePassations: ResultMovementRow[];
};
type RawResultMovement = Omit<
  ResultMovementRow,
  'montant' | 'date' | 'createdAt'
> & { montant: string; date: string; createdAt: string };
const toResultMovement = (row: RawResultMovement): ResultMovementRow => ({
  ...row,
  montant: new Prisma.Decimal(row.montant),
  date: new Date(row.date),
  createdAt: new Date(row.createdAt),
});

export async function readAnnulationRecord(
  db: Prisma.TransactionClient,
  annulationId: string,
): Promise<AnnulationRecordRow | null> {
  const [row] = await db.$queryRawUnsafe<{ record: unknown }[]>(
    ANNULATION_RECORD_SQL,
    annulationId,
  );
  const raw = parseJson<
    Omit<
      AnnulationRecordRow,
      'dateEffet' | 'createdAt' | 'mouvementOrigine' | 'contrePassations'
    > & {
      dateEffet: string;
      createdAt: string;
      mouvementOrigine: RawResultMovement | null;
      contrePassations: RawResultMovement[];
    }
  >(row?.record);
  if (!raw) return null;
  return {
    ...raw,
    dateEffet: new Date(raw.dateEffet),
    createdAt: new Date(raw.createdAt),
    mouvementOrigine: raw.mouvementOrigine
      ? toResultMovement(raw.mouvementOrigine)
      : null,
    contrePassations: raw.contrePassations.map(toResultMovement),
  };
}
