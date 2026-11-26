import { Decimal } from '@prisma/client/runtime/client';

export type MoneyValue = Decimal | string | number;

export function exactMoney(value: MoneyValue | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  try {
    const amount = new Decimal(value);
    return amount.isFinite() && amount.decimalPlaces() <= 2 ? amount.toFixed(2) : null;
  } catch { return null; }
}

export function sumMoney(values: readonly (string | null)[]): string | null {
  if (values.some(value => value === null)) return null;
  return values.reduce<Decimal>((total, value) => total.plus(value!), new Decimal(0)).toFixed(2);
}

export function remainingMoney(amount: string | null, applied: string | null): string | null {
  if (amount === null || applied === null) return null;
  return Decimal.max(new Decimal(amount).minus(applied), 0).toFixed(2);
}

export type ProvisionBalanceMode = 'AMBIGUE' | 'LEGACY' | 'IMPUTATIONS' | 'NON_AFFECTEE' | 'ANNULEE';

/**
 * FINANCE F04.5 — a provision is cancelled when its cash movement has a counter-entry (no field on
 * Provision: the state is derived from the financial relations). `annulee` may be given directly by
 * readers that do not load the movement.
 */
export function isCancelledProvision(provision: {
  annulee?: boolean;
  mouvementFinance?: { contrePassation?: { id: string } | null } | null;
}): boolean {
  return provision.annulee ?? !!provision.mouvementFinance?.contrePassation;
}

/**
 * FINANCE F04.5d — defence in depth: a withdrawn imputation (active NULL) never reaches a calculation.
 * Callers already load active rows only (ACTIVE_IMPUTATION_WHERE); rows read without the `active`
 * column are active by construction of those reads.
 */
export function activeImputations<T extends { active?: boolean | null }>(rows: readonly T[]): T[] {
  return rows.filter(row => row.active === undefined || row.active === true);
}

export function readProvisionBalance(input: {
  montant: MoneyValue;
  factureId: string | null;
  imputations: readonly { montant: MoneyValue; active?: boolean | null }[];
  annulee?: boolean;
  mouvementFinance?: { contrePassation?: { id: string } | null } | null;
}): {
  montantInitial: string | null;
  montantImpute: string | null;
  montantDisponible: string | null;
  montantImputationsExplicites: string | null;
  mode: ProvisionBalanceMode;
  avertissement: string | null;
  annulee: boolean;
} {
  const provision = { ...input, imputations: activeImputations(input.imputations) };
  const montantInitial = exactMoney(provision.montant);
  const montantExplicite = sumMoney(provision.imputations.map(row => exactMoney(row.montant)));
  const legacy = provision.factureId !== null;
  // FINANCE F04.5 — cancelled provision: the initial amount stays in the history, nothing is active
  // any more (imputed 0, available 0). A cancelled provision that is still allocated (imputation or
  // historical factureId) is NOT turned into a valid reading: it is reported as ambiguous.
  if (isCancelledProvision(provision)) {
    const clean = montantInitial !== null && !legacy && provision.imputations.length === 0;
    return clean
      ? { montantInitial, montantImpute: '0.00', montantDisponible: '0.00', montantImputationsExplicites: '0.00', mode: 'ANNULEE', avertissement: null, annulee: true }
      : { montantInitial, montantImpute: null, montantDisponible: null, montantImputationsExplicites: montantExplicite, mode: 'AMBIGUE',
          avertissement: 'Provision annulée mais encore affectée (imputation ou affectation historique) : vérification nécessaire.', annulee: true };
  }
  let avertissement: string | null = null;
  if (montantInitial === null || montantExplicite === null) avertissement = 'Montant indisponible ou précision non reconnue.';
  else if (legacy && provision.imputations.length > 0) avertissement = 'Affectation historique et imputations explicites coexistantes : arbitrage nécessaire.';
  else if (legacy) avertissement = 'Le rattachement historique ne démontre pas le montant effectivement imputé : validation nécessaire.';
  else if (new Decimal(montantInitial).isNegative() || new Decimal(montantExplicite).isNegative()) avertissement = 'Montant négatif historique à vérifier.';
  else if (!legacy && new Decimal(montantExplicite).greaterThan(montantInitial)) avertissement = 'Les imputations dépassent le montant initial de la provision.';
  const montantImpute = avertissement ? null : legacy ? montantInitial : montantExplicite;
  return {
    montantInitial,
    montantImpute,
    montantDisponible: avertissement ? null : remainingMoney(montantInitial, montantImpute),
    montantImputationsExplicites: montantExplicite,
    mode: avertissement ? 'AMBIGUE' : legacy ? 'LEGACY' : provision.imputations.length ? 'IMPUTATIONS' : 'NON_AFFECTEE',
    avertissement,
    annulee: false,
  };
}
