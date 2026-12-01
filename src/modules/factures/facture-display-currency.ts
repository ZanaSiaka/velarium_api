import { BadRequestException } from '@nestjs/common';
import { DeviseAffichage, Prisma, SourceTauxAffichage } from '../../../generated/prisma/client';

/**
 * DEV-04.4 — optional DISPLAY currency of an invoice (EUR / USD). Purely indicative:
 * - XOF remains the ONLY accounting currency (caisse_devise_xof_check): no amount, payment, provision,
 *   balance, outstanding amount or aggregate is ever converted, stored or computed in EUR / USD;
 * - rate = number of XOF for 1 foreign unit, exact Decimal with at most 6 decimal places, strictly positive;
 * - equivalent = TTC (XOF) / rate, computed with Decimal, rounded HALF UP to 2 decimals, never stored.
 * Future receipts must COPY the rate in their own columns at issue time (never reference the invoice
 * rate), so that a later invoice correction never changes a historical receipt.
 */
export const DISPLAY_CURRENCIES: readonly DeviseAffichage[] = [DeviseAffichage.EUR, DeviseAffichage.USD];
/** Exact decimal text: up to 12 integer digits (Decimal(18,6)) and up to 6 decimal places, no sign, no exponent. */
export const DISPLAY_RATE_FORMAT = /^\d{1,12}(\.\d{1,6})?$/;
export const DISPLAY_RATE_MESSAGE = 'Taux d’affichage invalide : nombre de XOF pour 1 unité, strictement positif, 6 décimales au plus.';

export type DisplaySetting = { devise: DeviseAffichage; taux: Prisma.Decimal } | null;

/** Parses a rate received as a decimal string or a JSON number; refuses zero, negative, exponent and > 6 places. */
export function parseDisplayRate(value: unknown): Prisma.Decimal {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!DISPLAY_RATE_FORMAT.test(text)) throw new BadRequestException(DISPLAY_RATE_MESSAGE);
  const rate = new Prisma.Decimal(text);
  if (!rate.greaterThan(0)) throw new BadRequestException(DISPLAY_RATE_MESSAGE);
  return rate;
}

/**
 * Normalised display setting of a request: both absent → null (XOF only); currency + rate → setting.
 * A currency without rate, a rate without currency or an unknown currency is refused (never guessed).
 */
export function displaySetting(devise: unknown, taux: unknown): DisplaySetting {
  const hasDevise = devise !== undefined && devise !== null && devise !== '';
  const hasTaux = taux !== undefined && taux !== null && taux !== '';
  if (!hasDevise && !hasTaux) return null;
  if (!hasDevise) throw new BadRequestException('Un taux d’affichage exige une devise d’affichage (EUR ou USD).');
  if (!DISPLAY_CURRENCIES.includes(devise as DeviseAffichage)) throw new BadRequestException('Devise d’affichage invalide : EUR ou USD uniquement (XOF est la devise comptable).');
  if (!hasTaux) throw new BadRequestException('Une devise d’affichage exige un taux (nombre de XOF pour 1 unité).');
  return { devise: devise as DeviseAffichage, taux: parseDisplayRate(taux) };
}

/** Indicative equivalent of an XOF amount: amount / rate, HALF UP, 2 decimals (exact text). */
export function displayEquivalent(amountXof: Prisma.Decimal | string, rate: Prisma.Decimal | string): string {
  return new Prisma.Decimal(amountXof).div(new Prisma.Decimal(rate)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2);
}

/** Same setting (currency and exact rate) — used by the idempotency comparisons. */
export function sameDisplay(stored: { deviseAffichage: DeviseAffichage | null; tauxAffichage: Prisma.Decimal | null }, requested: DisplaySetting): boolean {
  if (!requested) return stored.deviseAffichage === null && stored.tauxAffichage === null;
  return stored.deviseAffichage === requested.devise && !!stored.tauxAffichage && new Prisma.Decimal(stored.tauxAffichage).equals(requested.taux);
}

/** DEV-04.6 — mandatory mention, identical on every screen, printed invoice and receipt. */
export const DISPLAY_MENTION = 'Conversion indicative. Seul le montant en FCFA fait foi.';

type DisplayRow = {
  montantTTC: Prisma.Decimal; deviseAffichage: DeviseAffichage | null; tauxAffichage: Prisma.Decimal | null; tauxAffichageAt: Date | null; tauxAffichageParId: string | null;
  /** DEV-04.6 — minimal identity of the author of the current rate (read with the invoice, no other call). */
  tauxAffichagePar?: { id: string; name: string } | null;
};

/** Read-model block of an invoice: null when XOF only. Never used by any accounting computation. */
export function serializeDisplay(row: DisplayRow) {
  if (!row.deviseAffichage || !row.tauxAffichage) return null;
  return {
    indicatif: true as const,
    devise: row.deviseAffichage,
    taux: new Prisma.Decimal(row.tauxAffichage).toFixed(6),
    fixeLe: row.tauxAffichageAt,
    fixeParId: row.tauxAffichageParId,
    fixePar: row.tauxAffichagePar ? { id: row.tauxAffichagePar.id, name: row.tauxAffichagePar.name } : null,
    montantTTCEquivalent: displayEquivalent(row.montantTTC, row.tauxAffichage),
    mention: DISPLAY_MENTION,
  };
}

// ------------------------------------------------------------------------------------------ receipts (DEV-04.6)

/** Display fields written ONCE on a receipt at issue (database trigger: never updated afterwards). */
export type ReceiptDisplayData = {
  deviseAffichage: DeviseAffichage | null;
  tauxAffichage: Prisma.Decimal | null;
  tauxAffichageSource: SourceTauxAffichage | null;
  tauxAffichageFactureId: string | null;
};
export const NO_RECEIPT_DISPLAY: ReceiptDisplayData = { deviseAffichage: null, tauxAffichage: null, tauxAffichageSource: null, tauxAffichageFactureId: null };

/** Independent receipt (provision, opening fee): manual rate, or FCFA only. */
export function manualReceiptDisplay(setting: DisplaySetting): ReceiptDisplayData {
  return setting
    ? { deviseAffichage: setting.devise, tauxAffichage: setting.taux, tauxAffichageSource: SourceTauxAffichage.MANUEL, tauxAffichageFactureId: null }
    : NO_RECEIPT_DISPLAY;
}

/**
 * Receipt associated with an invoice: it inherits the currency and rate APPLICABLE AT ISSUE (copied, never
 * referenced at read time), or FCFA only when the invoice has none. A later correction of the invoice never
 * reaches the receipt (copy + trigger). No issuing circuit uses it yet (decision DEV-04.6): it is the
 * single rule any future invoice-linked receipt must call inside its issuing transaction.
 */
export function inheritedReceiptDisplay(invoice: { id: string; deviseAffichage: DeviseAffichage | null; tauxAffichage: Prisma.Decimal | null }): ReceiptDisplayData {
  if (!invoice.deviseAffichage || !invoice.tauxAffichage) return NO_RECEIPT_DISPLAY;
  return { deviseAffichage: invoice.deviseAffichage, tauxAffichage: new Prisma.Decimal(invoice.tauxAffichage), tauxAffichageSource: SourceTauxAffichage.FACTURE, tauxAffichageFactureId: invoice.id };
}

/** Same frozen display (currency and exact rate) — idempotent replay of a receipt-issuing request. */
export function sameReceiptDisplay(stored: { deviseAffichage: DeviseAffichage | null; tauxAffichage: Prisma.Decimal | null } | null | undefined, requested: DisplaySetting): boolean {
  return sameDisplay({ deviseAffichage: stored?.deviseAffichage ?? null, tauxAffichage: stored?.tauxAffichage ?? null }, requested);
}

type ReceiptDisplayRow = { montant: Prisma.Decimal | string | number; deviseAffichage?: DeviseAffichage | null; tauxAffichage?: Prisma.Decimal | string | null; tauxAffichageSource?: SourceTauxAffichage | null; tauxAffichageFactureId?: string | null };

/** Read-model block of a receipt: equivalent of the AMOUNT ACTUALLY ENCASHED (2 places, HALF UP), null when FCFA only. */
export function serializeReceiptDisplay(row: ReceiptDisplayRow) {
  if (!row.deviseAffichage || row.tauxAffichage === null || row.tauxAffichage === undefined) return null;
  const rate = new Prisma.Decimal(row.tauxAffichage);
  return {
    indicatif: true as const,
    devise: row.deviseAffichage,
    taux: rate.toFixed(6),
    source: row.tauxAffichageSource ?? null,
    factureId: row.tauxAffichageFactureId ?? null,
    montantEquivalent: displayEquivalent(new Prisma.Decimal(row.montant).toFixed(2), rate),
    mention: DISPLAY_MENTION,
  };
}
