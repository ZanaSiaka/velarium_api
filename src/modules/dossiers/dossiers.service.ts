import { financeReadTransaction, isTreasuryConflict, lockTreasuryAccounts } from '../../common/finance/treasury';
import { allocateBillingNumber, BILLING_CASH_INCLUDE, BILLING_INVOICE_INCLUDE, readInvoiceBalance } from '../../common/finance/billing';
import { exactMoney } from '../../common/finance/financial-read';
import { classifyOpeningFee, summarizeOpeningFees } from './opening-fee-read';
import { readWithdrawnImputations, serializeImputationHistory } from '../../common/finance/imputation-history';
import { readDossierLedger } from '../../common/finance/billing-tree-read';
import { assertSameRequest, idempotentId, normalizedText, requireIdempotencyKey, sameMoney, sameOptionalDate } from '../../common/finance/idempotency';
import { displaySetting, sameReceiptDisplay } from '../factures/facture-display-currency';
import { receiptDisplayFromRequest } from '../../common/finance/receipt-display';
import { DOSSIER_PUBLIC_SELECT, DOSSIER_REFERENCE_SELECT } from '../../common/dossier-projections';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';

import {
  MoyenOperationCompte,
  Role,
  Prisma,
} from '../../../generated/prisma/client';

import {
  PrismaService,
} from '../../prisma/prisma.service';

import {
  ActivityLogService,
} from '../activity-log/activity-log.service';

import {
  CreateDossierDto,
} from './dto/create-dossier.dto';

import {
  UpdateDossierDto,
} from './dto/update-dossier.dto';

import { validateSync } from 'class-validator';
import { hasKycDeclaration } from './dto/kyc-declaration.validator';

import { FinancePermissionService } from '../finance/finance-permission.service';

import { readDossierFinance } from './dossier-finance-read';

import { NotificationsService } from '../notifications/notifications.service';
import { dedupeKeyOf } from '../notifications/notification.contracts';

/** DEV-06 — shown to the user when the client of a dossier with a financial history is refused. */
export const CLIENT_LOCK_MESSAGE = 'Le client ne peut plus être modifié : ce dossier a un historique financier (frais d’ouverture, facture, paiement, provision, reçu ou mouvement, même annulé). Les autres informations du dossier restent modifiables.';

@Injectable()
export class DossiersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activityLog: ActivityLogService,
    private readonly financePermissions: FinancePermissionService,
    @Optional() private readonly notifications?: NotificationsService,
  ) { }

  /**
   * DEV-03 — notifies the NEW lead lawyer / collaborators of a dossier, INSIDE the business transaction (same
   * commit or no notification at all). The author is never notified of their own assignment; a person who is
   * both lead lawyer and collaborator gets one notification (lead lawyer wins). One event = one deduplication
   * key (dossier, assignation number, recipient). Returns the ids to e-mail after the commit.
   */
  private async notifyDossierAssignees(
    tx: Prisma.TransactionClient,
    dossier: { id: string; reference: string; assignationVersion: number },
    actorId: string,
    targets: ReadonlyArray<{ userId: string; role: 'RESPONSABLE' | 'COLLABORATEUR' }>,
  ): Promise<string[]> {
    if (!this.notifications || !targets.length) return [];
    const byUser = new Map<string, 'RESPONSABLE' | 'COLLABORATEUR'>();
    for (const target of targets) if (target.userId !== actorId && byUser.get(target.userId) !== 'RESPONSABLE') byUser.set(target.userId, target.role);
    if (!byUser.size) return [];
    const actor = await tx.user.findUnique({ where: { id: actorId }, select: { name: true } });
    const author = actor?.name ?? 'Un collaborateur du cabinet';
    const ids: string[] = [];
    for (const [userId, role] of byUser) {
      const { id } = await this.notifications.createInTransaction(tx, {
        destinataireId: userId,
        auteurId: actorId,
        type: 'DOSSIER_ASSIGNE',
        titre: 'Nouveau dossier assigné',
        message: `${author} vous a désigné ${role === 'RESPONSABLE' ? 'avocat responsable' : 'collaborateur'} du dossier ${dossier.reference}.`,
        lien: `/dossiers/${encodeURIComponent(dossier.id)}`,
        entiteType: 'Dossier',
        entiteId: dossier.id,
        dedupeKey: dedupeKeyOf('DOSSIER_ASSIGNE', dossier.id, dossier.assignationVersion, userId),
        // E-mail: whitelisted values only (author and role): no reference, client, nature or court.
        email: { variables: { assigneurNom: author, role } },
      });
      if (id) ids.push(id);
    }
    return ids;
  }

  // ============================================================
  // LISTE DES DOSSIERS
  // ============================================================

  private async viewer(userId?: string) {
    if (!userId) throw new UnauthorizedException('Authentification requise.');
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, active: true } });
    if (!user?.active) throw new UnauthorizedException('Compte absent ou inactif.');
    return user;
  }

  private async listDossiers(archive: boolean, userId?: string) {
    const user = await this.viewer(userId);
    const canFinance = this.financePermissions.canViewFinance(user.role);
    const rows = await this.prisma.dossier.findMany({
      where: { archive }, orderBy: archive ? { archivedAt: 'desc' } : { createdAt: 'desc' },
      select: {
        ...DOSSIER_PUBLIC_SELECT,
        client: { select: { id: true, nom: true, type: true } },
        avocatResponsable: { select: { id: true, name: true } },
        ...(canFinance ? { fraisOuverture: { select: { id: true, montant: true, statut: true, datePaiement: true, factureId: true } } } : {}),
      },
    });
    // No KYC in list responses, including for lawyers.
    return rows.map(row => ({ ...row, ...(canFinance ? { fraisOuverture: row.fraisOuverture ? {
      ...row.fraisOuverture, montant: Number(row.fraisOuverture.montant), statutAffichage: row.fraisOuverture.statut === 'PAYE' ? 'PAYE' : 'IMPAYE',
    } : null } : {}) }));
  }

  findAll(userId?: string) { return this.listDossiers(false, userId); }
  findArchived(userId?: string) { return this.listDossiers(true, userId); }

  // ============================================================
  // LIVRE DES PAIEMENTS
  // ============================================================

  async getLivrePaiements(
    id: string,
    role?: Role,
  ) {
    this.financePermissions.require(!!role && this.financePermissions.canViewFinance(role), 'Accès financier non autorisé.');
    // FINANCE F04.7.2c — ONE targeted statement (billing-tree-read.ts): the dossier with its full client and
    // exactly the inputs of readDossierFinance (same orders and active-imputation filter as before).
    // FINANCE F04.7.2d — that statement and the history of the withdrawn imputations are read in ONE
    // RepeatableRead snapshot (sequentially, on its transaction client); the calculations run after it.
    const { dossier, history } = await financeReadTransaction(this.prisma, async tx => {
      const ledger = await readDossierLedger(tx, id);
      if (!ledger) {
        throw new NotFoundException(
          'Dossier introuvable.',
        );
      }
      // FINANCE F04.5d — history of withdrawn imputations, read separately (never part of the totals).
      return { dossier: ledger, history: await readWithdrawnImputations(tx, { dossierId: ledger.id }) };
    });

    const consolidation = readDossierFinance({ ...dossier, client: { id: dossier.client.id, nom: dossier.client.nom } });
    const imputationsRetirees = history.map(serializeImputationHistory);
    const operations = [
      ...consolidation.factures.flatMap(facture => facture.paiements.map(payment => ({
        ...payment, type: 'PAIEMENT' as const,
      }))),
      ...consolidation.provisions.map(provision => ({
        ...provision, type: 'PROVISION' as const, montant: provision.montantInitial, facture: null,
      })),
      ...(dossier.fraisOuverture?.statut === 'PAYE' ? [{
        id: dossier.fraisOuverture.id, type: 'FRAIS_OUVERTURE' as const,
        date: dossier.fraisOuverture.datePaiement ?? dossier.fraisOuverture.createdAt,
        montant: consolidation.fraisOuverture?.montant ?? null,
        devise: consolidation.fraisOuverture?.devise ?? null,
        moyenPaiement: dossier.fraisOuverture.mouvementFinance?.moyenPaiement ?? null,
        note: dossier.fraisOuverture.mouvementFinance?.description ?? null,
        facture: null, recu: consolidation.fraisOuverture?.recu ?? null,
      }] : []),
    ].sort((left, right) => new Date(right.date).getTime() - new Date(left.date).getTime());
    // Keep the historical numeric envelope for existing consumers. The versioned
    // consolidation contains exact decimals and is the source used by the dossier UI.
    const legacyNumber = (amount: string | null) => amount === null ? null : Number(amount);
    const legacyMontants = {
      totalFacture: legacyNumber(consolidation.montants.totalFacture),
      totalPaiements: legacyNumber(consolidation.montants.totalPaiements),
      totalProvisions: legacyNumber(consolidation.montants.totalProvisions),
      totalProvisionsEncaissees: legacyNumber(consolidation.montants.totalProvisionsEncaissees),
      totalProvisionsImputees: legacyNumber(consolidation.montants.totalProvisionsImputees),
      totalProvisionsLegacy: legacyNumber(consolidation.montants.totalProvisionsLegacy),
      totalProvisionsDisponibles: legacyNumber(consolidation.montants.totalProvisionsDisponibles),
      totalRegleFactures: legacyNumber(consolidation.montants.totalRegleFactures),
      totalFraisOuvertureEncaisse: legacyNumber(consolidation.montants.totalFraisOuvertureEncaisse),
      totalEncaisse: legacyNumber(consolidation.montants.totalEncaisse),
      totalEncaisseGlobal: legacyNumber(consolidation.montants.totalEncaisseGlobal),
      resteAPayer: legacyNumber(consolidation.montants.resteAPayer),
      tropPercu: legacyNumber(consolidation.montants.tropPercu),
    };
    return {
      dossier: { id: dossier.id, reference: dossier.reference, client: dossier.client },
      ...legacyMontants, consolidation, imputationsRetirees,
      operations: operations.map(operation => ({ ...operation, montant: legacyNumber(operation.montant) })),
    };
  }

  // ============================================================
  // DETAIL D'UN DOSSIER
  // ============================================================

  async findOne(id: string, userId?: string) {
    // Internal D1 existence checks receive a safe projection, never privileged KYC.
    const canKyc = userId ? (await this.viewer(userId)).role === Role.AVOCAT : false;
    const dossier = await this.prisma.dossier.findUnique({
      where: { id },
      select: {
        ...DOSSIER_PUBLIC_SELECT,
        ...(canKyc ? { kycSoupcon: true, declarationSoupcon: true } : {}),
        client: { select: { id: true, nom: true, type: true, email: true, telephone: true, adresse: true, numeroContribuable: true } },
        avocatResponsable: { select: { id: true, name: true } },
        collaborateurs: { select: { id: true, userId: true, user: { select: { id: true, name: true } } } },
      },
    });
    if (!dossier) throw new NotFoundException('Dossier introuvable.');
    // DEV-06 — read model for the form: the client can only be changed while the dossier has no financial history.
    const clientModifiable = !await this.hasFinancialHistory(this.prisma, id);
    return { ...dossier, clientModifiable, clientVerrouMotif: clientModifiable ? null : CLIENT_LOCK_MESSAGE };
  }

  /**
   * DEV-06 — any financial trace of the dossier, cancelled or not: opening fee, invoice (payments hang on it),
   * provision (imputations hang on it), cash movement (cancellations are counter-entries), receipt. One statement.
   */
  private async hasFinancialHistory(db: Prisma.TransactionClient | PrismaService, dossierId: string): Promise<boolean> {
    const [row] = await db.$queryRaw<{ found: boolean }[]>`SELECT (
      EXISTS (SELECT 1 FROM "FraisOuvertureDossier" WHERE "dossierId" = ${dossierId})
      OR EXISTS (SELECT 1 FROM "Facture" WHERE "dossierId" = ${dossierId})
      OR EXISTS (SELECT 1 FROM "Provision" WHERE "dossierId" = ${dossierId})
      OR EXISTS (SELECT 1 FROM "MouvementFinance" WHERE "dossierId" = ${dossierId})
      OR EXISTS (SELECT 1 FROM "RecuEncaissement" WHERE "dossierId" = ${dossierId})) AS "found"`;
    return row?.found === true;
  }

  // ============================================================
  // GENERATION REFERENCE DOSSIER
  // ============================================================

  private async generateReference(tx: Prisma.TransactionClient) {
    const prefix = `${new Date().getFullYear()}-`;
    let sequence = await tx.dossier.count({ where: { reference: { startsWith: prefix } } }) + 1;
    // Keep count-based numbering; skip an occupied historical candidate after gaps.
    while (true) {
      const reference = prefix + String(sequence).padStart(3, '0');
      if (!await tx.dossier.findUnique({ where: { reference }, select: { id: true } })) return reference;
      sequence++;
    }
  }

  private async generateReceiptNumber(tx: Prisma.TransactionClient, year: number) {
    return allocateBillingNumber(tx, 'REC', year);
  }

  private isNumberingConflict(error: unknown): boolean {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'P2002') return false;
    const meta = 'meta' in error && error.meta && typeof error.meta === 'object'
      ? error.meta as { modelName?: unknown; target?: unknown } : {};
    if (typeof meta.modelName === 'string' && !['Dossier', 'RecuEncaissement'].includes(meta.modelName)) return false;
    const targets = Array.isArray(meta.target) ? meta.target : typeof meta.target === 'string' ? [meta.target] : [];
    return targets.some(target => typeof target === 'string' && /(^reference$|^numero$|Dossier_reference_key|RecuEncaissement_numero_key)/.test(target))
      || (targets.length === 0 && ['Dossier', 'RecuEncaissement'].includes(String(meta.modelName)));
  }

  private isOpeningFeeKeyConflict(error: unknown): boolean {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'P2002') return false;
    const meta = 'meta' in error && error.meta && typeof error.meta === 'object' ? error.meta as { modelName?: unknown } : {};
    // Without model metadata the retry is still safe: it is bounded and ends in the replay path or a 409.
    return meta.modelName === undefined || meta.modelName === 'MouvementFinance';
  }

  private async dossierTransaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>, retryNumbering = false): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.prisma.$transaction(work, { isolationLevel: 'Serializable', maxWait: 10_000, timeout: 20_000 });
      } catch (error) {
        const serializationConflict = isTreasuryConflict(error);
        // FINANCE F03 — a concurrent request with the same Idempotency-Key loses on the movement
        // primary key: retry, then the replay path returns the committed dossier.
        if (!serializationConflict && !(retryNumbering && (this.isNumberingConflict(error) || this.isOpeningFeeKeyConflict(error)))) throw error;
        if (attempt === 2) throw new ConflictException('Le dossier a été modifié ou créé simultanément. Veuillez réessayer.');
      }
    }
    throw new ConflictException('Veuillez réessayer cette opération.');
  }

  // ============================================================
  // CREATION
  // ============================================================

  async create(
    dto: CreateDossierDto,
    userId: string,
    rawKey?: unknown,
  ) {
    // FINANCE F03 — the opening-fee cash movement id is `opening-fee-<key>`. The dossier keeps its
    // usual id; a replay finds the movement, checks the request and returns its dossier unchanged.
    const openingFeeMovementId = idempotentId('opening-fee', requireIdempotencyKey(rawKey));
    // DEV-04.6 — optional indicative display currency of the opening-fee RECEIPT (manual rate), checked before any write.
    const receiptDisplay = displaySetting(dto.deviseAffichageFraisOuverture, dto.tauxAffichageFraisOuverture);
    let replayed = false;
    let notificationIds: string[] = [];

    if (dto.fraisOuvertureRegles !== true) {
      throw new BadRequestException(
        'Les frais d’ouverture doivent être réglés et encaissés lors de la création du dossier.',
      );
    }

    if (dto.kycSoupcon === true && !hasKycDeclaration(dto.declarationSoupcon)) {
      throw new BadRequestException('La déclaration du soupçon est obligatoire lorsque le soupçon est actif.');
    }

    // ============================================================
    // VALIDATION MONTANT
    // ============================================================

    if (
      !Number.isFinite(
        dto.montantFraisOuverture,
      ) ||
      dto.montantFraisOuverture <=
      0
    ) {
      throw new BadRequestException(
        'Le montant des frais d’ouverture doit être supérieur à zéro.',
      );
    }

    // ============================================================
    // DATE DU PAIEMENT
    // ============================================================

    let datePaiement:
      Date | null =
      null;

    if (
      dto.fraisOuvertureRegles
    ) {
      datePaiement =
        dto.datePaiementFraisOuverture
          ? new Date(
            dto
              .datePaiementFraisOuverture,
          )
          : new Date();

      if (
        Number.isNaN(
          datePaiement.getTime(),
        )
      ) {
        throw new BadRequestException(
          'La date de paiement des frais d’ouverture est invalide.',
        );
      }
    }

    // ============================================================
    // TRANSACTION
    // ============================================================

    const dossier =
      await this.dossierTransaction(
        async (tx) => {
          // Apply the same account and movement permissions as the Finance module.
          const encaisseur = await tx.user.findUnique({ where: { id: userId } });
          if (!encaisseur?.active) {
            throw new ForbiddenException('Utilisateur d’encaissement absent ou inactif.');
          }
          this.financePermissions.require(
            this.financePermissions.canViewCaisses(encaisseur.role) &&
            this.financePermissions.canCreateMouvement(encaisseur.role),
            'Vous n’avez pas les permissions nécessaires pour encaisser les frais d’ouverture.',
          );

          if (encaisseur.role !== Role.AVOCAT && (dto.kycSoupcon === true || dto.declarationSoupcon !== undefined)) {
            throw new ForbiddenException('Informations KYC réservées aux avocats actifs.');
          }

          replayed = false;
          notificationIds = [];
          const existing = await tx.mouvementFinance.findUnique({ where: { id: openingFeeMovementId }, include: { dossier: true, recuEncaissement: { select: { deviseAffichage: true, tauxAffichage: true } } } });
          if (existing) {
            const dossierRow = existing.dossier;
            assertSameRequest([
              existing.userId === userId, !!dossierRow, dossierRow?.clientId === dto.clientId,
              dossierRow?.avocatResponsableId === dto.avocatResponsableId, dossierRow?.natureAffaire === dto.natureAffaire,
              dossierRow?.typeDossier === dto.typeDossier, sameMoney(existing.montant, dto.montantFraisOuverture),
              existing.caisseId === dto.caisseIdFraisOuverture, existing.moyenPaiement === dto.moyenPaiementFraisOuverture,
              existing.reference === normalizedText(dto.referencePaiementFraisOuverture),
              sameOptionalDate(existing.date, dto.datePaiementFraisOuverture),
              // DEV-04.6 — the receipt display frozen at issue (none before DEV-04.6 = FCFA only).
              sameReceiptDisplay(existing.recuEncaissement, receiptDisplay),
            ]);
            replayed = true;
            return dossierRow!;
          }

          // ======================================================
          // CLIENT
          // ======================================================

          const client =
            await tx.client.findUnique({
              where: {
                id:
                  dto.clientId,
              },
            });

          if (!client) {
            throw new NotFoundException(
              'Client introuvable.',
            );
          }

          // ======================================================
          // AVOCAT RESPONSABLE
          // ======================================================

          const avocatResponsable =
            await tx.user.findUnique({
              where: {
                id:
                  dto
                    .avocatResponsableId,
              },
            });

          if (
            !avocatResponsable
          ) {
            throw new NotFoundException(
              'Avocat responsable introuvable.',
            );
          }

          if (!avocatResponsable.active) {
            throw new BadRequestException('Avocat responsable inactif.');
          }

          // ======================================================
          // COMPTE + MOYEN DE PAIEMENT
          // ======================================================

          let caisse:
            | {
              id: string;
              nom: string;
              type: string;
              active: boolean;
              devise: string;
              institution:
              | string
              | null;
              moyensOperation:
              MoyenOperationCompte[];
            }
            | null =
            null;

          let moyenPaiement:
            | MoyenOperationCompte
            | null =
            null;

          if (
            dto.fraisOuvertureRegles
          ) {
            if (
              !dto.caisseIdFraisOuverture
            ) {
              throw new BadRequestException(
                'Le compte d’encaissement est obligatoire lorsque les frais d’ouverture sont réglés.',
              );
            }

            if (
              !dto.moyenPaiementFraisOuverture
            ) {
              throw new BadRequestException(
                'Le moyen de paiement est obligatoire lorsque les frais d’ouverture sont réglés.',
              );
            }

            moyenPaiement =
              dto
                .moyenPaiementFraisOuverture;

            // Les anciennes valeurs sont conservées
            // uniquement pour la migration.
            // Elles ne sont plus acceptées pour
            // de nouveaux encaissements.
            if (
              moyenPaiement ===
              MoyenOperationCompte.CARTE ||
              moyenPaiement ===
              MoyenOperationCompte.MOBILE_MONEY
            ) {
              throw new BadRequestException(
                'Ce moyen de paiement est une ancienne valeur et ne peut plus être utilisé pour un nouvel encaissement.',
              );
            }

            await lockTreasuryAccounts(tx, [dto.caisseIdFraisOuverture]);
            caisse =
              await tx.caisse.findUnique({
                where: {
                  id:
                    dto
                      .caisseIdFraisOuverture,
                },

                select: {
                  id: true,

                  nom: true,

                  type: true,

                  active: true,

                  devise: true,

                  institution: true,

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
            // MOYENS MODERNES CONFIGURES SUR LE COMPTE
            // ====================================================

            const moyensModernes =
              caisse.moyensOperation.filter(
                (
                  moyen,
                ) =>
                  moyen !==
                  MoyenOperationCompte.CARTE &&
                  moyen !==
                  MoyenOperationCompte.MOBILE_MONEY,
              );

            let moyensAutorises =
              moyensModernes;

            // ====================================================
            // COMPATIBILITE PAR DEFAUT
            //
            // Utile pendant la transition des anciens comptes.
            // ====================================================

            if (
              moyensAutorises.length ===
              0
            ) {
              switch (
              caisse.type
              ) {
                case 'BANCAIRE':
                  moyensAutorises =
                    [
                      MoyenOperationCompte.VIREMENT,
                      MoyenOperationCompte.CHEQUE,
                    ];
                  break;

                case 'MOBILE_MONEY':
                  moyensAutorises =
                    [
                      MoyenOperationCompte.ORANGE_MONEY,
                      MoyenOperationCompte.WAVE,
                      MoyenOperationCompte.MTN_MONEY,
                      MoyenOperationCompte.MOOV_MONEY,
                    ];
                  break;

                case 'CARTE_BANCAIRE':
                  moyensAutorises =
                    [
                      MoyenOperationCompte.PAIEMENT_CARTE,
                    ];
                  break;

                case 'ESPECES':
                  moyensAutorises =
                    [
                      MoyenOperationCompte.ESPECES,
                    ];
                  break;

                default:
                  moyensAutorises =
                    [];
              }
            }

            if (
              !moyensAutorises.includes(
                moyenPaiement,
              )
            ) {
              throw new BadRequestException(
                `Le moyen de paiement ${moyenPaiement} n’est pas autorisé pour le compte sélectionné.`,
              );
            }
          }

          // ======================================================
          // CREATION DOSSIER
          // ======================================================

          const collaborateurIds = await this.validateCollaborateurs(
            tx, dto.collaborateurIds === undefined ? [] : dto.collaborateurIds,
          );

          const reference = await this.generateReference(tx);

          const createdDossier =
            await tx.dossier.create({
              data: {
                reference,

                natureAffaire:
                  dto.natureAffaire,

                typeDossier:
                  dto.typeDossier,

                statut:
                  dto.statut,

                dateCloture: dto.statut === 'CLOTURE' ? new Date() : null,

                assignationVersion: 1,

                clientId:
                  dto.clientId,

                avocatResponsableId:
                  dto
                    .avocatResponsableId,

                avocatClientNom:
                  dto.avocatClientNom
                    ?.trim() ||
                  null,

                avocatClientEmail:
                  dto.avocatClientEmail
                    ?.trim() ||
                  null,

                avocatClientTelephone:
                  dto.avocatClientTelephone
                    ?.trim() ||
                  null,

                juridiction:
                  dto.juridiction
                    ?.trim() ||
                  null,

                partieAdverse:
                  dto.partieAdverse
                    ?.trim() ||
                  null,

                kycSoupcon:
                  dto.kycSoupcon ?? false,

                declarationSoupcon:
                  dto.kycSoupcon
                    ? dto
                      .declarationSoupcon
                      ?.trim() ||
                    null
                    : null,

                collaborateurs: {
                  create: (
                    collaborateurIds
                  ).map(
                    (
                      collaborateurId,
                    ) => ({
                      userId:
                        collaborateurId,
                    }),
                  ),
                },
              },
            });

          // DEV-03 — same transaction as the dossier: a failure below (opening fee, receipt...) cancels both.
          notificationIds = await this.notifyDossierAssignees(tx, createdDossier, userId, [
            { userId: dto.avocatResponsableId, role: 'RESPONSABLE' },
            ...collaborateurIds.map((collaborateurId) => ({ userId: collaborateurId, role: 'COLLABORATEUR' as const })),
          ]);

          // ======================================================
          // FRAIS NON REGLES
          // ======================================================

          if (
            !dto.fraisOuvertureRegles
          ) {
            await tx
              .fraisOuvertureDossier
              .create({
                data: {
                  dossierId:
                    createdDossier.id,

                  montant:
                    dto
                      .montantFraisOuverture,

                  statut:
                    'A_PAYER',

                  datePaiement:
                    null,

                  mouvementFinanceId:
                    null,

                  // Legacy
                  factureId:
                    null,
                },
              });

            return tx.dossier
              .findUniqueOrThrow({
                where: {
                  id:
                    createdDossier.id,
                },

                include: {
                  client: true,

                  avocatResponsable: { select: { id: true, name: true } },

                  collaborateurs: {
                    include: {
                      user: { select: { id: true, name: true } },
                    },
                  },

                  fraisOuverture: {
                    include: {
                      mouvementFinance: {
                        include: {
                          caisse:
                            true,

                          recuEncaissement:
                            true,
                        },
                      },

                      // Legacy
                      facture:
                        true,
                    },
                  },
                },
              });
          }

          // ======================================================
          // FRAIS DEJA REGLES
          // ======================================================

          const montant =
            dto.montantFraisOuverture;

          // ======================================================
          // NUMERO DU RECU
          // ======================================================

          const receiptYear =
            datePaiement!.getFullYear();

          const numeroRecu = await this.generateReceiptNumber(tx, receiptYear);

          // ======================================================
          // MOUVEMENT FINANCE
          // ======================================================

          const mouvement =
            await tx
              .mouvementFinance
              .create({
                data: {
                  id: openingFeeMovementId,

                  type:
                    'ENTREE',

                  montant,

                  categorie:
                    'FRAIS_OUVERTURE_DOSSIER',

                  source:
                    'FRAIS_OUVERTURE_DOSSIER',

                  sourceLibelle:
                    `Frais d'ouverture du dossier ${reference}`,

                  // Le reçu devient la référence
                  // métier interne du mouvement.
                  sourceReference:
                    numeroRecu,

                  tiers:
                    client.nom,

                  description:
                    `Encaissement des frais d'ouverture du dossier ${reference}`,

                  reference:
                    dto
                      .referencePaiementFraisOuverture
                      ?.trim() ||
                    null,

                  date:
                    datePaiement!,

                  caisseId:
                    caisse!.id,

                  moyenPaiement:
                    moyenPaiement!,

                  userId,

                  dossierId:
                    createdDossier.id,
                },
              });

          // ======================================================
          // FRAIS D'OUVERTURE
          // ======================================================

          await tx
            .fraisOuvertureDossier
            .create({
              data: {
                dossierId:
                  createdDossier.id,

                montant,

                statut:
                  'PAYE',

                datePaiement:
                  datePaiement!,

                mouvementFinanceId:
                  mouvement.id,

                // Legacy :
                // plus aucune facture créée.
                factureId:
                  null,
              },
            });

          // ======================================================
          // LIBELLE DU COMPTE
          // ======================================================

          const compteLibelle =
            caisse!.institution
              ? `${caisse!.nom} - ${caisse!.institution}`
              : caisse!.nom;

          // ======================================================
          // RECU
          // ======================================================

          await tx
            .recuEncaissement
            .create({
              data: {
                numero:
                  numeroRecu,

                type:
                  'FRAIS_OUVERTURE_DOSSIER',

                montant,

                dateEmission:
                  datePaiement!,

                recuDe:
                  client.nom,

                compteLibelle,

                moyenPaiement:
                  moyenPaiement!,

                referencePaiement:
                  dto
                    .referencePaiementFraisOuverture
                    ?.trim() ||
                  null,

                objet:
                  `Frais d'ouverture du dossier ${reference}`,

                note:
                  null,

                dossierId:
                  createdDossier.id,

                mouvementFinanceId:
                  mouvement.id,

                createdById:
                  userId,

                // DEV-04.6 — independent receipt: manual rate (or FCFA only), frozen at issue.
                ...receiptDisplayFromRequest(receiptDisplay),
              },
            });

          // ======================================================
          // RETOUR
          // ======================================================

          await this.activityLog.log({ userId, action: 'FRAIS_OUVERTURE_ENCAISSES', entityType: 'MouvementFinance',
            entityId: mouvement.id, dossierId: createdDossier.id,
            metadata: { montantExact: montant.toFixed(2), devise: caisse!.devise, caisseId: caisse!.id,
              dateMetier: datePaiement!.toISOString(), moyenPaiement: moyenPaiement!, numeroRecu,
              deviseAffichage: receiptDisplay?.devise ?? null, tauxAffichage: receiptDisplay?.taux.toFixed(6) ?? null },
          }, tx);
          return tx.dossier
            .findUniqueOrThrow({
              where: {
                id:
                  createdDossier.id,
              },

              include: {
                client:
                  true,

                avocatResponsable: { select: { id: true, name: true } },

                collaborateurs: {
                  include: {
                    user: { select: { id: true, name: true } },
                  },
                },

                fraisOuverture: {
                  include: {
                    mouvementFinance: {
                      include: {
                        caisse:
                          true,

                        recuEncaissement:
                          true,
                      },
                    },

                    // Legacy uniquement.
                    facture:
                      true,
                  },
                },

                recusEncaissement:
                  true,
              },
            });
        },

        true,
      );

    // ============================================================
    // JOURNAL D'ACTIVITE
    // ============================================================

    // FINANCE F03 — a replay returns the existing dossier without a second audit entry.
    if (replayed) return this.findOne(dossier.id, userId);

    // DEV-03 — e-mails only after the commit (outbox: retries, deduplication); never blocks the creation.
    this.notifications?.scheduleEmail(notificationIds);

    await this.activityLog.log({
      userId,

      action:
        'DOSSIER_CREE',

      entityType:
        'Dossier',

      entityId:
        dossier.id,

      dossierId:
        dossier.id,

      metadata: {
        reference:
          dossier.reference,

        montantFraisOuverture:
          dto
            .montantFraisOuverture,

        fraisOuvertureRegles:
          dto
            .fraisOuvertureRegles,

        caisseIdFraisOuverture:
          dto.fraisOuvertureRegles
            ? dto
              .caisseIdFraisOuverture
            : null,

        moyenPaiementFraisOuverture:
          dto.fraisOuvertureRegles
            ? dto
              .moyenPaiementFraisOuverture
            : null,
      },
    });

    return this.findOne(dossier.id, userId);
  }

  // ============================================================
  // MODIFICATION
  // ============================================================

  private async validateCollaborateurs(
    tx: Prisma.TransactionClient,
    ids: string[],
  ): Promise<string[]> {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim())) {
      throw new BadRequestException('Identifiants des collaborateurs invalides.');
    }
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length > 0) {
      const users = await tx.user.findMany({
        where: { id: { in: uniqueIds } },
        select: { id: true },
      });
      if (users.length !== uniqueIds.length) {
        throw new NotFoundException('Un ou plusieurs collaborateurs sont introuvables.');
      }
    }
    return uniqueIds;
  }

  async update(
    id: string,
    dto: UpdateDossierDto,
    userId: string,
  ) {
    if (!dto || typeof dto !== 'object' || Array.isArray(dto) ||
        validateSync(Object.assign(new UpdateDossierDto(), dto), { whitelist: true, forbidNonWhitelisted: true }).length) {
      throw new BadRequestException('Données de modification du dossier invalides.');
    }
    for (const field of ['natureAffaire', 'typeDossier', 'clientId', 'avocatResponsableId'] as const) {
      if (dto[field] !== undefined && !dto[field]?.trim()) throw new BadRequestException('Un champ obligatoire ne peut pas être effacé.');
    }
    await this.findOne(id);

    let notificationIds: string[] = [];
    const dossier =
      await this.dossierTransaction(
        async (tx) => {
          notificationIds = [];
          if (dto.kycSoupcon !== undefined || dto.declarationSoupcon !== undefined) {
            const actor = await tx.user.findUnique({ where: { id: userId }, select: { active: true, role: true } });
            if (!actor?.active || actor.role !== Role.AVOCAT) throw new ForbiddenException('Informations KYC réservées aux avocats actifs.');
          }
          const current = await tx.dossier.findUniqueOrThrow({
            where: { id },
            select: {
              clientId: true, statut: true, dateCloture: true, archive: true, kycSoupcon: true, declarationSoupcon: true,
              avocatResponsableId: true, collaborateurs: { select: { userId: true } },
            },
          });
          if (current.archive && dto.statut !== undefined && dto.statut !== 'CLOTURE') {
            throw new BadRequestException('Désarchivez le dossier avant de changer son statut.');
          }
          if (dto.kycSoupcon !== undefined || dto.declarationSoupcon !== undefined) {
            const finalSuspicion = dto.kycSoupcon ?? current.kycSoupcon;
            const finalDeclaration = dto.declarationSoupcon === undefined ? current.declarationSoupcon : dto.declarationSoupcon;
            if (finalSuspicion && !hasKycDeclaration(finalDeclaration)) {
              throw new BadRequestException('La déclaration du soupçon doit rester non vide tant que le soupçon est actif.');
            }
          }
          if (dto.clientId !== undefined && !await tx.client.findUnique({ where: { id: dto.clientId }, select: { id: true } })) {
            throw new NotFoundException('Client introuvable.');
          }
          // DEV-06 — checked in THIS Serializable transaction (a concurrent invoice / provision / movement either
          // commits before and is seen here, or conflicts and is retried). Re-sending the same client is not a change.
          if (dto.clientId !== undefined && dto.clientId !== current.clientId && await this.hasFinancialHistory(tx, id)) {
            throw new ConflictException({ code: 'CLIENT_VERROUILLE', message: CLIENT_LOCK_MESSAGE });
          }

          if (dto.avocatResponsableId !== undefined) {
            if (!dto.avocatResponsableId) {
              throw new BadRequestException('Identifiant de l’avocat responsable invalide.');
            }
            const avocat = await tx.user.findUnique({
              where: { id: dto.avocatResponsableId },
            });
            if (!avocat) {
              throw new NotFoundException('Avocat responsable introuvable.');
            }
            if (!avocat.active) {
              throw new BadRequestException('Avocat responsable inactif.');
            }
          }
          const collaborateurIds = dto.collaborateurIds === undefined
            ? undefined
            : await this.validateCollaborateurs(tx, dto.collaborateurIds);
          if (collaborateurIds !== undefined) {
            await tx
              .dossierCollaborateur
              .deleteMany({
                where: {
                  dossierId:
                    id,
                },
              });
          }

          // DEV-03 — only people who are NEW on the dossier (not already lead lawyer / collaborator) are notified;
          // an unchanged assignment (same lead lawyer, same collaborators) produces nothing.
          const knownCollaborators = new Set(current.collaborateurs.map((row) => row.userId));
          const newTargets: { userId: string; role: 'RESPONSABLE' | 'COLLABORATEUR' }[] = [];
          if (dto.avocatResponsableId !== undefined && dto.avocatResponsableId !== current.avocatResponsableId) {
            newTargets.push({ userId: dto.avocatResponsableId, role: 'RESPONSABLE' });
          }
          for (const collaborateurId of collaborateurIds ?? []) {
            if (!knownCollaborators.has(collaborateurId)) newTargets.push({ userId: collaborateurId, role: 'COLLABORATEUR' });
          }

          const updated = await tx.dossier
            .update({
              where: {
                id,
              },

              data: {
                ...(newTargets.length ? { assignationVersion: { increment: 1 } } : {}),

                natureAffaire:
                  dto.natureAffaire,

                typeDossier:
                  dto.typeDossier,

                statut:
                  dto.statut,

                // Existing reopening rule: clear the closure date only on a real transition.
                dateCloture: dto.statut === undefined || dto.statut === current.statut
                  ? undefined : dto.statut === 'CLOTURE' ? new Date() : null,

                clientId:
                  dto.clientId,

                avocatResponsableId:
                  dto
                    .avocatResponsableId,

                avocatClientNom: dto.avocatClientNom === undefined ? undefined : dto.avocatClientNom?.trim() || null,

                avocatClientEmail: dto.avocatClientEmail === undefined ? undefined : dto.avocatClientEmail?.trim() || null,

                avocatClientTelephone:
                  dto.avocatClientTelephone === undefined
                    ? undefined
                    : dto.avocatClientTelephone?.trim() || null,

                juridiction:
                  dto.juridiction === undefined
                    ? undefined
                    : dto.juridiction?.trim() || null,

                partieAdverse:
                  dto.partieAdverse === undefined
                    ? undefined
                    : dto.partieAdverse?.trim() || null,

                kycSoupcon: dto.kycSoupcon,

                declarationSoupcon:
                  dto.declarationSoupcon === undefined
                    ? undefined
                    : dto.declarationSoupcon?.trim() || null,

                collaborateurs: collaborateurIds === undefined
                  ? undefined
                  : {
                    create: collaborateurIds.map((userId) => ({ userId })),
                  },
              },
            });
          notificationIds = await this.notifyDossierAssignees(tx, updated, userId, newTargets);
          return updated;
        },
      );

    this.notifications?.scheduleEmail(notificationIds);

    await this.activityLog.log({
      userId,

      action:
        'DOSSIER_MODIFIE',

      entityType:
        'Dossier',

      entityId:
        dossier.id,

      dossierId:
        dossier.id,

      metadata: {
        reference:
          dossier.reference,
      },
    });

    return this.findOne(dossier.id, userId);
  }

  // ============================================================
  // LISTE DES FRAIS D'OUVERTURE
  // ============================================================

  async findFraisOuverture(role?: Role) {
    this.financePermissions.require(!!role && this.financePermissions.canViewFinance(role) && this.financePermissions.canViewCaisses(role), 'Accès financier refusé.');
    // Scope unchanged: every opening fee, newest first (the route has no filter nor pagination).
    const frais = await this.prisma.fraisOuvertureDossier.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        dossier: { select: { ...DOSSIER_REFERENCE_SELECT, client: true, avocatResponsable: { select: { id: true, name: true, email: true } } } },
        // FINANCE F04.6.1 — the cash movement with the relations recognizedCash needs (BILLING_CASH_INCLUDE).
        mouvementFinance: { include: BILLING_CASH_INCLUDE },
        // Legacy integration in an invoice.
        facture: { select: { id: true, numero: true, statut: true, montantTTC: true, dateEmission: true } },
      },
    });
    // FINANCE F04.6.1 — settlement of the integrating invoices: SAME reading rule as every invoice
    // (readInvoiceBalance), one query for all of them; never inferred from the PAYE status of the fee.
    const invoiceIds = frais.map(row => row.factureId).filter((id): id is string => !!id);
    const invoices = invoiceIds.length ? await this.prisma.facture.findMany({ where: { id: { in: invoiceIds } }, include: BILLING_INVOICE_INCLUDE }) : [];
    const readings = new Map(invoices.map(invoice => {
      const balance = readInvoiceBalance(invoice);
      const reglee = balance.totalRegle === null || balance.solde === null ? null : balance.solde === '0.00';
      return [invoice.id, { dossierId: invoice.dossierId, reglee,
        feeLines: invoice.lignes.filter(line => line.type === 'FRAIS_OUVERTURE_DOSSIER').map(line => exactMoney(line.montant)) }];
    }));
    const items = frais.map(item => {
      const classification = classifyOpeningFee(item, item.factureId ? readings.get(item.factureId) ?? null : null);
      const cash = item.mouvementFinance;
      return {
        id: item.id,
        montant: Number(item.montant),
        montantExact: exactMoney(item.montant),
        statut: item.statut,
        statutAffichage: item.statut === 'PAYE' ? 'PAYE' : 'IMPAYE',
        // FINANCE F04.6.1 — how the obligation was settled (cash vs invoice), and why a row must be checked.
        reglement: classification.reglement,
        motifVerification: classification.motif,
        datePaiement: item.datePaiement,
        createdAt: item.createdAt,
        dossier: {
          id: item.dossier.id, reference: item.dossier.reference, natureAffaire: item.dossier.natureAffaire, statut: item.dossier.statut,
          client: { id: item.dossier.client.id, nom: item.dossier.client.nom, type: item.dossier.client.type },
          avocatResponsable: item.dossier.avocatResponsable,
        },
        encaissement: cash ? {
          id: cash.id, moyenPaiement: cash.moyenPaiement, reference: cash.reference,
          montantExact: exactMoney(cash.montant), devise: cash.caisse.devise,
          compte: { id: cash.caisse.id, nom: cash.caisse.nom, type: cash.caisse.type },
          recu: cash.recuEncaissement,
        } : null,
        // Legacy data only.
        facture: item.facture ? {
          id: item.facture.id, numero: item.facture.numero, statut: item.facture.statut,
          montantTTC: Number(item.facture.montantTTC), montantTTCExact: exactMoney(item.facture.montantTTC),
          dateEmission: item.facture.dateEmission,
          reglee: readings.get(item.facture.id)?.reglee ?? null,
        } : null,
      };
    });
    return {
      resume: summarizeOpeningFees(items.map(item => ({ montantExact: item.montantExact, statut: item.statut, reglement: item.reglement, factureId: item.facture?.id ?? null }))),
      items,
    };
  }


  // ============================================================
  // ARCHIVAGE
  // ============================================================

  async archive(id: string, userId: string) {
    await this.findOne(id);
    const result = await this.dossierTransaction(async tx => {
      const current = await tx.dossier.findUniqueOrThrow({ where: { id } });
      if (current.statut !== 'CLOTURE') throw new BadRequestException('Seul un dossier clôturé peut être archivé.');
      if (current.archive) return { dossier: current, changed: false };
      return { dossier: await tx.dossier.update({ where: { id }, data: { archive: true, archivedAt: new Date() } }), changed: true };
    });
    if (result.changed) await this.activityLog.log({
      userId, action: 'DOSSIER_ARCHIVE', entityType: 'Dossier', entityId: id, dossierId: id,
      metadata: { reference: result.dossier.reference },
    });
    return this.findOne(result.dossier.id, userId);
  }

  async unarchive(id: string, userId: string) {
    await this.findOne(id);
    const result = await this.dossierTransaction(async tx => {
      const current = await tx.dossier.findUniqueOrThrow({ where: { id } });
      if (!current.archive) return { dossier: current, changed: false };
      return { dossier: await tx.dossier.update({ where: { id }, data: { archive: false, archivedAt: null } }), changed: true };
    });
    if (result.changed) await this.activityLog.log({
      userId, action: 'DOSSIER_DESARCHIVE', entityType: 'Dossier', entityId: id, dossierId: id,
      metadata: { reference: result.dossier.reference },
    });
    return this.findOne(result.dossier.id, userId);
  }
}
