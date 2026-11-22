import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { InvitationAuthorizationService } from './invitation-authorization.service';
import { GrantInvitationDelegationDto } from './dto/invitation-foundation.dto';
import { invitationReadTransaction, invitationTransaction, lockInvitationActors, lockInvitationAuthority } from './invitation-transactions';
import { findPendingInvitationsOf, lockPendingIdentities, revokePendingInvitations } from './invitation-revocation';

@Injectable()
export class InvitationDelegationsService {
  constructor(private readonly prisma: PrismaService, private readonly authorization: InvitationAuthorizationService) {}
  async list(actorId: string) {
    return invitationReadTransaction(this.prisma, async tx => {
      await this.authorization.assertPrincipal(actorId, tx);
      return tx.invitationDelegation.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100,
        select: { id: true, delegateUserId: true, grantedById: true, authorityVersion: true, assignableRoles: true, createdAt: true, revokedAt: true, revokedById: true } });
    });
  }
  async grant(actorId: string, dto: GrantInvitationDelegationDto) {
    return invitationTransaction(this.prisma, async tx => {
      const authority = await lockInvitationAuthority(tx);
      await lockInvitationActors(tx, [actorId, authority.principalUserId, dto.delegateUserId]);
      const checked = await this.authorization.assertCanDelegate(actorId, dto.delegateUserId, dto.assignableRoles, tx);
      if (await tx.invitationDelegation.findFirst({ where: { delegateUserId: dto.delegateUserId, revokedAt: null }, select: { id: true } })) {
        throw new ConflictException('Une délégation existe déjà. Révoquez-la explicitement avant remplacement.');
      }
      const row = await tx.invitationDelegation.create({ data: { delegateUserId: dto.delegateUserId, grantedById: actorId,
        authorityVersion: checked.capabilities.authorityVersion, assignableRoles: checked.assignableRoles } });
      await tx.invitationSecurityEvent.create({ data: { action: 'DELEGATION_GRANTED', actorUserId: actorId,
        subjectUserId: row.delegateUserId, delegationId: row.id, authorityVersion: row.authorityVersion } });
      return row;
    });
  }
  async revoke(actorId: string, id: string) {
    return invitationTransaction(this.prisma, async tx => {
      const authority = await lockInvitationAuthority(tx);
      const initial = await tx.invitationDelegation.findUnique({ where: { id } });
      if (!initial) throw new NotFoundException('Délégation introuvable.');
      const pending = await findPendingInvitationsOf(tx, initial.delegateUserId, initial.authorityVersion);
      await lockPendingIdentities(tx, pending);
      await lockInvitationActors(tx, [actorId, authority.principalUserId]);
      const checked = await this.authorization.assertPrincipal(actorId, tx);
      const row = await tx.invitationDelegation.findUnique({ where: { id } });
      if (!row) throw new NotFoundException('Délégation introuvable.');
      if (row.revokedAt) throw new ConflictException('Cette délégation est déjà révoquée.');
      const revoked = await tx.invitationDelegation.update({ where: { id }, data: { revokedAt: new Date(), revokedById: actorId } });
      // Revocation must remain effective after a later re-grant: invalidate
      // outstanding capabilities, not only today's permission lookup.
      await revokePendingInvitations(tx, pending, actorId);
      await tx.invitationSecurityEvent.create({ data: { action: 'DELEGATION_REVOKED', actorUserId: actorId,
        subjectUserId: row.delegateUserId, delegationId: id, authorityVersion: checked.authorityVersion } });
      return revoked;
    });
  }
}
