import {
  Prisma,
  TypeCaisse,
  TypeMouvementFinance,
} from '../../../generated/prisma/client';
import {
  ContextInvoice,
  invoiceJsonSql,
  LINES_JSON_SQL,
  parseJson,
  RawContextInvoice,
  SQL_TIMESTAMP,
  toContextInvoice,
} from './imputation-context';

/**
 * FINANCE F04.7.2b — targeted reads of the two financial dashboards (finance.getDashboard and
 * dashboard.getSummary). Each function is ONE SQL statement replacing a Prisma include tree; the
 * rows are mapped to exactly the shapes the existing code consumed, and no financial rule is
 * re-implemented here or in SQL. Amounts are read as text (exact decimals), timestamps as UTC ISO
 * strings converted back to Date.
 */

type AccountSummary = {
  id: string;
  nom: string;
  type: TypeCaisse;
  devise: string;
};
export type RecentMovementRelations = {
  caisse: AccountSummary;
  caisseDestination: AccountSummary | null;
  user: { id: string; name: string; email: string };
  dossier: { id: string; reference: string } | null;
  contrePassation: { id: string; date: Date } | null;
  contrePasseMouvement: {
    id: string;
    type: TypeMouvementFinance;
    date: Date;
  } | null;
  annulationOrigine: {
    id: string;
    motif: string;
    createdAt: Date;
    auteur: { id: string; name: string };
  } | null;
};
type RawRelations = Omit<
  RecentMovementRelations,
  'contrePassation' | 'contrePasseMouvement' | 'annulationOrigine'
> & {
  contrePassation: { id: string; date: string } | null;
  contrePasseMouvement: {
    id: string;
    type: TypeMouvementFinance;
    date: string;
  } | null;
  annulationOrigine: {
    id: string;
    motif: string;
    createdAt: string;
    auteur: { id: string; name: string };
  } | null;
};

const account = (column: string, a: string) =>
  `(SELECT json_build_object('id', ${a}."id", 'nom', ${a}."nom", 'type', ${a}."type"::text, 'devise', ${a}."devise") FROM "Caisse" ${a} WHERE ${a}."id" = m.${column})`;

/**
 * Relations of the listed movements, with the same selections as the former include of
 * finance.getDashboard (account, destination account, author, dossier, and the F04.2 cancellation
 * fields of CANCELLATION_READ_INCLUDE). Exported for EXPLAIN in the integration tests.
 */
export const MOVEMENT_RELATIONS_SQL = `SELECT m."id",
    ${account('"caisseId"', 'k')} AS "caisse",
    ${account('"caisseDestinationId"', 'kd')} AS "caisseDestination",
    (SELECT json_build_object('id', u."id", 'name', u."name", 'email', u."email") FROM "User" u WHERE u."id" = m."userId") AS "user",
    (SELECT json_build_object('id', d."id", 'reference', d."reference") FROM "Dossier" d WHERE d."id" = m."dossierId") AS "dossier",
    (SELECT json_build_object('id', r."id", 'date', ${SQL_TIMESTAMP('r."date"')}) FROM "MouvementFinance" r WHERE r."contrePasseMouvementId" = m."id") AS "contrePassation",
    (SELECT json_build_object('id', o."id", 'type', o."type"::text, 'date', ${SQL_TIMESTAMP('o."date"')}) FROM "MouvementFinance" o WHERE o."id" = m."contrePasseMouvementId") AS "contrePasseMouvement",
    (SELECT json_build_object('id', a."id", 'motif', a."motif", 'createdAt', ${SQL_TIMESTAMP('a."createdAt"')},
        'auteur', (SELECT json_build_object('id', au."id", 'name', au."name") FROM "User" au WHERE au."id" = a."auteurId"))
      FROM "AnnulationFinanciere" a WHERE a."mouvementOrigineId" = m."id") AS "annulationOrigine"
  FROM "MouvementFinance" m WHERE m."id" = ANY($1::text[])`;

/** One statement for the relations of up to N movements (keyed by movement id). */
export async function readMovementRelations(
  db: Prisma.TransactionClient,
  ids: readonly string[],
): Promise<Map<string, RecentMovementRelations>> {
  if (!ids.length) return new Map();
  const rows = await db.$queryRawUnsafe<
    ({ id: string } & Record<keyof RawRelations, unknown>)[]
  >(MOVEMENT_RELATIONS_SQL, [...ids]);
  return new Map(
    rows.map((row) => {
      const contrePassation = parseJson<RawRelations['contrePassation']>(
        row.contrePassation,
      );
      const reversed = parseJson<RawRelations['contrePasseMouvement']>(
        row.contrePasseMouvement,
      );
      const cancellation = parseJson<RawRelations['annulationOrigine']>(
        row.annulationOrigine,
      );
      return [
        row.id,
        {
          caisse: parseJson<AccountSummary>(row.caisse)!,
          caisseDestination: parseJson<AccountSummary>(row.caisseDestination),
          user: parseJson<RawRelations['user']>(row.user)!,
          dossier: parseJson<RawRelations['dossier']>(row.dossier),
          contrePassation: contrePassation
            ? { id: contrePassation.id, date: new Date(contrePassation.date) }
            : null,
          contrePasseMouvement: reversed
            ? {
                id: reversed.id,
                type: reversed.type,
                date: new Date(reversed.date),
              }
            : null,
          annulationOrigine: cancellation
            ? {
                id: cancellation.id,
                motif: cancellation.motif,
                createdAt: new Date(cancellation.createdAt),
                auteur: cancellation.auteur,
              }
            : null,
        },
      ];
    }),
  );
}

/**
 * Issued invoices (every status except BROUILLON) in the InvoiceBalanceInput shape: the same
 * per-invoice JSON as the imputation and payment-cancellation contexts (invoiceJsonSql), i.e. exactly
 * the inputs of readInvoiceBalance, one row per invoice. It replaces the BILLING_INVOICE_INCLUDE tree,
 * which loaded the same records plus unused columns (client, author, account names, receipts...).
 */
// The lines are aggregated ONCE (hash join) and passed to invoiceJsonSql: "LigneFacture"."factureId" has no
// index, so a correlated subquery would scan every line for every invoice (quadratic with the volume).
export const ISSUED_INVOICES_SQL = `WITH "issued" AS (SELECT x."id" FROM "Facture" x WHERE x."statut" <> 'BROUILLON'),
  "lines" AS (SELECT l."factureId", ${LINES_JSON_SQL('l')} AS "lignes" FROM "LigneFacture" l JOIN "issued" i ON i."id" = l."factureId" GROUP BY l."factureId")
SELECT ${invoiceJsonSql('i."id"', 'lg."lignes"')} AS "invoice" FROM "issued" i LEFT JOIN "lines" lg ON lg."factureId" = i."id"`;

export async function readIssuedInvoices(
  db: Prisma.TransactionClient,
): Promise<ContextInvoice[]> {
  const rows =
    await db.$queryRawUnsafe<{ invoice: unknown }[]>(ISSUED_INVOICES_SQL);
  return rows.map((row) =>
    toContextInvoice(parseJson<RawContextInvoice>(row.invoice)!),
  );
}
