import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  Prisma,
  SourceMouvementFinance,
  TypeMouvementFinance,
} from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import {
  assertSameRequest,
  idempotentId,
  requireIdempotencyKey,
} from '../../common/finance/idempotency';
import {
  FINANCE_TRANSACTION_LIMITS,
  financeReadTransaction,
  lockTreasuryAccounts,
  readTreasuryAccounts,
  treasuryTransaction,
} from '../../common/finance/treasury';
import {
  CANCELLATION_PERMISSION_MESSAGES,
  FinanceCancellationPermissionService,
} from './finance-cancellation-permission.service';
import { FinancePermissionService } from './finance-permission.service';
import { isReservedFinanceCategory } from './finance-categories';
import {
  lockBillingRows,
  openingFeeRegularisation,
  OpeningFeeTransition,
  readInvoiceBalance,
  recognizedCash,
} from '../../common/finance/billing';
import { readProvisionBalance } from '../../common/finance/financial-read';
import {
  CreateAnnulationDto,
  SUPPORTED_CANCELLATION_TARGETS,
} from './dto/create-annulation.dto';
import { locatePayment, readAnnulationRecord, readPaymentCancellationContext, type PaymentCancellationTarget } from '../../common/finance/payment-cancellation-context';
import { readCancellationTarget } from '../../common/finance/billing-tree-read';

/**
 * FINANCE F04.2 — cancellation by counter-entry (contre-passation).
 *
 * The original movement is never modified or deleted. Cancelling it writes, in ONE Serializable
 * transaction: an AnnulationFinanciere row (author, reason, effective date), ONE reversing movement
 * (opposite type, same account, amount, category, dossier; source CONTRE_PASSATION; linked to the
 * original) and an ActivityLog entry. Balances keep being derived from movements, so the pair nets
 * to zero by construction. F04.2 scope: manual entries, manual exits and dossier expenses.
 * FINANCE F04.3: transfers. A transfer is ONE TRANSFERT row (origin caisseId → destination
 * caisseDestinationId); it is reversed by ONE TRANSFERT row destination → origin, both accounts
 * locked in sorted order, the destination's balance covering the amount (T1), no historical or
 * mixed currency (T3), deactivated receiving account allowed with a warning (T2).
 *
 * Single cancellation, enforced by PostgreSQL (not only by this code): primary key
 * `cancellation-<Idempotency-Key>`, unique (cible, cibleId), unique mouvementOrigineId, unique
 * contrePasseMouvementId, and the deterministic reversal id `reversal-<original id>`.
 *
 * Effective date (decision D7): server time captured once per transaction, stored as a UTC
 * timestamp. Business time zone: Africa/Abidjan (UTC+0, no daylight saving), the project's
 * convention for dates and for INVITATION_EMAIL_TIMEZONE; the reversal is never back-dated.
 */

export const CANCELLATION_REASON_MIN = 10;
export const CANCELLATION_REASON_MAX = 500;
export const CANCELLATION_REASON_MESSAGE = `Le motif d’annulation est obligatoire (${CANCELLATION_REASON_MIN} à ${CANCELLATION_REASON_MAX} caractères).`;

export type CancellationBlockCode =
  | 'DEJA_ANNULEE'
  | 'CONTRE_PASSATION'
  | 'OPERATION_AUTOMATIQUE'
  | 'DONNEE_HISTORIQUE_INCOHERENTE'
  | 'DEVISE_HISTORIQUE'
  | 'DEVISES_DIFFERENTES'
  | 'SOLDE_INSUFFISANT'
  | 'PERMISSION'
  // FINANCE F04.4 — invoice historically ambiguous (legacy provision, payment without cash…).
  | 'FACTURE_AMBIGUE'
  // FINANCE F04.4 — opening fee marked PAYE without proof that this invoice's settlement did it.
  | 'FRAIS_OUVERTURE_AMBIGUS'
  // FINANCE F04.5 — provisions: imputations still in force, historical invoice allocation, and
  // (imputation side) a provision that has been cancelled.
  | 'IMPUTATIONS_ACTIVES'
  | 'AFFECTATION_HISTORIQUE'
  | 'PROVISION_ANNULEE';
export type CancellationBlock = Readonly<{
  code: CancellationBlockCode;
  message: string;
}>;
/** Non-blocking information shown before confirmation (decision T2). */
export type CancellationWarning = Readonly<{
  // FINANCE F04.5 — COMPTE_DESACTIVE: the account that gives the provision back is deactivated (D4).
  code: 'COMPTE_RECEVEUR_DESACTIVE' | 'COMPTE_DESACTIVE';
  message: string;
  compteId: string;
}>;
export type CancellableNature =
  | 'ENTREE_MANUELLE'
  | 'SORTIE_MANUELLE'
  | 'DEPENSE_DOSSIER'
  // FINANCE F04.3 — transfer between two accounts (one TRANSFERT row).
  | 'TRANSFERT'
  // FINANCE F04.4 — direct invoice payment (cible PAIEMENT).
  | 'PAIEMENT_FACTURE'
  // FINANCE F04.5 — provision (cible PROVISION).
  | 'PROVISION';

/**
 * Balances read inside the transaction, by account id. A single Decimal (or null) is accepted as
 * the balance of the movement's own account (F04.2 signature, kept for callers and tests).
 */
export type CancellationBalances =
  Prisma.Decimal | null | ReadonlyMap<string, Prisma.Decimal>;

const AUTOMATIC_SOURCES: readonly SourceMouvementFinance[] = [
  SourceMouvementFinance.PAIEMENT_FACTURE,
  SourceMouvementFinance.PROVISION,
  SourceMouvementFinance.FRAIS_OUVERTURE_DOSSIER,
];

const ACCOUNT_SELECT = {
  select: { id: true, nom: true, type: true, devise: true, active: true },
} as const;

/** Contract of the cancellation target (read by readCancellationTarget; exported as the oracle of the PG tests). */
export const TARGET_INCLUDE = {
  caisse: ACCOUNT_SELECT,
  // FINANCE F04.3 — the account that received the transfer (gives the funds back).
  caisseDestination: ACCOUNT_SELECT,
  dossier: { select: { id: true, reference: true } },
  paiement: { select: { id: true } },
  provision: { select: { id: true } },
  fraisOuvertureDossier: { select: { id: true } },
  recuEncaissement: { select: { id: true, type: true } },
  contrePassation: { select: { id: true } },
  annulationOrigine: { select: { id: true } },
} satisfies Prisma.MouvementFinanceInclude;
type TargetMovement = Prisma.MouvementFinanceGetPayload<{
  include: typeof TARGET_INCLUDE;
}>;

const RESULT_MOVEMENT_SELECT = {
  id: true,
  type: true,
  montant: true,
  categorie: true,
  source: true,
  date: true,
  description: true,
  dossierId: true,
  caisseId: true,
  caisseDestinationId: true,
  contrePasseMouvementId: true,
  annulationId: true,
  createdAt: true,
  caisse: { select: { id: true, nom: true, devise: true } },
  caisseDestination: { select: { id: true, nom: true, devise: true } },
} satisfies Prisma.MouvementFinanceSelect;
type ResultMovement = Prisma.MouvementFinanceGetPayload<{
  select: typeof RESULT_MOVEMENT_SELECT;
}>;

const ANNULATION_INCLUDE = {
  auteur: { select: { id: true, name: true } },
  mouvementOrigine: { select: RESULT_MOVEMENT_SELECT },
  contrePassations: { select: RESULT_MOVEMENT_SELECT },
} satisfies Prisma.AnnulationFinanciereInclude;
type AnnulationRecord = Prisma.AnnulationFinanciereGetPayload<{
  include: typeof ANNULATION_INCLUDE;
}>;

const opposite = (type: TypeMouvementFinance) =>
  type === TypeMouvementFinance.ENTREE
    ? TypeMouvementFinance.SORTIE
    : TypeMouvementFinance.ENTREE;

/** Trimmed reason, or HTTP 400. */
export function validCancellationReason(value: unknown): string {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (
    reason.length < CANCELLATION_REASON_MIN ||
    reason.length > CANCELLATION_REASON_MAX
  )
    throw new BadRequestException(CANCELLATION_REASON_MESSAGE);
  return reason;
}

export function cancellableNature(movement: {
  type: TypeMouvementFinance;
  dossierId: string | null;
}): CancellableNature | null {
  if (movement.type === TypeMouvementFinance.ENTREE) return 'ENTREE_MANUELLE';
  if (movement.type === TypeMouvementFinance.SORTIE)
    return movement.dossierId ? 'DEPENSE_DOSSIER' : 'SORTIE_MANUELLE';
  if (movement.type === TypeMouvementFinance.TRANSFERT) return 'TRANSFERT';
  return null;
}

const isTransfer = (movement: {
  type: TypeMouvementFinance;
  source: SourceMouvementFinance;
  caisseDestinationId: string | null;
}) =>
  movement.type === TypeMouvementFinance.TRANSFERT ||
  movement.source === SourceMouvementFinance.TRANSFERT ||
  !!movement.caisseDestinationId;

const balanceOf = (
  balances: CancellationBalances,
  movement: { caisseId: string },
  accountId: string,
): Prisma.Decimal | null => {
  if (balances === null) return null;
  if (balances instanceof Map)
    return (
      (balances as ReadonlyMap<string, Prisma.Decimal>).get(accountId) ?? null
    );
  // F04.2 single-balance form: it is the balance of the movement's own account.
  return accountId === movement.caisseId ? (balances as Prisma.Decimal) : null;
};

const isoCurrency = (devise: string) => /^[A-Z]{3}$/.test(devise);

/**
 * Accounts touched by the counter-entry. `giver` loses the funds (its balance must cover the
 * amount — decision D3/T1), `receiver` gets them back (warning when deactivated — decision T2).
 *   ENTREE   reversed by SORTIE  : giver = account
 *   SORTIE   reversed by ENTREE  : receiver = account
 *   TRANSFERT A→B reversed by B→A : giver = B (destination), receiver = A (origin)
 */
function counterEntryAccounts(movement: TargetMovement) {
  if (movement.type === TypeMouvementFinance.TRANSFERT)
    return {
      giver: movement.caisseDestination,
      receiver: movement.caisse,
    };
  return movement.type === TypeMouvementFinance.ENTREE
    ? { giver: movement.caisse, receiver: null }
    : { giver: null, receiver: movement.caisse };
}

/** Non-blocking warnings (T2): the account that receives the funds is deactivated. */
export function cancellationWarnings(
  movement: TargetMovement,
): CancellationWarning[] {
  const { receiver } = counterEntryAccounts(movement);
  if (!receiver || receiver.active) return [];
  return [
    {
      code: 'COMPTE_RECEVEUR_DESACTIVE',
      compteId: receiver.id,
      message: `Le compte « ${receiver.nom} » est désactivé : il recevra ${exact(movement.montant)} ${receiver.devise} par cette contre-passation et restera désactivé, avec un solde non nul. Prévoyez sa régularisation (transfert vers un compte actif après réactivation).`,
    },
  ];
}

/**
 * Every reason why this movement cannot be cancelled, most fundamental first. Shared by the preview
 * and by the confirmation (which re-reads everything after locking the accounts).
 */
export function cancellationBlocks(
  movement: TargetMovement,
  balances: CancellationBalances,
): CancellationBlock[] {
  const blocks: CancellationBlock[] = [];
  if (movement.annulationOrigine || movement.contrePassation) {
    blocks.push({
      code: 'DEJA_ANNULEE',
      message:
        'Cette opération a déjà été annulée : une seule contre-passation est possible.',
    });
  }
  if (
    movement.source === SourceMouvementFinance.CONTRE_PASSATION ||
    movement.contrePasseMouvementId
  ) {
    blocks.push({
      code: 'CONTRE_PASSATION',
      message:
        'Une contre-passation ne peut pas être annulée. Enregistrez une nouvelle opération si nécessaire.',
    });
    return blocks;
  }
  if (
    AUTOMATIC_SOURCES.includes(movement.source) ||
    movement.paiement ||
    movement.provision ||
    movement.fraisOuvertureDossier ||
    movement.recuEncaissement
  ) {
    blocks.push({
      code: 'OPERATION_AUTOMATIQUE',
      message:
        'Ce mouvement provient d’un paiement de facture, d’une provision ou de frais d’ouverture : il ne peut pas être annulé directement depuis Finance.',
    });
    return blocks;
  }
  const amount = new Prisma.Decimal(movement.montant);
  const transfer = isTransfer(movement);
  // FINANCE F04.3 — a transfer is ONE row: TRANSFERT, source TRANSFERT, two distinct accounts.
  const coherentTransfer =
    !transfer ||
    (movement.type === TypeMouvementFinance.TRANSFERT &&
      movement.source === SourceMouvementFinance.TRANSFERT &&
      !!movement.caisseDestinationId &&
      !!movement.caisseDestination &&
      movement.caisseDestinationId !== movement.caisseId);
  if (
    !amount.isFinite() ||
    !amount.greaterThan(0) ||
    amount.decimalPlaces() > 2 ||
    isReservedFinanceCategory(movement.categorie) ||
    !movement.caisse ||
    !coherentTransfer
  ) {
    blocks.push({
      code: 'DONNEE_HISTORIQUE_INCOHERENTE',
      message:
        'Cette opération historique présente une incohérence (montant, catégorie ou compte) : une vérification des données est nécessaire avant toute annulation.',
    });
    return blocks;
  }
  // Historical currencies (e.g. FCFA) stay blocked until the data recovery (D4, T6).
  const accounts = transfer
    ? [movement.caisse, movement.caisseDestination!]
    : [movement.caisse];
  const historical = accounts.find((account) => !isoCurrency(account.devise));
  if (historical) {
    blocks.push({
      code: 'DEVISE_HISTORIQUE',
      message: `Le compte « ${historical.nom} » utilise la devise historique « ${historical.devise} » : annulation impossible avant la reprise des données.`,
    });
    return blocks;
  }
  // T3 — never convert: a transfer between two currencies cannot be reversed automatically.
  if (
    transfer &&
    movement.caisse.devise !== movement.caisseDestination!.devise
  ) {
    blocks.push({
      code: 'DEVISES_DIFFERENTES',
      message: `Les comptes « ${movement.caisse.nom} » (${movement.caisse.devise}) et « ${movement.caisseDestination!.nom} » (${movement.caisseDestination!.devise}) n’ont pas la même devise : aucune conversion n’est effectuée, annulation impossible.`,
    });
    return blocks;
  }
  // The account that gives the funds back must cover the whole amount: never below zero (D3, T1),
  // never partial. Entry → the account itself; transfer → its destination; exit → nobody.
  const { giver } = counterEntryAccounts(movement);
  if (giver) {
    const balance = balanceOf(balances, movement, giver.id);
    if (balance === null || balance.lessThan(amount)) {
      const available =
        balance === null
          ? 'indisponible'
          : `${balance.toFixed(2)} ${giver.devise}`;
      blocks.push({
        code: 'SOLDE_INSUFFISANT',
        message: transfer
          ? `Solde insuffisant sur le compte de destination « ${giver.nom} » : ${available} disponibles pour restituer ${amount.toFixed(2)} ${giver.devise} au compte « ${movement.caisse.nom} ». Les fonds transférés ont probablement déjà été utilisés.`
          : `Solde insuffisant sur « ${giver.nom} » : ${available} disponibles pour ${amount.toFixed(2)} ${giver.devise} à contre-passer. Les fonds ont probablement déjà été utilisés.`,
      });
    }
  }
  return blocks;
}

// ============================================================================
// FINANCE F04.4 — invoice payments (cible PAIEMENT)
// ============================================================================

/**
 * FINANCE F04.7.2a — the payment, its original movement and its invoice are read in ONE statement
 * (payment-cancellation-context.ts) instead of the PAYMENT_INCLUDE / BILLING_INVOICE_INCLUDE tree:
 * same fields, same rules below.
 */
type TargetPayment = PaymentCancellationTarget;

/** FINANCE F04.5 — the F04.4 rule now lives in billing.ts (shared with imputation withdrawal). */
export type PaymentFeeTransition = OpeningFeeTransition;

/**
 * Everything decided before cancelling an invoice payment (pure; shared by preview and confirmation).
 * `before` / `after` come from readInvoiceBalance — the SAME rule as every invoice reading — on the
 * invoice with and without this payment; the new status is after.statutCalcule (resolveInvoiceStatus).
 */
export function paymentCancellationAnalysis(
  payment: TargetPayment,
  accountBalance: Prisma.Decimal | null,
) {
  const blocks: CancellationBlock[] = [];
  const invoice = payment.facture;
  const movement = payment.mouvementFinance;
  const amount = new Prisma.Decimal(payment.montant);
  const before = readInvoiceBalance(invoice);
  const after = readInvoiceBalance({
    ...invoice,
    paiements: invoice.paiements.filter((row) => row.id !== payment.id),
  });
  let feeTransition: PaymentFeeTransition | null = null;
  const result = () => ({ blocks, before, after, feeTransition });
  const incoherent = (message: string) =>
    blocks.push({ code: 'DONNEE_HISTORIQUE_INCOHERENTE', message });

  // P7 — historical payments without a cash movement cannot be reversed.
  if (!movement) {
    incoherent(
      'Ce paiement historique n’a pas de mouvement d’encaissement : il ne peut pas être contre-passé avant la reprise des données.',
    );
    return result();
  }
  if (movement.contrePassation || movement.annulationOrigine) {
    blocks.push({
      code: 'DEJA_ANNULEE',
      message:
        'Ce paiement a déjà été annulé : une seule contre-passation est possible.',
    });
    return result();
  }
  if (
    movement.source === SourceMouvementFinance.CONTRE_PASSATION ||
    movement.contrePasseMouvementId
  ) {
    blocks.push({
      code: 'CONTRE_PASSATION',
      message: 'Une contre-passation ne peut pas être annulée.',
    });
    return result();
  }
  const conform =
    movement.type === TypeMouvementFinance.ENTREE &&
    movement.source === SourceMouvementFinance.PAIEMENT_FACTURE &&
    !movement.caisseDestinationId &&
    movement.dossierId === invoice.dossierId &&
    movement.paiement?.id === payment.id &&
    !movement.provision &&
    !movement.fraisOuvertureDossier &&
    // DEV-05 — the receipt of the payment itself (PAIEMENT_FACTURE) is expected; any other receipt is not.
    (!movement.recuEncaissement || movement.recuEncaissement.type === 'PAIEMENT_FACTURE') &&
    amount.isFinite() &&
    amount.greaterThan(0) &&
    amount.decimalPlaces() <= 2 &&
    new Prisma.Decimal(movement.montant).equals(amount);
  if (!conform) {
    incoherent(
      'Le mouvement d’encaissement de ce paiement n’est pas conforme (type, source, dossier, montant ou rattachement) : une vérification des données est nécessaire avant toute annulation.',
    );
    return result();
  }
  if (!isoCurrency(movement.caisse.devise)) {
    blocks.push({
      code: 'DEVISE_HISTORIQUE',
      message: `Le compte « ${movement.caisse.nom} » utilise la devise historique « ${movement.caisse.devise} » : annulation impossible avant la reprise des données.`,
    });
    return result();
  }
  if (movement.caisse.devise !== 'XOF') {
    blocks.push({
      code: 'DEVISES_DIFFERENTES',
      message: `Les factures sont réglées en XOF ; le compte « ${movement.caisse.nom} » est en ${movement.caisse.devise} : aucune conversion n’est effectuée, annulation impossible.`,
    });
    return result();
  }
  // P3 — the invoice must be readable without ambiguity, before AND after.
  const invoicePayment = invoice.paiements.find((row) => row.id === payment.id);
  const recognized = invoicePayment
    ? recognizedCash(
        invoicePayment.montant,
        invoicePayment.mouvementFinance,
        invoice.dossierId,
        'PAIEMENT_FACTURE',
      )
    : null;
  if (
    recognized === null ||
    before.totalRegle === null ||
    before.statutCalcule === null ||
    after.totalRegle === null ||
    after.statutCalcule === null
  ) {
    blocks.push({
      code: 'FACTURE_AMBIGUE',
      message: `La facture ${invoice.numero} présente une lecture historique ambiguë${before.avertissements.length ? ` (${before.avertissements[0]})` : ''} : son règlement et son statut ne peuvent pas être recalculés avec certitude, annulation bloquée.`,
    });
    return result();
  }
  // P4 — opening fee settled THROUGH this invoice: only with proof (no own cash movement, invoice
  // stored PAYEE and fully settled before). Fees paid independently are never touched.
  // (Same rule as before F04.5, now shared: billing.ts openingFeeRegularisation.)
  const feeDecision = openingFeeRegularisation(invoice, before, after);
  if (feeDecision.ambiguous) {
    blocks.push({
      code: 'FRAIS_OUVERTURE_AMBIGUS',
      message: `Les frais d’ouverture rattachés à la facture ${invoice.numero} sont marqués payés sans preuve qu’ils l’ont été par le règlement de cette facture : annulation bloquée pour ne pas modifier leur statut à tort.`,
    });
    return result();
  }
  feeTransition = feeDecision.transition;
  // D3 — the account gives the money back: never below zero, never partial.
  if (accountBalance === null || accountBalance.lessThan(amount)) {
    const available =
      accountBalance === null
        ? 'indisponible'
        : `${accountBalance.toFixed(2)} ${movement.caisse.devise}`;
    blocks.push({
      code: 'SOLDE_INSUFFISANT',
      message: `Solde insuffisant sur « ${movement.caisse.nom} » : ${available} disponibles pour contre-passer ${amount.toFixed(2)} ${movement.caisse.devise} du paiement de la facture ${invoice.numero}. Les fonds ont probablement déjà été utilisés.`,
    });
  }
  return result();
}

/** Invoice block of the preview and of the confirmation result (exact amounts from the backend). */
function paymentInvoiceSummary(
  payment: TargetPayment,
  analysis: ReturnType<typeof paymentCancellationAnalysis>,
) {
  const invoice = payment.facture;
  const fee = invoice.fraisOuvertureDossier;
  return {
    id: invoice.id,
    numero: invoice.numero,
    paiementId: payment.id,
    montantTTCExact: analysis.before.montantTTC,
    montantPaiementExact: exact(payment.montant),
    totalRegleAvantExact: analysis.before.totalRegle,
    totalRegleApresExact: analysis.after.totalRegle,
    resteAPayerAvantExact: analysis.before.solde,
    resteAPayerApresExact: analysis.after.solde,
    statutAvant: invoice.statut,
    statutApres: analysis.after.statutCalcule,
    fraisOuverture: fee
      ? {
          id: fee.id,
          statutAvant: fee.statut,
          statutApres: analysis.feeTransition ? 'FACTURE' : fee.statut,
          impact: analysis.feeTransition
            ? ('RETOUR_A_FACTURE' as const)
            : ('AUCUN' as const),
        }
      : null,
  };
}


// ============================================================================
// FINANCE F04.5 — provisions (cible PROVISION)
// ============================================================================

/** Everything the provision cancellation needs, read in ONE round trip (see readProvisionTarget). */
export type ProvisionTarget = {
  id: string;
  dossierId: string;
  dossierReference: string;
  montant: Prisma.Decimal;
  factureId: string | null;
  datePaiement: Date;
  moyenPaiement: string | null;
  recu: { id: string; numero: string } | null;
  imputations: {
    id: string;
    factureId: string;
    factureNumero: string;
    montant: string;
  }[];
  movement: null | {
    id: string;
    type: string;
    source: string;
    categorie: string;
    montant: Prisma.Decimal;
    dossierId: string | null;
    caisseId: string;
    caisseDestinationId: string | null;
    contrePasseMouvementId: string | null;
    moyenPaiement: string | null;
    tiers: string | null;
    description: string | null;
    date: Date;
    caisse: {
      id: string;
      nom: string;
      type: string;
      devise: string;
      active: boolean;
    } | null;
    paiementId: string | null;
    fraisOuvertureId: string | null;
    contrePassationId: string | null;
    annulationOrigineId: string | null;
  };
};

type ProvisionTargetRow = {
  id: string;
  dossierId: string;
  dossierReference: string;
  montant: string;
  factureId: string | null;
  datePaiement: Date | string;
  moyenPaiement: string | null;
  mId: string | null;
  mType: string | null;
  mSource: string | null;
  mCategorie: string | null;
  mMontant: string | null;
  mDossierId: string | null;
  mCaisseId: string | null;
  mCaisseDestinationId: string | null;
  mContrePasseMouvementId: string | null;
  mMoyenPaiement: string | null;
  mTiers: string | null;
  mDescription: string | null;
  mDate: Date | string | null;
  cId: string | null;
  cNom: string | null;
  cType: string | null;
  cDevise: string | null;
  cActive: boolean | null;
  paiementId: string | null;
  fraisOuvertureId: string | null;
  contrePassationId: string | null;
  annulationOrigineId: string | null;
  recuId: string | null;
  recuNumero: string | null;
  imputations: unknown;
};

/**
 * Provision + cash movement + account + receipt + shared-use flags + imputations (with the invoice
 * numbers) in ONE statement: Prisma's default relation loading would need ~11 round trips here (one
 * per relation level), which is what made F04.4 slow on a remote database. Amounts are read as text
 * (exact decimals, never floats). No invoice tree is loaded: a provision with imputations is blocked.
 * FINANCE F04.5d — ACTIVE imputations only: withdrawn ones are history and never block a cancellation.
 */
export async function readProvisionTarget(
  db: Prisma.TransactionClient,
  provisionId: string,
): Promise<ProvisionTarget | null> {
  const rows = await db.$queryRaw<ProvisionTargetRow[]>(Prisma.sql`
    SELECT p."id", p."dossierId", d."reference" AS "dossierReference", p."montant"::text AS "montant",
           p."factureId", p."datePaiement", p."moyenPaiement",
           m."id" AS "mId", m."type"::text AS "mType", m."source"::text AS "mSource",
           m."categorie"::text AS "mCategorie", m."montant"::text AS "mMontant", m."dossierId" AS "mDossierId",
           m."caisseId" AS "mCaisseId", m."caisseDestinationId" AS "mCaisseDestinationId",
           m."contrePasseMouvementId" AS "mContrePasseMouvementId", m."moyenPaiement"::text AS "mMoyenPaiement",
           m."tiers" AS "mTiers", m."description" AS "mDescription", m."date" AS "mDate",
           c."id" AS "cId", c."nom" AS "cNom", c."type"::text AS "cType", c."devise" AS "cDevise", c."active" AS "cActive",
           (SELECT x."id" FROM "Paiement" x WHERE x."mouvementFinanceId" = m."id") AS "paiementId",
           (SELECT x."id" FROM "FraisOuvertureDossier" x WHERE x."mouvementFinanceId" = m."id") AS "fraisOuvertureId",
           (SELECT x."id" FROM "MouvementFinance" x WHERE x."contrePasseMouvementId" = m."id") AS "contrePassationId",
           (SELECT x."id" FROM "AnnulationFinanciere" x WHERE x."mouvementOrigineId" = m."id") AS "annulationOrigineId",
           r."id" AS "recuId", r."numero" AS "recuNumero",
           COALESCE((SELECT json_agg(json_build_object('id', i."id", 'factureId', i."factureId",
                                                       'factureNumero', f."numero", 'montant', i."montant"::text)
                                     ORDER BY i."dateImputation", i."id")
                       FROM "ImputationProvision" i JOIN "Facture" f ON f."id" = i."factureId"
                      WHERE i."provisionId" = p."id" AND i."active" IS TRUE), '[]'::json) AS "imputations"
      FROM "Provision" p
      JOIN "Dossier" d ON d."id" = p."dossierId"
      LEFT JOIN "MouvementFinance" m ON m."id" = p."mouvementFinanceId"
      LEFT JOIN "Caisse" c ON c."id" = m."caisseId"
      LEFT JOIN "RecuEncaissement" r ON r."mouvementFinanceId" = m."id"
     WHERE p."id" = ${provisionId}`);
  const row = rows[0];
  if (!row) return null;
  const imputations = (
    typeof row.imputations === 'string'
      ? JSON.parse(row.imputations)
      : row.imputations
  ) as ProvisionTarget['imputations'];
  return {
    id: row.id,
    dossierId: row.dossierId,
    dossierReference: row.dossierReference,
    montant: new Prisma.Decimal(row.montant),
    factureId: row.factureId,
    datePaiement: new Date(row.datePaiement),
    moyenPaiement: row.moyenPaiement,
    recu:
      row.recuId && row.recuNumero
        ? { id: row.recuId, numero: row.recuNumero }
        : null,
    imputations,
    movement:
      row.mId === null
        ? null
        : {
            id: row.mId,
            type: row.mType!,
            source: row.mSource!,
            categorie: row.mCategorie!,
            montant: new Prisma.Decimal(row.mMontant!),
            dossierId: row.mDossierId,
            caisseId: row.mCaisseId!,
            caisseDestinationId: row.mCaisseDestinationId,
            contrePasseMouvementId: row.mContrePasseMouvementId,
            moyenPaiement: row.mMoyenPaiement,
            tiers: row.mTiers,
            description: row.mDescription,
            date: new Date(row.mDate!),
            caisse:
              row.cId === null
                ? null
                : {
                    id: row.cId,
                    nom: row.cNom!,
                    type: row.cType!,
                    devise: row.cDevise!,
                    active: row.cActive!,
                  },
            paiementId: row.paiementId,
            fraisOuvertureId: row.fraisOuvertureId,
            contrePassationId: row.contrePassationId,
            annulationOrigineId: row.annulationOrigineId,
          },
  };
}

/** Account of the provision's cash movement (to lock it first), in one round trip. */
async function locateProvisionAccount(
  db: Prisma.TransactionClient,
  provisionId: string,
): Promise<{ caisseId: string | null } | null> {
  const rows = await db.$queryRaw<{ caisseId: string | null }[]>(Prisma.sql`
    SELECT m."caisseId" FROM "Provision" p LEFT JOIN "MouvementFinance" m ON m."id" = p."mouvementFinanceId"
     WHERE p."id" = ${provisionId}`);
  return rows[0] ?? null;
}

const isCancelledTarget = (target: ProvisionTarget) =>
  !!target.movement?.contrePassationId || !!target.movement?.annulationOrigineId;

/** Balance of the provision (initial / imputed / available), same rule as every provision reading. */
export function provisionTargetBalance(target: ProvisionTarget) {
  return readProvisionBalance({
    montant: target.montant,
    factureId: target.factureId,
    imputations: target.imputations,
    annulee: isCancelledTarget(target),
  });
}

/**
 * Everything decided before cancelling a provision (pure; shared by preview and confirmation, which
 * re-reads the target after locking the account then the provision). Data-integrity blocks stop the
 * analysis (most fundamental first); business blocks (historical allocation, imputations, balance)
 * are all reported so the user sees every reason at once.
 */
export function provisionCancellationAnalysis(
  target: ProvisionTarget,
  accountBalance: Prisma.Decimal | null,
) {
  const blocks: CancellationBlock[] = [];
  const warnings: CancellationWarning[] = [];
  const balance = provisionTargetBalance(target);
  const result = () => ({ blocks, warnings, balance });
  const incoherent = (message: string) =>
    blocks.push({ code: 'DONNEE_HISTORIQUE_INCOHERENTE', message });
  const movement = target.movement;
  const amount = new Prisma.Decimal(target.montant);

  // D3 — historical provisions without a cash movement cannot be reversed.
  if (!movement) {
    incoherent(
      'Cette provision historique n’a pas de mouvement d’encaissement : elle ne peut pas être contre-passée avant la reprise des données.',
    );
    return result();
  }
  if (movement.contrePassationId || movement.annulationOrigineId) {
    blocks.push({
      code: 'DEJA_ANNULEE',
      message:
        'Cette provision a déjà été annulée : une seule contre-passation est possible.',
    });
    return result();
  }
  if (
    movement.source === SourceMouvementFinance.CONTRE_PASSATION ||
    movement.contrePasseMouvementId
  ) {
    blocks.push({
      code: 'CONTRE_PASSATION',
      message: 'Une contre-passation ne peut pas être annulée.',
    });
    return result();
  }
  const conform =
    movement.type === TypeMouvementFinance.ENTREE &&
    movement.source === SourceMouvementFinance.PROVISION &&
    movement.categorie === 'PROVISION' &&
    !movement.caisseDestinationId &&
    movement.dossierId === target.dossierId &&
    !!movement.caisse &&
    !movement.paiementId &&
    !movement.fraisOuvertureId &&
    amount.isFinite() &&
    amount.greaterThan(0) &&
    amount.decimalPlaces() <= 2 &&
    movement.montant.equals(amount);
  if (!conform) {
    incoherent(
      'Le mouvement d’encaissement de cette provision n’est pas conforme (type, source, catégorie, dossier, montant, compte ou rattachement partagé) : une vérification des données est nécessaire avant toute annulation.',
    );
    return result();
  }
  const account = movement.caisse!;
  if (!isoCurrency(account.devise)) {
    blocks.push({
      code: 'DEVISE_HISTORIQUE',
      message: `Le compte « ${account.nom} » utilise la devise historique « ${account.devise} » : annulation impossible avant la reprise des données.`,
    });
    return result();
  }
  if (account.devise !== 'XOF') {
    blocks.push({
      code: 'DEVISES_DIFFERENTES',
      message: `Les provisions sont encaissées en XOF ; le compte « ${account.nom} » est en ${account.devise} : aucune conversion n’est effectuée, annulation impossible.`,
    });
    return result();
  }
  // D2 — a historical allocation (factureId) does not prove the amount used: never reversed.
  if (target.factureId) {
    blocks.push({
      code: 'AFFECTATION_HISTORIQUE',
      message:
        'Cette provision porte une affectation historique à une facture, dont le montant réellement utilisé n’est pas démontré : annulation bloquée avant la reprise des données.',
    });
  }
  // D1 — any imputation, even partial, blocks: withdraw them first (each recalculates its invoice).
  if (target.imputations.length) {
    const list = target.imputations
      .map((row) => `${row.factureNumero} (${row.montant} XOF)`)
      .join(', ');
    blocks.push({
      code: 'IMPUTATIONS_ACTIVES',
      message: `Cette provision est imputée sur ${target.imputations.length > 1 ? 'les factures' : 'la facture'} ${list} : retirez d’abord ${target.imputations.length > 1 ? 'ces imputations' : 'cette imputation'} avant d’annuler la provision.`,
    });
  }
  // F — the account gives the money back: never below zero, never partial.
  if (accountBalance === null || accountBalance.lessThan(amount)) {
    const available =
      accountBalance === null
        ? 'indisponible'
        : `${accountBalance.toFixed(2)} ${account.devise}`;
    blocks.push({
      code: 'SOLDE_INSUFFISANT',
      message: `Solde insuffisant sur « ${account.nom} » : ${available} disponibles pour contre-passer ${amount.toFixed(2)} ${account.devise} de la provision du dossier ${target.dossierReference}. Les fonds ont probablement déjà été utilisés.`,
    });
  }
  // D4 — deactivated account: allowed, never reactivated.
  if (!account.active)
    warnings.push({
      code: 'COMPTE_DESACTIVE',
      compteId: account.id,
      message: `Le compte « ${account.nom} » est désactivé : la contre-passation y sera enregistrée et il restera désactivé.`,
    });
  return result();
}

/** `provision` block of the preview and of the confirmation result (exact amounts). */
function provisionSummary(
  target: ProvisionTarget,
  balance: ReturnType<typeof provisionTargetBalance>,
) {
  const movement = target.movement;
  return {
    id: target.id,
    dossier: { id: target.dossierId, reference: target.dossierReference },
    dateEncaissement: target.datePaiement,
    recu: target.recu,
    montantInitialExact: exact(target.montant),
    montantImputeExact: balance.montantImpute,
    montantDisponibleExact: balance.montantDisponible,
    mode: balance.mode,
    annulee: balance.annulee,
    moyenPaiement: movement?.moyenPaiement ?? target.moyenPaiement,
    compte: movement?.caisse
      ? {
          id: movement.caisse.id,
          nom: movement.caisse.nom,
          devise: movement.caisse.devise,
          active: movement.caisse.active,
        }
      : null,
    devise: movement?.caisse?.devise ?? null,
    imputations: target.imputations.map((row) => ({
      id: row.id,
      factureId: row.factureId,
      factureNumero: row.factureNumero,
      montantExact: row.montant,
    })),
  };
}

/** Accounts of the movement: its account and, for a transfer, its destination. */
export function movementAccounts(movement: TargetMovement) {
  return movement.caisseDestination
    ? [movement.caisse, movement.caisseDestination]
    : [movement.caisse];
}

/** Shape of the counter-entry (pure; written by cancel()). */
export function counterEntryShape(movement: {
  type: TypeMouvementFinance;
  caisseId: string;
  caisseDestinationId: string | null;
}) {
  if (movement.type === TypeMouvementFinance.TRANSFERT)
    return {
      type: TypeMouvementFinance.TRANSFERT,
      caisseId: movement.caisseDestinationId!,
      caisseDestinationId: movement.caisseId,
    };
  return {
    type: opposite(movement.type),
    caisseId: movement.caisseId,
    caisseDestinationId: null,
  };
}

function blockException(block: CancellationBlock): HttpException {
  const body = { message: block.message, code: block.code };
  if (block.code === 'DEJA_ANNULEE') return new ConflictException(body);
  if (block.code === 'PERMISSION') return new ForbiddenException(body);
  return new UnprocessableEntityException(body);
}

const exact = (value: Prisma.Decimal) => new Prisma.Decimal(value).toFixed(2);
const serializeMovement = (row: ResultMovement) => ({
  id: row.id,
  type: row.type,
  montant: Number(row.montant),
  montantExact: exact(row.montant),
  categorie: row.categorie,
  source: row.source,
  date: row.date,
  description: row.description,
  dossierId: row.dossierId,
  compte: row.caisse,
  compteDestination: row.caisseDestination,
  contrePasseMouvementId: row.contrePasseMouvementId,
});
const serializeAnnulation = (row: AnnulationRecord) => ({
  id: row.id,
  cible: row.cible,
  cibleId: row.cibleId,
  motif: row.motif,
  dateEffet: row.dateEffet,
  createdAt: row.createdAt,
  auteur: row.auteur,
  mouvementOrigine: row.mouvementOrigine
    ? serializeMovement(row.mouvementOrigine)
    : null,
  contrePassations: row.contrePassations.map(serializeMovement),
});

@Injectable()
export class FinanceCancellationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activityLog: ActivityLogService,
    private readonly permissions: FinanceCancellationPermissionService,
    private readonly finance: FinancePermissionService,
  ) {}

  private async requireViewer(
    actorId: string,
    db: Prisma.TransactionClient | PrismaService,
  ) {
    const actor = await db.user.findUnique({
      where: { id: actorId },
      select: { active: true, role: true },
    });
    if (!actor?.active)
      throw new ForbiddenException(CANCELLATION_PERMISSION_MESSAGES.INACTIF);
    this.finance.require(
      this.finance.canViewMouvements(actor.role),
      'Consultation des mouvements financiers non autorisée.',
    );
  }

  /**
   * FINANCE F04.7.2e.1 — TARGET_INCLUDE read in ONE statement (billing-tree-read.ts, same shape) on the caller's
   * client: `findUnique({ include })` loaded its 9 relations concurrently on the transaction connection.
   */
  private async target(db: Prisma.TransactionClient, id: string): Promise<TargetMovement | null> {
    return (await readCancellationTarget(db, id)) as unknown as TargetMovement | null;
  }

  /**
   * FINANCE F04.7.2e.1 — ANNULATION_INCLUDE of a cancellation that exists in this transaction, in ONE statement
   * (readAnnulationRecord, F04.7.2a, same record) instead of concurrent relation loads.
   */
  private async annulationRecord(tx: Prisma.TransactionClient, id: string): Promise<AnnulationRecord> {
    const record = await readAnnulationRecord(tx, id);
    if (!record) throw new NotFoundException('Annulation introuvable.');
    return record;
  }

  /** Balances of every account touched by the movement, derived from movements (unchanged rule). */
  private async balances(
    db: Prisma.TransactionClient,
    movement: { caisseId: string; caisseDestinationId: string | null },
  ): Promise<Map<string, Prisma.Decimal>> {
    const ids = [movement.caisseId, movement.caisseDestinationId].filter(
      (id): id is string => !!id,
    );
    const rows = await readTreasuryAccounts(db, ids);
    return new Map(rows.map((row) => [row.id, row.solde]));
  }

  /**
   * GET /finance/annulations/apercu — read-only. It reserves nothing and guarantees nothing: the
   * confirmation re-checks everything in its own transaction.
   */
  async preview(cible: unknown, cibleId: unknown, actorId: string) {
    if (!SUPPORTED_CANCELLATION_TARGETS.some((target) => target === cible))
      throw new BadRequestException(
        'Type d’opération à annuler non pris en charge.',
      );
    if (typeof cibleId !== 'string' || !cibleId.trim() || cibleId.length > 200)
      throw new BadRequestException('Identifiant d’opération invalide.');
    if (cible === 'PAIEMENT') return this.previewPayment(cibleId, actorId);
    if (cible === 'PROVISION') return this.previewProvision(cibleId, actorId);
    const permissionCheck = this.previewPermission(actorId);
    return financeReadTransaction(
      this.prisma,
      async (tx) => {
        await this.requireViewer(actorId, tx);
        const movement = await this.target(tx, cibleId);
        if (!movement) throw new NotFoundException('Opération introuvable.');
        const balances = await this.balances(tx, movement);
        const permission = await permissionCheck;
        const blocks = cancellationBlocks(movement, balances);
        if (!permission.allowed)
          blocks.push({
            code: 'PERMISSION',
            message: CANCELLATION_PERMISSION_MESSAGES[permission.reason!],
          });
        const nature = cancellableNature(movement);
        const amount = new Prisma.Decimal(movement.montant);
        const transfer = nature === 'TRANSFERT';
        // F04.2 fields keep their meaning for entries/exits; for a transfer, `compte` /
        // `soldeActuelExact` / `soldeApresExact` describe the account that GIVES the funds back
        // (the original destination, whose balance is checked). Both accounts are in `soldes`.
        const { giver, receiver } = counterEntryAccounts(movement);
        const primary = transfer ? giver : movement.caisse;
        const delta = (accountId: string) =>
          nature === null
            ? null
            : giver?.id === accountId
              ? amount.negated()
              : receiver?.id === accountId
                ? amount
                : null;
        const balanceLine = (
          account: { id: string; nom: string; devise: string; active: boolean },
          role: 'COMPTE' | 'ORIGINE' | 'DESTINATION',
        ) => {
          const before = balances.get(account.id) ?? null;
          const change = delta(account.id);
          return {
            compteId: account.id,
            nom: account.nom,
            devise: account.devise,
            active: account.active,
            role,
            avantExact: before === null ? null : exact(before),
            apresExact:
              before === null || change === null
                ? null
                : exact(before.plus(change)),
          };
        };
        const soldes = transfer
          ? [
              balanceLine(movement.caisse, 'ORIGINE'),
              balanceLine(movement.caisseDestination!, 'DESTINATION'),
            ]
          : [balanceLine(movement.caisse, 'COMPTE')];
        const primaryLine = primary
          ? soldes.find((line) => line.compteId === primary.id)
          : undefined;
        const warnings = nature ? cancellationWarnings(movement) : [];
        return {
          cible: 'MOUVEMENT' as const,
          cibleId: movement.id,
          nature,
          operation: {
            id: movement.id,
            type: movement.type,
            source: movement.source,
            categorie: movement.categorie,
            date: movement.date,
            description: movement.description,
            montantExact: exact(amount),
            devise: movement.caisse?.devise ?? null,
            dossier: movement.dossier,
          },
          compte: primary
            ? {
                id: primary.id,
                nom: primary.nom,
                devise: primary.devise,
                active: primary.active,
              }
            : null,
          // FINANCE F04.3 — the original destination of a transfer (null otherwise).
          compteDestination: movement.caisseDestination
            ? {
                id: movement.caisseDestination.id,
                nom: movement.caisseDestination.nom,
                devise: movement.caisseDestination.devise,
                active: movement.caisseDestination.active,
              }
            : null,
          soldeActuelExact: primaryLine?.avantExact ?? null,
          soldeApresExact: primaryLine?.apresExact ?? null,
          soldes,
          contrePassation: nature
            ? {
                ...counterEntryShape(movement),
                montantExact: exact(amount),
                categorie: movement.categorie,
                date: 'DATE_DU_JOUR' as const,
              }
            : null,
          consequences: nature
            ? [
                transfer
                  ? `Un transfert de contre-passation de ${exact(amount)} ${movement.caisse.devise} sera enregistré à la date du jour de « ${movement.caisseDestination!.nom} » vers « ${movement.caisse.nom} ».`
                  : movement.type === TypeMouvementFinance.ENTREE
                    ? `Une sortie de contre-passation de ${exact(amount)} ${movement.caisse.devise} sera enregistrée à la date du jour sur « ${movement.caisse.nom} ».`
                    : `Une entrée de contre-passation de ${exact(amount)} ${movement.caisse.devise} sera enregistrée à la date du jour sur « ${movement.caisse.nom} ».`,
                'L’opération d’origine reste visible, marquée « Annulée » ; elle n’est ni modifiée ni supprimée.',
                ...(nature === 'DEPENSE_DOSSIER' && movement.dossier
                  ? [
                      `La dépense ne sera plus comptée dans les dépenses du dossier ${movement.dossier.reference}.`,
                    ]
                  : []),
                ...(transfer
                  ? [
                      'Un transfert n’est ni une recette ni une dépense : les statistiques de recettes et de dépenses ne changent pas.',
                    ]
                  : []),
                ...movementAccounts(movement)
                  .filter((account) => !account.active)
                  .map(
                    (account) =>
                      `Le compte « ${account.nom} » est désactivé : il le restera, seule cette contre-passation y est autorisée.`,
                  ),
                'Il s’agit d’une correction comptable, pas d’un remboursement : aucun virement ni paiement Mobile Money n’est effectué.',
              ]
            : [],
          avertissements: warnings,
          // FINANCE F04.4 — invoice block, only for cible PAIEMENT.
          facture: null,
          // FINANCE F04.5 — provision block, only for cible PROVISION.
          provision: null,
          blocages: blocks,
          permission: { canCancelFinancialOperation: permission.allowed },
          peutAnnuler: blocks.length === 0,
        };
      },
    );
  }

  /**
   * FINANCE F04.4b.2 — the preview's permission is informational (the confirmation re-checks it in
   * its own transaction): it is read on a pooled connection, in parallel with the financial snapshot,
   * instead of adding its round trips to the snapshot transaction.
   */
  private previewPermission(actorId: string) {
    const check = this.permissions.evaluate(actorId, this.prisma);
    check.catch(() => undefined); // awaited later; never an unhandled rejection if the snapshot fails first
    return check;
  }

  /** POST /finance/annulations — Idempotency-Key required (FINANCE F03 rules). */
  async cancel(dto: CreateAnnulationDto, actorId: string, rawKey: unknown) {
    const id = idempotentId('cancellation', requireIdempotencyKey(rawKey));
    if (
      !dto ||
      !SUPPORTED_CANCELLATION_TARGETS.some((target) => target === dto.cible)
    )
      throw new BadRequestException(
        'Type d’opération à annuler non pris en charge.',
      );
    if (typeof dto.cibleId !== 'string' || !dto.cibleId.trim())
      throw new BadRequestException('Identifiant d’opération invalide.');
    const reason = validCancellationReason(dto.motif);
    return treasuryTransaction(
      this.prisma,
      async (tx) => {
        await this.permissions.require(actorId, tx);
        // FINANCE F04.7.2a — scalar lookup first (one statement, no nested include issued concurrently
        // on the transaction connection); the full record is read only for an actual replay.
        const found = await tx.annulationFinanciere.findUnique({
          where: { id },
          select: { id: true, cible: true, cibleId: true, motif: true, auteurId: true },
        });
        if (found) {
          assertSameRequest([
            found.cible === dto.cible,
            found.cibleId === dto.cibleId,
            found.motif === reason,
            found.auteurId === actorId,
          ]);
          // FINANCE F04.4 — same shape as the first answer for a payment cancellation.
          if (found.cible === 'PAIEMENT')
            return this.paymentResult(tx, found.id, found.cibleId);
          // Other targets: the same record (FINANCE F04.7.2e.1: one statement, see annulationRecord).
          const replay = await this.annulationRecord(tx, id);
          // FINANCE F04.5 — same shape as the first answer for a provision cancellation.
          if (replay.cible === 'PROVISION')
            return this.provisionResult(tx, replay);
          return serializeAnnulation(replay);
        }
        // FINANCE F04.4 — invoice payment: same transaction, permission and replay rules.
        if (dto.cible === 'PAIEMENT')
          return this.cancelPaymentInTransaction(
            tx,
            dto.cibleId,
            actorId,
            id,
            reason,
          );
        // FINANCE F04.5 — provision: same transaction, permission and replay rules.
        if (dto.cible === 'PROVISION')
          return this.cancelProvisionInTransaction(
            tx,
            dto.cibleId,
            actorId,
            id,
            reason,
          );
        const located = await tx.mouvementFinance.findUnique({
          where: { id: dto.cibleId },
          select: { caisseId: true, caisseDestinationId: true },
        });
        if (!located) throw new NotFoundException('Opération introuvable.');
        // Same global order as every treasury writer: accounts first; for a transfer BOTH
        // accounts, sorted by lockTreasuryAccounts (same order as transfer creation: no deadlock).
        await lockTreasuryAccounts(
          tx,
          [located.caisseId, located.caisseDestinationId].filter(
            (accountId): accountId is string => !!accountId,
          ),
        );
        const movement = await this.target(tx, dto.cibleId);
        if (!movement) throw new NotFoundException('Opération introuvable.');
        const balances = await this.balances(tx, movement);
        const blocks = cancellationBlocks(movement, balances);
        if (blocks.length) throw blockException(blocks[0]);
        const shape = counterEntryShape(movement);
        const warnings = cancellationWarnings(movement);

        const effectiveDate = new Date();
        await tx.annulationFinanciere.create({
          data: {
            id,
            cible: 'MOUVEMENT',
            cibleId: movement.id,
            motif: reason,
            auteurId: actorId,
            dateEffet: effectiveDate,
            mouvementOrigineId: movement.id,
          },
        });
        // Written directly: a counter-entry is never an ordinary manual movement (no F02/F03 path,
        // allowed on a deactivated account — decisions D4/T2 — which stays deactivated).
        // FINANCE F04.3 — a transfer A→B is reversed by ONE transfer B→A.
        const reversal = await tx.mouvementFinance.create({
          data: {
            id: `reversal-${movement.id}`,
            type: shape.type,
            montant: movement.montant,
            categorie: movement.categorie,
            source: SourceMouvementFinance.CONTRE_PASSATION,
            sourceLibelle: 'Contre-passation',
            sourceReference: movement.id,
            tiers: movement.tiers,
            description: `Annulation : ${reason}`,
            date: effectiveDate,
            reference: null,
            caisseId: shape.caisseId,
            caisseDestinationId: shape.caisseDestinationId,
            moyenPaiement: movement.moyenPaiement,
            userId: actorId,
            dossierId: movement.dossierId,
            contrePasseMouvementId: movement.id,
            annulationId: id,
          },
        });
        await this.activityLog.log(
          {
            userId: actorId,
            action: 'ANNULATION_FINANCIERE',
            entityType: 'AnnulationFinanciere',
            entityId: id,
            dossierId: movement.dossierId ?? undefined,
            metadata: {
              cible: 'MOUVEMENT',
              nature: cancellableNature(movement),
              mouvementOrigineId: movement.id,
              contrePassationId: reversal.id,
              motif: reason,
              dateEffet: effectiveDate.toISOString(),
              montantExact: exact(movement.montant),
              devise: movement.caisse.devise,
              caisseId: movement.caisseId,
              // FINANCE F04.3 — transfer audit: original destination and counter-entry direction.
              caisseDestinationId: movement.caisseDestinationId,
              contrePassationCaisseId: reversal.caisseId,
              contrePassationCaisseDestinationId: reversal.caisseDestinationId,
              dossierId: movement.dossierId,
              typeOrigine: movement.type,
              typeContrePassation: reversal.type,
              avertissements: warnings.map((warning) => warning.code),
              comptesDesactives: movementAccounts(movement)
                .filter((account) => !account.active)
                .map((account) => account.id),
            },
          },
          tx,
        );
        return serializeAnnulation(await this.annulationRecord(tx, id));
      },
      // FINANCE F04.4b.2 — idempotent (F03) + remote-database limits; Serializable unchanged.
      { idempotent: true, ...FINANCE_TRANSACTION_LIMITS },
    );
  }

  /** FINANCE F04.4 — GET /finance/annulations/apercu?cible=PAIEMENT&id=<paiementId> (read-only). */
  private previewPayment(paiementId: string, actorId: string) {
    const permissionCheck = this.previewPermission(actorId);
    return financeReadTransaction(
      this.prisma,
      async (tx) => {
        await this.requireViewer(actorId, tx);
        // FINANCE F04.7.2a — one statement for payment + movement + invoice (was 50+ Prisma statements).
        const payment = (await readPaymentCancellationContext(tx, paiementId, actorId)).target;
        if (!payment) throw new NotFoundException('Paiement introuvable.');
        const movement = payment.mouvementFinance;
        const balances = movement
          ? await this.balances(tx, movement)
          : new Map<string, Prisma.Decimal>();
        const accountBalance = movement
          ? (balances.get(movement.caisseId) ?? null)
          : null;
        const permission = await permissionCheck;
        const analysis = paymentCancellationAnalysis(payment, accountBalance);
        const blocks = [...analysis.blocks];
        if (!permission.allowed)
          blocks.push({
            code: 'PERMISSION',
            message: CANCELLATION_PERMISSION_MESSAGES[permission.reason!],
          });
        const amount = new Prisma.Decimal(payment.montant);
        const invoice = payment.facture;
        const line = movement
          ? {
              compteId: movement.caisse.id,
              nom: movement.caisse.nom,
              devise: movement.caisse.devise,
              active: movement.caisse.active,
              role: 'COMPTE' as const,
              avantExact:
                accountBalance === null ? null : exact(accountBalance),
              apresExact:
                accountBalance === null
                  ? null
                  : exact(accountBalance.minus(amount)),
            }
          : null;
        const summary = paymentInvoiceSummary(payment, analysis);
        return {
          cible: 'PAIEMENT' as const,
          cibleId: payment.id,
          nature: 'PAIEMENT_FACTURE' as const,
          operation: {
            id: movement?.id ?? payment.id,
            type: movement?.type ?? TypeMouvementFinance.ENTREE,
            source: movement?.source ?? SourceMouvementFinance.PAIEMENT_FACTURE,
            categorie: movement?.categorie ?? 'PAIEMENT_FACTURE',
            date: payment.datePaiement,
            description: movement?.description ?? payment.note,
            montantExact: exact(amount),
            devise: movement?.caisse.devise ?? null,
            // FINANCE F04.4b.1 — real means of the original encashment: the movement (accounting
            // record), else the payment row (historical payments without a movement).
            moyenPaiement: movement?.moyenPaiement ?? payment.moyenPaiement ?? null,
            dossier: invoice.dossier
              ? { id: invoice.dossier.id, reference: invoice.dossier.reference }
              : null,
          },
          compte: movement
            ? {
                id: movement.caisse.id,
                nom: movement.caisse.nom,
                devise: movement.caisse.devise,
                active: movement.caisse.active,
              }
            : null,
          compteDestination: null,
          soldeActuelExact: line?.avantExact ?? null,
          soldeApresExact: line?.apresExact ?? null,
          soldes: line ? [line] : [],
          contrePassation: movement
            ? {
                ...counterEntryShape(movement),
                montantExact: exact(amount),
                categorie: movement.categorie,
                date: 'DATE_DU_JOUR' as const,
              }
            : null,
          consequences: movement
            ? [
                `Une sortie de contre-passation de ${exact(amount)} ${movement.caisse.devise} sera enregistrée à la date du jour sur « ${movement.caisse.nom} ».`,
                `La facture ${invoice.numero} passera de ${summary.statutAvant} à ${summary.statutApres ?? 'indéterminé'} ; reste à payer : ${summary.resteAPayerAvantExact ?? '—'} → ${summary.resteAPayerApresExact ?? '—'} XOF.`,
                ...(analysis.feeTransition
                  ? [
                      'Les frais d’ouverture inclus dans cette facture repasseront de « payés » à « facturés ».',
                    ]
                  : []),
                'Le paiement d’origine reste visible, marqué « Annulé » ; il n’est ni modifié ni supprimé. Un nouveau règlement pourra être enregistré.',
                'Il s’agit d’une correction comptable, pas d’un remboursement : aucun virement ni paiement Mobile Money n’est effectué.',
              ]
            : [],
          avertissements: [] as CancellationWarning[],
          facture: summary,
          provision: null,
          blocages: blocks,
          permission: { canCancelFinancialOperation: permission.allowed },
          peutAnnuler: blocks.length === 0,
        };
      },
    );
  }

  /**
   * FINANCE F04.4 — cancellation of a direct invoice payment, inside the caller's Serializable
   * transaction (permission and replay already handled). Lock order: account, then invoice (same
   * global order as addPaiement). Everything is re-read after locking.
   */
  private async cancelPaymentInTransaction(
    tx: Prisma.TransactionClient,
    paiementId: string,
    actorId: string,
    id: string,
    reason: string,
  ) {
    const located = await locatePayment(tx, paiementId);
    if (!located) throw new NotFoundException('Paiement introuvable.');
    if (located.caisseId) await lockTreasuryAccounts(tx, [located.caisseId]);
    await lockBillingRows(tx, 'facture', [located.factureId]);
    // FINANCE F04.7.2a — everything is re-read AFTER the locks, in ONE statement (was 50+).
    const context = await readPaymentCancellationContext(tx, paiementId, actorId);
    const payment = context.target;
    if (!payment) throw new NotFoundException('Paiement introuvable.');
    const movement = payment.mouvementFinance;
    const accountBalance = movement
      ? ((await this.balances(tx, movement)).get(movement.caisseId) ?? null)
      : null;
    const analysis = paymentCancellationAnalysis(payment, accountBalance);
    if (analysis.blocks.length) throw blockException(analysis.blocks[0]);
    const original = movement!;
    const invoice = payment.facture;
    const statusAfter = analysis.after.statutCalcule!;

    const effectiveDate = new Date();
    const annulation = await tx.annulationFinanciere.create({
      data: {
        id,
        cible: 'PAIEMENT',
        cibleId: payment.id,
        motif: reason,
        auteurId: actorId,
        dateEffet: effectiveDate,
        mouvementOrigineId: original.id,
      },
    });
    // Internal regularisation only: never an external refund.
    const reversal = await tx.mouvementFinance.create({
      data: {
        id: `reversal-${original.id}`,
        type: TypeMouvementFinance.SORTIE,
        montant: original.montant,
        categorie: original.categorie,
        source: SourceMouvementFinance.CONTRE_PASSATION,
        sourceLibelle: `Contre-passation du paiement de la facture ${invoice.numero}`,
        sourceReference: original.id,
        tiers: original.tiers,
        description: `Annulation : ${reason}`,
        date: effectiveDate,
        reference: null,
        caisseId: original.caisseId,
        caisseDestinationId: null,
        moyenPaiement: original.moyenPaiement,
        userId: actorId,
        dossierId: original.dossierId,
        contrePasseMouvementId: original.id,
        annulationId: id,
      },
    });
    await tx.facture.update({
      where: { id: invoice.id },
      data: { statut: statusAfter },
    });
    if (analysis.feeTransition) {
      await tx.fraisOuvertureDossier.update({
        where: { id: analysis.feeTransition.id },
        data: { statut: 'FACTURE', datePaiement: null },
      });
      await this.activityLog.log(
        {
          userId: actorId,
          action: 'FRAIS_OUVERTURE_REGULARISES',
          entityType: 'FraisOuvertureDossier',
          entityId: analysis.feeTransition.id,
          dossierId: invoice.dossierId,
          metadata: {
            annulationId: id,
            factureId: invoice.id,
            factureNumero: invoice.numero,
            statutAvant: 'PAYE',
            statutApres: 'FACTURE',
            datePaiementAvant:
              analysis.feeTransition.datePaiementAvant?.toISOString() ?? null,
          },
        },
        tx,
      );
    }
    await this.activityLog.log(
      {
        userId: actorId,
        action: 'ANNULATION_FINANCIERE',
        entityType: 'AnnulationFinanciere',
        entityId: id,
        dossierId: invoice.dossierId,
        metadata: {
          cible: 'PAIEMENT',
          nature: 'PAIEMENT_FACTURE',
          paiementId: payment.id,
          factureId: invoice.id,
          factureNumero: invoice.numero,
          mouvementOrigineId: original.id,
          contrePassationId: reversal.id,
          caisseId: original.caisseId,
          montantExact: exact(original.montant),
          devise: original.caisse.devise,
          motif: reason,
          dateEffet: effectiveDate.toISOString(),
          statutAvant: invoice.statut,
          statutApres: statusAfter,
          totalRegleAvant: analysis.before.totalRegle,
          totalRegleApres: analysis.after.totalRegle,
          resteAPayerAvant: analysis.before.solde,
          resteAPayerApres: analysis.after.solde,
          fraisOuverture: analysis.feeTransition
            ? {
                id: analysis.feeTransition.id,
                statutAvant: 'PAYE',
                statutApres: 'FACTURE',
              }
            : null,
        },
      },
      tx,
    );
    // FINANCE F04.4b.2 — the invoice state after cancellation was computed above, in this
    // transaction, by readInvoiceBalance on the locked invoice: no second read of the whole tree.
    // FINANCE F04.7.2a — the cancellation record is built from the rows just written and the original
    // movement read after the locks (same fields as ANNULATION_INCLUDE; the replay reads it from the
    // database and an integration test proves both answers identical).
    const account = { id: original.caisse.id, nom: original.caisse.nom, devise: original.caisse.devise };
    const destination = original.caisseDestination
      ? { id: original.caisseDestination.id, nom: original.caisseDestination.nom, devise: original.caisseDestination.devise }
      : null;
    const record: AnnulationRecord = {
      ...annulation,
      auteur: context.actor!,
      mouvementOrigine: {
        id: original.id, type: original.type, montant: original.montant, categorie: original.categorie, source: original.source,
        date: original.date, description: original.description, dossierId: original.dossierId, caisseId: original.caisseId,
        caisseDestinationId: original.caisseDestinationId, contrePasseMouvementId: original.contrePasseMouvementId,
        annulationId: original.annulationId, createdAt: original.createdAt, caisse: account, caisseDestination: destination,
      },
      contrePassations: [{
        id: reversal.id, type: reversal.type, montant: reversal.montant, categorie: reversal.categorie, source: reversal.source,
        date: reversal.date, description: reversal.description, dossierId: reversal.dossierId, caisseId: reversal.caisseId,
        caisseDestinationId: reversal.caisseDestinationId, contrePasseMouvementId: reversal.contrePasseMouvementId,
        annulationId: reversal.annulationId, createdAt: reversal.createdAt, caisse: account, caisseDestination: null,
      }],
    };
    return this.paymentResult(tx, id, payment.id, {
      id: invoice.id,
      numero: invoice.numero,
      statut: statusAfter,
      balance: analysis.after,
    }, record);
  }


  /** FINANCE F04.5 — GET /finance/annulations/apercu?cible=PROVISION&id=<provisionId> (read-only). */
  private previewProvision(provisionId: string, actorId: string) {
    const permissionCheck = this.previewPermission(actorId);
    return financeReadTransaction(this.prisma, async (tx) => {
      await this.requireViewer(actorId, tx);
      const target = await readProvisionTarget(tx, provisionId);
      if (!target) throw new NotFoundException('Provision introuvable.');
      const movement = target.movement;
      const accountBalance = movement?.caisse
        ? ((await this.balances(tx, movement)).get(movement.caisseId) ?? null)
        : null;
      const analysis = provisionCancellationAnalysis(target, accountBalance);
      const permission = await permissionCheck;
      const blocks = [...analysis.blocks];
      if (!permission.allowed)
        blocks.push({
          code: 'PERMISSION',
          message: CANCELLATION_PERMISSION_MESSAGES[permission.reason!],
        });
      const amount = new Prisma.Decimal(target.montant);
      const account = movement?.caisse ?? null;
      const line = account
        ? {
            compteId: account.id,
            nom: account.nom,
            devise: account.devise,
            active: account.active,
            role: 'COMPTE' as const,
            avantExact: accountBalance === null ? null : exact(accountBalance),
            apresExact:
              accountBalance === null
                ? null
                : exact(accountBalance.minus(amount)),
          }
        : null;
      const reversible = !!movement && !!account;
      return {
        cible: 'PROVISION' as const,
        cibleId: target.id,
        nature: 'PROVISION' as const,
        operation: {
          id: movement?.id ?? target.id,
          type: movement?.type ?? TypeMouvementFinance.ENTREE,
          source: movement?.source ?? SourceMouvementFinance.PROVISION,
          categorie: movement?.categorie ?? 'PROVISION',
          date: target.datePaiement,
          description: movement?.description ?? null,
          montantExact: exact(amount),
          devise: account?.devise ?? null,
          moyenPaiement: movement?.moyenPaiement ?? target.moyenPaiement,
          dossier: { id: target.dossierId, reference: target.dossierReference },
        },
        compte: account
          ? {
              id: account.id,
              nom: account.nom,
              devise: account.devise,
              active: account.active,
            }
          : null,
        compteDestination: null,
        soldeActuelExact: line?.avantExact ?? null,
        soldeApresExact: line?.apresExact ?? null,
        soldes: line ? [line] : [],
        contrePassation: reversible
          ? {
              type: TypeMouvementFinance.SORTIE,
              caisseId: account.id,
              caisseDestinationId: null,
              montantExact: exact(amount),
              categorie: movement.categorie,
              date: 'DATE_DU_JOUR' as const,
            }
          : null,
        consequences: reversible
          ? [
              `Une sortie de contre-passation de ${exact(amount)} ${account.devise} sera enregistrée à la date du jour sur « ${account.nom} ».`,
              `La provision, son encaissement d’origine${target.recu ? ` et le reçu ${target.recu.numero}` : ''} restent visibles, marqués « Annulés » : rien n’est supprimé.`,
              'Le montant disponible de la provision passera à 0 : elle ne pourra plus être imputée sur une facture.',
              ...(account.active
                ? []
                : [
                    `Le compte « ${account.nom} » est désactivé : il le restera, seule cette contre-passation y est autorisée.`,
                  ]),
              'Il s’agit d’une correction comptable, pas d’un remboursement : aucun virement ni paiement Mobile Money n’est effectué.',
            ]
          : [],
        avertissements: analysis.warnings,
        facture: null,
        provision: provisionSummary(target, analysis.balance),
        blocages: blocks,
        permission: { canCancelFinancialOperation: permission.allowed },
        peutAnnuler: blocks.length === 0,
      };
    });
  }

  /**
   * FINANCE F04.5 — cancellation of a provision, inside the caller's Serializable transaction
   * (permission and replay already handled). Lock order: account, then provision — compatible with
   * imputation create/withdraw (invoice, then provision; never an account) and with invoice payments
   * (account, then invoice). Everything is re-read after locking. The database triggers add the
   * serialisation point on the provision row (migration 20261125010000).
   */
  private async cancelProvisionInTransaction(
    tx: Prisma.TransactionClient,
    provisionId: string,
    actorId: string,
    id: string,
    reason: string,
  ) {
    const located = await locateProvisionAccount(tx, provisionId);
    if (!located) throw new NotFoundException('Provision introuvable.');
    if (located.caisseId) await lockTreasuryAccounts(tx, [located.caisseId]);
    await lockBillingRows(tx, 'provision', [provisionId]);
    const target = await readProvisionTarget(tx, provisionId);
    if (!target) throw new NotFoundException('Provision introuvable.');
    const movement = target.movement;
    const accountBalance = movement?.caisse
      ? ((await this.balances(tx, movement)).get(movement.caisseId) ?? null)
      : null;
    const analysis = provisionCancellationAnalysis(target, accountBalance);
    if (analysis.blocks.length) throw blockException(analysis.blocks[0]);
    const original = movement!;
    const account = original.caisse!;

    const effectiveDate = new Date();
    const annulation = await tx.annulationFinanciere.create({
      data: {
        id,
        cible: 'PROVISION',
        cibleId: target.id,
        motif: reason,
        auteurId: actorId,
        dateEffet: effectiveDate,
        mouvementOrigineId: original.id,
      },
    });
    // Internal regularisation only: never an external refund. Provision, original movement and
    // receipt are kept unchanged.
    const reversal = await tx.mouvementFinance.create({
      data: {
        id: `reversal-${original.id}`,
        type: TypeMouvementFinance.SORTIE,
        montant: original.montant,
        categorie: 'PROVISION',
        source: SourceMouvementFinance.CONTRE_PASSATION,
        sourceLibelle: `Contre-passation de la provision du dossier ${target.dossierReference}${target.recu ? ` (reçu ${target.recu.numero})` : ''}`,
        sourceReference: original.id,
        tiers: original.tiers,
        description: `Annulation : ${reason}`,
        date: effectiveDate,
        reference: null,
        caisseId: original.caisseId,
        caisseDestinationId: null,
        moyenPaiement: original.moyenPaiement as Prisma.MouvementFinanceCreateInput['moyenPaiement'],
        userId: actorId,
        dossierId: target.dossierId,
        contrePasseMouvementId: original.id,
        annulationId: id,
      },
    });
    await this.activityLog.log(
      {
        userId: actorId,
        action: 'ANNULATION_FINANCIERE',
        entityType: 'AnnulationFinanciere',
        entityId: id,
        dossierId: target.dossierId,
        metadata: {
          cible: 'PROVISION',
          nature: 'PROVISION',
          provisionId: target.id,
          dossierId: target.dossierId,
          recuId: target.recu?.id ?? null,
          recuNumero: target.recu?.numero ?? null,
          mouvementOrigineId: original.id,
          contrePassationId: reversal.id,
          caisseId: original.caisseId,
          montantExact: exact(original.montant),
          devise: account.devise,
          motif: reason,
          dateEffet: effectiveDate.toISOString(),
          avertissements: analysis.warnings.map((warning) => warning.code),
          compteDesactive: !account.active,
        },
      },
      tx,
    );
    const auteur = await tx.user.findUniqueOrThrow({
      where: { id: actorId },
      select: { id: true, name: true },
    });
    // FINANCE F04.4b.2 rule — the answer is built from the data of this transaction (no re-read of
    // the whole graph); the replay path re-reads it (provisionResult).
    const compte = { id: account.id, nom: account.nom, devise: account.devise };
    const movementResult = (row: {
      id: string;
      type: string;
      montant: Prisma.Decimal;
      categorie: string;
      source: string;
      date: Date;
      description: string | null;
      contrePasseMouvementId: string | null;
    }) => ({
      id: row.id,
      type: row.type,
      montant: Number(row.montant),
      montantExact: exact(row.montant),
      categorie: row.categorie,
      source: row.source,
      date: row.date,
      description: row.description,
      dossierId: target.dossierId,
      compte,
      compteDestination: null,
      contrePasseMouvementId: row.contrePasseMouvementId,
    });
    const after = provisionTargetBalance({
      ...target,
      movement: { ...original, contrePassationId: reversal.id },
    });
    return {
      id: annulation.id,
      cible: annulation.cible,
      cibleId: annulation.cibleId,
      motif: annulation.motif,
      dateEffet: annulation.dateEffet,
      createdAt: annulation.createdAt,
      auteur,
      mouvementOrigine: movementResult(original),
      contrePassations: [movementResult(reversal)],
      provision: provisionSummary(
        { ...target, movement: { ...original, contrePassationId: reversal.id } },
        after,
      ),
    };
  }

  /** Replay of a provision cancellation: same shape as the first answer, re-read from the database. */
  private async provisionResult(
    tx: Prisma.TransactionClient,
    record: AnnulationRecord,
  ) {
    const target = await readProvisionTarget(tx, record.cibleId);
    return {
      ...serializeAnnulation(record),
      provision: target
        ? provisionSummary(target, provisionTargetBalance(target))
        : null,
    };
  }

  /** Result of a payment cancellation (also on replay): annulation + current invoice state. */
  private async paymentResult(
    tx: Prisma.TransactionClient,
    annulationId: string,
    paiementId: string,
    computed?: {
      id: string;
      numero: string;
      statut: string;
      balance: ReturnType<typeof readInvoiceBalance>;
    },
    written?: AnnulationRecord,
  ) {
    // FINANCE F04.7.2a — confirmation: built from the rows just written; replay: ONE statement.
    const record: AnnulationRecord | null = written ?? (await readAnnulationRecord(tx, annulationId));
    if (!record) throw new NotFoundException('Annulation introuvable.');
    if (computed)
      return {
        ...serializeAnnulation(record),
        facture: {
          id: computed.id,
          numero: computed.numero,
          statut: computed.statut,
          totalRegleExact: computed.balance.totalRegle,
          resteAPayerExact: computed.balance.solde,
          reglementAutorise: computed.balance.reglementAutorise,
        },
      };
    // Replay: the invoice is read again (state may have changed since the first answer).
    // FINANCE F04.7.2a — same targeted reading as the confirmation (one statement, was 50+).
    const payment = (await readPaymentCancellationContext(tx, paiementId, record.auteurId)).target;
    if (!payment) throw new NotFoundException('Paiement introuvable.');
    const balance = readInvoiceBalance(payment.facture);
    return {
      ...serializeAnnulation(record),
      facture: {
        id: payment.facture.id,
        numero: payment.facture.numero,
        statut: payment.facture.statut,
        totalRegleExact: balance.totalRegle,
        resteAPayerExact: balance.solde,
        reglementAutorise: balance.reglementAutorise,
      },
    };
  }

  /** GET /finance/annulations — journal, most recent first. */
  async list(
    actorId: string,
    filters: {
      dossierId?: string;
      auteurId?: string;
      du?: string;
      au?: string;
      limit?: string;
    },
  ) {
    await this.requireViewer(actorId, this.prisma);
    const where: Prisma.AnnulationFinanciereWhereInput = {};
    if (filters.auteurId) where.auteurId = filters.auteurId;
    if (filters.dossierId)
      where.mouvementOrigine = { is: { dossierId: filters.dossierId } };
    const range = (value: string | undefined, end: boolean) => {
      if (!value) return undefined;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
        throw new BadRequestException('Date invalide (AAAA-MM-JJ).');
      return new Date(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}Z`);
    };
    const from = range(filters.du, false),
      to = range(filters.au, true);
    if (from || to)
      where.createdAt = {
        ...(from ? { gte: from } : {}),
        ...(to ? { lte: to } : {}),
      };
    const take = Math.min(
      Math.max(Number.parseInt(filters.limit ?? '100', 10) || 100, 1),
      200,
    );
    const rows = await this.prisma.annulationFinanciere.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take,
      include: ANNULATION_INCLUDE,
    });
    return rows.map(serializeAnnulation);
  }
}
