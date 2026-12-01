import { BadRequestException } from '@nestjs/common';
import { DeviseAffichage, Prisma } from '../../../generated/prisma/client';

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

type DisplayRow = { montantTTC: Prisma.Decimal; deviseAffichage: DeviseAffichage | null; tauxAffichage: Prisma.Decimal | null; tauxAffichageAt: Date | null; tauxAffichageParId: string | null };

/** Read-model block of an invoice: null when XOF only. Never used by any accounting computation. */
export function serializeDisplay(row: DisplayRow) {
  if (!row.deviseAffichage || !row.tauxAffichage) return null;
  return {
    indicatif: true as const,
    devise: row.deviseAffichage,
    taux: new Prisma.Decimal(row.tauxAffichage).toFixed(6),
    fixeLe: row.tauxAffichageAt,
    fixeParId: row.tauxAffichageParId,
    montantTTCEquivalent: displayEquivalent(row.montantTTC, row.tauxAffichage),
    mention: `Équivalent indicatif, non contractuel, au taux de 1 ${row.deviseAffichage} = ${new Prisma.Decimal(row.tauxAffichage).toFixed(6)} XOF. Seul le montant en XOF (FCFA) fait foi.`,
  };
}
