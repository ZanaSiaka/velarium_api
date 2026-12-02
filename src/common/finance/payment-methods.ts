import { BadRequestException } from '@nestjs/common';
import { MoyenOperationCompte, TypeCaisse } from '../../../generated/prisma/client';

/**
 * DEV-11 — SINGLE source of the account / payment-method compatibility. Every circuit (invoice payment,
 * provision, opening fee, manual movement, dossier expense) and the front end (which only displays the list
 * returned by the API as `moyensAutorises`) rely on it.
 *
 * Rule: the methods configured on the account decide; the two historical generic values are read, never
 * rewritten (CARTE → PAIEMENT_CARTE, MOBILE_MONEY → the four wallets). An account with no configured method
 * falls back to the default matrix of its type.
 */
export const PAYMENT_METHODS: readonly MoyenOperationCompte[] = Object.freeze([
  MoyenOperationCompte.VIREMENT, MoyenOperationCompte.CHEQUE,
  MoyenOperationCompte.ORANGE_MONEY, MoyenOperationCompte.WAVE, MoyenOperationCompte.MTN_MONEY, MoyenOperationCompte.MOOV_MONEY,
  MoyenOperationCompte.PAIEMENT_CARTE, MoyenOperationCompte.ESPECES,
]);

const WALLETS: readonly MoyenOperationCompte[] = [
  MoyenOperationCompte.ORANGE_MONEY, MoyenOperationCompte.WAVE, MoyenOperationCompte.MTN_MONEY, MoyenOperationCompte.MOOV_MONEY,
];

/** Default matrix (unchanged): methods of an account that has no configured method. */
export const DEFAULT_PAYMENT_METHODS: Readonly<Record<TypeCaisse, readonly MoyenOperationCompte[]>> = Object.freeze({
  [TypeCaisse.BANCAIRE]: [MoyenOperationCompte.VIREMENT, MoyenOperationCompte.CHEQUE],
  [TypeCaisse.EPARGNE]: [MoyenOperationCompte.VIREMENT],
  [TypeCaisse.MOBILE_MONEY]: WALLETS,
  [TypeCaisse.CARTE_BANCAIRE]: [MoyenOperationCompte.PAIEMENT_CARTE],
  [TypeCaisse.ESPECES]: [MoyenOperationCompte.ESPECES],
  [TypeCaisse.AUTRE]: [],
});

export const PAYMENT_METHOD_LABELS: Readonly<Record<MoyenOperationCompte, string>> = Object.freeze({
  VIREMENT: 'Virement', CHEQUE: 'Chèque', ORANGE_MONEY: 'Orange Money', WAVE: 'Wave', MTN_MONEY: 'MTN Money', MOOV_MONEY: 'Moov Money',
  PAIEMENT_CARTE: 'Paiement par carte', ESPECES: 'Espèces', CARTE: 'Carte', MOBILE_MONEY: 'Mobile Money',
});

type AccountMethods = Readonly<{ type: TypeCaisse | string; moyensOperation?: readonly MoyenOperationCompte[] | null }>;

/** Methods a new operation may use on this account, in a stable order. */
export function allowedPaymentMethods(account: AccountMethods): MoyenOperationCompte[] {
  const configured = account.moyensOperation ?? [];
  const expanded = new Set<MoyenOperationCompte>();
  for (const method of configured) {
    if (method === MoyenOperationCompte.CARTE) expanded.add(MoyenOperationCompte.PAIEMENT_CARTE);
    else if (method === MoyenOperationCompte.MOBILE_MONEY) WALLETS.forEach(wallet => expanded.add(wallet));
    else expanded.add(method);
  }
  if (!expanded.size) (DEFAULT_PAYMENT_METHODS[account.type as TypeCaisse] ?? []).forEach(method => expanded.add(method));
  return PAYMENT_METHODS.filter(method => expanded.has(method));
}

export function isPaymentMethodAllowed(account: AccountMethods, method: unknown): boolean {
  return allowedPaymentMethods(account).some(allowed => allowed === method);
}

/** HTTP 400 (French label, never the technical code) when the method is not usable on this account. */
export function assertPaymentMethodAllowed(account: AccountMethods, method: unknown): void {
  if (!isPaymentMethodAllowed(account, method)) {
    const label = PAYMENT_METHOD_LABELS[method as MoyenOperationCompte];
    throw new BadRequestException(label
      ? `Le moyen de paiement « ${label} » n’est pas autorisé pour le compte sélectionné.`
      : 'Le moyen de paiement n’est pas autorisé pour le compte sélectionné.');
  }
}

/** The method to record when the account allows exactly one; never invented otherwise. */
export function soleAllowedPaymentMethod(account: AccountMethods): MoyenOperationCompte | undefined {
  const methods = allowedPaymentMethods(account);
  return methods.length === 1 ? methods[0] : undefined;
}
