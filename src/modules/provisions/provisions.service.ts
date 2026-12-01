import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import { MoyenOperationCompte, Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateProvisionDto } from './dto/create-provision.dto';
import { CreateImputationProvisionDto } from './dto/create-imputation-provision.dto';
import { FINANCE_TRANSACTION_LIMITS, financeReadTransaction, lockTreasuryAccounts, treasuryTransaction } from '../../common/finance/treasury';
import { exactMoney } from '../../common/finance/financial-read';
import { allocateBillingNumber, BILLING_PROVISION_INCLUDE, billingAmount, lockBillingRows, openingFeeSettlementLog, serializeBillingProvision } from '../../common/finance/billing';
import { currentImputationState, IMPUTATION_WITHDRAWAL_REASON_MAX, IMPUTATION_WITHDRAWAL_REASON_MIN, ImputationContext, imputationCreationAnalysis, imputationSummary, imputationWithdrawalAnalysis, readImputationContext, WITHDRAWAL_CONSEQUENCES, WithdrawalBlock } from '../../common/finance/imputation-context';
import { FinancePermissionService } from '../finance/finance-permission.service';
import { FinanceCancellationPermissionService } from '../finance/finance-cancellation-permission.service';
import { ACTIVE_IMPUTATION_WHERE } from '../../common/finance/imputation-history';
import { readProvisionResult } from '../../common/finance/billing-tree-read';
import { assertSameRequest, idempotentId, normalizedText, requireIdempotencyKey, sameMoney, sameOptionalDate } from '../../common/finance/idempotency';
import { displaySetting, sameReceiptDisplay } from '../factures/facture-display-currency';
import { receiptDisplayFromRequest } from '../../common/finance/receipt-display';

/** Shape returned by POST /provisions (creation and replay). Unchanged from the previous inline include. */
/** Contract of the provision answer (read by readProvisionResult; exported as the oracle of the PG tests). */
export const PROVISION_RESULT_INCLUDE = {
  imputations: { where: ACTIVE_IMPUTATION_WHERE, include: { facture: { select: { id: true, numero: true, montantTTC: true, statut: true } } } },
  mouvementFinance: { include: {
    caisse: { select: { id: true, nom: true, type: true, institution: true, identifiant: true, titulaire: true, devise: true, active: true } },
    recuEncaissement: true,
  } },
} satisfies Prisma.ProvisionInclude;
type ProvisionAnswer = Prisma.ProvisionGetPayload<{ include: typeof PROVISION_RESULT_INCLUDE }>;
/**
 * FINANCE F04.7.2e.1 — PROVISION_RESULT_INCLUDE read in ONE statement on the transaction client (billing-tree-read.ts,
 * same shape): `findUniqueOrThrow({ include })` loaded its sibling relations concurrently on that connection.
 */
async function readProvisionAnswer(tx: Prisma.TransactionClient, id: string): Promise<ProvisionAnswer> {
  const row = await readProvisionResult(tx, id);
  if (!row) throw new NotFoundException('Provision introuvable.');
  return row as unknown as ProvisionAnswer;
}

@Injectable()
export class ProvisionsService {
  constructor(
    private readonly prisma: PrismaService,
    // FINANCE F04.5 (D7) — explicit rights: canCreateMouvement to impute, canCancelFinancialOperation
    // to withdraw an imputation (it undoes a settlement). Same services as Finance.
    private readonly financePermissions: FinancePermissionService,
    private readonly cancellationPermissions: FinanceCancellationPermissionService,
  ) {}

  /** canCreateMouvement, read inside the transaction (active account required). */
  private async requireMovementWriter(userId: string, tx: Prisma.TransactionClient) {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { active: true, role: true } });
    if (!user?.active) throw new ForbiddenException('Compte absent ou inactif.');
    this.financePermissions.require(this.financePermissions.canCreateMouvement(user.role), 'Imputation de provision non autorisée.');
  }
  private getMoyensAutorises(
    typeCompte: string,
    moyensConfigures:
      MoyenOperationCompte[],
  ): MoyenOperationCompte[] {
    /**
     * CARTE et MOBILE_MONEY sont des
     * valeurs legacy.
     *
     * Elles ne doivent plus être utilisées
     * pour de nouveaux encaissements.
     */
    const moyensModernes =
      moyensConfigures.filter(
        (moyen) =>
          moyen !==
          MoyenOperationCompte.CARTE &&
          moyen !==
          MoyenOperationCompte.MOBILE_MONEY,
      );

    /**
     * Si le compte possède déjà une
     * configuration moderne explicite,
     * celle-ci est prioritaire.
     */
    if (
      moyensModernes.length > 0
    ) {
      return moyensModernes;
    }

    /**
     * Compatibilité temporaire avec
     * les comptes existants.
     */
    switch (typeCompte) {
      case 'BANCAIRE':
        return [
          MoyenOperationCompte.VIREMENT,
          MoyenOperationCompte.CHEQUE,
        ];

      case 'MOBILE_MONEY':
        return [
          MoyenOperationCompte.ORANGE_MONEY,
          MoyenOperationCompte.WAVE,
          MoyenOperationCompte.MTN_MONEY,
          MoyenOperationCompte.MOOV_MONEY,
        ];

      case 'CARTE_BANCAIRE':
        return [
          MoyenOperationCompte.PAIEMENT_CARTE,
        ];

      case 'ESPECES':
        return [
          MoyenOperationCompte.ESPECES,
        ];

      default:
        return [];
    }
  }

  // ============================================================
  // LISTE DES PROVISIONS
  // ============================================================


  async findAll(dossierId?: string) {
    const rows = await this.prisma.provision.findMany({ where: dossierId ? { dossierId } : undefined, orderBy: { datePaiement: 'desc' }, include: BILLING_PROVISION_INCLUDE });
    return rows.map(serializeBillingProvision);
  }

  async create(
    dto: CreateProvisionDto,
    userId: string,
    rawKey?: unknown,
  ) {
    // FINANCE F03 — provision id and cash-movement id are `provision-<key>`: one key, one provision,
    // one movement, one receipt. Replay happens before any receipt number is allocated.
    const id = idempotentId('provision', requireIdempotencyKey(rawKey));
    const money = billingAmount(dto.montant);
    // DEV-04.6 — optional indicative display currency of the RECEIPT (manual rate), checked before any write.
    const display = displaySetting(dto.deviseAffichage, dto.tauxAffichage);
    // ============================================================
    // VALIDATION MONTANT
    // ============================================================


    const datePaiement =
      dto.datePaiement
        ? new Date(
          dto.datePaiement,
        )
        : new Date();

    if (
      Number.isNaN(
        datePaiement.getTime(),
      )
    ) {
      throw new BadRequestException(
        'La date de paiement de la provision est invalide.',
      );
    }

    // ============================================================
    // VALEURS LEGACY INTERDITES
    // ============================================================

    if (
      dto.moyenPaiement ===
      MoyenOperationCompte.CARTE ||
      dto.moyenPaiement ===
      MoyenOperationCompte.MOBILE_MONEY
    ) {
      throw new BadRequestException(
        'Ce moyen de paiement est une ancienne valeur et ne peut plus être utilisé pour un nouvel encaissement.',
      );
    }

    // ============================================================
    // TRANSACTION
    // ============================================================

    const provision =
      await treasuryTransaction(this.prisma,
          async (tx) => {
            const existing = await tx.provision.findUnique({ where: { id }, include: { mouvementFinance: { include: { recuEncaissement: { select: { deviseAffichage: true, tauxAffichage: true } } } } } });
            if (existing) {
              assertSameRequest([
                existing.mouvementFinance?.userId === userId, existing.dossierId === dto.dossierId, sameMoney(existing.montant, dto.montant),
                existing.mouvementFinance?.caisseId === dto.caisseId, existing.moyenPaiement === dto.moyenPaiement,
                existing.note === normalizedText(dto.note), existing.mouvementFinance?.reference === normalizedText(dto.reference),
                sameOptionalDate(existing.datePaiement, dto.datePaiement),
                // DEV-04.6 — the receipt display frozen at issue (none before DEV-04.6 = FCFA only).
                sameReceiptDisplay(existing.mouvementFinance?.recuEncaissement, display),
              ]);
              return readProvisionAnswer(tx, id);
            }
            await lockTreasuryAccounts(tx, [dto.caisseId]);
            // ====================================================
            // DOSSIER + CLIENT
            // ====================================================

            const dossier =
              await tx.dossier
                .findUnique({
                  where: {
                    id:
                      dto.dossierId,
                  },

                  include: {
                    client: {
                      select: {
                        id: true,
                        nom: true,
                      },
                    },
                  },
                });

            if (!dossier) {
              throw new NotFoundException(
                'Dossier introuvable.',
              );
            }

            // ====================================================
            // COMPTE
            // ====================================================

            const caisse =
              await tx.caisse
                .findUnique({
                  where: {
                    id:
                      dto.caisseId,
                  },

                  select: {
                    id: true,

                    nom: true,

                    type: true,

                    devise: true,

                    active: true,

                    institution:
                      true,

                    moyensOperation:
                      true,
                  },
                });

            if (!caisse) {
              throw new NotFoundException(
                'Compte d’encaissement introuvable.',
              );
            }

            if (!caisse.active) {
              throw new BadRequestException(
                'Le compte d’encaissement sélectionné est désactivé.',
              );
            }

            if (
              caisse.devise !==
              'XOF'
            ) {
              throw new BadRequestException(
                'Le compte d’encaissement doit être en XOF.',
              );
            }

            // ====================================================
            // COMPATIBILITE COMPTE / MOYEN
            // ====================================================

            const moyensAutorises =
              this
                .getMoyensAutorises(
                  caisse.type,
                  caisse
                    .moyensOperation,
                );

            if (
              !moyensAutorises
                .includes(
                  dto.moyenPaiement,
                )
            ) {
              throw new BadRequestException(
                `Le moyen de paiement ${dto.moyenPaiement} n’est pas autorisé pour le compte sélectionné.`,
              );
            }

            // ====================================================
            // NUMERO DU RECU
            // ====================================================

            const numeroRecu = await allocateBillingNumber(tx, 'REC', datePaiement.getUTCFullYear());

            const mouvement =
              await tx
                .mouvementFinance
                .create({
                  data: {
                    id,

                    type:
                      'ENTREE',

                    montant:
                      money,

                    categorie:
                      'PROVISION',

                    source:
                      'PROVISION',

                    sourceLibelle:
                      `Provision du dossier ${dossier.reference}`,

                    sourceReference:
                      numeroRecu,

                    tiers:
                      dossier.client.nom,

                    description:
                      dto.note
                        ?.trim() ||
                      `Provision encaissée pour le dossier ${dossier.reference}`,

                    reference:
                      dto.reference
                        ?.trim() ||
                      null,

                    date:
                      datePaiement,

                    caisseId:
                      caisse.id,

                    moyenPaiement:
                      dto.moyenPaiement,

                    userId,

                    dossierId:
                      dossier.id,
                  },
                });

            // ====================================================
            // PROVISION
            // ====================================================

            const createdProvision =
              await tx
                .provision
                .create({
                  data: {
                    id,

                    dossierId:
                      dossier.id,

                    montant:
                      money,

                    datePaiement,

                    /**
                     * Champ legacy.
                     *
                     * On garde encore une copie texte
                     * pour compatibilité avec l'ancien
                     * frontend.
                     *
                     * La valeur de référence est maintenant
                     * MouvementFinance.moyenPaiement.
                     */
                    moyenPaiement:
                      dto.moyenPaiement,

                    note:
                      dto.note
                        ?.trim() ||
                      null,

                    mouvementFinanceId:
                      mouvement.id,

                    /**
                     * IMPORTANT :
                     * aucune facture lors
                     * de l'encaissement.
                     */
                    factureId:
                      null,
                  },
                });

            // ====================================================
            // LIBELLE DU COMPTE POUR LE RECU
            // ====================================================

            const compteLibelle =
              caisse.institution
                ? `${caisse.nom} - ${caisse.institution}`
                : caisse.nom;

            // ====================================================
            // RECU D'ENCAISSEMENT
            // ====================================================

            await tx
              .recuEncaissement
              .create({
                data: {
                  numero:
                    numeroRecu,

                  type:
                    'PROVISION',

                  montant:
                    money,

                  dateEmission:
                    datePaiement,

                  recuDe:
                    dossier.client.nom,

                  compteLibelle,

                  moyenPaiement:
                    dto.moyenPaiement,

                  referencePaiement:
                    dto.reference
                      ?.trim() ||
                    null,

                  objet:
                    `Provision du dossier ${dossier.reference}`,

                  note:
                    dto.note
                      ?.trim() ||
                    null,

                  dossierId:
                    dossier.id,

                  mouvementFinanceId:
                    mouvement.id,

                  createdById:
                    userId,

                  // DEV-04.6 — independent receipt: manual rate (or FCFA only), frozen at issue.
                  ...receiptDisplayFromRequest(display),
                },
              });

            // ====================================================
            // RETOUR COMPLET
            // ====================================================

            await tx.activityLog.create({ data: {
              userId, action: 'PROVISION_ENCAISSEE', entityType: 'Provision', entityId: createdProvision.id, dossierId: dossier.id,
              metadata: { mouvementFinanceId: mouvement.id, montantExact: money.toFixed(2), devise: caisse.devise,
                caisseId: caisse.id, moyenPaiement: dto.moyenPaiement, dateMetier: datePaiement.toISOString(), numeroRecu,
                deviseAffichage: display?.devise ?? null, tauxAffichage: display?.taux.toFixed(6) ?? null },
            } });
            return readProvisionAnswer(tx, createdProvision.id);
          },

          true,
        );

    // ============================================================
    // NORMALISATION RETOUR
    // ============================================================

    return serializeBillingProvision(provision);
  }


  // ============================================================
  // IMPUTATIONS — FINANCE F04.5d.2
  // ============================================================

  /**
   * Creation of an imputation, idempotent (FINANCE F03 pattern): the imputation id is
   * `imputation-creation-<Idempotency-Key>`. Order: permission (canCreateMouvement, inside the
   * transaction) → replay → locks (invoice, then provision; never an account) → ONE read of the
   * whole context → unchanged F04.5a rules. The historical answer is journalled with the operation
   * (same transaction) and returned identically on a replay, next to the CURRENT state.
   */
  async createImputation(provisionId: string, dto: CreateImputationProvisionDto, userId: string, rawKey?: unknown) {
    const id = idempotentId('imputation-creation', requireIdempotencyKey(rawKey));
    const amount = billingAmount(dto.montant);
    return treasuryTransaction(this.prisma, async tx => {
      await this.requireMovementWriter(userId, tx);
      const existing = await tx.imputationProvision.findUnique({ where: { id }, select: { provisionId: true, factureId: true, montant: true, createdById: true } });
      if (existing) {
        assertSameRequest([existing.provisionId === provisionId, existing.factureId === dto.factureId, sameMoney(existing.montant, amount), existing.createdById === userId]);
        return this.replayResult(tx, 'PROVISION_IMPUTEE', id, existing.provisionId, existing.factureId, userId);
      }
      await lockBillingRows(tx, 'facture', [dto.factureId]);
      await lockBillingRows(tx, 'provision', [provisionId]);
      const ctx = await readImputationContext(tx, { provisionId, factureId: dto.factureId, imputationId: null, actorId: userId });
      const check = imputationCreationAnalysis(ctx, amount);
      const invoice = ctx.invoice!, provision = ctx.provision!;
      const row = await tx.imputationProvision.create({ data: { id, provisionId, factureId: invoice.id, montant: amount, createdById: userId } });
      await tx.facture.update({ where: { id: invoice.id }, data: { statut: check.status }, select: { id: true } });
      if (check.feeToPay) await tx.fraisOuvertureDossier.update({ where: { id: check.feeToPay.id }, data: { statut: 'PAYE', datePaiement: row.dateImputation }, select: { id: true } });
      // Same shape as before F04.5d.2 (numbers kept for the current frontend) + exact amounts.
      const resultat = {
        ...row, montant: amount.toNumber(), montantExact: amount.toFixed(2), createdBy: ctx.actor,
        facture: { id: invoice.id, numero: invoice.numero, montantTTC: Number(invoice.montantTTC), montantTTCExact: exactMoney(invoice.montantTTC), statut: check.status },
        provision: { id: provision.id, montant: Number(provision.montant), montantImpute: check.impute.toNumber(), montantDisponible: check.disponible.toNumber(),
          montantImputeExact: check.impute.toFixed(2), montantDisponibleExact: check.disponible.toFixed(2) },
      };
      await tx.activityLog.create({ data: { userId, action: 'PROVISION_IMPUTEE', entityType: 'ImputationProvision', entityId: row.id, dossierId: provision.dossierId,
        metadata: asJson({ provisionId, factureId: invoice.id, factureNumero: invoice.numero, montantExact: amount.toFixed(2),
          dateMetier: row.dateImputation.toISOString(), statutFactureAvant: invoice.statut, statutFactureApres: check.status,
          montantImputeApresExact: check.impute.toFixed(2), disponibleApresExact: check.disponible.toFixed(2),
          mouvementFinanceId: provision.mouvementFinance?.id ?? null, nouvelEncaissement: false, idempotent: true,
          fraisOuverture: openingFeeSettlementLog(check.feeRule), resultat }) }, select: { id: true } });
      return { ...resultat, rejeu: false };
    }, { idempotent: true, ...FINANCE_TRANSACTION_LIMITS });
  }

  /**
   * Withdrawal preview — strictly read-only (RepeatableRead snapshot). Same analysis as the
   * confirmation, which re-checks everything under its locks: a preview is never an authorisation.
   * The permission is read in parallel, outside the snapshot (F04.4b.2 pattern); an inactive user
   * or a user without Finance access gets 403 and no data.
   */
  async previewImputationWithdrawal(provisionId: string, imputationId: string, actorId: string | undefined) {
    if (!actorId) throw new UnauthorizedException('Utilisateur authentifié introuvable.');
    const [permission, ctx] = await Promise.all([
      this.cancellationPermissions.evaluate(actorId),
      financeReadTransaction(this.prisma, tx => readImputationContext(tx, { provisionId, factureId: null, imputationId, actorId })),
    ]);
    if (!permission.allowed && permission.reason !== 'NON_HABILITE') await this.cancellationPermissions.require(actorId);
    const target = requireWithdrawalTarget(ctx, provisionId);
    const analysis = imputationWithdrawalAnalysis(target, permission.allowed);
    return {
      imputation: imputationSummary(target.imputation),
      provision: analysis.figures.provision, facture: analysis.figures.facture, fraisOuverture: analysis.figures.fraisOuverture,
      consequences: [...WITHDRAWAL_CONSEQUENCES],
      peutRetirer: analysis.blocks.length === 0, blocages: analysis.blocks, avertissements: analysis.avertissements,
    };
  }

  /**
   * Withdrawal confirmation (Serializable, F04.4b.2 limits, bounded retries on serialisation
   * conflicts, explicit 503 on expiry, never retried). Idempotent: the imputation's `retraitId` is
   * `imputation-withdrawal-<Idempotency-Key>`.
   */
  async withdrawImputation(provisionId: string, imputationId: string, actorId: string | undefined, dto: { motif?: unknown }, rawKey?: unknown) {
    if (!actorId) throw new UnauthorizedException('Utilisateur authentifié introuvable.');
    const retraitId = idempotentId('imputation-withdrawal', requireIdempotencyKey(rawKey));
    const motif = withdrawalReason(dto?.motif);
    return treasuryTransaction(this.prisma, tx => this.withdrawImputationInTransaction(tx, { provisionId, imputationId, actorId, motif, retraitId }),
      { idempotent: true, ...FINANCE_TRANSACTION_LIMITS });
  }

  /**
   * Business core of the confirmation, inside the CALLER's transaction (no nested transaction).
   * 1 permission · 2 replay · 3 locks invoice → provision · 4 one read of the real state ·
   * 5 shared analysis · 6 logical withdrawal · 7 invoice status · 8 opening fee · 9 journal (with the
   * historical result) · 10 the idempotent result is the row's retraitId + that journal entry.
   */
  async withdrawImputationInTransaction(tx: Prisma.TransactionClient, input: { provisionId: string; imputationId: string; actorId: string; motif: string; retraitId: string }) {
    const { provisionId, imputationId, actorId, motif, retraitId } = input;
    await this.cancellationPermissions.require(actorId, tx);
    const replay = await tx.imputationProvision.findUnique({ where: { retraitId }, select: { id: true, provisionId: true, factureId: true, motifRetrait: true, retraitParId: true } });
    if (replay) {
      assertSameRequest([replay.id === imputationId, replay.provisionId === provisionId, replay.motifRetrait === motif, replay.retraitParId === actorId]);
      return this.replayResult(tx, 'IMPUTATION_PROVISION_RETIREE', replay.id, replay.provisionId, replay.factureId, actorId);
    }
    // Locate and lock the invoice in one statement, then the provision (same order as createImputation).
    const located = await tx.$queryRaw<{ factureId: string }[]>`
      SELECT i."factureId" FROM "ImputationProvision" i JOIN "Facture" f ON f."id" = i."factureId"
       WHERE i."id" = ${imputationId} AND i."provisionId" = ${provisionId} FOR UPDATE OF f`;
    if (!located.length) throw new NotFoundException('Imputation introuvable pour cette provision.');
    await lockBillingRows(tx, 'provision', [provisionId]);
    const ctx = await readImputationContext(tx, { provisionId, factureId: located[0].factureId, imputationId, actorId });
    const target = requireWithdrawalTarget(ctx, provisionId);
    const analysis = imputationWithdrawalAnalysis(target, true);
    if (analysis.blocks.length) throw withdrawalBlockException(analysis.blocks[0]);
    const { invoice, provision, imputation } = target;
    const dateRetrait = new Date();
    // Logical withdrawal: the only transition the database accepts (active → withdrawn, all metadata).
    await tx.imputationProvision.update({ where: { id: imputation.id }, data: { active: null, dateRetrait, retraitParId: actorId, motifRetrait: motif, retraitId }, select: { id: true } });
    // Always written, even when the status is unchanged: serialisation point on the invoice row.
    await tx.facture.update({ where: { id: invoice.id }, data: { statut: analysis.after.statutCalcule! }, select: { id: true } });
    const transition = analysis.fee.transition;
    if (transition) {
      await tx.fraisOuvertureDossier.update({ where: { id: transition.id }, data: { statut: 'FACTURE', datePaiement: null }, select: { id: true } });
      await tx.activityLog.create({ data: { userId: actorId, action: 'FRAIS_OUVERTURE_REGULARISES', entityType: 'FraisOuvertureDossier',
        entityId: transition.id, dossierId: invoice.dossierId,
        metadata: { imputationId: imputation.id, provisionId, factureId: invoice.id, factureNumero: invoice.numero,
          statutAvant: 'PAYE', statutApres: 'FACTURE', datePaiementAvant: transition.datePaiementAvant?.toISOString() ?? null } }, select: { id: true } });
    }
    const resultat = {
      imputation: imputationSummary({ ...imputation, active: null, dateRetrait, motifRetrait: motif, retraitPar: ctx.actor }),
      provision: analysis.figures.provision, facture: analysis.figures.facture, fraisOuverture: analysis.figures.fraisOuverture,
      consequences: [...WITHDRAWAL_CONSEQUENCES], avertissements: analysis.avertissements,
    };
    const { provision: p, facture: f } = analysis.figures;
    await tx.activityLog.create({ data: { userId: actorId, action: 'IMPUTATION_PROVISION_RETIREE', entityType: 'ImputationProvision',
      entityId: imputation.id, dossierId: provision.dossierId,
      metadata: asJson({ provisionId, factureId: invoice.id, factureNumero: invoice.numero, dossierId: provision.dossierId,
        montantExact: exactMoney(imputation.montant), auteurInitial: imputation.createdBy, dateImputationInitiale: imputation.dateImputation,
        auteurRetrait: ctx.actor, dateRetrait, motif, retraitId, retraitLogique: true,
        disponibleAvantExact: p.disponibleAvantExact, disponibleApresExact: p.disponibleApresExact,
        totalRegleAvantExact: f.totalRegleAvantExact, totalRegleApresExact: f.totalRegleApresExact,
        resteAPayerAvantExact: f.resteAPayerAvantExact, resteAPayerApresExact: f.resteAPayerApresExact,
        statutFactureAvant: f.statutAvant, statutFactureApres: f.statutApres,
        fraisOuverture: analysis.figures.fraisOuverture, mouvementFinanceId: provision.mouvementFinance?.id ?? null,
        nouvelEncaissement: false, effetTresorerie: false, resultat }) }, select: { id: true } });
    return { ...resultat, rejeu: false };
  }

  /**
   * Replay (same key, same request): the HISTORICAL result journalled with the operation (same
   * transaction, never rebuilt from today's data), plus the CURRENT state, explicitly separated.
   * The permission has already been re-checked by the caller.
   */
  private async replayResult(tx: Prisma.TransactionClient, action: 'PROVISION_IMPUTEE' | 'IMPUTATION_PROVISION_RETIREE', imputationId: string,
    provisionId: string, factureId: string, actorId: string) {
    const log = await tx.activityLog.findFirst({ where: { action, entityType: 'ImputationProvision', entityId: imputationId }, select: { metadata: true } });
    const resultat = (log?.metadata as { resultat?: Record<string, unknown> } | null)?.resultat;
    if (!resultat) throw new ConflictException({ code: 'RESULTAT_HISTORIQUE_INDISPONIBLE',
      message: 'Cette demande a déjà été traitée, mais son résultat d’origine est introuvable : vérifiez l’historique avant toute nouvelle opération.' });
    const ctx = await readImputationContext(tx, { provisionId, factureId, imputationId, actorId });
    return { ...resultat, rejeu: true, etatActuel: currentImputationState(ctx) };
  }
}

const asJson = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;

/** Reason of a withdrawal (D4): trimmed, 10 to 500 characters — also enforced by a database CHECK. */
export function withdrawalReason(value: unknown): string {
  const motif = typeof value === 'string' ? value.trim() : '';
  if (motif.length < IMPUTATION_WITHDRAWAL_REASON_MIN || motif.length > IMPUTATION_WITHDRAWAL_REASON_MAX)
    throw new BadRequestException(`Le motif du retrait est obligatoire (${IMPUTATION_WITHDRAWAL_REASON_MIN} à ${IMPUTATION_WITHDRAWAL_REASON_MAX} caractères).`);
  return motif;
}

/** The imputation must exist AND belong to the requested provision (404 otherwise, no data). */
function requireWithdrawalTarget(ctx: ImputationContext, provisionId: string) {
  if (!ctx.imputation || ctx.imputation.provisionId !== provisionId || !ctx.provision || !ctx.invoice)
    throw new NotFoundException('Imputation introuvable pour cette provision.');
  return { ...ctx, imputation: ctx.imputation, provision: ctx.provision, invoice: ctx.invoice };
}

function withdrawalBlockException(block: WithdrawalBlock) {
  const body = { code: block.code, message: block.message };
  if (block.code === 'IMPUTATION_RETIREE') return new ConflictException(body);
  if (block.code === 'PERMISSION') return new ForbiddenException(body);
  return new UnprocessableEntityException(body);
}
