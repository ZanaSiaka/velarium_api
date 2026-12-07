import { Prisma, SourceMouvementFinance, TypeMouvementFinance } from '../../../generated/prisma/client';

/**
 * DASH-01 — global cash flows of the dashboards, computed from treasury movements only.
 *  - internal transfers (type TRANSFERT, including their counter-entries) are not a global flow;
 *  - a counter-entry is neither a receipt nor an expense (FINANCE F04.2): the reversal of an entry (a
 *    SORTIE) is a negative receipt, the reversal of an exit (an ENTREE) a negative expense, both dated
 *    on the counter-entry itself;
 *  - an imputation or a historical record without a movement moves no cash and never appears here.
 */
export type TreasuryFlowRow = {
  type: TypeMouvementFinance;
  source: SourceMouvementFinance;
  montant: Prisma.Decimal;
  date: Date;
};
export type SignedFlow = { date: Date; montant: Prisma.Decimal };

export function splitTreasuryFlows(rows: readonly TreasuryFlowRow[]): { entrees: SignedFlow[]; sorties: SignedFlow[] } {
  const entrees: SignedFlow[] = [], sorties: SignedFlow[] = [];
  for (const row of rows) {
    const entry = row.type === TypeMouvementFinance.ENTREE;
    if (!entry && row.type !== TypeMouvementFinance.SORTIE) continue;
    const reversal = row.source === SourceMouvementFinance.CONTRE_PASSATION;
    const target = entry !== reversal ? entrees : sorties;
    target.push({ date: row.date, montant: reversal ? new Prisma.Decimal(row.montant).negated() : new Prisma.Decimal(row.montant) });
  }
  return { entrees, sorties };
}

/** Business time zone of the firm (UTC+0, no daylight saving). */
export const BUSINESS_TIME_ZONE = 'Africa/Abidjan';

const MONTH_PARTS = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit' });

export function businessMonth(date: Date): { year: number; month: number } {
  const parts = MONTH_PARTS.formatToParts(date);
  const part = (type: 'year' | 'month') => Number(parts.find(item => item.type === type)!.value);
  return { year: part('year'), month: part('month') };
}

/** [start, end[ of a business year as instants (Abidjan is UTC+0). */
export const businessYearBounds = (year: number) => ({ start: new Date(Date.UTC(year, 0, 1)), end: new Date(Date.UTC(year + 1, 0, 1)) });

export const MIN_FLOW_YEAR = 2000;
export const MAX_FLOW_YEAR = 2100;

/** Requested year, the current business year by default; null when the value is not an accepted year. */
export function parseFlowYear(value: unknown, now = new Date()): number | null {
  if (value === undefined) return businessMonth(now).year;
  if (typeof value !== 'string' || !/^\d{4}$/.test(value)) return null;
  const year = Number(value);
  return year >= MIN_FLOW_YEAR && year <= MAX_FLOW_YEAR ? year : null;
}

/**
 * Twelve months, January to December, always all present. With `available` false (movements that cannot
 * be added in one confirmed currency) every amount is null — never zero.
 */
export function monthlyTreasuryFlows(year: number, rows: readonly TreasuryFlowRow[], available = true) {
  const { entrees, sorties } = splitTreasuryFlows(rows);
  const buckets = Array.from({ length: 12 }, () => ({ entrees: new Prisma.Decimal(0), sorties: new Prisma.Decimal(0) }));
  const total = { entrees: new Prisma.Decimal(0), sorties: new Prisma.Decimal(0) };
  const add = (flows: readonly SignedFlow[], key: 'entrees' | 'sorties') => {
    for (const flow of flows) {
      const at = businessMonth(flow.date);
      if (at.year !== year) continue;
      buckets[at.month - 1][key] = buckets[at.month - 1][key].plus(flow.montant);
      total[key] = total[key].plus(flow.montant);
    }
  };
  add(entrees, 'entrees');
  add(sorties, 'sorties');
  const exact = (value: Prisma.Decimal) => (available ? value.toFixed(2) : null);
  return {
    mois: buckets.map((bucket, index) => ({ mois: index + 1, entreesExact: exact(bucket.entrees), sortiesExact: exact(bucket.sorties) })),
    totalEntreesExact: exact(total.entrees),
    totalSortiesExact: exact(total.sorties),
  };
}
