// DEV-04.6 — display currency of a receipt at its issue (rule shared by every receipt-issuing circuit).
// The display fields are COPIED on the receipt inside the issuing transaction and frozen by the database
// (trigger "RecuEncaissement_affichage_immutable"): a later correction of an invoice never changes them.
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import { lockBillingRows } from './billing';
import { inheritedReceiptDisplay, manualReceiptDisplay, type DisplaySetting, type ReceiptDisplayData } from '../../modules/factures/facture-display-currency';

/**
 * Receipt associated with an invoice: the invoice row is locked (same lock as a rate correction, so a
 * concurrent correction is either entirely before or entirely after the issue), then its CURRENT currency
 * and rate are copied. No circuit issues invoice-linked receipts yet (DEV-04.6 decision): this is the rule
 * a future one must call, proven by the PostgreSQL tests.
 */
export async function receiptDisplayFromInvoice(tx: Prisma.TransactionClient, factureId: string): Promise<ReceiptDisplayData> {
  await lockBillingRows(tx, 'facture', [factureId]);
  const invoice = await tx.facture.findUnique({ where: { id: factureId }, select: { id: true, deviseAffichage: true, tauxAffichage: true } });
  if (!invoice) throw new NotFoundException('Facture introuvable.');
  return inheritedReceiptDisplay(invoice);
}

/** Independent receipt (provision, opening fee): the manual rate of the request, or FCFA only. */
export function receiptDisplayFromRequest(setting: DisplaySetting): ReceiptDisplayData {
  return manualReceiptDisplay(setting);
}
