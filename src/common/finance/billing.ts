import { BadRequestException } from '@nestjs/common';
import { FactureStatut, Prisma } from '../../../generated/prisma/client';
import { DOSSIER_REFERENCE_SELECT } from '../dossier-projections';
import { activeImputations, exactMoney, MoneyValue, readProvisionBalance, remainingMoney, sumMoney } from './financial-read';
import { ACTIVE_IMPUTATION_WHERE } from './imputation-history';
import { serializeDisplay, serializeReceiptDisplay } from '../../modules/factures/facture-display-currency';

export const BILLING_CASH_INCLUDE = {
  caisse: { select: { id: true, nom: true, type: true, devise: true } },
  paiement: { select: { id: true } }, provision: { select: { id: true } },
  fraisOuvertureDossier: { select: { id: true } }, recuEncaissement: true,
  // FINANCE F04.4 — a cash entry neutralised by a counter-entry (contre-passation) is cancelled.
  contrePassation: { select: { id: true, date: true } },
  annulationOrigine: { select: { id: true, cible: true, motif: true, dateEffet: true, createdAt: true, auteur: { select: { id: true, name: true } } } },
} satisfies Prisma.MouvementFinanceInclude;

/**
 * FINANCE F04.4 — single rule for "cancelled cash": the movement has a counter-entry. The original
 * payment/movement rows are kept for history; every financial reading must use these helpers.
 */
export const isCancelledCash = (cash: { contrePassation?: { id: string } | null } | null | undefined) => !!cash?.contrePassation;

/** Payments still in force (cancelled ones are excluded BEFORE any amount is recognised). */
export function activeInvoicePayments<T extends { mouvementFinance: BillingCash | null }>(payments: readonly T[]): T[] {
  return payments.filter(payment => !isCancelledCash(payment.mouvementFinance));
}

/** Database form of the same rule (payments without a movement are historical, not cancelled). */
export const ACTIVE_PAYMENT_WHERE = {
  OR: [{ mouvementFinanceId: null }, { mouvementFinance: { is: { contrePassation: { is: null } } } }],
} satisfies Prisma.PaiementWhereInput;

/** Cancellation metadata exposed with a cancelled payment (null when in force). */
export function paymentCancellation(cash: Pick<BillingCash, 'contrePassation' | 'annulationOrigine'> | null | undefined) {
  if (!isCancelledCash(cash)) return null;
  const cancellation = cash!.annulationOrigine ?? null;
  return {
    contrePassationId: cash!.contrePassation!.id,
    date: cancellation?.dateEffet ?? cash!.contrePassation!.date,
    annulationId: cancellation?.id ?? null,
    motif: cancellation?.motif ?? null,
    auteur: cancellation?.auteur ?? null,
  };
}
export const BILLING_PROVISION_INCLUDE = {
  dossier: { select: { ...DOSSIER_REFERENCE_SELECT, clientId: true } },
  facture: { select: { id: true, numero: true, montantTTC: true } },
  mouvementFinance: { include: BILLING_CASH_INCLUDE },
  // FINANCE F04.5d — active imputations only: withdrawn ones are history (imputation-history.ts).
  imputations: { where: ACTIVE_IMPUTATION_WHERE, orderBy: { dateImputation: 'asc' }, include: { facture: { select: { id: true, numero: true, montantTTC: true, statut: true } }, createdBy: { select: { id: true, name: true } } } },
} satisfies Prisma.ProvisionInclude;
export const BILLING_INVOICE_INCLUDE = {
  client: true, dossier: { select: DOSSIER_REFERENCE_SELECT }, lignes: true,
  paiements: { include: { mouvementFinance: { include: BILLING_CASH_INCLUDE } } },
  provisions: { include: BILLING_PROVISION_INCLUDE },
  // FINANCE F04.5d — active imputations only (same rule as BILLING_PROVISION_INCLUDE).
  imputationsProvision: { where: ACTIVE_IMPUTATION_WHERE, orderBy: { dateImputation: 'asc' }, include: { provision: { include: BILLING_PROVISION_INCLUDE }, createdBy: { select: { id: true, name: true } } } },
  fraisOuvertureDossier: true,
  // DEV-04.6 — minimal identity of the author of the display rate (same order in billing-tree-read.ts).
  tauxAffichagePar: { select: { id: true, name: true } },
} satisfies Prisma.FactureInclude;

export type BillingCash = {
  id: string; montant: MoneyValue; type: string; source: string; dossierId: string | null;
  caisse: { devise: string }; paiement?: { id: string } | null; provision?: { id: string } | null;
  fraisOuvertureDossier?: { id: string } | null;
  recuEncaissement?: { montant: MoneyValue } | null;
  contrePassation?: { id: string; date: Date } | null;
  annulationOrigine?: { id: string; motif: string; dateEffet: Date; auteur: { id: string; name: string } } | null;
};
export type BillingProvision = {
  id: string; dossierId: string; montant: MoneyValue; factureId: string | null;
  mouvementFinance: BillingCash | null;
  facture?: { montantTTC: MoneyValue } | null;
  imputations: readonly { factureId: string; montant: MoneyValue; active?: boolean | null; facture?: { montantTTC: MoneyValue } }[];
};
export type InvoiceBalanceInput = {
  id: string; dossierId: string; statut: string; montantTTC: MoneyValue; dateEcheance: Date;
  montantHT?: MoneyValue; montantTVA?: MoneyValue; tauxTVA?: MoneyValue;
  lignes?: readonly { montant: MoneyValue; quantite: MoneyValue; prixUnitaire: MoneyValue; type?: string }[];
  paiements: readonly { montant: MoneyValue; mouvementFinance: BillingCash | null }[];
  provisions: readonly { id?: string }[];
  imputationsProvision: readonly { montant: MoneyValue; active?: boolean | null; provision: BillingProvision | null }[];
};

export function billingAmount(value: number, allowZero = false) {
  if (!Number.isFinite(value)) throw new BadRequestException('Montant invalide.');
  const amount = new Prisma.Decimal(value.toString());
  if (amount.decimalPlaces() > 2 || amount.greaterThan('999999999999.99') || (allowZero ? amount.isNegative() : !amount.greaterThan(0))) {
    throw new BadRequestException('Le montant doit respecter deux décimales et la capacité monétaire de la facture.');
  }
  return amount;
}

/**
 * Amount actually encashed for a business record, or null. FINANCE F04.4: a cancelled entry is not
 * recognised (unless `includeCancelled`, used only to describe what WAS encashed before cancelling);
 * callers that sum payments must first drop cancelled ones with activeInvoicePayments().
 */
export function recognizedCash(amount: MoneyValue, cash: BillingCash | null, dossierId: string, source: string, options: { includeCancelled?: boolean } = {}): string | null {
  const value = exactMoney(amount);
  if (!value || new Prisma.Decimal(value).isNegative() || !cash || cash.type !== 'ENTREE' || cash.source !== source || cash.dossierId !== dossierId || cash.caisse.devise !== 'XOF') return null;
  if (!options.includeCancelled && isCancelledCash(cash)) return null;
  if ([cash.paiement, cash.provision, cash.fraisOuvertureDossier].filter(Boolean).length > 1) return null;
  const cashAmount = exactMoney(cash.montant);
  return cashAmount !== null && new Prisma.Decimal(cashAmount).equals(value) ? value : null;
}

export function resolveInvoiceStatus(paid: string, ttc: string, due: Date, now = new Date()): FactureStatut {
  if (new Prisma.Decimal(paid).greaterThanOrEqualTo(ttc)) return FactureStatut.PAYEE;
  // The due day is inclusive, using the project's UTC date convention.
  if (due.toISOString().slice(0, 10) < now.toISOString().slice(0, 10)) return FactureStatut.EN_RETARD;
  return new Prisma.Decimal(paid).greaterThan(0) ? FactureStatut.PARTIELLEMENT_PAYEE : FactureStatut.ENVOYEE;
}

export function readInvoiceBalance(invoice: InvoiceBalanceInput) {
  const warnings = new Set<string>();
  const ttc = exactMoney(invoice.montantTTC);
  let integrity = ttc !== null && !new Prisma.Decimal(ttc).isNegative();
  if (invoice.lignes && invoice.montantHT !== undefined && invoice.montantTVA !== undefined) {
    const ht = exactMoney(invoice.montantHT), tax = exactMoney(invoice.montantTVA);
    const lines = sumMoney(invoice.lignes.map(row => exactMoney(row.montant)));
    if (ht === null || tax === null || lines !== ht || sumMoney([ht, tax]) !== ttc) integrity = false;
    if (invoice.lignes.some(row => exactMoney(row.montant) !== new Prisma.Decimal(row.quantite).times(row.prixUnitaire).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2))) integrity = false;
    if (invoice.tauxTVA !== undefined && invoice.lignes.every(row => row.type !== undefined)) {
      const base = sumMoney(invoice.lignes.filter(row => row.type === 'HONORAIRES').map(row => exactMoney(row.montant)));
      if (base !== null && tax !== null && new Prisma.Decimal(base).times(invoice.tauxTVA).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2) !== tax) {
        warnings.add('La TVA stockée ne se reconstitue pas depuis le typage historique des lignes ; montants conservés, qualification fiscale à vérifier.');
      }
    }
  }
  if (!integrity) warnings.add('Les montants stockés et les lignes nécessitent une vérification ; aucune réécriture historique effectuée.');
  // FINANCE F04.4 — cancelled payments are removed first: a counter-entry never makes the invoice ambiguous.
  const payments = activeInvoicePayments(invoice.paiements);
  const cancelledPayments = invoice.paiements.filter(row => isCancelledCash(row.mouvementFinance));
  const totalPaiements = sumMoney(payments.map(row => recognizedCash(row.montant, row.mouvementFinance, invoice.dossierId, 'PAIEMENT_FACTURE')));
  if (totalPaiements === null) warnings.add('Paiement historique sans encaissement ou devise confirmé, ou mouvement incohérent.');
  // FINANCE F04.5d — withdrawn imputations never count (defence in depth; reads load active rows only).
  const imputations = activeImputations(invoice.imputationsProvision);
  const applied = imputations.map(row => {
    const provision = row.provision;
    if (!provision) return null;
    const balance = readProvisionBalance(provision);
    const value = exactMoney(row.montant);
    if (provision.dossierId !== invoice.dossierId || balance.montantImpute === null || recognizedCash(provision.montant, provision.mouvementFinance, provision.dossierId, 'PROVISION') === null || value === null || new Prisma.Decimal(value).isNegative()) return null;
    return value;
  });
  const totalImputationsProvision = sumMoney(applied);
  // factureId contains no allocation amount; it cannot prove an integral allocation.
  const totalProvisionsLegacy = invoice.provisions.length ? null : '0.00';
  if (invoice.provisions.length) warnings.add('Affectation historique de provision non réconciliée : montant reconnu indisponible.');
  if (totalImputationsProvision === null) warnings.add('Une imputation ou sa provision présente une ambiguïté.');
  const ids = [...invoice.paiements.map(row => row.mouvementFinance?.id), ...imputations.map(row => row.provision?.mouvementFinance?.id)].filter((id): id is string => !!id);
  // A provision may have only one ACTIVE allocation to this invoice (unique (provisionId, factureId, active)).
  const duplicate = new Set(ids).size !== ids.length;
  if (duplicate) warnings.add('Un mouvement est utilisé plusieurs fois dans les règlements de cette facture.');
  const totalProvisions = sumMoney([totalImputationsProvision, totalProvisionsLegacy]);
  const totalRegle = integrity && !duplicate ? sumMoney([totalPaiements, totalProvisions]) : null;
  const solde = remainingMoney(ttc, totalRegle);
  const tropPercu = remainingMoney(totalRegle, ttc);
  if (tropPercu !== null && new Prisma.Decimal(tropPercu).greaterThan(0)) warnings.add('Excédent historique identifié, sans compensation ni crédit client automatique.');
  const eligible = invoice.statut !== 'BROUILLON';
  if (!eligible) warnings.add('Brouillon : exclu des créances exigibles et des nouveaux règlements.');
  if (ttc === '0.00') warnings.add('Facture à TTC nul : qualification métier à confirmer, aucun règlement positif autorisé.');
  const statutCalcule = totalRegle !== null && ttc !== null && ttc !== '0.00' && eligible ? resolveInvoiceStatus(totalRegle, ttc, invoice.dateEcheance) : null;
  if (statutCalcule && statutCalcule !== invoice.statut) warnings.add('Le statut stocké diffère de la lecture financière actuelle ; il est conservé tant qu’aucune nouvelle opération ne le met à jour.');
  return { montantTTC: ttc, totalPaiements, totalImputationsProvision, totalProvisionsLegacy, totalProvisions,
    totalRegle, solde, tropPercu, eligible, statutCalcule, totalPaiementsEnregistres: sumMoney(payments.map(row => exactMoney(row.montant))),
    // FINANCE F04.4 — cancelled payments: shown in history, never counted.
    totalPaiementsAnnules: sumMoney(cancelledPayments.map(row => exactMoney(row.montant))), nombrePaiementsAnnules: cancelledPayments.length,
    reglementAutorise: eligible && integrity && solde !== null && new Prisma.Decimal(solde).greaterThan(0) && tropPercu === '0.00', avertissements: [...warnings] };
}

export async function lockBillingRows(tx: Prisma.TransactionClient, kind: 'facture' | 'provision' | 'dossier', ids: readonly string[]) {
  const table = kind === 'facture' ? Prisma.sql`"Facture"` : kind === 'provision' ? Prisma.sql`"Provision"` : Prisma.sql`"Dossier"`;
  const ordered = [...new Set(ids)].sort();
  if (ordered.length) await tx.$queryRaw(Prisma.sql`SELECT "id" FROM ${table} WHERE "id" IN (${Prisma.join(ordered)}) ORDER BY "id" FOR UPDATE`);
}

export async function allocateBillingNumber(tx: Prisma.TransactionClient, prefix: 'FACT' | 'REC', year: number) {
  await tx.$queryRaw(Prisma.sql`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(${prefix === 'FACT' ? 726510 : 726511}::int, ${year}::int)`);
  const start = prefix + '-' + year + '-';
  const rows = prefix === 'FACT' ? await tx.facture.findMany({ where: { numero: { startsWith: start } }, select: { numero: true } })
    : await tx.recuEncaissement.findMany({ where: { numero: { startsWith: start } }, select: { numero: true } });
  let next = 1n;
  for (const row of rows) {
    const suffix = row.numero.slice(start.length);
    if (/^\d+$/.test(suffix) && BigInt(suffix) >= next) next = BigInt(suffix) + 1n;
  }
  return start + next.toString().padStart(prefix === 'FACT' ? 3 : 4, '0');
}

/**
 * FINANCE F04.4 rule, shared with F04.5 (withdrawal of a provision imputation): an opening fee marked
 * PAYE goes back to FACTURE only with proof that the settlement of THIS invoice paid it (no own cash
 * movement, invoice stored PAYEE and fully settled before). Fees paid independently are never touched;
 * a PAYE fee without that proof is ambiguous (the caller refuses the operation).
 */
export type OpeningFeeTransition = Readonly<{ id: string; statutAvant: 'PAYE'; statutApres: 'FACTURE'; datePaiementAvant: Date | null }>;
export function openingFeeRegularisation(
  invoice: { statut: string; fraisOuvertureDossier?: { id: string; statut: string; mouvementFinanceId: string | null; datePaiement: Date | null } | null },
  before: { solde: string | null },
  after: { statutCalcule: string | null },
): { ambiguous: boolean; transition: OpeningFeeTransition | null } {
  const fee = invoice.fraisOuvertureDossier;
  if (!fee || fee.statut !== 'PAYE') return { ambiguous: false, transition: null };
  const settledThroughInvoice = !fee.mouvementFinanceId && invoice.statut === 'PAYEE' && before.solde === '0.00';
  if (!settledThroughInvoice) return { ambiguous: true, transition: null };
  return { ambiguous: false, transition: after.statutCalcule !== 'PAYEE'
    ? { id: fee.id, statutAvant: 'PAYE', statutApres: 'FACTURE', datePaiementAvant: fee.datePaiement } : null };
}

/**
 * FINANCE F04.6.1 — single rule (the converse of openingFeeRegularisation) for the settlement of an
 * opening fee INTEGRATED in an invoice, used by every operation that can settle the invoice (direct
 * payment, provision imputation). The fee becomes PAYE (dated by the settling operation) only when:
 *   - it is attached to THIS invoice, has no cash movement of its own and is in status FACTURE;
 *   - the invoice carries exactly one FRAIS_OUVERTURE_DOSSIER line, of the fee amount;
 *   - the invoice is fully settled after the operation, on an unambiguous reading.
 * Otherwise the fee is NEVER modified: a fee encashed independently keeps its status and its date
 * (never overwritten), a fee already paid keeps its date, and an inconsistent historical situation is
 * reported (A_VERIFIER) instead of being repaired. No cash movement is ever created: the cash is the
 * invoice settlement itself.
 */
export type OpeningFeeSettlement =
  | Readonly<{ kind: 'SETTLE'; id: string }>
  | Readonly<{ kind: 'UNCHANGED'; reason: 'AUCUN_FRAIS' | 'FACTURE_NON_SOLDEE' | 'ENCAISSEMENT_INDEPENDANT' | 'DEJA_REGLES' }>
  | Readonly<{ kind: 'A_VERIFIER'; id: string; reason: string }>;
export function openingFeeSettlement(
  invoice: {
    id: string;
    lignes?: readonly { type?: string; montant: MoneyValue }[];
    fraisOuvertureDossier?: { id: string; statut: string; mouvementFinanceId: string | null; montant: MoneyValue; factureId?: string | null } | null;
  },
  after: { statut: string; totalRegle: string | null },
): OpeningFeeSettlement {
  const fee = invoice.fraisOuvertureDossier;
  if (!fee) return { kind: 'UNCHANGED', reason: 'AUCUN_FRAIS' };
  if (after.statut !== 'PAYEE') return { kind: 'UNCHANGED', reason: 'FACTURE_NON_SOLDEE' };
  if (fee.mouvementFinanceId) return { kind: 'UNCHANGED', reason: 'ENCAISSEMENT_INDEPENDANT' };
  if (fee.statut === 'PAYE') return { kind: 'UNCHANGED', reason: 'DEJA_REGLES' };
  const verify = (reason: string) => ({ kind: 'A_VERIFIER' as const, id: fee.id, reason });
  if (fee.statut !== 'FACTURE') return verify(`Frais d’ouverture au statut ${fee.statut} rattachés à la facture : statut non modifié.`);
  if (fee.factureId !== undefined && fee.factureId !== invoice.id) return verify('Frais d’ouverture rattachés à une autre facture : statut non modifié.');
  const feeLines = (invoice.lignes ?? []).filter(line => line.type === 'FRAIS_OUVERTURE_DOSSIER');
  const amount = exactMoney(fee.montant);
  if (!invoice.lignes || feeLines.length !== 1 || amount === null || exactMoney(feeLines[0].montant) !== amount)
    return verify('Ligne de frais d’ouverture absente, multiple ou d’un montant différent : statut non modifié.');
  if (after.totalRegle === null) return verify('Règlement de la facture non démontré : statut des frais d’ouverture non modifié.');
  return { kind: 'SETTLE', id: fee.id };
}

/** Journal summary of the rule (null when the invoice carries no opening fee). */
export const openingFeeSettlementLog = (rule: OpeningFeeSettlement) =>
  rule.kind === 'UNCHANGED' && rule.reason === 'AUCUN_FRAIS' ? null
    : rule.kind === 'SETTLE' ? { resultat: 'REGLES_VIA_FACTURE', id: rule.id }
    : rule.kind === 'A_VERIFIER' ? { resultat: 'A_VERIFIER', id: rule.id, motif: rule.reason }
    : { resultat: 'INCHANGES', motif: rule.reason };

/**
 * Receipt of a provision: amount as before + DEV-04.6 frozen display rate (exact, 6 places) and the indicative
 * equivalent of the AMOUNT ENCASHED (never of an invoice TTC). FCFA only → affichage null.
 */
function serializeReceiptCash<R extends { montant: MoneyValue }>(recu: R) {
  const display = recu as unknown as Parameters<typeof serializeReceiptDisplay>[0];
  const rate = (recu as { tauxAffichage?: Prisma.Decimal | string | null }).tauxAffichage;
  return { ...recu, montant: Number(recu.montant),
    ...(rate === undefined ? {} : { tauxAffichage: rate === null ? null : new Prisma.Decimal(rate).toFixed(6), affichage: serializeReceiptDisplay(display) }) };
}

export function serializeBillingProvision<T extends BillingProvision>(row: T) {
  const balance = readProvisionBalance(row);
  const encaissementConfirme = recognizedCash(row.montant, row.mouvementFinance, row.dossierId, 'PROVISION') !== null;
  // FINANCE F04.5 — a cancelled provision stays in the history with its cancellation metadata.
  const annule = isCancelledCash(row.mouvementFinance);
  return { ...row, montant: Number(row.montant), montantExact: exactMoney(row.montant), lectureFinanciere: balance,
    annule, annulation: paymentCancellation(row.mouvementFinance),
    encaissementConfirme, avertissements: [balance.avertissement, encaissementConfirme || annule ? null : 'Encaissement historique non confirmé par un mouvement cohérent en XOF.'].filter((value): value is string => value !== null),
    facture: row.facture ? { ...row.facture, montantTTC: Number(row.facture.montantTTC) } : null,
    imputations: row.imputations.map(item => ({ ...item, montant: Number(item.montant), montantExact: exactMoney(item.montant),
      ...(item.facture ? { facture: { ...item.facture, montantTTC: Number(item.facture.montantTTC) } } : {}) })),
    mouvementFinance: row.mouvementFinance ? { ...row.mouvementFinance, montant: Number(row.mouvementFinance.montant),
      recuEncaissement: row.mouvementFinance.recuEncaissement ? serializeReceiptCash(row.mouvementFinance.recuEncaissement) : null } : null,
    montantImpute: balance.montantImpute === null ? null : Number(balance.montantImpute),
    montantDisponible: balance.montantDisponible === null ? null : Number(balance.montantDisponible) };
}

export type BillingInvoiceRecord = Prisma.FactureGetPayload<{ include: typeof BILLING_INVOICE_INCLUDE }>;
export function serializeBillingInvoice(row: BillingInvoiceRecord) {
  const montants = readInvoiceBalance(row);
  const numeric = (value: string | null) => value === null ? null : Number(value);
  return { ...row, montantHT: row.montantHT.toNumber(), montantTVA: row.montantTVA.toNumber(), montantTTC: row.montantTTC.toNumber(), tauxTVA: row.tauxTVA.toNumber(),
    montantHTExact: row.montantHT.toFixed(2), montantTVAExact: row.montantTVA.toFixed(2), montantTTCExact: row.montantTTC.toFixed(2),
    lignes: row.lignes.map(line => ({ ...line, quantite: line.quantite.toNumber(), prixUnitaire: line.prixUnitaire.toNumber(), montant: line.montant.toNumber(), montantExact: line.montant.toFixed(2) })),
    // FINANCE F04.4 — every payment stays in the history; cancelled ones carry `annule` + metadata.
    paiements: row.paiements.map(payment => ({ ...payment, montant: payment.montant.toNumber(), montantExact: payment.montant.toFixed(2),
      annule: isCancelledCash(payment.mouvementFinance), annulation: paymentCancellation(payment.mouvementFinance) })),
    provisions: row.provisions.map(serializeBillingProvision),
    imputationsProvision: row.imputationsProvision.map(item => ({ ...item, montant: item.montant.toNumber(), montantExact: item.montant.toFixed(2), provision: serializeBillingProvision(item.provision) })),
    totalPaiements: numeric(montants.totalPaiements), totalImputationsProvision: numeric(montants.totalImputationsProvision), totalProvisionsLegacy: numeric(montants.totalProvisionsLegacy),
    totalProvisions: numeric(montants.totalProvisions), totalRegle: numeric(montants.totalRegle), solde: numeric(montants.solde), tropPercu: numeric(montants.tropPercu),
    montants, avertissements: montants.avertissements, reglementAutorise: montants.reglementAutorise,
    // DEV-04.4 — indicative display currency only (exact text, 6 places); never part of any amount above.
    tauxAffichage: row.tauxAffichage === null ? null : row.tauxAffichage.toFixed(6), affichage: serializeDisplay(row) };
}
