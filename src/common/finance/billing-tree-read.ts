import { Prisma } from '../../../generated/prisma/client';
import { BillingInvoiceRecord } from './billing';
import { parseJson, SQL_TIMESTAMP } from './imputation-context';

/**
 * FINANCE F04.7.2c — targeted reads of the invoice detail / list and of the client / dossier ledgers.
 *
 * 1. Invoice trees (factures.findOne / findAll): the API contract IS the full BILLING_INVOICE_INCLUDE tree
 *    (serializeBillingInvoice spreads every level). It is rebuilt from ONE statement with the SAME shape:
 *    every scalar of every `true` / `include` level in Prisma field order (ScalarFieldEnum), the same
 *    `select` subsets, Decimal and Date instances, the same filter (active imputations) and orders.
 *    Collections Prisma loads without orderBy come back in physical order (`ctid`), which is what its
 *    relation queries (`WHERE "fk" IN (...)`, no ORDER BY) return per parent.
 * 2. Ledgers: only the inputs of readDossierFinance and of the operations lists (no full tree).
 *
 * SET-BASED: every relation is computed ONCE for the whole scope (CTE), then joined; one-to-one relations
 * are LEFT JOINs on UNIQUE foreign keys (no row multiplication); collections are aggregated per parent.
 * The withdrawn-imputation history is NOT read here: it stays with its F04.5d reader (imputation-history.ts).
 * No correlated subquery is repeated per row — in particular on the unindexed "LigneFacture"."factureId",
 * "Facture"."dossierId" and "Dossier"."clientId", each read by one scan.
 *
 * No financial rule is evaluated here or in SQL: billing.ts / dossier-finance-read.ts stay the sources of
 * truth. Amounts are read as text and converted to Prisma.Decimal (exact); timestamps as UTC ISO text.
 */

// ------------------------------------------------------------------------------------------ models
type Spec = {
  table: string;
  fields: readonly string[];
  decimals: ReadonlySet<string>;
  dates: ReadonlySet<string>;
};
const spec = (
  table: string,
  fields: Record<string, string>,
  decimals: string[],
  dates: string[],
): Spec => ({
  table,
  fields: Object.values(fields),
  decimals: new Set(decimals),
  dates: new Set(dates),
});
/** Scalar fields in Prisma order; decimal / timestamp columns (checked against the database by the PG tests). */
export const TREE_MODELS = {
  Client: spec(
    'Client',
    Prisma.ClientScalarFieldEnum,
    [],
    ['createdAt', 'updatedAt'],
  ),
  Facture: spec(
    'Facture',
    Prisma.FactureScalarFieldEnum,
    // DEV-04.4 — tauxAffichage / tauxAffichageAt: optional indicative display currency (never an amount).
    ['montantHT', 'tauxTVA', 'montantTVA', 'montantTTC', 'tauxAffichage'],
    ['dateEmission', 'dateEcheance', 'createdAt', 'updatedAt', 'tauxAffichageAt'],
  ),
  LigneFacture: spec(
    'LigneFacture',
    Prisma.LigneFactureScalarFieldEnum,
    ['quantite', 'prixUnitaire', 'montant'],
    [],
  ),
  Paiement: spec(
    'Paiement',
    Prisma.PaiementScalarFieldEnum,
    ['montant'],
    ['datePaiement', 'createdAt'],
  ),
  MouvementFinance: spec(
    'MouvementFinance',
    Prisma.MouvementFinanceScalarFieldEnum,
    ['montant'],
    ['date', 'createdAt', 'updatedAt'],
  ),
  RecuEncaissement: spec(
    'RecuEncaissement',
    Prisma.RecuEncaissementScalarFieldEnum,
    // DEV-04.6 — tauxAffichage: frozen indicative display rate of the receipt.
    ['montant', 'tauxAffichage'],
    ['dateEmission', 'createdAt', 'updatedAt'],
  ),
  Provision: spec(
    'Provision',
    Prisma.ProvisionScalarFieldEnum,
    ['montant'],
    ['datePaiement', 'createdAt'],
  ),
  ImputationProvision: spec(
    'ImputationProvision',
    Prisma.ImputationProvisionScalarFieldEnum,
    ['montant'],
    ['dateImputation', 'createdAt', 'dateRetrait'],
  ),
  FraisOuvertureDossier: spec(
    'FraisOuvertureDossier',
    Prisma.FraisOuvertureDossierScalarFieldEnum,
    ['montant'],
    ['datePaiement', 'createdAt', 'updatedAt'],
  ),
  Dossier: spec(
    'Dossier',
    Prisma.DossierScalarFieldEnum,
    [],
    ['dateOuverture', 'dateCloture', 'createdAt', 'updatedAt', 'archivedAt'],
  ),
  Caisse: spec(
    'Caisse',
    Prisma.CaisseScalarFieldEnum,
    ['soldeInitial'],
    ['createdAt', 'updatedAt'],
  ),
  User: spec(
    'User',
    Prisma.UserScalarFieldEnum,
    [],
    ['createdAt', 'updatedAt'],
  ),
  AnnulationFinanciere: spec(
    'AnnulationFinanciere',
    Prisma.AnnulationFinanciereScalarFieldEnum,
    [],
    ['dateEffet', 'createdAt'],
  ),
} as const;
type ModelName = keyof typeof TREE_MODELS;
type FieldPick = readonly string[] | undefined;

// --------------------------------------------------------------------------------- SQL building
/** json_build_object of the model columns of alias `a` (decimals as text, timestamps as UTC ISO text) + relations. */
function object(
  model: ModelName,
  a: string,
  pick: FieldPick,
  relations: Record<string, string> = {},
) {
  const m = TREE_MODELS[model];
  const scalars = (pick ?? m.fields).map((field) => {
    const column = `${a}."${field}"`;
    return `'${field}', ${m.decimals.has(field) ? `${column}::text` : m.dates.has(field) ? SQL_TIMESTAMP(column) : column}`;
  });
  return `json_build_object(${[...scalars, ...Object.entries(relations).map(([key, sql]) => `'${key}', ${sql}`)].join(', ')})`;
}
/** Same, NULL when the LEFT JOINed row of alias `a` is absent. */
const optional = (
  model: ModelName,
  a: string,
  pick: FieldPick,
  relations?: Record<string, string>,
) =>
  `CASE WHEN ${a}."id" IS NULL THEN NULL ELSE ${object(model, a, pick, relations)} END`;
const empty = (sql: string) => `COALESCE(${sql}, '[]'::json)`;

const ID = ['id'];
const USER_PICK = ['id', 'name'];
const DOSSIER_REFERENCE_PICK = [
  'id',
  'reference',
  'type',
  'natureAffaire',
  'typeDossier',
  'statut',
];

/** What a movement carries in the two read profiles (full BILLING_CASH_INCLUDE tree / ledger inputs). */
type CashProfile = {
  cash: FieldPick;
  caisse: FieldPick;
  receipt: FieldPick;
  cancellation: FieldPick;
};
const TREE_CASH: CashProfile = {
  cash: undefined,
  caisse: ['id', 'nom', 'type', 'devise'],
  receipt: undefined,
  cancellation: ['id', 'cible', 'motif', 'dateEffet', 'createdAt'],
};
const LEDGER_CASH: CashProfile = {
  cash: [
    'id',
    'montant',
    'type',
    'source',
    'dossierId',
    'moyenPaiement',
    'description',
  ],
  caisse: ['devise'],
  receipt: ['id', 'numero', 'dateEmission', 'montant', 'type', 'dossierId'],
  cancellation: ['id', 'motif', 'dateEffet'],
};
/** CTE "cash": one JSON per movement of `ids` (BILLING_CASH_INCLUDE relations, LEFT JOINs on unique keys). */
function cashCte(ids: string, p: CashProfile) {
  return `"cash" AS (SELECT m."id", ${object('MouvementFinance', 'm', p.cash, {
    caisse: object('Caisse', 'mk', p.caisse),
    paiement: optional('Paiement', 'mp', ID),
    provision: optional('Provision', 'mv', ID),
    fraisOuvertureDossier: optional('FraisOuvertureDossier', 'mf', ID),
    recuEncaissement: optional('RecuEncaissement', 'mr', p.receipt),
    contrePassation: optional('MouvementFinance', 'mc', ['id', 'date']),
    annulationOrigine: optional('AnnulationFinanciere', 'mn', p.cancellation, {
      auteur: optional('User', 'mnu', USER_PICK),
    }),
  })} AS "j"
    FROM (SELECT DISTINCT n."id" FROM (${ids}) AS n("id") WHERE n."id" IS NOT NULL) need JOIN "MouvementFinance" m ON m."id" = need."id"
    JOIN "Caisse" mk ON mk."id" = m."caisseId"
    LEFT JOIN "Paiement" mp ON mp."mouvementFinanceId" = m."id" LEFT JOIN "Provision" mv ON mv."mouvementFinanceId" = m."id"
    LEFT JOIN "FraisOuvertureDossier" mf ON mf."mouvementFinanceId" = m."id" LEFT JOIN "RecuEncaissement" mr ON mr."mouvementFinanceId" = m."id"
    LEFT JOIN "MouvementFinance" mc ON mc."contrePasseMouvementId" = m."id"
    LEFT JOIN "AnnulationFinanciere" mn ON mn."mouvementOrigineId" = m."id" LEFT JOIN "User" mnu ON mnu."id" = mn."auteurId")`;
}

// ------------------------------------------------------------------------------------------ decoding
type Raw = Record<string, unknown>;
type Relations = Record<string, (value: unknown) => unknown>;
/** JSON → Prisma-shaped object: scalars in Prisma order (Decimal / Date restored), then relations in include order. */
function decode(
  model: ModelName,
  raw: unknown,
  relations: Relations = {},
  pick?: FieldPick,
): Raw | null {
  if (raw === null || raw === undefined) return null;
  const row = raw as Raw;
  const m = TREE_MODELS[model];
  const out: Raw = {};
  for (const field of pick ?? m.fields) {
    const value = row[field];
    out[field] =
      value === null || value === undefined
        ? null
        : m.decimals.has(field)
          ? new Prisma.Decimal(value as string)
          : m.dates.has(field)
            ? new Date(value as string)
            : value;
  }
  for (const [key, read] of Object.entries(relations))
    out[key] = read(row[key]);
  return out;
}
const list = (read: (value: unknown) => unknown) => (value: unknown) =>
  ((value as unknown[] | null) ?? []).map(read);
const decodeCash = (p: CashProfile) => (value: unknown) =>
  decode(
    'MouvementFinance',
    value,
    {
      caisse: (v) => decode('Caisse', v, {}, p.caisse),
      paiement: (v) => decode('Paiement', v, {}, ID),
      provision: (v) => decode('Provision', v, {}, ID),
      fraisOuvertureDossier: (v) => decode('FraisOuvertureDossier', v, {}, ID),
      recuEncaissement: (v) => decode('RecuEncaissement', v, {}, p.receipt),
      contrePassation: (v) => decode('MouvementFinance', v, {}, ['id', 'date']),
      annulationOrigine: (v) =>
        decode(
          'AnnulationFinanciere',
          v,
          { auteur: (u) => decode('User', u, {}, USER_PICK) },
          p.cancellation,
        ),
    },
    p.cash,
  );

// ------------------------------------------------------------------- invoice trees (findOne / findAll)
const PROVISION_DOSSIER_PICK = [...DOSSIER_REFERENCE_PICK, 'clientId'];
const PROVISION_FACTURE_PICK = ['id', 'numero', 'montantTTC'];
const IMPUTATION_FACTURE_PICK = ['id', 'numero', 'montantTTC', 'statut'];

/**
 * BILLING_INVOICE_INCLUDE trees of the invoices selected by `scope` (SQL returning "id"), set-based.
 * `select` adds columns to the final SELECT (alias f = the invoice), `order` its ORDER BY.
 */
function invoiceTreeSql(scope: string, select = '', order = '') {
  return `WITH "inv" AS (${scope}),
  "pay" AS (SELECT p.*, p.ctid AS "pos" FROM "inv" JOIN "Paiement" p ON p."factureId" = "inv"."id"),
  "imp" AS (SELECT i.*, i.ctid AS "pos" FROM "ImputationProvision" i JOIN "inv" ON "inv"."id" = i."factureId"
    WHERE i."active" IS TRUE),
  "prov" AS (SELECT v.*, v.ctid AS "pos" FROM (SELECT x."id" FROM "inv" JOIN "Provision" x ON x."factureId" = "inv"."id" UNION SELECT "provisionId" FROM "imp") need
    JOIN "Provision" v ON v."id" = need."id"),
  ${cashCte(`SELECT "mouvementFinanceId" FROM "pay" UNION ALL SELECT "mouvementFinanceId" FROM "prov"`, TREE_CASH)},
  "provImp" AS (SELECT pi."provisionId", json_agg(${object(
    'ImputationProvision',
    'pi',
    undefined,
    {
      facture: optional('Facture', 'pif', IMPUTATION_FACTURE_PICK),
      createdBy: optional('User', 'piu', USER_PICK),
    },
  )} ORDER BY pi."dateImputation", pi.ctid) AS "j"
    FROM "ImputationProvision" pi JOIN "prov" pv0 ON pv0."id" = pi."provisionId" LEFT JOIN "Facture" pif ON pif."id" = pi."factureId" LEFT JOIN "User" piu ON piu."id" = pi."createdById"
    WHERE pi."active" IS TRUE GROUP BY pi."provisionId"),
  "provJson" AS (SELECT v."id", v."factureId", v."pos", ${object(
    'Provision',
    'v',
    undefined,
    {
      dossier: optional('Dossier', 'vd', PROVISION_DOSSIER_PICK),
      facture: optional('Facture', 'vx', PROVISION_FACTURE_PICK),
      mouvementFinance: 'vc."j"',
      imputations: empty('vi."j"'),
    },
  )} AS "j"
    FROM "prov" v LEFT JOIN "Dossier" vd ON vd."id" = v."dossierId" LEFT JOIN "Facture" vx ON vx."id" = v."factureId"
    LEFT JOIN "cash" vc ON vc."id" = v."mouvementFinanceId" LEFT JOIN "provImp" vi ON vi."provisionId" = v."id"),
  "lines" AS (SELECT l."factureId", json_agg(${object('LigneFacture', 'l', undefined)} ORDER BY l.ctid) AS "j"
    FROM "inv" JOIN "LigneFacture" l ON l."factureId" = "inv"."id" GROUP BY l."factureId"),
  "payJson" AS (SELECT p."factureId", json_agg(${object('Paiement', 'p', undefined, { mouvementFinance: 'pc."j"' })} ORDER BY p."pos") AS "j"
    FROM "pay" p LEFT JOIN "cash" pc ON pc."id" = p."mouvementFinanceId" GROUP BY p."factureId"),
  "legacyJson" AS (SELECT pj."factureId", json_agg(pj."j" ORDER BY pj."pos") AS "j"
    FROM "provJson" pj WHERE pj."factureId" IN (SELECT "id" FROM "inv") GROUP BY pj."factureId"),
  "impJson" AS (SELECT i."factureId", json_agg(${object(
    'ImputationProvision',
    'i',
    undefined,
    {
      provision: 'ip."j"',
      createdBy: optional('User', 'iu', USER_PICK),
    },
  )} ORDER BY i."dateImputation", i."pos") AS "j"
    FROM "imp" i LEFT JOIN "provJson" ip ON ip."id" = i."provisionId" LEFT JOIN "User" iu ON iu."id" = i."createdById" GROUP BY i."factureId")
SELECT ${object('Facture', 'f', undefined, {
    client: optional('Client', 'fc', undefined),
    dossier: optional('Dossier', 'fd', DOSSIER_REFERENCE_PICK),
    lignes: empty('fl."j"'),
    paiements: empty('fp."j"'),
    provisions: empty('fv."j"'),
    imputationsProvision: empty('fi."j"'),
    fraisOuvertureDossier: optional('FraisOuvertureDossier', 'fo', undefined),
    // DEV-04.6 — author of the display rate (id and name only), same order as BILLING_INVOICE_INCLUDE.
    tauxAffichagePar: optional('User', 'fta', USER_PICK),
  })} AS "invoice"${select}
  FROM "Facture" f JOIN "inv" ON "inv"."id" = f."id"
  LEFT JOIN "Client" fc ON fc."id" = f."clientId" LEFT JOIN "Dossier" fd ON fd."id" = f."dossierId"
  LEFT JOIN "lines" fl ON fl."factureId" = f."id" LEFT JOIN "payJson" fp ON fp."factureId" = f."id"
  LEFT JOIN "legacyJson" fv ON fv."factureId" = f."id" LEFT JOIN "impJson" fi ON fi."factureId" = f."id"
  LEFT JOIN "FraisOuvertureDossier" fo ON fo."factureId" = f."id"
  LEFT JOIN "User" fta ON fta."id" = f."tauxAffichageParId"${order}`;
}
const decodeProvision = (value: unknown) =>
  decode('Provision', value, {
    dossier: (v) => decode('Dossier', v, {}, PROVISION_DOSSIER_PICK),
    facture: (v) => decode('Facture', v, {}, PROVISION_FACTURE_PICK),
    mouvementFinance: decodeCash(TREE_CASH),
    imputations: list((v) =>
      decode('ImputationProvision', v, {
        facture: (f) => decode('Facture', f, {}, IMPUTATION_FACTURE_PICK),
        createdBy: (u) => decode('User', u, {}, USER_PICK),
      }),
    ),
  });
const decodeInvoice = (value: unknown) =>
  decode('Facture', value, {
    client: (v) => decode('Client', v),
    dossier: (v) => decode('Dossier', v, {}, DOSSIER_REFERENCE_PICK),
    lignes: list((v) => decode('LigneFacture', v)),
    paiements: list((v) =>
      decode('Paiement', v, { mouvementFinance: decodeCash(TREE_CASH) }),
    ),
    provisions: list(decodeProvision),
    imputationsProvision: list((v) =>
      decode('ImputationProvision', v, {
        provision: decodeProvision,
        createdBy: (u) => decode('User', u, {}, USER_PICK),
      }),
    ),
    fraisOuvertureDossier: (v) => decode('FraisOuvertureDossier', v),
    tauxAffichagePar: (u) => decode('User', u, {}, USER_PICK),
  }) as unknown as BillingInvoiceRecord;

/** findAll: every invoice, or those of one dossier ($1, NULL = all), newest first (same order as before). */
export const INVOICE_LIST_SQL = invoiceTreeSql(
  `SELECT x."id" FROM "Facture" x WHERE ($1::text IS NULL OR x."dossierId" = $1)`,
  '',
  ' ORDER BY f."createdAt" DESC',
);
export async function readInvoiceTrees(
  db: Prisma.TransactionClient,
  dossierId?: string,
): Promise<BillingInvoiceRecord[]> {
  const rows = await db.$queryRawUnsafe<{ invoice: unknown }[]>(
    INVOICE_LIST_SQL,
    dossierId ?? null,
  );
  return rows.map((row) => decodeInvoice(parseJson(row.invoice)));
}
/** findOne: the invoice tree in ONE statement (the withdrawn imputations stay read by imputation-history.ts). */
export const INVOICE_TREE_SQL = invoiceTreeSql(
  `SELECT x."id" FROM "Facture" x WHERE x."id" = $1`,
);
export async function readInvoiceTree(
  db: Prisma.TransactionClient,
  id: string,
): Promise<BillingInvoiceRecord | null> {
  const [row] = await db.$queryRawUnsafe<{ invoice: unknown }[]>(
    INVOICE_TREE_SQL,
    id,
  );
  return row ? decodeInvoice(parseJson(row.invoice)) : null;
}

// ----------------------------------------------------------------------------------------- ledgers
type Person = { id: string; name: string };
/** Movement as read by readDossierFinance and the operations lists (BillingCash + payment method, label, receipt). */
export type LedgerCash = {
  id: string;
  montant: Prisma.Decimal;
  type: string;
  source: string;
  dossierId: string | null;
  moyenPaiement: string | null;
  description: string | null;
  caisse: { devise: string };
  paiement: { id: string } | null;
  provision: { id: string } | null;
  fraisOuvertureDossier: { id: string } | null;
  recuEncaissement: {
    id: string;
    numero: string;
    dateEmission: Date;
    montant: Prisma.Decimal;
    type: string;
    dossierId: string;
  } | null;
  contrePassation: { id: string; date: Date } | null;
  annulationOrigine: {
    id: string;
    motif: string;
    dateEffet: Date;
    auteur: Person;
  } | null;
};
export type LedgerPayment = {
  id: string;
  montant: Prisma.Decimal;
  datePaiement: Date;
  moyenPaiement: string | null;
  note: string | null;
  mouvementFinanceId: string | null;
  mouvementFinance: LedgerCash | null;
};
export type LedgerInvoice = {
  id: string;
  numero: string;
  statut: string;
  dateEmission: Date;
  dateEcheance: Date;
  montantHT: Prisma.Decimal;
  tauxTVA: Prisma.Decimal;
  montantTVA: Prisma.Decimal;
  montantTTC: Prisma.Decimal;
  lignes: {
    type: string;
    quantite: Prisma.Decimal;
    prixUnitaire: Prisma.Decimal;
    montant: Prisma.Decimal;
  }[];
  paiements: LedgerPayment[];
  provisions: { id: string }[];
  imputationsProvision: { provisionId: string; montant: Prisma.Decimal }[]; // active only (F04.5d)
};
export type LedgerProvision = {
  id: string;
  dossierId: string;
  montant: Prisma.Decimal;
  datePaiement: Date;
  moyenPaiement: string | null;
  note: string | null;
  mouvementFinanceId: string | null;
  factureId: string | null;
  mouvementFinance: LedgerCash | null;
  imputations: {
    id: string;
    factureId: string;
    montant: Prisma.Decimal;
    dateImputation: Date;
    createdBy: Person | null;
  }[]; // active only
};
export type LedgerFee = {
  id: string;
  montant: Prisma.Decimal;
  statut: string;
  datePaiement: Date | null;
  mouvementFinanceId: string | null;
  factureId: string | null;
  createdAt: Date;
  mouvementFinance: LedgerCash | null;
};
export type LedgerDossier = {
  id: string;
  reference: string;
  factures: LedgerInvoice[];
  provisions: LedgerProvision[];
  fraisOuverture: LedgerFee | null;
};

const LEDGER_INVOICE_PICK = [
  'id',
  'numero',
  'statut',
  'dateEmission',
  'dateEcheance',
  'montantHT',
  'tauxTVA',
  'montantTVA',
  'montantTTC',
];
const LEDGER_LINE_PICK = ['type', 'quantite', 'prixUnitaire', 'montant'];
const LEDGER_PAYMENT_PICK = [
  'id',
  'montant',
  'datePaiement',
  'moyenPaiement',
  'note',
  'mouvementFinanceId',
];
const LEDGER_PROVISION_PICK = [
  'id',
  'dossierId',
  'montant',
  'datePaiement',
  'moyenPaiement',
  'note',
  'mouvementFinanceId',
  'factureId',
];
const LEDGER_IMPUTATION_PICK = ['id', 'factureId', 'montant', 'dateImputation'];
const LEDGER_FEE_PICK = [
  'id',
  'montant',
  'statut',
  'datePaiement',
  'mouvementFinanceId',
  'factureId',
  'createdAt',
];
/**
 * Orders of the former Prisma reads (they decide the order of lists, of operations with equal dates and of
 * warnings): the client ledger loaded invoices, payments and provisions without orderBy (physical order);
 * the dossier ledger ordered invoices by dateEmission, payments and provisions by datePaiement.
 */
type LedgerOrder = { invoices: string; payments: string; provisions: string };
const CLIENT_LEDGER_ORDER: LedgerOrder = {
  invoices: 'lf."pos"',
  payments: 'lp."pos"',
  provisions: 'lv."pos"',
};
const DOSSIER_LEDGER_ORDER: LedgerOrder = {
  invoices: 'lf."dateEmission", lf."pos"',
  payments: 'lp."datePaiement", lp."pos"',
  provisions: 'lv."datePaiement", lv."pos"',
};

/**
 * One row per dossier of `dossierFilter` (condition on alias d), set-based: invoices (one scan, no index on
 * "dossierId"), their lines (one scan), payments, provisions, imputations, fees and movements each read once.
 * `extra` adds keys to the dossier JSON (alias s = the dossier scope row).
 */
function ledgerSql(
  dossierFilter: string,
  order: LedgerOrder,
  extra: Record<string, string> = {},
) {
  const extras = Object.entries(extra)
    .map(([key, sql]) => `, '${key}', ${sql}`)
    .join('');
  return `WITH "dos" AS (SELECT d."id", d."reference", d."clientId", d."createdAt", d.ctid AS "pos" FROM "Dossier" d WHERE ${dossierFilter}),
  "inv" AS (SELECT f.*, f.ctid AS "pos" FROM "dos" JOIN "Facture" f ON f."dossierId" = "dos"."id"),
  "pay" AS (SELECT p.*, p.ctid AS "pos" FROM "inv" JOIN "Paiement" p ON p."factureId" = "inv"."id"),
  "prov" AS (SELECT v.*, v.ctid AS "pos" FROM "dos" JOIN "Provision" v ON v."dossierId" = "dos"."id"),
  "fee" AS (SELECT o.* FROM "dos" JOIN "FraisOuvertureDossier" o ON o."dossierId" = "dos"."id"),
  ${cashCte(`SELECT "mouvementFinanceId" FROM "pay" UNION ALL SELECT "mouvementFinanceId" FROM "prov" UNION ALL SELECT "mouvementFinanceId" FROM "fee"`, LEDGER_CASH)},
  "lines" AS (SELECT l."factureId", json_agg(${object('LigneFacture', 'l', LEDGER_LINE_PICK)} ORDER BY l.ctid) AS "j"
    FROM "inv" JOIN "LigneFacture" l ON l."factureId" = "inv"."id" GROUP BY l."factureId"),
  "payJson" AS (SELECT lp."factureId", json_agg(${object('Paiement', 'lp', LEDGER_PAYMENT_PICK, { mouvementFinance: 'lpc."j"' })} ORDER BY ${order.payments}) AS "j"
    FROM "pay" lp LEFT JOIN "cash" lpc ON lpc."id" = lp."mouvementFinanceId" GROUP BY lp."factureId"),
  "legacy" AS (SELECT x."factureId", json_agg(json_build_object('id', x."id") ORDER BY x.ctid) AS "j"
    FROM "inv" JOIN "Provision" x ON x."factureId" = "inv"."id" GROUP BY x."factureId"),
  "impF" AS (SELECT i."factureId", json_agg(${object('ImputationProvision', 'i', ['provisionId', 'montant'])} ORDER BY i.ctid) AS "j"
    FROM "ImputationProvision" i JOIN "inv" ON "inv"."id" = i."factureId"
    WHERE i."active" IS TRUE GROUP BY i."factureId"),
  "invJson" AS (SELECT lf."dossierId", json_agg(${object(
    'Facture',
    'lf',
    LEDGER_INVOICE_PICK,
    {
      lignes: empty('ll."j"'),
      paiements: empty('lpj."j"'),
      provisions: empty('lx."j"'),
      imputationsProvision: empty('li."j"'),
    },
  )} ORDER BY ${order.invoices}) AS "j"
    FROM "inv" lf LEFT JOIN "lines" ll ON ll."factureId" = lf."id" LEFT JOIN "payJson" lpj ON lpj."factureId" = lf."id"
    LEFT JOIN "legacy" lx ON lx."factureId" = lf."id" LEFT JOIN "impF" li ON li."factureId" = lf."id" GROUP BY lf."dossierId"),
  "provImp" AS (SELECT vi."provisionId", json_agg(${object('ImputationProvision', 'vi', LEDGER_IMPUTATION_PICK, { createdBy: optional('User', 'viu', USER_PICK) })} ORDER BY vi."dateImputation", vi.ctid) AS "j"
    FROM "ImputationProvision" vi JOIN "prov" pv0 ON pv0."id" = vi."provisionId" LEFT JOIN "User" viu ON viu."id" = vi."createdById"
    WHERE vi."active" IS TRUE GROUP BY vi."provisionId"),
  "provJson" AS (SELECT lv."dossierId", json_agg(${object('Provision', 'lv', LEDGER_PROVISION_PICK, { mouvementFinance: 'lvc."j"', imputations: empty('lvi."j"') })} ORDER BY ${order.provisions}) AS "j"
    FROM "prov" lv LEFT JOIN "cash" lvc ON lvc."id" = lv."mouvementFinanceId" LEFT JOIN "provImp" lvi ON lvi."provisionId" = lv."id" GROUP BY lv."dossierId")
SELECT json_build_object('id', s."id", 'reference', s."reference", 'factures', ${empty('ij."j"')}, 'provisions', ${empty('pj."j"')},
    'fraisOuverture', ${optional('FraisOuvertureDossier', 'lo', LEDGER_FEE_PICK, { mouvementFinance: 'loc."j"' })}${extras}) AS "dossier", s."createdAt", s."pos"
  FROM "dos" s LEFT JOIN "invJson" ij ON ij."dossierId" = s."id" LEFT JOIN "provJson" pj ON pj."dossierId" = s."id"
  LEFT JOIN "fee" lo ON lo."dossierId" = s."id" LEFT JOIN "cash" loc ON loc."id" = lo."mouvementFinanceId"`;
}
const decodeLedgerCash = decodeCash(LEDGER_CASH);
function decodeLedgerDossier(value: unknown): LedgerDossier {
  const row = value as Raw;
  return {
    id: row.id as string,
    reference: row.reference as string,
    factures: list((v) =>
      decode(
        'Facture',
        v,
        {
          lignes: list((l) => decode('LigneFacture', l, {}, LEDGER_LINE_PICK)),
          paiements: list((p) =>
            decode(
              'Paiement',
              p,
              { mouvementFinance: decodeLedgerCash },
              LEDGER_PAYMENT_PICK,
            ),
          ),
          provisions: list((p) => decode('Provision', p, {}, ID)),
          imputationsProvision: list((i) =>
            decode('ImputationProvision', i, {}, ['provisionId', 'montant']),
          ),
        },
        LEDGER_INVOICE_PICK,
      ),
    )(row.factures) as unknown as LedgerInvoice[],
    provisions: list((v) =>
      decode(
        'Provision',
        v,
        {
          mouvementFinance: decodeLedgerCash,
          imputations: list((i) =>
            decode(
              'ImputationProvision',
              i,
              { createdBy: (u) => decode('User', u, {}, USER_PICK) },
              LEDGER_IMPUTATION_PICK,
            ),
          ),
        },
        LEDGER_PROVISION_PICK,
      ),
    )(row.provisions) as unknown as LedgerProvision[],
    fraisOuverture: decode(
      'FraisOuvertureDossier',
      row.fraisOuverture,
      { mouvementFinance: decodeLedgerCash },
      LEDGER_FEE_PICK,
    ) as unknown as LedgerFee | null,
  };
}

/** Client ledger: the client and ALL its dossiers (oldest first, as before) in ONE statement. */
export const CLIENT_LEDGER_SQL = `SELECT (SELECT ${object('Client', 'c', ['id', 'nom', 'email', 'telephone'])} FROM "Client" c WHERE c."id" = $1) AS "client",
  ${empty(`(SELECT json_agg(q."dossier" ORDER BY q."createdAt", q."pos") FROM (${ledgerSql('d."clientId" = $1', CLIENT_LEDGER_ORDER)}) q)`)} AS "dossiers"`;
export async function readClientLedger(
  db: Prisma.TransactionClient,
  clientId: string,
) {
  const [row] = await db.$queryRawUnsafe<
    { client: unknown; dossiers: unknown }[]
  >(CLIENT_LEDGER_SQL, clientId);
  const client = parseJson<{
    id: string;
    nom: string;
    email: string | null;
    telephone: string | null;
  }>(row?.client);
  if (!client) return null;
  return {
    client,
    dossiers: (parseJson<unknown[]>(row.dossiers) ?? []).map(
      decodeLedgerDossier,
    ),
  };
}

/** Dossier ledger: the dossier with its full client and its finance, in ONE statement (withdrawn imputations: imputation-history.ts). */
export const DOSSIER_LEDGER_SQL = `SELECT q."dossier" FROM (${ledgerSql(
  'd."id" = $1',
  DOSSIER_LEDGER_ORDER,
  {
    client: `(SELECT ${object('Client', 'dc', undefined)} FROM "Client" dc WHERE dc."id" = s."clientId")`,
  },
)}) q`;
export type ClientRecord = Prisma.ClientGetPayload<object>;
export async function readDossierLedger(
  db: Prisma.TransactionClient,
  dossierId: string,
) {
  const [row] = await db.$queryRawUnsafe<{ dossier: unknown }[]>(
    DOSSIER_LEDGER_SQL,
    dossierId,
  );
  if (!row) return null;
  const raw = parseJson<Raw>(row.dossier)!;
  return {
    ...decodeLedgerDossier(raw),
    client: decode('Client', raw.client) as unknown as ClientRecord,
  };
}

// ------------------------------------------------------------------- write circuits (F04.7.2e.1)
// The answers of the write circuits, read INSIDE their transaction (the caller passes its `tx`), in ONE statement
// each: Prisma loaded the sibling relations of these includes concurrently on the transaction connection.

/** PROVISION_RESULT_INCLUDE (provisions.service): active imputations with their invoice, movement with its
 * account and receipt. Same shapes and orders (imputations without orderBy: physical order). */
const PROVISION_RESULT_ACCOUNT_PICK = [
  'id',
  'nom',
  'type',
  'institution',
  'identifiant',
  'titulaire',
  'devise',
  'active',
];
export const PROVISION_RESULT_SQL = `SELECT ${object(
  'Provision',
  'p',
  undefined,
  {
    imputations:
      empty(`(SELECT json_agg(${object('ImputationProvision', 'pi', undefined, { facture: object('Facture', 'pif', IMPUTATION_FACTURE_PICK) })} ORDER BY pi.ctid)
    FROM "ImputationProvision" pi JOIN "Facture" pif ON pif."id" = pi."factureId"
    WHERE pi."active" IS TRUE AND pi."provisionId" = p."id")`),
    mouvementFinance: optional('MouvementFinance', 'pm', undefined, {
      caisse: object('Caisse', 'pmk', PROVISION_RESULT_ACCOUNT_PICK),
      recuEncaissement: optional('RecuEncaissement', 'pmr', undefined),
    }),
  },
)} AS "provision"
  FROM "Provision" p LEFT JOIN "MouvementFinance" pm ON pm."id" = p."mouvementFinanceId" LEFT JOIN "Caisse" pmk ON pmk."id" = pm."caisseId"
  LEFT JOIN "RecuEncaissement" pmr ON pmr."mouvementFinanceId" = pm."id"
  WHERE p."id" = $1`;
export async function readProvisionResult(
  db: Prisma.TransactionClient,
  provisionId: string,
): Promise<Record<string, unknown> | null> {
  const [row] = await db.$queryRawUnsafe<{ provision: unknown }[]>(
    PROVISION_RESULT_SQL,
    provisionId,
  );
  if (!row) return null;
  return decode('Provision', parseJson(row.provision), {
    imputations: list((v) =>
      decode('ImputationProvision', v, {
        facture: (f) => decode('Facture', f, {}, IMPUTATION_FACTURE_PICK),
      }),
    ),
    mouvementFinance: (v) =>
      decode('MouvementFinance', v, {
        caisse: (c) => decode('Caisse', c, {}, PROVISION_RESULT_ACCOUNT_PICK),
        recuEncaissement: (r) => decode('RecuEncaissement', r),
      }),
  });
}

/** TARGET_INCLUDE (finance-cancellation.service): the movement to cancel with every relation the rules read. */
const TARGET_ACCOUNT_PICK = ['id', 'nom', 'type', 'devise', 'active'];
export const CANCELLATION_TARGET_SQL = `SELECT ${object(
  'MouvementFinance',
  'm',
  undefined,
  {
    caisse: object('Caisse', 'mk', TARGET_ACCOUNT_PICK),
    caisseDestination: optional('Caisse', 'md', TARGET_ACCOUNT_PICK),
    dossier: optional('Dossier', 'mdo', ['id', 'reference']),
    paiement: optional('Paiement', 'mp', ID),
    provision: optional('Provision', 'mv', ID),
    fraisOuvertureDossier: optional('FraisOuvertureDossier', 'mf', ID),
    recuEncaissement: optional('RecuEncaissement', 'mr', ['id', 'type']),
    contrePassation: optional('MouvementFinance', 'mc', ID),
    annulationOrigine: optional('AnnulationFinanciere', 'mn', ID),
  },
)} AS "movement"
  FROM "MouvementFinance" m JOIN "Caisse" mk ON mk."id" = m."caisseId" LEFT JOIN "Caisse" md ON md."id" = m."caisseDestinationId"
  LEFT JOIN "Dossier" mdo ON mdo."id" = m."dossierId" LEFT JOIN "Paiement" mp ON mp."mouvementFinanceId" = m."id"
  LEFT JOIN "Provision" mv ON mv."mouvementFinanceId" = m."id" LEFT JOIN "FraisOuvertureDossier" mf ON mf."mouvementFinanceId" = m."id"
  LEFT JOIN "RecuEncaissement" mr ON mr."mouvementFinanceId" = m."id" LEFT JOIN "MouvementFinance" mc ON mc."contrePasseMouvementId" = m."id"
  LEFT JOIN "AnnulationFinanciere" mn ON mn."mouvementOrigineId" = m."id"
  WHERE m."id" = $1`;
export async function readCancellationTarget(
  db: Prisma.TransactionClient,
  movementId: string,
): Promise<Record<string, unknown> | null> {
  const [row] = await db.$queryRawUnsafe<{ movement: unknown }[]>(
    CANCELLATION_TARGET_SQL,
    movementId,
  );
  if (!row) return null;
  return decode('MouvementFinance', parseJson(row.movement), {
    caisse: (v) => decode('Caisse', v, {}, TARGET_ACCOUNT_PICK),
    caisseDestination: (v) => decode('Caisse', v, {}, TARGET_ACCOUNT_PICK),
    dossier: (v) => decode('Dossier', v, {}, ['id', 'reference']),
    paiement: (v) => decode('Paiement', v, {}, ID),
    provision: (v) => decode('Provision', v, {}, ID),
    fraisOuvertureDossier: (v) => decode('FraisOuvertureDossier', v, {}, ID),
    recuEncaissement: (v) => decode('RecuEncaissement', v, {}, ['id', 'type']),
    contrePassation: (v) => decode('MouvementFinance', v, {}, ID),
    annulationOrigine: (v) => decode('AnnulationFinanciere', v, {}, ID),
  });
}
