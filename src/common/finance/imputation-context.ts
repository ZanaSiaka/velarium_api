import { BadRequestException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import {
  BillingCash, BillingProvision, InvoiceBalanceInput, isCancelledCash, openingFeeRegularisation, openingFeeSettlement, OpeningFeeTransition,
  readInvoiceBalance, recognizedCash, resolveInvoiceStatus,
} from './billing';
import { exactMoney, readProvisionBalance } from './financial-read';

/**
 * FINANCE F04.5d.2 — everything an imputation operation needs (creation, withdrawal preview,
 * withdrawal confirmation), read in ONE SQL statement instead of the BILLING_INVOICE_INCLUDE tree
 * (~45–60 Prisma statements). The rows are mapped to the inputs of the EXISTING rules
 * (readInvoiceBalance, readProvisionBalance, recognizedCash, openingFeeRegularisation): no
 * financial rule is re-implemented here or in SQL. Active imputations only enter the calculations
 * (`active IS TRUE`); the target imputation is read whatever its state. Amounts are read as text
 * (exact decimals, never floats); timestamps as UTC ISO strings.
 */

const TS = (expr: string) => `to_char(${expr}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
/** FINANCE F04.7.2a — shared with the payment-cancellation context (same timestamp format). */
export const SQL_TIMESTAMP = TS;

/** Cash movement in the BillingCash shape (same relations as BILLING_CASH_INCLUDE that the rules use). */
function cashJson(idExpr: string, a: string): string {
  return `(SELECT json_build_object('id', ${a}."id", 'montant', ${a}."montant"::text, 'type', ${a}."type"::text,
      'source', ${a}."source"::text, 'dossierId', ${a}."dossierId",
      'caisse', (SELECT json_build_object('devise', ${a}k."devise") FROM "Caisse" ${a}k WHERE ${a}k."id" = ${a}."caisseId"),
      'paiement', (SELECT json_build_object('id', ${a}x."id") FROM "Paiement" ${a}x WHERE ${a}x."mouvementFinanceId" = ${a}."id"),
      'provision', (SELECT json_build_object('id', ${a}y."id") FROM "Provision" ${a}y WHERE ${a}y."mouvementFinanceId" = ${a}."id"),
      'fraisOuvertureDossier', (SELECT json_build_object('id', ${a}z."id") FROM "FraisOuvertureDossier" ${a}z WHERE ${a}z."mouvementFinanceId" = ${a}."id"),
      'contrePassation', (SELECT json_build_object('id', ${a}r."id", 'date', ${TS(`${a}r."date"`)}) FROM "MouvementFinance" ${a}r WHERE ${a}r."contrePasseMouvementId" = ${a}."id"))
    FROM "MouvementFinance" ${a} WHERE ${a}."id" = ${idExpr})`;
}

const activeImputationsJson = (provisionExpr: string, a: string) =>
  `COALESCE((SELECT json_agg(json_build_object('id', ${a}."id", 'factureId', ${a}."factureId", 'montant', ${a}."montant"::text)
      ORDER BY ${a}."dateImputation", ${a}."id")
    FROM "ImputationProvision" ${a} WHERE ${a}."provisionId" = ${provisionExpr} AND ${a}."active" IS TRUE), '[]'::json)`;

/** Provision in the BillingProvision shape (its own active imputations: needed by readProvisionBalance). */
function provisionJson(idExpr: string, a: string): string {
  return `(SELECT json_build_object('id', ${a}."id", 'dossierId', ${a}."dossierId", 'montant', ${a}."montant"::text, 'factureId', ${a}."factureId",
      'mouvementFinance', ${cashJson(`${a}."mouvementFinanceId"`, `${a}m`)},
      'imputations', ${activeImputationsJson(`${a}."id"`, `${a}j`)})
    FROM "Provision" ${a} WHERE ${a}."id" = ${idExpr})`;
}

export const userJsonSql = (idExpr: string, a: string) => userJson(idExpr, a);
const userJson = (idExpr: string, a: string) => `(SELECT json_build_object('id', ${a}."id", 'name', ${a}."name") FROM "User" ${a} WHERE ${a}."id" = ${idExpr})`;

const PROVISION_SQL = `(SELECT json_build_object('id', p."id", 'dossierId', p."dossierId", 'montant', p."montant"::text, 'factureId', p."factureId",
    'dossierReference', d."reference", 'dossierClientId', d."clientId",
    'mouvementFinance', ${cashJson('p."mouvementFinanceId"', 'pc')},
    'devise', (SELECT k."devise" FROM "MouvementFinance" mm JOIN "Caisse" k ON k."id" = mm."caisseId" WHERE mm."id" = p."mouvementFinanceId"),
    'recu', (SELECT json_build_object('id', r."id", 'numero', r."numero") FROM "RecuEncaissement" r WHERE r."mouvementFinanceId" = p."mouvementFinanceId"),
    'imputations', ${activeImputationsJson('p."id"', 'pj')})
  FROM "Provision" p JOIN "Dossier" d ON d."id" = p."dossierId" WHERE p."id" = $1)`;

/**
 * FINANCE F04.7.2a — invoice in the InvoiceBalanceInput shape (+ opening fee), for the invoice whose id is
 * the SQL expression `idExpr` (a bound parameter or a subquery on bound parameters, never user text).
 * Shared by the imputation context and the payment-cancellation context.
 * FINANCE F04.7.2b — `linesExpr` lets a SET-based read (every issued invoice) supply the lines from
 * one pre-aggregated join instead of one correlated scan per invoice ("LigneFacture"."factureId" has
 * no index); omitted, the SQL text is unchanged for the single-invoice contexts.
 */
export const LINES_JSON_SQL = (a: string) =>
  `json_agg(json_build_object('montant', ${a}."montant"::text, 'quantite', ${a}."quantite"::text, 'prixUnitaire', ${a}."prixUnitaire"::text, 'type', ${a}."type"::text))`;
export const invoiceJsonSql = (idExpr: string, linesExpr?: string) => `(SELECT json_build_object('id', f."id", 'numero', f."numero", 'statut', f."statut"::text, 'dossierId', f."dossierId", 'clientId', f."clientId",
    'montantHT', f."montantHT"::text, 'montantTVA', f."montantTVA"::text, 'tauxTVA', f."tauxTVA"::text, 'montantTTC', f."montantTTC"::text,
    'dateEcheance', ${TS('f."dateEcheance"')},
    'lignes', COALESCE(${linesExpr ?? `(SELECT ${LINES_JSON_SQL('l')}
      FROM "LigneFacture" l WHERE l."factureId" = f."id")`}, '[]'::json),
    'paiements', COALESCE((SELECT json_agg(json_build_object('id', pa."id", 'montant', pa."montant"::text, 'mouvementFinance', ${cashJson('pa."mouvementFinanceId"', 'pm')}))
      FROM "Paiement" pa WHERE pa."factureId" = f."id"), '[]'::json),
    'provisions', COALESCE((SELECT json_agg(json_build_object('id', lp."id")) FROM "Provision" lp WHERE lp."factureId" = f."id"), '[]'::json),
    'imputationsProvision', COALESCE((SELECT json_agg(json_build_object('id', ip."id", 'provisionId', ip."provisionId", 'montant', ip."montant"::text,
        'provision', ${provisionJson('ip."provisionId"', 'ipp')}) ORDER BY ip."dateImputation", ip."id")
      FROM "ImputationProvision" ip WHERE ip."factureId" = f."id" AND ip."active" IS TRUE), '[]'::json),
    'fraisOuvertureDossier', (SELECT json_build_object('id', fo."id", 'statut', fo."statut"::text, 'mouvementFinanceId', fo."mouvementFinanceId",
      'montant', fo."montant"::text, 'factureId', fo."factureId",
      'datePaiement', ${TS('fo."datePaiement"')}) FROM "FraisOuvertureDossier" fo WHERE fo."factureId" = f."id"))
  FROM "Facture" f WHERE f."id" = ${idExpr})`;

const INVOICE_SQL = invoiceJsonSql(`COALESCE(NULLIF($2, ''), (SELECT ti."factureId" FROM "ImputationProvision" ti WHERE ti."id" = $3))`);

const IMPUTATION_SQL = `(SELECT json_build_object('id', i."id", 'provisionId', i."provisionId", 'factureId', i."factureId", 'montant', i."montant"::text,
    'dateImputation', ${TS('i."dateImputation"')}, 'createdAt', ${TS('i."createdAt"')}, 'createdById', i."createdById", 'active', i."active",
    'dateRetrait', ${TS('i."dateRetrait"')}, 'motifRetrait', i."motifRetrait", 'retraitId', i."retraitId",
    'createdBy', ${userJson('i."createdById"', 'iu')}, 'retraitPar', ${userJson('i."retraitParId"', 'ir')})
  FROM "ImputationProvision" i WHERE i."id" = $3)`;

const CONTEXT_SQL = `SELECT ${PROVISION_SQL} AS "provision", ${INVOICE_SQL} AS "invoice", ${IMPUTATION_SQL} AS "imputation", ${userJson('$4', 'au')} AS "actor"`;

type Person = { id: string; name: string };
export type ContextProvision = Omit<BillingProvision, 'montant' | 'imputations'> & {
  montant: string; dossierReference: string; dossierClientId: string; devise: string | null;
  recu: { id: string; numero: string } | null;
  imputations: { id: string; factureId: string; montant: string }[];
};
export type ContextInvoice = Omit<InvoiceBalanceInput, 'montantTTC' | 'imputationsProvision'> & {
  numero: string; clientId: string; montantTTC: string;
  imputationsProvision: { id: string; provisionId: string; montant: string; provision: BillingProvision | null }[];
  fraisOuvertureDossier: { id: string; statut: string; mouvementFinanceId: string | null; montant: string; factureId: string | null; datePaiement: Date | null } | null;
};
export type ContextImputation = {
  id: string; provisionId: string; factureId: string; montant: string; dateImputation: Date; createdAt: Date; createdById: string;
  active: boolean | null; dateRetrait: Date | null; motifRetrait: string | null; retraitId: string | null;
  createdBy: Person | null; retraitPar: Person | null;
};
export type ImputationContext = { provision: ContextProvision | null; invoice: ContextInvoice | null; imputation: ContextImputation | null; actor: Person | null };

/** Shapes of the JSON produced by CONTEXT_SQL (timestamps as UTC ISO strings, amounts as text). */
type RawCash = Omit<BillingCash, 'contrePassation' | 'caisse'> & { caisse: { devise: string } | null; contrePassation: { id: string; date: string } | null };
type RawProvision = { id: string; dossierId: string; montant: string; factureId: string | null; mouvementFinance: RawCash | null; imputations: { id: string; factureId: string; montant: string }[] };
type RawTopProvision = RawProvision & { dossierReference: string; dossierClientId: string; devise: string | null; recu: { id: string; numero: string } | null };
export type RawContextInvoice = RawInvoice;
type RawInvoice = Omit<ContextInvoice, 'dateEcheance' | 'paiements' | 'imputationsProvision' | 'fraisOuvertureDossier'> & {
  dateEcheance: string;
  paiements: { id: string; montant: string; mouvementFinance: RawCash | null }[];
  imputationsProvision: { id: string; provisionId: string; montant: string; provision: RawProvision | null }[];
  fraisOuvertureDossier: { id: string; statut: string; mouvementFinanceId: string | null; montant: string; factureId: string | null; datePaiement: string | null } | null;
};
type RawImputation = Omit<ContextImputation, 'dateImputation' | 'createdAt' | 'dateRetrait'> & { dateImputation: string; createdAt: string; dateRetrait: string | null };

/** node-postgres returns json columns parsed; a string is parsed defensively (same as readProvisionTarget). */
export function parseJson<T>(value: unknown): T | null {
  return parse<T>(value);
}
function parse<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null;
  return (typeof value === 'string' ? JSON.parse(value) : value) as T;
}
const date = (value: string | null | undefined) => (value ? new Date(value) : null);
function toCash(row: RawCash | null): BillingCash | null {
  if (!row) return null;
  return { ...row, caisse: row.caisse ?? { devise: '' }, contrePassation: row.contrePassation ? { id: row.contrePassation.id, date: new Date(row.contrePassation.date) } : null };
}
function toProvision(row: RawProvision): BillingProvision {
  return { id: row.id, dossierId: row.dossierId, montant: row.montant, factureId: row.factureId, mouvementFinance: toCash(row.mouvementFinance), imputations: row.imputations };
}

/** FINANCE F04.7.2a — raw invoice JSON → ContextInvoice (shared by the payment-cancellation context). */
export function toContextInvoice(invoice: RawInvoice): ContextInvoice {
  return { ...invoice, dateEcheance: new Date(invoice.dateEcheance),
    paiements: invoice.paiements.map(payment => ({ id: payment.id, montant: payment.montant, mouvementFinance: toCash(payment.mouvementFinance) })),
    imputationsProvision: invoice.imputationsProvision.map(item => ({ id: item.id, provisionId: item.provisionId, montant: item.montant, provision: item.provision ? toProvision(item.provision) : null })),
    fraisOuvertureDossier: invoice.fraisOuvertureDossier ? { ...invoice.fraisOuvertureDossier, datePaiement: date(invoice.fraisOuvertureDossier.datePaiement) } : null };
}

/** One statement. `factureId` / `imputationId` may be null (creation has no imputation yet). */
export async function readImputationContext(db: Prisma.TransactionClient,
  ids: { provisionId: string; factureId: string | null; imputationId: string | null; actorId: string }): Promise<ImputationContext> {
  const [row] = await db.$queryRawUnsafe<{ provision: unknown; invoice: unknown; imputation: unknown; actor: unknown }[]>(
    CONTEXT_SQL, ids.provisionId, ids.factureId ?? '', ids.imputationId ?? '', ids.actorId);
  const provision = parse<RawTopProvision>(row.provision), invoice = parse<RawInvoice>(row.invoice), imputation = parse<RawImputation>(row.imputation);
  return {
    provision: provision ? { ...toProvision(provision), montant: provision.montant, dossierReference: provision.dossierReference, dossierClientId: provision.dossierClientId,
      devise: provision.devise ?? null, recu: provision.recu ?? null, imputations: provision.imputations } : null,
    invoice: invoice ? toContextInvoice(invoice) : null,
    imputation: imputation ? { ...imputation, dateImputation: new Date(imputation.dateImputation), createdAt: new Date(imputation.createdAt), dateRetrait: date(imputation.dateRetrait) } : null,
    actor: parse<Person>(row.actor),
  };
}

// ---------------------------------------------------------------------------------------- withdrawal

/** D4 — same bounds as a cancellation reason; also enforced by the database CHECK of F04.5d.1. */
export const IMPUTATION_WITHDRAWAL_REASON_MIN = 10;
export const IMPUTATION_WITHDRAWAL_REASON_MAX = 500;

export type WithdrawalBlockCode = 'PERMISSION' | 'IMPUTATION_RETIREE' | 'PROVISION_ANNULEE' | 'AFFECTATION_HISTORIQUE'
  | 'DONNEE_HISTORIQUE_INCOHERENTE' | 'FACTURE_AMBIGUE' | 'FRAIS_OUVERTURE_AMBIGUS';
export type WithdrawalBlock = Readonly<{ code: WithdrawalBlockCode; message: string }>;

/**
 * Single business analysis of a withdrawal, shared by the preview and the confirmation (which
 * re-reads everything under its locks). `before` / `after` use the SAME reading rules as every
 * financial reading, the "after" side simply without the target imputation.
 */
export type WithdrawalTarget = ImputationContext & { provision: ContextProvision; invoice: ContextInvoice; imputation: ContextImputation };
export function imputationWithdrawalAnalysis(ctx: WithdrawalTarget, permission: boolean) {
  const { imputation, invoice, provision } = ctx;
  const active = imputation.active === true;
  const provisionBefore = readProvisionBalance(provision);
  const provisionAfter = active ? readProvisionBalance({ ...provision, imputations: provision.imputations.filter(row => row.id !== imputation.id) }) : provisionBefore;
  const before = readInvoiceBalance(invoice);
  const after = active ? readInvoiceBalance({ ...invoice, imputationsProvision: invoice.imputationsProvision.filter(row => row.id !== imputation.id) }) : before;
  const fee: { ambiguous: boolean; transition: OpeningFeeTransition | null } = active && after.statutCalcule !== null && after.statutCalcule !== 'PAYEE'
    ? openingFeeRegularisation(invoice, before, after) : { ambiguous: false, transition: null };
  const blocks: WithdrawalBlock[] = [];
  if (!permission) blocks.push({ code: 'PERMISSION', message: 'Retrait d’imputation réservé aux utilisateurs habilités à annuler une opération financière (comptable ou responsable principal).' });
  if (!active) blocks.push({ code: 'IMPUTATION_RETIREE', message: 'Cette imputation a déjà été retirée : elle reste consultable dans l’historique.' });
  if (isCancelledCash(provision.mouvementFinance)) blocks.push({ code: 'PROVISION_ANNULEE', message: 'Cette provision a été annulée par contre-passation : sa situation doit être vérifiée avant toute nouvelle opération.' });
  if (invoice.dossierId !== provision.dossierId) blocks.push({ code: 'FACTURE_AMBIGUE', message: `La facture ${invoice.numero} n’appartient pas au dossier de la provision : retrait bloqué.` });
  if (provision.factureId !== null) blocks.push({ code: 'AFFECTATION_HISTORIQUE', message: 'Cette provision porte une ancienne affectation à une facture : la situation doit être reprise avant tout retrait.' });
  else if (!isCancelledCash(provision.mouvementFinance) && (provisionBefore.montantDisponible === null || provisionAfter.montantDisponible === null))
    blocks.push({ code: 'DONNEE_HISTORIQUE_INCOHERENTE', message: `Montants de la provision à vérifier${provisionBefore.avertissement ? ` (${provisionBefore.avertissement})` : ''} : retrait bloqué.` });
  if (active && (before.totalRegle === null || after.totalRegle === null || after.statutCalcule === null)) {
    blocks.push({ code: 'FACTURE_AMBIGUE', message: `La facture ${invoice.numero} présente une lecture historique ambiguë${before.avertissements.length ? ` (${before.avertissements[0]})` : ''} : son règlement et son statut ne peuvent pas être recalculés avec certitude, retrait de l’imputation bloqué.` });
  }
  if (fee.ambiguous) blocks.push({ code: 'FRAIS_OUVERTURE_AMBIGUS', message: `Les frais d’ouverture rattachés à la facture ${invoice.numero} sont marqués payés sans preuve qu’ils l’ont été par le règlement de cette facture : retrait de l’imputation bloqué pour ne pas modifier leur statut à tort.` });
  const feeRow = invoice.fraisOuvertureDossier;
  return {
    active, blocks, fee, before, after, provisionBefore, provisionAfter,
    figures: {
      provision: {
        id: provision.id, dossierId: provision.dossierId, dossierReference: provision.dossierReference, recuNumero: provision.recu?.numero ?? null,
        montantInitialExact: exactMoney(provision.montant),
        montantImputeAvantExact: provisionBefore.montantImpute, montantImputeApresExact: provisionAfter.montantImpute,
        disponibleAvantExact: provisionBefore.montantDisponible, disponibleApresExact: provisionAfter.montantDisponible,
        devise: provision.devise,
      },
      facture: {
        id: invoice.id, numero: invoice.numero, montantTTCExact: exactMoney(invoice.montantTTC),
        totalRegleAvantExact: before.totalRegle, totalRegleApresExact: after.totalRegle,
        resteAPayerAvantExact: before.solde, resteAPayerApresExact: after.solde,
        statutAvant: invoice.statut, statutApres: active ? after.statutCalcule : invoice.statut,
      },
      fraisOuverture: feeRow ? {
        id: feeRow.id, statutAvant: feeRow.statut, statutApres: fee.transition ? fee.transition.statutApres : feeRow.statut,
        impact: fee.transition ? 'RETOUR_A_FACTURE' as const : 'AUCUN' as const,
      } : null,
    },
    avertissements: [...new Set([...after.avertissements, ...(provisionAfter.avertissement ? [provisionAfter.avertissement] : [])])],
  };
}

export const WITHDRAWAL_CONSEQUENCES = [
  'Aucun mouvement de trésorerie : ni encaissement, ni sortie, ni contre-passation.',
  'Aucun remboursement : aucun fonds n’est restitué au client.',
  'Le reçu original de la provision reste actif et inchangé.',
  'L’imputation reste consultable dans l’historique (montant, auteur et date d’origine, auteur, date et motif du retrait).',
  'Le montant imputé est restitué au disponible de la provision ; la facture est recalculée (réglé, reste à payer, statut).',
] as const;

/** Public description of the target imputation (author identity limited to id + name). */
export function imputationSummary(imputation: ContextImputation) {
  return {
    id: imputation.id, montantExact: exactMoney(imputation.montant), dateImputation: imputation.dateImputation,
    auteurInitial: imputation.createdBy, etat: imputation.active === true ? 'ACTIVE' as const : 'RETIREE' as const,
    retrait: imputation.active === true ? null : { date: imputation.dateRetrait, motif: imputation.motifRetrait, auteur: imputation.retraitPar },
  };
}

/** Current state (used by replays: never presented as the historical result). */
export function currentImputationState(ctx: ImputationContext) {
  const provision = ctx.provision ? readProvisionBalance(ctx.provision) : null;
  const invoice = ctx.invoice ? readInvoiceBalance(ctx.invoice) : null;
  return {
    imputation: ctx.imputation ? imputationSummary(ctx.imputation) : null,
    provision: ctx.provision && provision ? { id: ctx.provision.id, montantImputeExact: provision.montantImpute, disponibleExact: provision.montantDisponible } : null,
    facture: ctx.invoice && invoice ? { id: ctx.invoice.id, statut: ctx.invoice.statut, totalRegleExact: invoice.totalRegle, resteAPayerExact: invoice.solde } : null,
  };
}

// ------------------------------------------------------------------------------------------ creation

/**
 * Creation checks (unchanged rules and messages from F04.5a, now on the single-statement context):
 * cancelled provision, dossier/client, historical allocation or unconfirmed cash, one ACTIVE
 * imputation per pair, invoice eligibility, available amount and remaining balance.
 */
export function imputationCreationAnalysis(ctx: ImputationContext, amount: Prisma.Decimal) {
  const provision = ctx.provision, invoice = ctx.invoice;
  if (!provision || !invoice) throw new NotFoundException('Provision ou facture introuvable.');
  if (isCancelledCash(provision.mouvementFinance)) throw new UnprocessableEntityException({ code: 'PROVISION_ANNULEE',
    message: 'Cette provision a été annulée par contre-passation : elle ne peut plus être imputée sur une facture.' });
  if (invoice.dossierId !== provision.dossierId || invoice.clientId !== provision.dossierClientId) throw new BadRequestException('La provision et la facture doivent appartenir au même dossier et au même client.');
  const available = readProvisionBalance(provision);
  if (available.montantDisponible === null || recognizedCash(provision.montant, provision.mouvementFinance, provision.dossierId, 'PROVISION') === null) throw new BadRequestException('Cette provision nécessite une vérification de son affectation historique ou de son encaissement avant imputation.');
  if (provision.imputations.some(row => row.factureId === invoice.id)) throw new BadRequestException('Cette provision possède déjà une imputation active sur cette facture.');
  const balance = readInvoiceBalance(invoice);
  if (!balance.reglementAutorise || balance.solde === null) throw new BadRequestException('La facture est un brouillon, déjà réglée ou présente une lecture historique ambiguë.');
  if (amount.greaterThan(available.montantDisponible) || amount.greaterThan(balance.solde)) throw new BadRequestException('Le montant dépasse la provision disponible ou le reste à payer de la facture.');
  const settled = new Prisma.Decimal(balance.totalRegle!).plus(amount);
  const status = resolveInvoiceStatus(settled.toFixed(2), new Prisma.Decimal(invoice.montantTTC).toFixed(2), invoice.dateEcheance);
  // FINANCE F04.6.1 (A1) — same opening-fee rule as a direct payment (billing.ts openingFeeSettlement).
  const feeRule = openingFeeSettlement(invoice, { statut: status, totalRegle: settled.toFixed(2) });
  return {
    status, settled, balance, available, feeRule,
    impute: new Prisma.Decimal(available.montantImpute!).plus(amount), disponible: new Prisma.Decimal(available.montantDisponible).minus(amount),
    feeToPay: feeRule.kind === 'SETTLE' ? invoice.fraisOuvertureDossier : null,
  };
}
