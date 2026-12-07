import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { AuthSessionService } from '../auth/login-security/auth-session.service';
import { LoginChallengeService } from '../auth/login-security/login-challenge.service';
import { Prisma, Role } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { InvitationAuthorizationService } from '../auth/invitations/invitation-authorization.service';
import { PRINCIPAL_ASSIGNABLE_ROLES } from '../auth/invitations/invitation-policy';
import { invitationTransaction, lockInvitationAuthority, lockUsersForUpdate } from '../auth/invitations/invitation-transactions';
import { findPendingInvitationsOf, lockPendingIdentities, PendingInvitationRef, revokeInvitationCapabilitiesOf } from '../auth/invitations/invitation-revocation';
import { InvitationCapabilities } from '../auth/invitations/invitation-policy';

const PUBLIC_USER_SELECT = { id: true, name: true, email: true, role: true, active: true, updatedAt: true } satisfies Prisma.UserSelect;
type Target = Readonly<{ id: string; role: Role; active: boolean }>;
type Context = Readonly<{ tx: Prisma.TransactionClient; capabilities: InvitationCapabilities; target: Target; pending: readonly PendingInvitationRef[] }>;

/**
 * AUTH-02.3.4 — sensitive account administration, reserved to the PRINCIPAL recorded in
 * InvitationAuthority (never inferred from the AVOCAT role alone). Each operation runs in ONE
 * Serializable transaction: authority lock → identity locks of the target's PENDING invitations →
 * actor and target rows FOR UPDATE → principal re-verified in base → mutation + security events.
 * Fails closed: while the AUTH-02.1 tables/migrations are absent or no principal is designated,
 * every operation returns a controlled 503 and writes nothing. Accounts are never deleted.
 */
@Injectable()
export class UserAdministrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: InvitationAuthorizationService,
    // DEV-01.4 — mandatory 2FA: deactivation also revokes sessions and challenges.
    private readonly challenges: LoginChallengeService,
    private readonly sessions: AuthSessionService,
    // PERM-03.4 — refused administrative attempts are journalised (no confidential detail).
    private readonly activityLog: ActivityLogService,
  ) {}

  /** Journals a refused administrative operation outside the (rolled back) transaction; the refusal is always re-thrown. */
  private async refusals<T>(operation: string, actorId: string, targetId: string, action: () => Promise<T>): Promise<T> {
    try { return await action(); }
    catch (error) {
      if (error instanceof ForbiddenException) {
        await this.activityLog.log({ userId: actorId, action: 'ACCES_REFUSE', entityType: 'User', entityId: targetId, metadata: { operation } }).catch(() => undefined);
      }
      throw error;
    }
  }

  private run<T>(actorId: string, targetId: string, mutate: (context: Context) => Promise<T>) {
    return invitationTransaction(this.prisma, async tx => {
      const authority = await lockInvitationAuthority(tx);
      // First check before any target-specific answer (no disclosure of who the principal is).
      await this.authorization.assertPrincipal(actorId, tx);
      if (targetId === actorId) throw new ForbiddenException('Vous ne pouvez pas modifier votre propre rôle ou statut.');
      if (targetId === authority.principalUserId) {
        throw new ForbiddenException('Le responsable principal ne peut être modifié que par la procédure de transfert dédiée.');
      }
      const pending = await findPendingInvitationsOf(tx, targetId);
      await lockPendingIdentities(tx, pending);
      await lockUsersForUpdate(tx, [actorId, targetId]);
      // Re-verified once actor and target rows are locked.
      const capabilities = await this.authorization.assertPrincipal(actorId, tx);
      const target = await tx.user.findUnique({ where: { id: targetId }, select: { id: true, role: true, active: true } });
      if (!target) throw new NotFoundException('Utilisateur introuvable.');
      return mutate({ tx, capabilities, target, pending });
    });
  }

  private event(tx: Prisma.TransactionClient, action: 'USER_ROLE_CHANGED' | 'USER_DEACTIVATED' | 'USER_REACTIVATED',
    actorId: string, subjectId: string, authorityVersion: number, roles?: { previousRole: Role; newRole: Role }) {
    return tx.invitationSecurityEvent.create({ data: { action, actorUserId: actorId, subjectUserId: subjectId, authorityVersion,
      previousRole: roles?.previousRole ?? null, newRole: roles?.newRole ?? null } });
  }

  async changeRole(actorId: string, targetId: string, role: Role) {
    // Explicit matrix of AUTH-02.1: a future enum value is never assignable implicitly.
    if (!PRINCIPAL_ASSIGNABLE_ROLES.includes(role)) throw new BadRequestException('Rôle non attribuable.');
    return this.refusals('changement de rôle', actorId, targetId, () => this.run(actorId, targetId, async ({ tx, capabilities, target, pending }) => {
      if (!target.active) throw new ConflictException('Réactivez d’abord ce compte avant de modifier son rôle.');
      if (target.role === role) throw new ConflictException('Ce compte possède déjà ce rôle.');
      const user = await tx.user.update({ where: { id: target.id }, data: { role }, select: PUBLIC_USER_SELECT });
      await this.event(tx, 'USER_ROLE_CHANGED', actorId, target.id, capabilities.authorityVersion, { previousRole: target.role, newRole: role });
      // Losing AVOCAT removes every invitation capability; a later re-promotion restores NOTHING.
      const revoked = target.role === Role.AVOCAT && role !== Role.AVOCAT
        ? await revokeInvitationCapabilitiesOf(tx, { userId: target.id, actorId, currentAuthorityVersion: capabilities.authorityVersion, pending })
        : { delegationsRevoked: 0, invitationsRevoked: 0 };
      return { user, ...revoked };
    }));
  }

  deactivate(actorId: string, targetId: string) {
    return this.refusals('désactivation', actorId, targetId, () => this.run(actorId, targetId, async ({ tx, capabilities, target, pending }) => {
      if (!target.active) throw new ConflictException('Ce compte est déjà désactivé.');
      // Only the flag changes: dossiers, documents, finance, events and history are preserved.
      const user = await tx.user.update({ where: { id: target.id }, data: { active: false }, select: PUBLIC_USER_SELECT });
      await this.event(tx, 'USER_DEACTIVATED', actorId, target.id, capabilities.authorityVersion);
      const revoked = await revokeInvitationCapabilitiesOf(tx, { userId: target.id, actorId, currentAuthorityVersion: capabilities.authorityVersion, pending });
      // DEV-01.4 — same transaction, target row already FOR UPDATE (lock order User → LoginChallenge → AuthSession).
      // A later reactivation restores NO session: a new OTP login is required.
      await this.challenges.revokeAllForUser(target.id, 'ACCOUNT_INACTIVE', tx);
      await this.sessions.revokeAllForUser(target.id, 'ACCOUNT_DEACTIVATED', tx);
      return { user, ...revoked };
    }));
  }

  reactivate(actorId: string, targetId: string) {
    return this.refusals('réactivation', actorId, targetId, () => this.run(actorId, targetId, async ({ tx, capabilities, target }) => {
      if (target.active) throw new ConflictException('Ce compte est déjà actif.');
      // No delegation or invitation is restored: a new explicit grant would be required.
      const user = await tx.user.update({ where: { id: target.id }, data: { active: true }, select: PUBLIC_USER_SELECT });
      await this.event(tx, 'USER_REACTIVATED', actorId, target.id, capabilities.authorityVersion);
      return { user, delegationsRevoked: 0, invitationsRevoked: 0 };
    }));
  }
}
