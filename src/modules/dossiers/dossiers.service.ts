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


import { readDossierFinance } from './dossier-finance-read';

import { assertPaymentMethodAllowed } from '../../common/finance/payment-methods';
import { normalizePhoneForWrite, phoneForUpdate } from '../../common/phone/phone';
import { NotificationsService } from '../notifications/notifications.service';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { Actor, PERMISSIONS } from '../../common/authorization/permissions';
import { dedupeKeyOf } from '../notifications/notification.contracts';
import { uncoveredUpdateFields } from './dossier-field-policy';

/** DEV-06 — shown to the user when the client of a dossier with a financial history is refused. */
export const CLIENT_LOCK_MESSAGE = 'Le client ne peut plus être modifié : ce dossier a un historique financier (frais d’ouverture, facture, paiement, provision, reçu ou mouvement, même annulé). Les autres informations du dossier restent modifiables.';

@Injectable()
export class DossiersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activityLog: ActivityLogService,
    // PERM-03.2 — central authorization (assignment, responsibility, principal): decisions come from the database.
    private readonly authorization: AuthorizationService,
    @Optional() private readonly notifications?: NotificationsService,
  ) { }

  /**
   * PERM-03.4 — when people are REMOVED from a dossier (collaborator withdrawn, lead lawyer replaced), every open task of that
   * dossier still assigned to them needs a new assignee: the responsible lawyer receives ONE internal notification per task,
   * written inside the same transaction. Idempotent: one event = (task, assignment number, removed person, responsible lawyer),
   * enforced by the notification deduplication key, whatever the retries. Nothing is reassigned automatically.
   */
  private async flagTasksNeedingReassignment(
    tx: Prisma.TransactionClient,
    dossier: { id: string; reference: string; avocatResponsableId: string },
    actorId: string,
    before: { avocatResponsableId: string; collaborateurs: { userId: string }[] },
    collaborateurIds: string[] | undefined,
  ) {
    if (!this.notifications) return;
    const previous = new Set([before.avocatResponsableId, ...before.collaborateurs.map(row => row.userId)]);
    const remaining = new Set([dossier.avocatResponsableId, ...(collaborateurIds ?? before.collaborateurs.map(row => row.userId))]);
    const removed = [...previous].filter(userId => !remaining.has(userId));
    if (!removed.length) return;
    const tasks = await tx.tache.findMany({
      where: { dossierId: dossier.id, assigneAId: { in: removed }, statut: { not: 'TERMINEE' } },
      select: { id: true, titre: true, assigneAId: true, assignationVersion: true }, orderBy: { id: 'asc' },
    });
    for (const task of tasks) {
      await this.notifications.createInTransaction(tx, {
        destinataireId: dossier.avocatResponsableId,
        auteurId: actorId,
        type: 'TACHE_REAFFECTATION_REQUISE',
        titre: 'Tâche à réaffecter',
        message: `Une tâche du dossier ${dossier.reference} est assignée à une personne qui n’y est plus affectée : elle doit être réaffectée.`,
        lien: `/dossiers/${encodeURIComponent(dossier.id)}`,
        entiteType: 'Tache',
        entiteId: task.id,
        dedupeKey: dedupeKeyOf('TACHE_REAFFECTATION_REQUISE', task.id, task.assignationVersion, task.assigneAId, dossier.avocatResponsableId),
        email: null,
      });
    }
  }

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
    const actor = await this.authorization.actor(userId);
    const canFinance = this.authorization.holds(actor, PERMISSIONS.INVOICE_READ);
    const rows = await this.prisma.dossier.findMany({
      // PERM-03.2 — rows: principal = all; every other profile = the dossiers it is currently assigned to.
      where: { archive, AND: [this.authorization.dossierScopeWhere(actor, PERMISSIONS.DOSSIER_READ)] }, orderBy: archive ? { archivedAt: 'desc' } : { createdAt: 'desc' },
      select: {
        ...DOSSIER_PUBLIC_SELECT,
        client: { select: { id: true, nom: true, type: true } },
        avocatResponsable: { select: { id: true, name: true } },
        // PERM-05.1 — assignment facts used ONLY to compute the capabilities below; stripped before serialisation.
        collaborateurs: { select: { userId: true } },
        ...(canFinance ? { fraisOuverture: { select: { id: true, montant: true, statut: true, datePaiement: true, factureId: true } } } : {}),
      },
    });
    // No KYC in list responses, including for lawyers.
    return rows.map(({ collaborateurs, ...row }) => ({ ...row,
      capabilities: this.authorization.dossierCapabilities(actor, { responsableId: row.avocatResponsableId, collaboratorIds: collaborateurs.map(c => c.userId) }),
      ...(canFinance ? { fraisOuverture: row.fraisOuverture ? {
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
    userId?: string,
  ) {
    // PERM-03.3 — the dossier ledger follows the financial scope: principal and accountant everywhere, ordinary lawyers only on
    // the dossiers they are assigned to (404 otherwise). Accountant access is financial only: no legal data is added here.
    const ledgerActor = await this.authorization.actor(userId);
    await this.authorization.assertFinanceOnDossier(ledgerActor, PERMISSIONS.FINANCE_DOSSIER_LEDGER_READ, id);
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

  /**
   * With `userId`: the dossier ONLY if the actor can read it (404 otherwise, existence is never revealed); the suspicion
   * fields only for the principal and the responsible lawyer. Without `userId`: internal existence read (safe
   * projection, no suspicion fields) — never wire it to a route.
   */
  async findOne(id: string, userId?: string) {
    let canKyc = false;
    let capabilities: ReturnType<AuthorizationService['dossierCapabilities']> | undefined;
    if (userId) {
      const actor = await this.authorization.actor(userId);
      const context = await this.authorization.assertOnVisibleDossier(actor, PERMISSIONS.DOSSIER_READ, id);
      canKyc = this.authorization.can(actor, PERMISSIONS.DOSSIER_SUSPICION_READ, { dossier: context });
      capabilities = this.authorization.dossierCapabilities(actor, context);
    }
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
    return { ...dossier, ...(capabilities ? { capabilities } : {}), clientModifiable, clientVerrouMotif: clientModifiable ? null : CLIENT_LOCK_MESSAGE };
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

    // PERM-03.2 — creation is a profile permission (principal, lawyers, accountant, secretariat).
    this.authorization.assert(await this.authorization.actor(userId), PERMISSIONS.DOSSIER_CREATE);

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
          // PERM-03.2 — decided in THIS transaction (account, role and principal read in the same snapshot).
          const encaisseur = await this.authorization.actor(userId, tx).catch(() => null);
          if (!encaisseur) {
            throw new ForbiddenException('Utilisateur d’encaissement absent ou inactif.');
          }
          // Dedicated opening-fee workflow: grants the secretariat nothing else in Finance (accounts, movements...).
          this.authorization.assert(encaisseur, PERMISSIONS.FINANCE_OPENING_FEE_COLLECT);

          // Suspicion / declaration: the principal, or the lawyer who is (being made) responsible for this new dossier.
          if (dto.kycSoupcon === true || dto.declarationSoupcon !== undefined) {
            this.authorization.assert(encaisseur, PERMISSIONS.DOSSIER_SUSPICION_WRITE, {
              dossier: { responsableId: dto.avocatResponsableId, collaboratorIds: [] },
            });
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
          // PERM-03.2 — the client must be visible to the creator (global profiles, or linked/own unlinked clients).
          await this.authorization.assertClient(encaisseur, PERMISSIONS.CLIENT_READ, dto.clientId, tx);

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
          if (avocatResponsable.role !== Role.AVOCAT) {
            throw new BadRequestException('L’avocat responsable doit être un avocat actif.');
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

            // DEV-11 — same compatibility rule as every other circuit (EPARGNE / VIREMENT included).
            assertPaymentMethodAllowed(caisse, moyenPaiement);
          }

          // ======================================================
          // CREATION DOSSIER
          // ======================================================

          const collaborateurIds = await this.validateCollaborateurs(
            tx, dto.collaborateurIds === undefined ? [] : dto.collaborateurIds,
          );
          // PERM-03.2 — the creator is assigned at creation (as collaborator unless already the responsible lawyer):
          // an ordinary assignment, revocable like any other, never a permanent right of its own.
          if (userId !== dto.avocatResponsableId && !collaborateurIds.includes(userId)) collaborateurIds.push(userId);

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
                  normalizePhoneForWrite(dto.avocatClientTelephone),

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
    /** Collaborators already assigned: kept as they are even if the account was deactivated since (history is never rewritten). */
    alreadyAssigned: readonly string[] = [],
  ): Promise<string[]> {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim())) {
      throw new BadRequestException('Identifiants des collaborateurs invalides.');
    }
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length > 0) {
      const users = await tx.user.findMany({
        where: { id: { in: uniqueIds } },
        select: { id: true, active: true },
      });
      if (users.length !== uniqueIds.length) {
        throw new NotFoundException('Un ou plusieurs collaborateurs sont introuvables.');
      }
      // PERM-03.4 — a NEW assignment to an inactive account is refused; an assignment that already exists is left untouched.
      if (users.some(user => !user.active && !alreadyAssigned.includes(user.id))) {
        throw new BadRequestException('Un collaborateur est inactif : il ne peut pas être affecté au dossier.');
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
    let notificationIds: string[] = [];
    const dossier =
      await this.dossierTransaction(
        async (tx) => {
          notificationIds = [];
          // PERM-03.2 — every decision below is taken INSIDE this Serializable transaction, from current rows.
          const actor = await this.authorization.actor(userId, tx);
          const context = await this.authorization.assertOnVisibleDossier(actor, PERMISSIONS.DOSSIER_UPDATE_OPERATIONAL, id, tx);
          const current = await tx.dossier.findUniqueOrThrow({
            where: { id },
            select: {
              clientId: true, statut: true, dateCloture: true, archive: true, kycSoupcon: true, declarationSoupcon: true,
              avocatClientTelephone: true, avocatResponsableId: true, collaborateurs: { select: { userId: true } },
            },
          });
          this.assertUpdateAllowed(actor, context, current, dto);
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
          // The target client must be visible to the actor (no attaching a dossier to an out-of-scope client).
          if (dto.clientId !== undefined && dto.clientId !== current.clientId) {
            await this.authorization.assertClient(actor, PERMISSIONS.CLIENT_READ, dto.clientId, tx);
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
            // Only a CHANGE of responsible lawyer needs an active lawyer; re-sending the current one never rewrites history.
            if (!avocat.active && dto.avocatResponsableId !== current.avocatResponsableId) {
              throw new BadRequestException('Avocat responsable inactif.');
            }
            if (avocat.role !== Role.AVOCAT && dto.avocatResponsableId !== current.avocatResponsableId) {
              throw new BadRequestException('L’avocat responsable doit être un avocat actif.');
            }
          }
          const collaborateurIds = dto.collaborateurIds === undefined
            ? undefined
            : await this.validateCollaborateurs(tx, dto.collaborateurIds, current.collaborateurs.map(row => row.userId));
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

                // DEV-10 — unchanged historical numbers are never rewritten nor blocked.
                avocatClientTelephone: phoneForUpdate(dto.avocatClientTelephone, current.avocatClientTelephone),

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
          await this.flagTasksNeedingReassignment(tx, updated, userId, current, collaborateurIds);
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

    try {
      return await this.findOne(dossier.id, userId);
    } catch (error) {
      // The author removed their own assignment: the change is committed, the dossier is no longer readable by them.
      if (error instanceof NotFoundException) return { id: dossier.id, reference: dossier.reference, acces: 'RETIRE' as const };
      throw error;
    }
  }

  /**
   * PERM-03.2 — field-level authorization of an update, evaluated against the CURRENT values (re-sending an unchanged
   * value is not a change). Rule per class of field:
   * - suspicion / declaration → principal or responsible lawyer;
   * - responsible lawyer, collaborators → DOSSIER_ASSIGN (principal, responsible lawyer);
   * - closing or reopening (status entering or leaving CLOTURE) → DOSSIER_CLOSE (principal, responsible lawyer);
   * - client → DOSSIER_UPDATE (principal, assigned lawyers; NOT collaborating associates, trainees, jurists);
   * - every other operational field → DOSSIER_UPDATE_OPERATIONAL (already asserted by the caller).
   */
  private assertUpdateAllowed(
    actor: Actor,
    context: NonNullable<Parameters<AuthorizationService['can']>[2]>['dossier'],
    current: { clientId: string; statut: string; kycSoupcon: boolean; declarationSoupcon: string | null; avocatResponsableId: string; collaborateurs: { userId: string }[] },
    dto: UpdateDossierDto,
  ) {
    const dossier = context ?? undefined;
    const can = (permission: Parameters<AuthorizationService['can']>[1]) => this.authorization.can(actor, permission, { dossier });
    const deny = (message: string) => { throw new ForbiddenException(message); };
    const trimmed = (value: string | null | undefined) => value?.trim() || null;
    if ((dto.kycSoupcon !== undefined && dto.kycSoupcon !== current.kycSoupcon) ||
        (dto.declarationSoupcon !== undefined && trimmed(dto.declarationSoupcon) !== trimmed(current.declarationSoupcon))) {
      if (!can(PERMISSIONS.DOSSIER_SUSPICION_WRITE)) deny('Informations de soupçon réservées au principal et à l’avocat responsable.');
    }
    if (dto.avocatResponsableId !== undefined && dto.avocatResponsableId !== current.avocatResponsableId && !can(PERMISSIONS.DOSSIER_ASSIGN)) {
      deny('Le changement de responsable est réservé au principal et à l’avocat responsable.');
    }
    if (dto.collaborateurIds !== undefined) {
      const wanted = [...new Set(dto.collaborateurIds)].sort().join('|');
      const present = current.collaborateurs.map(row => row.userId).sort().join('|');
      if (wanted !== present && !can(PERMISSIONS.DOSSIER_ASSIGN)) deny('La gestion des affectations est réservée au principal et à l’avocat responsable.');
    }
    if (dto.statut !== undefined && dto.statut !== current.statut && (dto.statut === 'CLOTURE' || current.statut === 'CLOTURE') && !can(PERMISSIONS.DOSSIER_CLOSE)) {
      deny('La clôture et la réouverture sont réservées au principal et à l’avocat responsable.');
    }
    if (dto.clientId !== undefined && dto.clientId !== current.clientId && !can(PERMISSIONS.DOSSIER_UPDATE)) {
      deny('Le changement de client n’est pas autorisé pour votre profil.');
    }
    // PERM-03.4 — explicit allow-list: profiles that only hold the operational right (collaborating associate, trainee, jurist)
    // may change nothing outside OPERATIONAL_DOSSIER_FIELDS and the governed fields above.
    if (!can(PERMISSIONS.DOSSIER_UPDATE) && uncoveredUpdateFields(dto as Record<string, unknown>).length) {
      deny('Certains champs ne sont pas modifiables pour votre profil.');
    }
  }

  // ============================================================
  // LISTE DES FRAIS D'OUVERTURE
  // ============================================================

  async findFraisOuverture(role?: Role, userId?: string) {
    // PERM-03.3 — principal / accountant: every opening fee (unchanged); ordinary lawyer: the opening fees of his assigned dossiers only.
    const feeActor = await this.authorization.actor(userId);
    if (!this.authorization.holds(feeActor, PERMISSIONS.FINANCE_DOSSIER_LEDGER_READ)) throw new ForbiddenException('Accès financier refusé.');
    const allowed: string[] | null = await this.authorization.financeDossierIds(feeActor, PERMISSIONS.FINANCE_DOSSIER_LEDGER_READ);
    // Scope unchanged for global actors: every opening fee, newest first (the route has no filter nor pagination).
    const frais = await this.prisma.fraisOuvertureDossier.findMany({
      where: allowed ? { dossierId: { in: allowed } } : undefined,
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
    const result = await this.dossierTransaction(async tx => {
      const actor = await this.authorization.actor(userId, tx);
      await this.authorization.assertOnVisibleDossier(actor, PERMISSIONS.DOSSIER_ARCHIVE, id, tx);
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

  /** History of ONE dossier: principal and assigned lawyers (404 when the dossier is out of the actor's scope). */
  async assertHistoryAccess(dossierId: string, userId: string): Promise<void> {
    const actor = await this.authorization.actor(userId);
    await this.authorization.assertOnVisibleDossier(actor, PERMISSIONS.DOSSIER_HISTORY_READ, dossierId);
  }

  async unarchive(id: string, userId: string) {
    const result = await this.dossierTransaction(async tx => {
      const actor = await this.authorization.actor(userId, tx);
      await this.authorization.assertOnVisibleDossier(actor, PERMISSIONS.DOSSIER_ARCHIVE, id, tx);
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
