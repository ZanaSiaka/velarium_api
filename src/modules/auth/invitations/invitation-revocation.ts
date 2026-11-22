import { Prisma } from '../../../../generated/prisma/client';
import { invalidateInvitationDeliveries } from './invitation-delivery-outbox';
import { lockInvitationIdentity } from './invitation-transactions';

/**
 * AUTH-02.3.4 — shared revocation steps, used by InvitationDelegationsService (explicit withdrawal)
 * and UserAdministrationService (loss of AVOCAT role or deactivation). Callers MUST already hold the
 * InvitationAuthority row lock. Lock order everywhere: authority → identities (sorted) → users (sorted).
 */
export type PendingInvitationRef = Readonly<{ id: string; emailCanonical: string; authorityVersion: number }>;

export function findPendingInvitationsOf(tx: Prisma.TransactionClient, creatorUserId: string, authorityVersion?: number): Promise<PendingInvitationRef[]> {
  return tx.userInvitation.findMany({ where: { createdById: creatorUserId, status: 'PENDING', ...(authorityVersion === undefined ? {} : { authorityVersion }) },
    select: { id: true, emailCanonical: true, authorityVersion: true }, orderBy: { id: 'asc' } });
}

export async function lockPendingIdentities(tx: Prisma.TransactionClient, pending: readonly PendingInvitationRef[]) {
  for (const canonical of [...new Set(pending.map(row => row.emailCanonical))].sort()) await lockInvitationIdentity(tx, canonical);
}

/** Definitive revocation (never reopened by a later re-grant), traced, deliveries invalidated. */
export async function revokePendingInvitations(tx: Prisma.TransactionClient, pending: readonly PendingInvitationRef[], actorId: string, now = new Date()) {
  for (const invitation of pending) {
    await tx.userInvitation.update({ where: { id: invitation.id }, data: { status: 'REVOKED', revokedAt: now, revokedById: actorId } });
    await tx.invitationSecurityEvent.create({ data: { action: 'INVITATION_REVOKED', actorUserId: actorId,
      invitationId: invitation.id, authorityVersion: invitation.authorityVersion } });
  }
  await invalidateInvitationDeliveries(tx, pending.map(invitation => invitation.id), 'INVITATION_REVOKED');
}

/**
 * Removes every invitation capability of `userId`: active delegation(s) revoked with an event, and
 * the given PENDING invitations revoked. A later re-promotion never restores a revoked delegation:
 * a NEW explicit grant by the principal is required. Accepted invitations/accounts are untouched.
 */
export async function revokeInvitationCapabilitiesOf(tx: Prisma.TransactionClient, params: Readonly<{
  userId: string; actorId: string; currentAuthorityVersion: number; pending: readonly PendingInvitationRef[] }>, now = new Date()) {
  const delegations = await tx.invitationDelegation.findMany({ where: { delegateUserId: params.userId, revokedAt: null }, select: { id: true } });
  for (const delegation of delegations) {
    await tx.invitationDelegation.update({ where: { id: delegation.id }, data: { revokedAt: now, revokedById: params.actorId } });
    await tx.invitationSecurityEvent.create({ data: { action: 'DELEGATION_REVOKED', actorUserId: params.actorId,
      subjectUserId: params.userId, delegationId: delegation.id, authorityVersion: params.currentAuthorityVersion } });
  }
  await revokePendingInvitations(tx, params.pending, params.actorId, now);
  return { delegationsRevoked: delegations.length, invitationsRevoked: params.pending.length };
}
