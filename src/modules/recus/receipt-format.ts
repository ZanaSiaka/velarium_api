// DEV-04.6 — exact amount formatting of the receipt documents (PDF and printable HTML).
//
// Spacing anomaly fixed here: `Intl.NumberFormat('fr-FR')` groups thousands with U+202F (narrow no-break
// space), a character the standard PDF fonts of pdfkit (Helvetica, WinAnsi encoding) cannot render — the
// amounts were printed with a wrong glyph / spacing (« 1 180 FCFA »). Amounts are now formatted from the
// EXACT decimal text (no float, no Intl): the PDF groups with an ordinary space (always renderable), the
// HTML with U+00A0 (no line break inside an amount). Cents are always shown (« 1 180,50 », never « 1 180,5 »).

export const PDF_GROUP = ' ';
export const HTML_GROUP = ' ';

/** "1180.50" → « 1 180,50 » (separator given); null when the text is not an exact amount. */
export function groupedAmount(exact: string | null | undefined, group: string): string | null {
  if (typeof exact !== 'string' || !/^-?\d+(\.\d{1,2})?$/.test(exact)) return null;
  const negative = exact.startsWith('-');
  const [whole, cents = '00'] = exact.replace(/^-/, '').split('.');
  return `${negative ? '-' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, group)},${cents.padEnd(2, '0')}`;
}

/** Amount in FCFA (« 1 180,00 FCFA »); « Montant indisponible » for an invalid value (never a wrong amount). */
export function formatFcfa(exact: string | null | undefined, group: string): string {
  const amount = groupedAmount(exact, group);
  return amount === null ? 'Montant indisponible' : `${amount}${group}FCFA`;
}

/** Indicative equivalent (« 1,80 EUR »), computed by the backend in Decimal. */
export function formatForeign(exact: string | null | undefined, devise: string, group: string): string {
  const amount = groupedAmount(exact, group);
  return amount === null ? 'Indisponible' : `${amount}${group}${devise}`;
}

/** Exact rate « 655,957 » (trailing zeros removed, 6 decimal places at most, grouped integer part). */
export function formatRate(exact: string | null | undefined, group: string): string {
  if (typeof exact !== 'string' || !/^\d+(\.\d{1,6})?$/.test(exact)) return 'Indisponible';
  const [whole, decimals = ''] = exact.split('.');
  const integer = whole.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, group);
  const fraction = decimals.replace(/0+$/, '');
  return fraction ? `${integer},${fraction}` : integer;
}

export type ReceiptDisplayView = { devise: string; taux: string; montantEquivalent: string; mention: string } | null | undefined;

/** Line « Équivalent indicatif : 1,80 EUR (1 EUR = 655,957 FCFA) », or null when FCFA only. */
export function equivalentLine(display: ReceiptDisplayView, group: string): string | null {
  if (!display) return null;
  return `Équivalent indicatif : ${formatForeign(display.montantEquivalent, display.devise, group)} (1 ${display.devise} = ${formatRate(display.taux, group)}${group}FCFA)`;
}
