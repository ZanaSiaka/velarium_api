import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'crypto';
import { Role, UserInvitationStatus } from '../../../../generated/prisma/client';

/** Domain-separated SHA-256 of the activation token (shared by service and delivery worker). */
export const invitationTokenFingerprint = (token: string) => createHash('sha256').update('user-invitation-v1.' + token).digest('hex');

export const INVITATION_AUTHORITY_ID = 'cabinet';
export const PRINCIPAL_ASSIGNABLE_ROLES: readonly Role[] = Object.freeze([
  Role.AVOCAT, Role.COLLABORATEUR_ASSOCIE, Role.AVOCAT_STAGIAIRE, Role.JURISTE, Role.ARCHIVISTE, Role.SECRETARIAT, Role.COMPTABLE,
]);
export const DELEGATE_ASSIGNABLE_ROLES: readonly Role[] = Object.freeze(PRINCIPAL_ASSIGNABLE_ROLES.filter(role => role !== Role.AVOCAT));

export function canonicalInvitationEmail(email: string): string {
  // Do not strip plus-tags/dots, merge providers or rewrite existing User.email.
  return email.trim().toLowerCase();
}
export function validateDelegatedRoles(roles: readonly Role[]): Role[] {
  if (!Array.isArray(roles) || !roles.length || roles.some(role => !DELEGATE_ASSIGNABLE_ROLES.includes(role))) {
    throw new BadRequestException('Les rôles délégués doivent être explicites et exclure AVOCAT.');
  }
  return [...new Set(roles)];
}

export type InvitationCapabilities = {
  actorId: string;
  principalId: string;
  authorityVersion: number;
  kind: 'PRINCIPAL' | 'DELEGATE';
  assignableRoles: readonly Role[];
};
export type ManagedInvitation = { createdById: string; role: Role; authorityVersion: number };

export function assertAssignableRole(capabilities: InvitationCapabilities, role: Role) {
  if (!capabilities.assignableRoles.includes(role) || (capabilities.kind === 'DELEGATE' && role === Role.AVOCAT)) {
    throw new ForbiddenException('Ce rôle ne peut pas être attribué avec cette habilitation.');
  }
}
export function assertInvitationScope(capabilities: InvitationCapabilities, invitation: ManagedInvitation) {
  if (capabilities.kind === 'PRINCIPAL') return;
  if (invitation.createdById !== capabilities.actorId || invitation.authorityVersion !== capabilities.authorityVersion) {
    throw new ForbiddenException('Cette invitation est hors de votre périmètre de gestion.');
  }
  assertAssignableRole(capabilities, invitation.role);
}

/** No mutation/activation implementation: a terminal invitation is never reopened. */
export function assertInvitationTransition(from: UserInvitationStatus, to: UserInvitationStatus) {
  const terminal: readonly UserInvitationStatus[] = [UserInvitationStatus.ACCEPTED, UserInvitationStatus.EXPIRED, UserInvitationStatus.REVOKED];
  if (from !== UserInvitationStatus.PENDING || !terminal.includes(to)) {
    throw new BadRequestException('Transition d’invitation non autorisée.');
  }
}
