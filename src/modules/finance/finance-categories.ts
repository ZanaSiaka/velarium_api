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

/**
 * DEV-11 — manual movements (the transfer circuit is distinct and unchanged).
 *  - ENTREE: DEPOT, REMBOURSEMENT or AUTRE only;
 *  - SORTIE: every manual category except DEPOT;
 *  - AUTRE: the nature must be specified (description);
 *  - the payment method is mandatory (its compatibility with the account is checked with the account itself).
 * Reserved categories are refused by assertManualFinanceCategory. Historical rows are never revisited.
 */
export const MANUAL_ENTRY_CATEGORIES: readonly CategorieFinance[] = Object.freeze([
  CategorieFinance.DEPOT, CategorieFinance.REMBOURSEMENT, CategorieFinance.AUTRE,
]);

export function assertManualMovementRules(dto: { type: string; categorie: CategorieFinance; moyenPaiement?: unknown; description?: string | null }): void {
  if (dto.type === 'TRANSFERT') return;
  assertManualFinanceCategory(dto.categorie);
  if (dto.type === 'ENTREE' && !MANUAL_ENTRY_CATEGORIES.some((category) => category === dto.categorie))
    throw new BadRequestException('Une entrée ne peut être enregistrée que comme dépôt, remboursement ou autre.');
  if (dto.type === 'SORTIE' && dto.categorie === CategorieFinance.DEPOT)
    throw new BadRequestException('Un dépôt est une entrée : choisissez une catégorie de dépense.');
  if (dto.categorie === CategorieFinance.AUTRE && !dto.description?.trim())
    throw new BadRequestException('Veuillez préciser la nature de ce mouvement « Autre ».');
  if (!dto.moyenPaiement) throw new BadRequestException('Le moyen de paiement est obligatoire.');
}
