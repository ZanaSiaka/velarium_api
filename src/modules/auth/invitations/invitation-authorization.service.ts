import { ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Prisma, Role } from '../../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { assertAssignableRole, assertInvitationScope, DELEGATE_ASSIGNABLE_ROLES, INVITATION_AUTHORITY_ID, InvitationCapabilities, PRINCIPAL_ASSIGNABLE_ROLES, validateDelegatedRoles } from './invitation-policy';
import { invitationReadTransaction } from './invitation-transactions';

/** Public, minimal description of the caller's OWN capabilities (GET /invitations/capabilities). */
export type InvitationCapabilitiesView = Readonly<{
  kind: 'PRINCIPAL' | 'DELEGATE' | 'NONE';
  assignableRoles: readonly Role[];
  canAdministerUsers: boolean;
  authorityVersion: number;
}>;

type Evaluation =
  | { granted: true; capabilities: InvitationCapabilities }
  | { granted: false; reason: 'NOT_AVOCAT' | 'NO_DELEGATION'; authorityVersion: number };

@Injectable()
export class InvitationAuthorizationService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Single source of truth (AUTH-02.1 rules, AUTH-02.4.1 error semantics):
   * - unauthenticated / inactive actor → 401;
   * - authority missing, or principal inactive / not AVOCAT → 503 (NOT "no capability");
   * - non-AVOCAT, or AVOCAT without a valid delegation for the CURRENT authority version → not granted.
   * Rights are never inferred from the JWT: actor, authority and delegation are read from `db`.
   */
  private async evaluate(actorId: string | undefined, db: Prisma.TransactionClient | PrismaService): Promise<Evaluation> {
    if (!actorId) throw new UnauthorizedException('Authentification requise.');
    const actor = await db.user.findUnique({ where: { id: actorId }, select: { id: true, role: true, active: true } });
    if (!actor?.active) throw new UnauthorizedException('Compte absent ou inactif.');
    const authority = await db.invitationAuthority.findUnique({ where: { id: INVITATION_AUTHORITY_ID },
      select: { principalUserId: true, version: true, principal: { select: { active: true, role: true } } } });
    if (!authority) throw new ServiceUnavailableException('Autorité des invitations non initialisée : aucun responsable principal désigné.');
    if (!authority.principal.active || authority.principal.role !== Role.AVOCAT) {
      throw new ServiceUnavailableException('Autorité des invitations inopérante : le responsable principal n’est plus un avocat actif.');
    }
    if (actor.role !== Role.AVOCAT) return { granted: false, reason: 'NOT_AVOCAT', authorityVersion: authority.version };
    const common = { actorId, principalId: authority.principalUserId, authorityVersion: authority.version };
    if (authority.principalUserId === actorId) return { granted: true, capabilities: { ...common, kind: 'PRINCIPAL', assignableRoles: PRINCIPAL_ASSIGNABLE_ROLES } };
    const delegation = await db.invitationDelegation.findFirst({ where: {
      delegateUserId: actorId, grantedById: authority.principalUserId, authorityVersion: authority.version, revokedAt: null,
    }, select: { assignableRoles: true } });
    if (!delegation || !delegation.assignableRoles.length || delegation.assignableRoles.some(role => !DELEGATE_ASSIGNABLE_ROLES.includes(role))) {
      return { granted: false, reason: 'NO_DELEGATION', authorityVersion: authority.version };
    }
    return { granted: true, capabilities: { ...common, kind: 'DELEGATE', assignableRoles: [...new Set(delegation.assignableRoles)] } };
  }

  async capabilities(actorId: string | undefined, db: Prisma.TransactionClient | PrismaService = this.prisma): Promise<InvitationCapabilities> {
    const evaluation = await this.evaluate(actorId, db);
    if (evaluation.granted) return evaluation.capabilities;
    throw new ForbiddenException(evaluation.reason === 'NOT_AVOCAT'
      ? 'Gestion des invitations non autorisée.'
      : 'Aucune délégation effective pour la gestion des invitations.');
  }

  /**
   * AUTH-02.4.1 — the caller's own capabilities, in ONE consistent read snapshot (no write lock).
   * Never exposes delegation ids, the principal's identity or anything about other users.
   * Missing schema / uninitialized authority → controlled 503 (mapped by invitationReadTransaction).
   */
  describeCapabilities(actorId: string | undefined): Promise<InvitationCapabilitiesView> {
    return invitationReadTransaction(this.prisma, async tx => {
      const evaluation = await this.evaluate(actorId, tx);
      if (!evaluation.granted) return { kind: 'NONE', assignableRoles: [], canAdministerUsers: false, authorityVersion: evaluation.authorityVersion };
      const { kind, assignableRoles, authorityVersion } = evaluation.capabilities;
      return { kind, assignableRoles: [...assignableRoles], canAdministerUsers: kind === 'PRINCIPAL', authorityVersion };
    });
  }

  async assertCanInvite(actorId: string, role: Role, db: Prisma.TransactionClient | PrismaService = this.prisma) {
    const capabilities = await this.capabilities(actorId, db);
    assertAssignableRole(capabilities, role);
    return capabilities;
  }
  async assertCanManage(actorId: string, invitationId: string, db: Prisma.TransactionClient | PrismaService = this.prisma) {
    const capabilities = await this.capabilities(actorId, db);
    const invitation = await db.userInvitation.findUnique({ where: { id: invitationId }, select: { createdById: true, role: true, authorityVersion: true } });
    if (!invitation) throw new NotFoundException('Invitation introuvable.');
    assertInvitationScope(capabilities, invitation);
    return capabilities;
  }
  async managementWhere(actorId: string, db: Prisma.TransactionClient | PrismaService = this.prisma) {
    const capabilities = await this.capabilities(actorId, db);
    const where: Prisma.UserInvitationWhereInput = capabilities.kind === 'PRINCIPAL' ? {} : {
      createdById: capabilities.actorId, authorityVersion: capabilities.authorityVersion, role: { in: [...capabilities.assignableRoles] },
    };
    return { capabilities, where };
  }
  async assertPrincipal(actorId: string | undefined, db: Prisma.TransactionClient | PrismaService = this.prisma) {
    const capabilities = await this.capabilities(actorId, db);
    if (capabilities.kind !== 'PRINCIPAL') throw new ForbiddenException('Opération réservée au responsable principal.');
    return capabilities;
  }
  async assertCanDelegate(actorId: string, delegateUserId: string, roles: readonly Role[], db: Prisma.TransactionClient | PrismaService = this.prisma) {
    const capabilities = await this.assertPrincipal(actorId, db);
    if (delegateUserId === actorId) throw new ForbiddenException('Le responsable ne peut pas se déléguer sa propre habilitation.');
    const delegate = await db.user.findUnique({ where: { id: delegateUserId }, select: { active: true, role: true } });
    if (!delegate?.active || delegate.role !== Role.AVOCAT) throw new ForbiddenException('La délégation exige un avocat actif.');
    return { capabilities, assignableRoles: validateDelegatedRoles(roles) };
  }
}
