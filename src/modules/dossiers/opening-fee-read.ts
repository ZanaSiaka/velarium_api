import { BillingCash, isCancelledCash, recognizedCash } from '../../common/finance/billing';
import { exactMoney, MoneyValue, sumMoney } from '../../common/finance/financial-read';

/**
 * FINANCE F04.6.1 (A4) — reading of the opening fees (GET /dossiers/frais-ouverture), in exact decimals.
 * The OBLIGATION (statut) and the real CASH are distinguished:
 *   - ENCAISSEMENT_DIRECT: PAYE with a conform own cash movement (recognizedCash) → real treasury encashment;
 *   - REGLE_VIA_FACTURE: PAYE through the settlement of the invoice that integrates it (the cash is the
 *     invoice settlement: counted with the invoice, never a second time here);
 *   - A_REGLER: obligation still due (legacy A_PAYER / A_FACTURER, or integrated in an invoice not yet settled);
 *   - A_VERIFIER: inconsistent historical situation, reported with its amount (never forced to zero).
 * The PAYE status alone is never taken as a proof of direct encashment.
 */
export type OpeningFeeSettlementKind = 'ENCAISSEMENT_DIRECT' | 'REGLE_VIA_FACTURE' | 'A_REGLER' | 'A_VERIFIER';

export type OpeningFeeReadInput = {
  montant: MoneyValue; statut: string; dossierId: string;
  mouvementFinanceId: string | null; factureId: string | null;
  mouvementFinance: BillingCash | null;
};
/** Invoice that integrates the fee: its dossier, its fee lines (exact amounts) and whether it is settled (null = ambiguous reading). */
export type OpeningFeeInvoiceReading = { dossierId: string; feeLines: (string | null)[]; reglee: boolean | null };

export function classifyOpeningFee(fee: OpeningFeeReadInput, invoice: OpeningFeeInvoiceReading | null): { reglement: OpeningFeeSettlementKind; motif: string | null } {
  const verify = (motif: string) => ({ reglement: 'A_VERIFIER' as const, motif });
  const amount = exactMoney(fee.montant);
  if (amount === null || Number(amount) <= 0) return verify('Montant des frais d’ouverture invalide.');
  if (fee.mouvementFinanceId) {
    if (fee.factureId) return verify('Encaissement direct et rattachement à une facture coexistent.');
    if (fee.statut !== 'PAYE') return verify('Encaissement direct présent alors que les frais ne sont pas marqués payés.');
    if (isCancelledCash(fee.mouvementFinance)) return verify('Encaissement direct contre-passé : situation à vérifier.');
    if (recognizedCash(fee.montant, fee.mouvementFinance, fee.dossierId, 'FRAIS_OUVERTURE_DOSSIER') === null)
      return verify('Encaissement direct non conforme (montant, devise, source ou dossier du mouvement).');
    return { reglement: 'ENCAISSEMENT_DIRECT', motif: null };
  }
  if (fee.factureId) {
    if (!invoice) return verify('Facture rattachée introuvable.');
    if (invoice.dossierId !== fee.dossierId) return verify('Facture rattachée à un autre dossier.');
    if (invoice.feeLines.length !== 1 || invoice.feeLines[0] !== amount) return verify('Ligne de frais d’ouverture absente, multiple ou d’un montant différent sur la facture.');
    if (fee.statut === 'PAYE') {
      if (invoice.reglee === true) return { reglement: 'REGLE_VIA_FACTURE', motif: null };
      return verify(invoice.reglee === null ? 'Règlement de la facture non démontré (lecture historique ambiguë).' : 'Frais marqués payés alors que la facture n’est pas soldée.');
    }
    if (fee.statut === 'FACTURE') {
      if (invoice.reglee === false) return { reglement: 'A_REGLER', motif: null };
      return verify(invoice.reglee === null ? 'Règlement de la facture non démontré (lecture historique ambiguë).' : 'Facture soldée alors que les frais ne sont pas marqués payés.');
    }
    return verify('Statut des frais incompatible avec leur rattachement à une facture.');
  }
  if (fee.statut === 'A_PAYER' || fee.statut === 'A_FACTURER') return { reglement: 'A_REGLER', motif: null };
  return verify(fee.statut === 'PAYE' ? 'Frais marqués payés sans encaissement ni facture.' : 'Frais marqués facturés sans facture.');
}

/** Exact summary. Legacy keys keep their meaning (by status); the exact breakdown separates cash and obligations. */
export function summarizeOpeningFees(items: readonly { montantExact: string | null; statut: string; reglement: OpeningFeeSettlementKind; factureId: string | null }[]) {
  const sum = (rows: readonly { montantExact: string | null }[]) => sumMoney(rows.map(row => row.montantExact)) ?? null;
  const by = (kind: OpeningFeeSettlementKind) => items.filter(row => row.reglement === kind);
  const paid = items.filter(row => row.statut === 'PAYE'), unpaid = items.filter(row => row.statut !== 'PAYE');
  const exact = {
    montantTotalExact: sum(items), montantEncaisseExact: sum(paid), montantImpayesExact: sum(unpaid),
    encaissementsDirectsExact: sum(by('ENCAISSEMENT_DIRECT')),
    regleViaFactureExact: sum(by('REGLE_VIA_FACTURE')),
    resteAReglerExact: sum(by('A_REGLER')),
    factureEnAttenteExact: sum(by('A_REGLER').filter(row => row.factureId !== null)),
    aVerifierExact: sum(by('A_VERIFIER')),
  };
  const numeric = (value: string | null) => (value === null ? null : Number(value));
  return {
    // Legacy envelope (same keys and meaning: totals by status), now computed from exact decimals.
    montantTotal: numeric(exact.montantTotalExact), montantEncaisse: numeric(exact.montantEncaisseExact), montantImpayes: numeric(exact.montantImpayesExact),
    nombreTotal: items.length, nombrePayes: paid.length, nombreImpayes: unpaid.length,
    // FINANCE F04.6.1 — exact breakdown (additive).
    devise: 'XOF' as const, ...exact,
    nombreEncaissementsDirects: by('ENCAISSEMENT_DIRECT').length, nombreReglesViaFacture: by('REGLE_VIA_FACTURE').length,
    nombreARegler: by('A_REGLER').length, nombreAVerifier: by('A_VERIFIER').length,
  };
}
