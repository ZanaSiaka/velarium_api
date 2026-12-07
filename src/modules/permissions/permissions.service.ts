import { Injectable } from '@nestjs/common';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { ABSOLUTE_PROHIBITIONS, PERMISSIONS, Permission, Scope } from '../../common/authorization/permissions';
import { InvitationAuthorizationService } from '../auth/invitations/invitation-authorization.service';

/** Functional modules and the permission-name prefixes they gather (the frontend shows or hides a module from `modules`). */
export const PERMISSION_MODULES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  dossiers: ['DOSSIER_'], clients: ['CLIENT_'], documents: ['DOCUMENT_'], agenda: ['EVENT_'], taches: ['TASK_'],
  sanctions: ['SANCTION_'], finance: ['FINANCE_', 'INVOICE_', 'PROVISION_', 'RECEIPT_'], utilisateurs: ['USER_'],
  invitations: ['INVITATION_', 'DELEGATION_'], journal: ['ACTIVITY_LOG_'], tableauDeBord: ['DASHBOARD_'],
});

export type PermissionEntry = Readonly<{
  /** Scopes granted for this action: GLOBAL, ASSIGNED, RESPONSIBLE, OWN, CREATOR or PARTICIPANT. Empty = never granted. */
  scopes: readonly Scope[];
  /** True when the action applies to EVERY resource (no per-resource check is needed to show the control). */
  global: boolean;
  /** True when the action depends on a relation with each resource (assignment, responsibility, ownership…): the UI may show the control, the BACKEND decides for each resource. Never present it as a global right. */
  contextual: boolean;
}>;

/**
 * PERM-03.4 — central contract of the permissions of the connected user, for the frontend only. The backend remains the single
 * authority: every request is decided again from the database. Computed from the SAME registry as the services (never from
 * the token), so it can never be wider than what the services enforce.
 */
@Injectable()
export class PermissionsContractService {
  constructor(private readonly authorization: AuthorizationService, private readonly invitations: InvitationAuthorizationService) {}

  async describe(userId: string | undefined) {
    const actor = await this.authorization.actor(userId);
    const capabilities: Record<string, PermissionEntry> = {};
    for (const name of Object.values(PERMISSIONS) as Permission[]) {
      const scopes = ABSOLUTE_PROHIBITIONS.has(name) ? [] : this.authorization.scopesOf(actor, name);
      capabilities[name] = { scopes, global: scopes.includes('GLOBAL'), contextual: scopes.length > 0 && !scopes.includes('GLOBAL') };
    }
    const modules: Record<string, { access: boolean; global: boolean }> = {};
    for (const [module, prefixes] of Object.entries(PERMISSION_MODULES)) {
      const names = Object.keys(capabilities).filter(name => prefixes.some(prefix => name.startsWith(prefix)));
      modules[module] = { access: names.some(name => capabilities[name].scopes.length > 0), global: names.some(name => capabilities[name].global) };
    }
    // Invitation capabilities come from the invitation authority (delegations are NOT part of the static registry).
    const invitation = await this.invitations.describeCapabilities(actor.id).catch(() => ({ kind: 'NONE', assignableRoles: [], canAdministerUsers: false, authorityVersion: 0 }));
    modules.invitations = { access: invitation.kind !== 'NONE', global: invitation.kind === 'PRINCIPAL' };
    return {
      version: 1,
      actor: { id: actor.id, role: actor.role, isPrincipal: actor.isPrincipal },
      modules,
      capabilities,
      invitations: { kind: invitation.kind, assignableRoles: invitation.assignableRoles },
      // Contextual capabilities on ONE resource are returned by that resource's own endpoint when it exists; `capabilities`
      // above only says which kind of scope applies. Finance details: GET /finance/permissions.
      notes: 'Contextual scopes (ASSIGNED, RESPONSIBLE, OWN, CREATOR, PARTICIPANT) are not global rights; the backend decides per resource.',
    };
  }
}
