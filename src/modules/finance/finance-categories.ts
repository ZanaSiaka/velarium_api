import { BadRequestException } from '@nestjs/common';
import { CategorieFinance } from '../../../generated/prisma/client';

/**
 * FINANCE F02 — categories that belong to business operations only. Their movements are written
 * by the owning module, in the same transaction as the business record (invoice payment, provision
 * and its receipt, dossier opening fee). Invoiced fees must go through an invoice.
 * A manual movement with one of them would change a balance without the business record.
 * Historical rows are untouched: this rule only applies to new manual movements.
 */
export const RESERVED_FINANCE_CATEGORIES: readonly CategorieFinance[] =
  Object.freeze([
    CategorieFinance.HONORAIRES,
    CategorieFinance.PAIEMENT_FACTURE,
    CategorieFinance.PROVISION,
    CategorieFinance.FRAIS_OUVERTURE_DOSSIER,
  ]);

export const RESERVED_FINANCE_CATEGORY_MESSAGE =
  'Cette catégorie est réservée aux opérations générées automatiquement par l’application (honoraires facturés, paiements de facture, provisions, frais d’ouverture). Utilisez le module Honoraires ou la création de dossier, ou choisissez une autre catégorie.';

export function isReservedFinanceCategory(category: unknown): boolean {
  return RESERVED_FINANCE_CATEGORIES.some((reserved) => reserved === category);
}

/** Throws HTTP 400 when a manual movement uses a reserved category. */
export function assertManualFinanceCategory(category: unknown): void {
  if (isReservedFinanceCategory(category))
    throw new BadRequestException(RESERVED_FINANCE_CATEGORY_MESSAGE);
}
