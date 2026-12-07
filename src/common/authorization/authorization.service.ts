// PERM-03.1 — central authorization service. Every decision is taken from CURRENT database rows (account, role,
// principal designation, dossier assignments); JWT claims are never trusted for rights.
import { ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Prisma, Role } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { InvitationAuthorizationService } from '../../modules/auth/invitations/invitation-authorization.service';
import { INVITATION_AUTHORITY_ID } from '../../modules/auth/invitations/invitation-policy';
import {
  Actor, Capabilities, CLIENT_ACTIONS, DOCUMENT_ACTIONS, DOSSIER_ACTIONS, EVENT_DOSSIER_ACTIONS, EVENT_GENERAL_ACTIONS, PERMISSIONS, Permission,
  RULES, ResourceContext, Scope, evaluateActions, grantedScopes, isPermitted,
} from './permissions';

/** A where-clause that matches no row (deny by default). */
export const NO_ROWS = Object.freeze({ id: { in: [] as string[] } });

type ScopedMapping<W> = Partial<Record<Exclude<Scope, 'GLOBAL'>, W>>;

@Injectable()
export class AuthorizationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invitations: InvitationAuthorizationService,
  ) {}

  /** Rule table in force (overridable in tests only). */
  protected get rules(): typeof RULES { return RULES; }

  // ------------------------------------------------------------------ actor and principal

  /** The ACTIVE principal lawyer, or null (authority missing, principal inactive or no longer a lawyer). */
  async activePrincipalId(db: Pick<PrismaService, 'invitationAuthority'> = this.prisma): Promise<string | null> {
    try {
      const authority = await db.invitationAuthority.findUnique({
        where: { id: INVITATION_AUTHORITY_ID },
        select: { principalUserId: true, principal: { select: { active: true, role: true } } },
      });
      if (!authority?.principal.active || authority.principal.role !== Role.AVOCAT) return null;
      return authority.principalUserId;
    } catch (error) {
      // Tables not deployed yet: fail closed (nobody is principal), never open.
      const code = (error as { code?: string } | null)?.code;
      if (code === 'P2021' || code === 'P2022') return null;
      throw error;
    }
  }

  /** Loads the actor from the database: unknown or inactive account → 401. */
  async actor(userId: string | undefined | null, db: Pick<PrismaService, 'user' | 'invitationAuthority'> = this.prisma): Promise<Actor> {
    if (!userId) throw new UnauthorizedException('Authentification requise.');
    const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, role: true, active: true } });
    if (!user?.active) throw new UnauthorizedException('Compte absent ou inactif.');
    return { id: user.id, role: user.role, isPrincipal: (await this.activePrincipalId(db)) === user.id };
  }

  /** 'PRINCIPAL' | 'DELEGATE' | 'NONE' — reuses the invitation authority rules (delegations of the current version). */
  async invitationKind(userId: string): Promise<'PRINCIPAL' | 'DELEGATE' | 'NONE'> {
    return (await this.invitations.describeCapabilities(userId)).kind;
  }

  // ------------------------------------------------------------------ decisions

  can(actor: Actor, permission: Permission, context: ResourceContext = {}): boolean {
    return isPermitted(actor, permission, context, this.rules);
  }

  assert(actor: Actor, permission: Permission, context: ResourceContext = {}): void {
    if (!isPermitted(actor, permission, context, this.rules)) throw new ForbiddenException('Action non autorisée.');
  }

  /** True when the permission is granted on AT LEAST ONE kind of resource (distinguishes 403 "never" from 404 "not this one"). */
  holds(actor: Actor, permission: Permission): boolean {
    return grantedScopes(actor, permission, this.rules).size > 0;
  }

  /** True when the permission is granted on every resource (no per-resource check needed). */
  hasGlobal(actor: Actor, permission: Permission): boolean {
    return grantedScopes(actor, permission, this.rules).has('GLOBAL');
  }

  /** Scopes granted to the actor for a permission (empty = never granted). Used to build the frontend permission contract only. */
  scopesOf(actor: Actor, permission: Permission): Scope[] {
    return [...grantedScopes(actor, permission, this.rules)];
  }

  // ------------------------------------------------------------------ dossier context (assignment, responsibility)

  /** Current assignment facts of a dossier (null when it does not exist). Read fresh: a revocation applies at once. */
  async dossierContext(dossierId: string, db: Pick<PrismaService, 'dossier'> = this.prisma): Promise<NonNullable<ResourceContext['dossier']> | null> {
    const dossier = await db.dossier.findUnique({
      where: { id: dossierId },
      select: { avocatResponsableId: true, collaborateurs: { select: { userId: true } } },
    });
    return dossier ? { responsableId: dossier.avocatResponsableId, collaboratorIds: dossier.collaborateurs.map(row => row.userId) } : null;
  }

  async isAssignedToDossier(userId: string, dossierId: string): Promise<boolean> {
    const dossier = await this.dossierContext(dossierId);
    return !!dossier && (dossier.responsableId === userId || dossier.collaboratorIds.includes(userId));
  }

  async isResponsibleForDossier(userId: string, dossierId: string): Promise<boolean> {
    return (await this.dossierContext(dossierId))?.responsableId === userId;
  }

  /** Single-resource check on a dossier: 404 when it does not exist, 403 when the permission is not granted there. */
  async assertOnDossier(actor: Actor, permission: Permission, dossierId: string, extra: ResourceContext = {}): Promise<void> {
    const dossier = await this.dossierContext(dossierId);
    if (!dossier) throw new NotFoundException('Dossier introuvable.');
    this.assert(actor, permission, { ...extra, dossier });
  }

  /**
   * Action on a dossier: 404 when it does not exist OR is not visible to the actor (existence is never revealed),
   * then 403 when the actor sees it but the action permission is not granted on it. Returns the assignment facts.
   * Pass the transaction client as `db` to take the decision in the same snapshot as the write.
   */
  async assertOnVisibleDossier(
    actor: Actor, permission: Permission, dossierId: string, db: Pick<PrismaService, 'dossier'> = this.prisma, extra: ResourceContext = {},
  ): Promise<NonNullable<ResourceContext['dossier']>> {
    const dossier = await this.dossierContext(dossierId, db);
    if (!dossier || !isPermitted(actor, PERMISSIONS.DOSSIER_READ, { dossier }, this.rules)) throw new NotFoundException('Dossier introuvable.');
    if (permission !== PERMISSIONS.DOSSIER_READ) this.assert(actor, permission, { ...extra, dossier });
    return dossier;
  }

  // ------------------------------------------------------------------ finances (PERM-03.3)

  /**
   * Financial action on a dossier. 403 when the permission is never granted to the actor's profile; 404 when the dossier
   * does not exist or the lawyer is not assigned to it (existence never revealed); 403 when the lawyer is assigned but the
   * permission needs more (e.g. invoice creation = responsible lawyer). GLOBAL holders (principal, accountant) pass on any
   * existing dossier — financial access never implies legal access to the dossier (DOSSIER_READ is untouched).
   */
  async assertFinanceOnDossier(
    actor: Actor, permission: Permission, dossierId: string | null | undefined, db: Pick<PrismaService, 'dossier'> = this.prisma,
  ): Promise<NonNullable<ResourceContext['dossier']>> {
    if (!this.holds(actor, permission)) throw new ForbiddenException('Action non autorisée.');
    const dossier = dossierId ? await this.dossierContext(dossierId, db) : null;
    if (!dossier) throw new NotFoundException('Dossier introuvable.');
    if (isPermitted(actor, permission, { dossier }, this.rules)) return dossier;
    const assigned = dossier.responsableId === actor.id || dossier.collaboratorIds.includes(actor.id);
    if (!assigned) throw new NotFoundException('Dossier introuvable.');
    throw new ForbiddenException('Action non autorisée.');
  }

  /** Dossiers on which `permission` applies: null = every dossier (GLOBAL), otherwise the explicit list (possibly empty). */
  async financeDossierIds(actor: Actor, permission: Permission, db: Pick<PrismaService, 'dossier'> = this.prisma): Promise<string[] | null> {
    if (this.hasGlobal(actor, permission)) return null;
    const where = this.dossierScopeWhere(actor, permission);
    return (await db.dossier.findMany({ where, select: { id: true } })).map(row => row.id);
  }

  // ------------------------------------------------------------------ clients (visibility derives from the dossiers)

  /** Clients allowed for `permission`: assigned = linked to a dossier the actor is assigned to; creator = created by the actor AND still unlinked. */
  clientScopeWhere(actor: Actor, permission: Permission): Prisma.ClientWhereInput {
    return this.scopeWhere<Prisma.ClientWhereInput>(actor, permission, {
      ASSIGNED: { dossiers: { some: this.assignedDossierWhere(actor) } },
      CREATOR: { createdById: actor.id, dossiers: { none: {} } },
    }) as Prisma.ClientWhereInput;
  }

  /** Dossiers the actor is currently assigned to (responsible or collaborator), independent of any permission. */
  assignedDossierWhere(actor: Actor): Prisma.DossierWhereInput {
    return { OR: [{ avocatResponsableId: actor.id }, { collaborateurs: { some: { userId: actor.id } } }] };
  }

  /** 404 when the client does not exist or is outside the actor's scope for `permission`. */
  async assertClient(actor: Actor, permission: Permission, clientId: string, db: Pick<PrismaService, 'client'> = this.prisma): Promise<void> {
    const allowed = await db.client.findFirst({ where: { AND: [{ id: clientId }, this.clientScopeWhere(actor, permission)] }, select: { id: true } });
    if (!allowed) throw new NotFoundException('Client introuvable.');
  }

  // ------------------------------------------------------------------ Prisma filters (lists, searches, counts, stats, exports)

  /**
   * Generic scope → where translation. GLOBAL grants everything ({}); otherwise the OR of the translations of the granted
   * scopes that have a mapping; no granted scope → NO_ROWS. Use the SAME filter for lists, details, counts, statistics,
   * exports and downloads so that no circuit is wider than the others.
   */
  scopeWhere<W extends object>(actor: Actor, permission: Permission, mapping: ScopedMapping<W>): W | { OR: W[] } | typeof NO_ROWS | Record<string, never> {
    const scopes = grantedScopes(actor, permission, this.rules);
    if (scopes.has('GLOBAL')) return {};
    const clauses: W[] = [];
    for (const scope of scopes) {
      const clause = scope === 'GLOBAL' ? undefined : mapping[scope];
      if (clause) clauses.push(clause);
    }
    return clauses.length ? { OR: clauses } : NO_ROWS;
  }

  /** Dossiers visible for `permission`: assigned (responsible or collaborator) and/or responsible only, per granted scope. */
  dossierScopeWhere(actor: Actor, permission: Permission): Prisma.DossierWhereInput {
    return this.scopeWhere<Prisma.DossierWhereInput>(actor, permission, {
      ASSIGNED: { OR: [{ avocatResponsableId: actor.id }, { collaborateurs: { some: { userId: actor.id } } }] },
      RESPONSIBLE: { avocatResponsableId: actor.id },
    });
  }

  /** Rows owned by the actor (`ownerField`) and/or created by the actor (`createdByField`), per granted scope. */
  ownershipWhere(actor: Actor, permission: Permission, fields: { ownerField?: string; createdByField?: string }): Record<string, unknown> {
    const mapping: ScopedMapping<Record<string, unknown>> = {};
    if (fields.ownerField) mapping.OWN = { [fields.ownerField]: actor.id };
    if (fields.createdByField) mapping.CREATOR = { [fields.createdByField]: actor.id };
    return this.scopeWhere(actor, permission, mapping);
  }

  // ------------------------------------------------------------------ PERM-05.1 — contextual capabilities exposed with resources

  /**
   * Assignment facts of SEVERAL dossiers in ONE query (no N+1). Dossiers that do not exist are absent from the map.
   * The facts are used to compute capabilities and are never serialised.
   */
  async dossierContexts(dossierIds: readonly (string | null | undefined)[], db: Pick<PrismaService, 'dossier'> = this.prisma): Promise<Map<string, NonNullable<ResourceContext['dossier']>>> {
    const ids = [...new Set(dossierIds.filter((id): id is string => !!id))];
    const contexts = new Map<string, NonNullable<ResourceContext['dossier']>>();
    if (!ids.length) return contexts;
    const rows = await db.dossier.findMany({ where: { id: { in: ids } }, select: { id: true, avocatResponsableId: true, collaborateurs: { select: { userId: true } } } });
    for (const row of rows) contexts.set(row.id, { responsableId: row.avocatResponsableId, collaboratorIds: row.collaborateurs.map(c => c.userId) });
    return contexts;
  }

  /** Every dossier action of the registry, decided for ONE dossier (responsible / collaborator ids come from the caller's read). */
  dossierCapabilities(actor: Actor, dossier: NonNullable<ResourceContext['dossier']> | null | undefined): Capabilities<typeof DOSSIER_ACTIONS> {
    return evaluateActions(actor, DOSSIER_ACTIONS, { dossier: dossier ?? null }, this.rules);
  }

  /** Documents follow their dossier (a document without dossier context gets nothing). */
  documentCapabilities(actor: Actor, dossier: NonNullable<ResourceContext['dossier']> | null | undefined): Capabilities<typeof DOCUMENT_ACTIONS> {
    return evaluateActions(actor, DOCUMENT_ACTIONS, { dossier: dossier ?? null }, this.rules);
  }

  /**
   * Client relation facts for SEVERAL clients in two queries (no N+1): number of dossiers (all, never serialised) and whether
   * the actor is assigned to at least one of them.
   */
  async clientRelations(actor: Actor, clientIds: readonly string[], db: Pick<PrismaService, 'dossier'> = this.prisma): Promise<Map<string, { assigned: boolean; total: number }>> {
    const ids = [...new Set(clientIds)];
    const relations = new Map<string, { assigned: boolean; total: number }>(ids.map(id => [id, { assigned: false, total: 0 }]));
    if (!ids.length) return relations;
    const [totals, assigned] = await Promise.all([
      db.dossier.groupBy({ by: ['clientId'], where: { clientId: { in: ids } }, _count: { _all: true } }),
      db.dossier.findMany({ where: { clientId: { in: ids }, AND: [this.assignedDossierWhere(actor)] }, select: { clientId: true }, distinct: ['clientId'] }),
    ]);
    for (const row of totals) { const entry = relations.get(row.clientId); if (entry) entry.total = row._count._all; }
    for (const row of assigned) { const entry = relations.get(row.clientId); if (entry) entry.assigned = true; }
    return relations;
  }

  /**
   * Client relation = the facts of the registry's scopes: assigned through a dossier, or creator WHILE the client has no dossier
   * (same rule as clientScopeWhere). `relation` comes from clientRelations().
   */
  clientCapabilities(
    actor: Actor,
    client: { createdById?: string | null },
    relation: { assigned: boolean; total: number } | undefined,
  ): Capabilities<typeof CLIENT_ACTIONS> {
    const assigned = relation?.assigned === true;
    const unlinked = relation !== undefined && relation.total === 0;
    const context: ResourceContext = {
      createdById: unlinked ? client.createdById ?? null : null,
      // An assignment fact only (the actor is a collaborator): satisfies ASSIGNED, never RESPONSIBLE.
      dossier: assigned ? { responsableId: null, collaboratorIds: [actor.id] } : null,
    };
    return evaluateActions(actor, CLIENT_ACTIONS, context, this.rules);
  }

  /** General event (participant / creator) or dossier event (dossier relation). */
  eventCapabilities(
    actor: Actor,
    event: { dossierId?: string | null; createdById?: string | null; participantIds?: readonly string[] | null },
    dossier: NonNullable<ResourceContext['dossier']> | null | undefined,
  ): { read: boolean; manage: boolean } {
    if (event.dossierId) return evaluateActions(actor, EVENT_DOSSIER_ACTIONS, { dossier: dossier ?? null }, this.rules);
    return evaluateActions(actor, EVENT_GENERAL_ACTIONS, { createdById: event.createdById ?? null, participantIds: event.participantIds ?? [] }, this.rules);
  }
}
