import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';
import { Prisma } from '../../../generated/prisma/client';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { Actor, PERMISSIONS } from '../../common/authorization/permissions';
import { afterCursorDesc, parsePageQuery, toPage } from '../../common/pagination/keyset';
import { DossierHistoryQueryDto } from './dto/dossier-history-query.dto';
import { ActivityLogService } from './activity-log.service';
import { projectJournalMetadata } from './activity-metadata.policy';

const DOSSIER_HISTORY_LABELS: Record<string, string> = {
  DOSSIER_CREE: 'Dossier créé',
  DOSSIER_MODIFIE: 'Dossier modifié',
  DOSSIER_ARCHIVE: 'Dossier archivé',
  DOSSIER_DESARCHIVE: 'Dossier désarchivé',
};

const insensitive = 'insensitive' as const;

/** Suspicion, declaration, KYC and sanction histories never appear in the ordinary journals (specialised modules only). */
export const SENSITIVE_JOURNAL_EXCLUSION: Prisma.ActivityLogWhereInput = { NOT: { OR: [
  { action: { contains: 'KYC', mode: insensitive } },
  { action: { contains: 'SOUPCON', mode: insensitive } },
  { action: { contains: 'DECLARATION', mode: insensitive } },
  { action: { contains: 'SANCTION', mode: insensitive } },
  { entityType: { contains: 'KYC', mode: insensitive } },
  { entityType: { contains: 'Soupcon', mode: insensitive } },
  { entityType: { contains: 'Declaration', mode: insensitive } },
  { entityType: { contains: 'Sanction', mode: insensitive } },
  { entityType: { in: ['PersonneSuivie', 'DossierPersonne', 'SignalementSanction'], mode: insensitive } },
] } };

/** Financial entries (PERM-03.3 vocabulary). */
export const FINANCE_JOURNAL_PREDICATE: Prisma.ActivityLogWhereInput = { OR: [
  { entityType: { in: ['Caisse', 'MouvementFinance', 'Facture', 'Paiement', 'Provision', 'ImputationProvision', 'FraisOuvertureDossier', 'RecuEncaissement', 'PieceJointeFinance', 'AnnulationFinanciere', 'FactureCorrectionTauxAffichage'], mode: insensitive } },
  ...['CAISSE', 'MOUVEMENT_FINANCIER', 'PIECE_JOINTE_FINANCE', 'ANNULATION_FINANCIERE', 'FACTURE', 'PAIEMENT', 'PROVISION', 'IMPUTATION', 'FRAIS_OUVERTURE', 'RECU'].map(prefix => ({ action: { startsWith: prefix, mode: insensitive } })),
] };

/** Security and administration entries: accounts, roles, invitations, delegations, contracts, administrative pieces, exports. */
export const SECURITY_JOURNAL_PREDICATE: Prisma.ActivityLogWhereInput = { OR: [
  ...['USER_', 'DELEGATION_', 'INVITATION_', 'CONTRAT_UTILISATEUR', 'PIECE_UTILISATEUR', 'AUTH_', 'SESSION', 'ROLE_', 'JOURNAL_', 'ACCES_REFUSE'].map(prefix => ({ action: { startsWith: prefix, mode: insensitive } })),
  { entityType: { in: ['User', 'Invitation', 'InvitationDelegation', 'PieceUtilisateur', 'ContratUtilisateurDocument', 'ActivityLog'], mode: insensitive } },
] };

const SELECT = {
  id: true, action: true, entityType: true, entityId: true, dossierId: true, createdAt: true,
  // PERM-05.1 — read ONLY to be projected through the allowlist (activity-metadata.policy.ts); never returned raw.
  metadata: true,
  user: { select: { id: true, name: true } },
  dossier: { select: { reference: true } },
} satisfies Prisma.ActivityLogSelect;

export type JournalFilters = { dossierId?: string; userId?: string; limit?: string; cursor?: string };

/**
 * PERM-03.4 — READ side of the activity journal. Every decision comes from the central AuthorizationService (mandatory,
 * actor loaded from the database); lists, counters, pagination and exports all go through the SAME where-clause builder.
 *  - general journal: principal only (business activity, no security entries, no sensitive specialised histories)
 *  - dossier history: principal and the lawyers currently assigned (revocation applies at once)
 *  - financial journal: principal and accountant globally; lawyers on their assigned dossiers
 *  - security / administration journal: principal only
 *  - personal history: every user, limited to what his CURRENT permissions still allow (an assignment revoked hides the
 *    dossier entries at once, even those he authored)
 *  - user filter and export: principal only
 * Raw metadata is never returned. Entries can never be modified or deleted (absolute prohibitions; no such method exists).
 */
@Injectable()
export class ActivityJournalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: AuthorizationService,
    private readonly activityLog: ActivityLogService,
  ) {}

  private page(rows: { id: string; createdAt: Date }[], limit: number) {
    return toPage(rows as never, limit, row => ({ at: (row as { createdAt: Date }).createdAt, id: (row as { id: string }).id }));
  }

  async findDossierHistory(dossierId: string, userId: string, query: DossierHistoryQueryDto) {
    const actor = await this.authorization.actor(userId);
    await this.authorization.assertOnVisibleDossier(actor, PERMISSIONS.DOSSIER_HISTORY_READ, dossierId);
    const { limit, cursor } = parsePageQuery(query);
    const rows = await this.prisma.activityLog.findMany({
      where: { dossierId, entityType: 'Dossier', entityId: dossierId, action: { in: Object.keys(DOSSIER_HISTORY_LABELS) }, ...afterCursorDesc('createdAt', cursor) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: { id: true, action: true, createdAt: true, user: { select: { id: true, name: true } } },
    });
    const page = toPage(rows, limit, row => ({ at: row.createdAt, id: row.id }));
    return {
      items: page.items.map(row => ({ id: row.id, action: row.action, label: DOSSIER_HISTORY_LABELS[row.action], createdAt: row.createdAt, author: row.user })),
      pagination: page.pagination,
    };
  }

  /** Where-clause of the general journal (principal): business activity, never security entries nor sensitive histories. */
  private generalWhere(filters: JournalFilters): Prisma.ActivityLogWhereInput[] {
    return [SENSITIVE_JOURNAL_EXCLUSION, { NOT: SECURITY_JOURNAL_PREDICATE },
      ...(filters.dossierId !== undefined ? [{ dossierId: filters.dossierId }] : []),
      ...(filters.userId !== undefined ? [{ userId: filters.userId }] : [])];
  }

  /** Journal général — principal only (the user filter belongs to the principal too). */
  async findAll(userId: string | undefined, filters: JournalFilters = {}) {
    const actor = await this.authorization.actor(userId);
    this.authorization.assert(actor, PERMISSIONS.ACTIVITY_LOG_GENERAL_READ);
    const { limit, cursor } = parsePageQuery(filters);
    const rows = await this.prisma.activityLog.findMany({
      where: { AND: [...this.generalWhere(filters), afterCursorDesc('createdAt', cursor)] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1, select: SELECT,
    });
    const page = this.page(rows, limit) as unknown as { items: typeof rows; pagination: unknown };
    return { items: page.items.map(row => ({ ...row, metadata: projectJournalMetadata(row.action, row.metadata) })), pagination: page.pagination };
  }

  /** Journal de sécurité et d'administration — principal only. */
  async findSecurity(userId: string | undefined, filters: JournalFilters = {}) {
    const actor = await this.authorization.actor(userId);
    this.authorization.assert(actor, PERMISSIONS.ACTIVITY_LOG_SECURITY_READ);
    const { limit, cursor } = parsePageQuery(filters);
    const rows = await this.prisma.activityLog.findMany({
      where: { AND: [SENSITIVE_JOURNAL_EXCLUSION, SECURITY_JOURNAL_PREDICATE, ...(filters.userId !== undefined ? [{ userId: filters.userId }] : []), afterCursorDesc('createdAt', cursor)] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1, select: SELECT,
    });
    const page = this.page(rows, limit) as unknown as { items: typeof rows; pagination: unknown };
    return { items: page.items.map(row => ({ ...row, metadata: projectJournalMetadata(row.action, row.metadata) })), pagination: page.pagination };
  }

  /** Journal financier — principal and accountant: every entry; lawyers: the entries of their assigned dossiers only. */
  async findFinance(userId: string | undefined, filters: JournalFilters = {}) {
    const actor = await this.authorization.actor(userId);
    if (!this.authorization.holds(actor, PERMISSIONS.ACTIVITY_LOG_FINANCE_READ)) throw new ForbiddenException('Action non autorisée.');
    if (filters.userId !== undefined && !this.authorization.can(actor, PERMISSIONS.ACTIVITY_LOG_USER_FILTER)) throw new ForbiddenException('Le filtre par utilisateur est réservé au responsable principal.');
    const ids = await this.authorization.financeDossierIds(actor, PERMISSIONS.ACTIVITY_LOG_FINANCE_READ);
    const { limit, cursor } = parsePageQuery(filters);
    const rows = await this.prisma.activityLog.findMany({
      where: { AND: [SENSITIVE_JOURNAL_EXCLUSION, FINANCE_JOURNAL_PREDICATE, { NOT: { action: { startsWith: 'USER_' } } },
        ...(ids ? [{ dossierId: { in: ids } }] : []),
        ...(filters.dossierId !== undefined ? [{ dossierId: filters.dossierId }] : []),
        ...(filters.userId !== undefined ? [{ userId: filters.userId }] : []),
        afterCursorDesc('createdAt', cursor)] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1, select: SELECT,
    });
    const page = this.page(rows, limit) as unknown as { items: typeof rows; pagination: unknown };
    return { items: page.items.map(row => ({ ...row, metadata: projectJournalMetadata(row.action, row.metadata) })), pagination: page.pagination };
  }

  /** What the actor may still see of the entries he authored: sensitive, security (non principal), finance and dossier scopes apply. */
  private async personalRestrictions(actor: Actor): Promise<Prisma.ActivityLogWhereInput[]> {
    const restrictions: Prisma.ActivityLogWhereInput[] = [SENSITIVE_JOURNAL_EXCLUSION];
    if (!actor.isPrincipal) restrictions.push({ NOT: SECURITY_JOURNAL_PREDICATE });
    const financeHeld = this.authorization.holds(actor, PERMISSIONS.ACTIVITY_LOG_FINANCE_READ);
    const financeIds = financeHeld ? await this.authorization.financeDossierIds(actor, PERMISSIONS.ACTIVITY_LOG_FINANCE_READ) : [];
    if (!financeHeld) restrictions.push({ NOT: FINANCE_JOURNAL_PREDICATE });
    else if (financeIds) restrictions.push({ OR: [{ NOT: FINANCE_JOURNAL_PREDICATE }, { dossierId: { in: financeIds } }] });
    // Dossier-linked entries: only the dossiers the actor is CURRENTLY assigned to (the principal sees every dossier), plus the
    // financial entries a global financial right still covers (accountant).
    if (!actor.isPrincipal) {
      restrictions.push({ OR: [
        { dossierId: null },
        { dossier: this.authorization.assignedDossierWhere(actor) },
        ...(financeHeld && financeIds === null ? [FINANCE_JOURNAL_PREDICATE] : []),
      ] });
    }
    return restrictions;
  }

  /** Historique personnel — every user; never wider than his current permissions (assignment revoked → entries hidden). */
  async findPersonal(userId: string | undefined, filters: Pick<JournalFilters, 'limit' | 'cursor'> = {}) {
    const actor = await this.authorization.actor(userId);
    this.authorization.assert(actor, PERMISSIONS.ACTIVITY_LOG_PERSONAL_READ, { ownerId: actor.id });
    const { limit, cursor } = parsePageQuery(filters);
    const rows = await this.prisma.activityLog.findMany({
      where: { AND: [{ userId: actor.id }, ...(await this.personalRestrictions(actor)), afterCursorDesc('createdAt', cursor)] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1, select: SELECT,
    });
    const page = this.page(rows, limit) as unknown as { items: typeof rows; pagination: unknown };
    return { items: page.items.map(row => ({ ...row, metadata: projectJournalMetadata(row.action, row.metadata) })), pagination: page.pagination };
  }

  /** Export — principal only, same filters as the general journal, bounded, CSV without metadata; the export itself is journalised. */
  async exportGeneral(userId: string | undefined, filters: Pick<JournalFilters, 'dossierId' | 'userId'> = {}) {
    const actor = await this.authorization.actor(userId);
    this.authorization.assert(actor, PERMISSIONS.ACTIVITY_LOG_EXPORT);
    const rows = await this.prisma.activityLog.findMany({
      where: { AND: this.generalWhere(filters) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: EXPORT_MAX_ROWS, select: SELECT,
    });
    const cell = (value: unknown) => {
      const text = value === null || value === undefined ? '' : String(value);
      // CSV-injection guard on top of quoting.
      const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const csv = ['id,date,action,entite,identifiantEntite,dossier,utilisateur',
      ...rows.map(row => [row.id, row.createdAt.toISOString(), row.action, row.entityType, row.entityId, row.dossier?.reference ?? '', row.user?.name ?? ''].map(cell).join(','))].join('\n');
    await this.activityLog.log({ userId: actor.id, action: 'JOURNAL_EXPORTE', entityType: 'ActivityLog', entityId: 'general', metadata: { lignes: rows.length } });
    return { filename: 'journal-activite.csv', rows: rows.length, truncated: rows.length === EXPORT_MAX_ROWS, csv };
  }
}

export const EXPORT_MAX_ROWS = 5000;
