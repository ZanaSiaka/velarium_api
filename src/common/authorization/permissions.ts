// PERM-03.1 — central permission registry: pure data and pure functions, no database access.
//
// Model: RBAC (permission per action) combined with contextual scopes. A permission is granted to a role (or to the
// principal lawyer) ONLY through an explicit rule below; a permission without a rule, an unknown permission and every
// permission of an unmigrated module are REFUSED. An assignment never opens a whole module: each scope is attached to
// ONE permission.
import { Role } from '../../../generated/prisma/client';

/** How a permission is granted: GLOBAL = any resource; the others require a relation with THE resource. */
export type Scope = 'GLOBAL' | 'OWN' | 'CREATOR' | 'ASSIGNED' | 'RESPONSIBLE' | 'PARTICIPANT';

/**
 * Migrated permissions only. PERM-03.2+ add their entries here (and nowhere else); until then the other modules keep
 * their own checks untouched.
 */
export const PERMISSIONS = {
  // Pièces administratives des utilisateurs (PERM-03.1).
  USER_PIECE_READ: 'USER_PIECE_READ',
  USER_PIECE_DOWNLOAD: 'USER_PIECE_DOWNLOAD',
  USER_PIECE_UPLOAD: 'USER_PIECE_UPLOAD',
  USER_PIECE_DELETE: 'USER_PIECE_DELETE',
  // PERM-03.2 — dossiers.
  DOSSIER_READ: 'DOSSIER_READ',
  DOSSIER_CREATE: 'DOSSIER_CREATE',
  DOSSIER_UPDATE: 'DOSSIER_UPDATE',
  DOSSIER_UPDATE_OPERATIONAL: 'DOSSIER_UPDATE_OPERATIONAL',
  DOSSIER_CLOSE: 'DOSSIER_CLOSE',
  DOSSIER_ASSIGN: 'DOSSIER_ASSIGN',
  DOSSIER_ARCHIVE: 'DOSSIER_ARCHIVE',
  DOSSIER_HISTORY_READ: 'DOSSIER_HISTORY_READ',
  DOSSIER_SUSPICION_READ: 'DOSSIER_SUSPICION_READ',
  DOSSIER_SUSPICION_WRITE: 'DOSSIER_SUSPICION_WRITE',
  // Opening-fee encashment only (dedicated workflow); grants nothing else in Finance (see PERM-03.3).
  FINANCE_OPENING_FEE_COLLECT: 'FINANCE_OPENING_FEE_COLLECT',
  // PERM-03.2 — clients.
  CLIENT_READ: 'CLIENT_READ',
  CLIENT_CREATE: 'CLIENT_CREATE',
  CLIENT_UPDATE: 'CLIENT_UPDATE',
  CLIENT_IMPORT: 'CLIENT_IMPORT',
  CLIENT_EXPORT: 'CLIENT_EXPORT',
  CLIENT_LEDGER_READ: 'CLIENT_LEDGER_READ',
  // PERM-03.2 — documents.
  DOCUMENT_READ: 'DOCUMENT_READ',
  DOCUMENT_DOWNLOAD: 'DOCUMENT_DOWNLOAD',
  DOCUMENT_UPLOAD: 'DOCUMENT_UPLOAD',
  DOCUMENT_DELETE: 'DOCUMENT_DELETE',
  DOCUMENT_TRASH_READ: 'DOCUMENT_TRASH_READ',
  DOCUMENT_RESTORE: 'DOCUMENT_RESTORE',
  DOCUMENT_FOLDER_MANAGE: 'DOCUMENT_FOLDER_MANAGE',
  // PERM-03.2 — agenda.
  EVENT_GENERAL_READ: 'EVENT_GENERAL_READ',
  EVENT_GENERAL_CREATE: 'EVENT_GENERAL_CREATE',
  EVENT_GENERAL_MANAGE: 'EVENT_GENERAL_MANAGE',
  EVENT_DOSSIER_READ: 'EVENT_DOSSIER_READ',
  EVENT_DOSSIER_CREATE: 'EVENT_DOSSIER_CREATE',
  EVENT_DOSSIER_MANAGE: 'EVENT_DOSSIER_MANAGE',
  // PERM-03.2 — tâches.
  TASK_READ_ALL: 'TASK_READ_ALL',
  TASK_ASSIGN_GENERAL: 'TASK_ASSIGN_GENERAL',
  TASK_ASSIGN_DOSSIER: 'TASK_ASSIGN_DOSSIER',
  // PERM-03.2 — sanctions.
  SANCTION_REGISTRY_READ: 'SANCTION_REGISTRY_READ',
  SANCTION_SEARCH: 'SANCTION_SEARCH',
  SANCTION_ALERT_CREATE: 'SANCTION_ALERT_CREATE',
  SANCTION_ALERT_READ: 'SANCTION_ALERT_READ',
  SANCTION_ALERT_VALIDATE: 'SANCTION_ALERT_VALIDATE',
  SANCTION_PIECE_UPLOAD: 'SANCTION_PIECE_UPLOAD',
  // PERM-03.3 — finances. GLOBAL for the principal and the accountant; ordinary lawyers only where listed (assigned / responsible).
  FINANCE_ACCOUNT_READ: 'FINANCE_ACCOUNT_READ',
  FINANCE_ACCOUNT_MANAGE: 'FINANCE_ACCOUNT_MANAGE',
  FINANCE_ACCOUNT_SELECT: 'FINANCE_ACCOUNT_SELECT',
  FINANCE_MOVEMENT_READ: 'FINANCE_MOVEMENT_READ',
  FINANCE_MOVEMENT_MANUAL: 'FINANCE_MOVEMENT_MANUAL',
  FINANCE_DOSSIER_EXPENSE_CREATE: 'FINANCE_DOSSIER_EXPENSE_CREATE',
  FINANCE_DOSSIER_SELECT: 'FINANCE_DOSSIER_SELECT',
  FINANCE_DOSSIER_LEDGER_READ: 'FINANCE_DOSSIER_LEDGER_READ',
  FINANCE_DASHBOARD_READ: 'FINANCE_DASHBOARD_READ',
  FINANCE_CANCEL: 'FINANCE_CANCEL',
  FINANCE_RATE_CORRECT: 'FINANCE_RATE_CORRECT',
  FINANCE_ATTACHMENT_READ: 'FINANCE_ATTACHMENT_READ',
  FINANCE_ATTACHMENT_MANAGE: 'FINANCE_ATTACHMENT_MANAGE',
  FINANCE_EXPORT: 'FINANCE_EXPORT',
  INVOICE_READ: 'INVOICE_READ',
  INVOICE_CREATE: 'INVOICE_CREATE',
  INVOICE_PAYMENT_CREATE: 'INVOICE_PAYMENT_CREATE',
  PROVISION_READ: 'PROVISION_READ',
  PROVISION_CREATE: 'PROVISION_CREATE',
  PROVISION_IMPUTE: 'PROVISION_IMPUTE',
  RECEIPT_READ: 'RECEIPT_READ',
  FINANCE_OPENING_RECEIPT_READ: 'FINANCE_OPENING_RECEIPT_READ',
  // PERM-03.4 — users, roles, contracts, invitations, activity journal, dashboard.
  USER_DIRECTORY_READ: 'USER_DIRECTORY_READ',
  USER_ADMIN_READ: 'USER_ADMIN_READ',
  USER_ADMIN_UPDATE: 'USER_ADMIN_UPDATE',
  USER_ROLE_CHANGE: 'USER_ROLE_CHANGE',
  USER_ACTIVATION_MANAGE: 'USER_ACTIVATION_MANAGE',
  USER_PROFILE_READ: 'USER_PROFILE_READ',
  USER_PROFILE_UPDATE: 'USER_PROFILE_UPDATE',
  USER_CONTRACT_READ: 'USER_CONTRACT_READ',
  USER_CONTRACT_CREATE: 'USER_CONTRACT_CREATE',
  INVITATION_READ_ALL: 'INVITATION_READ_ALL',
  DELEGATION_MANAGE: 'DELEGATION_MANAGE',
  ACTIVITY_LOG_GENERAL_READ: 'ACTIVITY_LOG_GENERAL_READ',
  ACTIVITY_LOG_FINANCE_READ: 'ACTIVITY_LOG_FINANCE_READ',
  ACTIVITY_LOG_SECURITY_READ: 'ACTIVITY_LOG_SECURITY_READ',
  ACTIVITY_LOG_PERSONAL_READ: 'ACTIVITY_LOG_PERSONAL_READ',
  ACTIVITY_LOG_USER_FILTER: 'ACTIVITY_LOG_USER_FILTER',
  ACTIVITY_LOG_EXPORT: 'ACTIVITY_LOG_EXPORT',
  DASHBOARD_DOSSIER_STATS_GLOBAL: 'DASHBOARD_DOSSIER_STATS_GLOBAL',
  DASHBOARD_CLIENT_STATS_GLOBAL: 'DASHBOARD_CLIENT_STATS_GLOBAL',
  DASHBOARD_FINANCE_GLOBAL: 'DASHBOARD_FINANCE_GLOBAL',
  DASHBOARD_FINANCE_CHART: 'DASHBOARD_FINANCE_CHART',
  // Absolute prohibitions: nobody holds them, the principal included (see ABSOLUTE_PROHIBITIONS).
  USER_CONTRACT_UPDATE: 'USER_CONTRACT_UPDATE',
  USER_CONTRACT_DELETE: 'USER_CONTRACT_DELETE',
  ACTIVITY_LOG_UPDATE: 'ACTIVITY_LOG_UPDATE',
  ACTIVITY_LOG_DELETE: 'ACTIVITY_LOG_DELETE',
  GOOGLE_CALENDAR_READ_OTHER: 'GOOGLE_CALENDAR_READ_OTHER',
} as const;
export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

/** Contracts and the activity log are immutable; a personal Google calendar is never readable by anybody else. */
export const ABSOLUTE_PROHIBITIONS: ReadonlySet<Permission> = new Set<Permission>([
  PERMISSIONS.USER_CONTRACT_UPDATE,
  PERMISSIONS.USER_CONTRACT_DELETE,
  PERMISSIONS.ACTIVITY_LOG_UPDATE,
  PERMISSIONS.ACTIVITY_LOG_DELETE,
  PERMISSIONS.GOOGLE_CALENDAR_READ_OTHER,
]);

type Rule = {
  /** Scopes added when the actor is the active principal lawyer. */
  principal?: readonly Scope[];
  /** Scopes per role; '*' applies to every role. */
  roles?: Partial<Record<Role | '*', readonly Scope[]>>;
};

const PRINCIPAL_ONLY: Rule = { principal: ['GLOBAL'] };
/** Principal everywhere; every other profile only on the dossiers it is currently assigned to. */
const ASSIGNED_ALL: Rule = { principal: ['GLOBAL'], roles: { '*': ['ASSIGNED'] } };
/** Principal everywhere; ordinary lawyers only on the dossiers they are responsible for. */
const RESPONSIBLE_LAWYER: Rule = { principal: ['GLOBAL'], roles: { AVOCAT: ['RESPONSIBLE'] } };
const ASSIGNED_LAWYER: Rule = { principal: ['GLOBAL'], roles: { AVOCAT: ['ASSIGNED'] } };

const OWN_ONLY: Rule = { principal: ['GLOBAL'], roles: { '*': ['OWN'] } };

// PERM-03.3 — financial presets. The accountant has GLOBAL financial access but NO legal access to dossiers (DOSSIER_READ is untouched).
const FINANCE_GLOBAL: Rule = { principal: ['GLOBAL'], roles: { COMPTABLE: ['GLOBAL'] } };
const FINANCE_ASSIGNED: Rule = { principal: ['GLOBAL'], roles: { COMPTABLE: ['GLOBAL'], AVOCAT: ['ASSIGNED'] } };
const FINANCE_RESPONSIBLE: Rule = { principal: ['GLOBAL'], roles: { COMPTABLE: ['GLOBAL'], AVOCAT: ['RESPONSIBLE'] } };

export const RULES: Readonly<Partial<Record<Permission, Rule>>> = Object.freeze({
  // Validated policy: principal = every administrative piece; everybody else = own pieces only (ordinary lawyers included).
  USER_PIECE_READ: OWN_ONLY,
  USER_PIECE_DOWNLOAD: OWN_ONLY,
  USER_PIECE_UPLOAD: OWN_ONLY,
  USER_PIECE_DELETE: OWN_ONLY,

  // ---- Dossiers (PERM-03.2)
  DOSSIER_READ: ASSIGNED_ALL,
  DOSSIER_CREATE: { principal: ['GLOBAL'], roles: { AVOCAT: ['GLOBAL'], COMPTABLE: ['GLOBAL'], SECRETARIAT: ['GLOBAL'] } },
  DOSSIER_UPDATE: ASSIGNED_LAWYER,
  DOSSIER_UPDATE_OPERATIONAL: {
    principal: ['GLOBAL'],
    roles: { AVOCAT: ['ASSIGNED'], COLLABORATEUR_ASSOCIE: ['ASSIGNED'], AVOCAT_STAGIAIRE: ['ASSIGNED'], JURISTE: ['ASSIGNED'] },
  },
  DOSSIER_CLOSE: RESPONSIBLE_LAWYER,
  DOSSIER_ASSIGN: RESPONSIBLE_LAWYER,
  DOSSIER_ARCHIVE: { principal: ['GLOBAL'], roles: { AVOCAT: ['ASSIGNED'], ARCHIVISTE: ['ASSIGNED'] } },
  DOSSIER_HISTORY_READ: ASSIGNED_LAWYER,
  DOSSIER_SUSPICION_READ: RESPONSIBLE_LAWYER,
  DOSSIER_SUSPICION_WRITE: RESPONSIBLE_LAWYER,
  FINANCE_OPENING_FEE_COLLECT: { principal: ['GLOBAL'], roles: { AVOCAT: ['GLOBAL'], COMPTABLE: ['GLOBAL'], SECRETARIAT: ['GLOBAL'] } },

  // ---- Clients: GLOBAL for the principal, accountant and secretariat; lawyers see the clients of their assigned dossiers
  // and, while unlinked, the ones they created (CREATOR); every other role only the clients of its assigned dossiers.
  CLIENT_READ: { principal: ['GLOBAL'], roles: { '*': ['ASSIGNED'], COMPTABLE: ['GLOBAL'], SECRETARIAT: ['GLOBAL'], AVOCAT: ['ASSIGNED', 'CREATOR'] } },
  CLIENT_CREATE: { principal: ['GLOBAL'], roles: { AVOCAT: ['GLOBAL'], COMPTABLE: ['GLOBAL'], SECRETARIAT: ['GLOBAL'] } },
  CLIENT_UPDATE: { principal: ['GLOBAL'], roles: { COMPTABLE: ['GLOBAL'], SECRETARIAT: ['GLOBAL'], AVOCAT: ['ASSIGNED', 'CREATOR'] } },
  CLIENT_IMPORT: { principal: ['GLOBAL'], roles: { AVOCAT: ['GLOBAL'], COMPTABLE: ['GLOBAL'], SECRETARIAT: ['GLOBAL'] } },
  CLIENT_EXPORT: { principal: ['GLOBAL'], roles: { COMPTABLE: ['GLOBAL'], SECRETARIAT: ['GLOBAL'], AVOCAT: ['ASSIGNED', 'CREATOR'] } },
  CLIENT_LEDGER_READ: { principal: ['GLOBAL'], roles: { COMPTABLE: ['GLOBAL'], AVOCAT: ['ASSIGNED'] } },

  // ---- Documents
  DOCUMENT_READ: ASSIGNED_ALL,
  DOCUMENT_DOWNLOAD: ASSIGNED_ALL,
  DOCUMENT_UPLOAD: ASSIGNED_ALL,
  DOCUMENT_DELETE: RESPONSIBLE_LAWYER,
  DOCUMENT_TRASH_READ: RESPONSIBLE_LAWYER,
  DOCUMENT_RESTORE: RESPONSIBLE_LAWYER,
  DOCUMENT_FOLDER_MANAGE: { principal: ['GLOBAL'], roles: { AVOCAT: ['RESPONSIBLE'], ARCHIVISTE: ['ASSIGNED'] } },

  // ---- Agenda: consultation (participants) strictly separated from modification
  EVENT_GENERAL_READ: { principal: ['GLOBAL'], roles: { '*': ['PARTICIPANT'] } },
  EVENT_GENERAL_CREATE: { principal: ['GLOBAL'], roles: { AVOCAT: ['GLOBAL'], SECRETARIAT: ['GLOBAL'] } },
  EVENT_GENERAL_MANAGE: { principal: ['GLOBAL'], roles: { '*': ['CREATOR'], AVOCAT: ['GLOBAL'], SECRETARIAT: ['GLOBAL'] } },
  EVENT_DOSSIER_READ: ASSIGNED_ALL,
  EVENT_DOSSIER_CREATE: ASSIGNED_ALL,
  EVENT_DOSSIER_MANAGE: RESPONSIBLE_LAWYER,

  // ---- Tâches
  TASK_READ_ALL: PRINCIPAL_ONLY,
  TASK_ASSIGN_GENERAL: { principal: ['GLOBAL'], roles: { AVOCAT: ['GLOBAL'] } },
  TASK_ASSIGN_DOSSIER: RESPONSIBLE_LAWYER,

  // ---- Sanctions
  SANCTION_REGISTRY_READ: PRINCIPAL_ONLY,
  SANCTION_SEARCH: { principal: ['GLOBAL'], roles: { AVOCAT: ['GLOBAL'] } },
  SANCTION_ALERT_CREATE: { principal: ['GLOBAL'], roles: { AVOCAT: ['GLOBAL'] } },
  SANCTION_ALERT_READ: ASSIGNED_LAWYER,
  SANCTION_ALERT_VALIDATE: RESPONSIBLE_LAWYER,
  SANCTION_PIECE_UPLOAD: ASSIGNED_LAWYER,

  // ---- Finances (PERM-03.3)
  FINANCE_ACCOUNT_READ: FINANCE_GLOBAL,
  FINANCE_ACCOUNT_MANAGE: FINANCE_GLOBAL,
  // Minimal account selector: who may ASK for it; the operation-specific permission is checked on top of it.
  FINANCE_ACCOUNT_SELECT: { principal: ['GLOBAL'], roles: { COMPTABLE: ['GLOBAL'], AVOCAT: ['GLOBAL'], SECRETARIAT: ['GLOBAL'] } },
  FINANCE_MOVEMENT_READ: FINANCE_ASSIGNED,
  FINANCE_MOVEMENT_MANUAL: FINANCE_GLOBAL,
  FINANCE_DOSSIER_EXPENSE_CREATE: FINANCE_ASSIGNED,
  FINANCE_DOSSIER_SELECT: FINANCE_ASSIGNED,
  FINANCE_DOSSIER_LEDGER_READ: FINANCE_ASSIGNED,
  FINANCE_DASHBOARD_READ: FINANCE_GLOBAL,
  FINANCE_CANCEL: FINANCE_GLOBAL,
  FINANCE_RATE_CORRECT: FINANCE_GLOBAL,
  FINANCE_ATTACHMENT_READ: FINANCE_GLOBAL,
  FINANCE_ATTACHMENT_MANAGE: FINANCE_GLOBAL,
  FINANCE_EXPORT: FINANCE_GLOBAL,
  INVOICE_READ: FINANCE_ASSIGNED,
  INVOICE_CREATE: FINANCE_RESPONSIBLE,
  INVOICE_PAYMENT_CREATE: FINANCE_ASSIGNED,
  PROVISION_READ: FINANCE_ASSIGNED,
  PROVISION_CREATE: FINANCE_ASSIGNED,
  PROVISION_IMPUTE: FINANCE_GLOBAL,
  RECEIPT_READ: FINANCE_ASSIGNED,
  // Opening-fee receipt of the secretariat: only the receipts it issued itself (CREATOR), nothing else.
  FINANCE_OPENING_RECEIPT_READ: { principal: ['GLOBAL'], roles: { COMPTABLE: ['GLOBAL'], SECRETARIAT: ['CREATOR'] } },

  // ---- Users (PERM-03.4). Directory = principal, lawyers, secretariat (minimal identity); administration = principal only;
  // everybody reads and edits THEIR OWN profile (never their role or permissions).
  USER_DIRECTORY_READ: { principal: ['GLOBAL'], roles: { AVOCAT: ['GLOBAL'], SECRETARIAT: ['GLOBAL'] } },
  USER_ADMIN_READ: PRINCIPAL_ONLY,
  USER_ADMIN_UPDATE: PRINCIPAL_ONLY,
  USER_ROLE_CHANGE: PRINCIPAL_ONLY,
  USER_ACTIVATION_MANAGE: PRINCIPAL_ONLY,
  USER_PROFILE_READ: OWN_ONLY,
  USER_PROFILE_UPDATE: OWN_ONLY,
  // Contracts: read/download = principal + the person concerned; creation = principal; update/delete = ABSOLUTE PROHIBITIONS.
  USER_CONTRACT_READ: OWN_ONLY,
  USER_CONTRACT_CREATE: PRINCIPAL_ONLY,
  // Invitations: the full list and the delegations belong to the principal; a delegate sees his own invitations (decided by
  // the invitation authority rules, which remain the single source for who may invite which role).
  INVITATION_READ_ALL: PRINCIPAL_ONLY,
  DELEGATION_MANAGE: PRINCIPAL_ONLY,

  // ---- Activity journal. Finance journal = principal + accountant globally, lawyers on assigned dossiers.
  ACTIVITY_LOG_GENERAL_READ: PRINCIPAL_ONLY,
  ACTIVITY_LOG_FINANCE_READ: FINANCE_ASSIGNED,
  ACTIVITY_LOG_SECURITY_READ: PRINCIPAL_ONLY,
  ACTIVITY_LOG_PERSONAL_READ: { principal: ['GLOBAL'], roles: { '*': ['OWN'] } },
  ACTIVITY_LOG_USER_FILTER: PRINCIPAL_ONLY,
  ACTIVITY_LOG_EXPORT: PRINCIPAL_ONLY,

  // ---- Dashboard (global statistics; individual resources keep their own permissions).
  DASHBOARD_DOSSIER_STATS_GLOBAL: { principal: ['GLOBAL'], roles: { AVOCAT: ['GLOBAL'], COMPTABLE: ['GLOBAL'] } },
  DASHBOARD_CLIENT_STATS_GLOBAL: { principal: ['GLOBAL'], roles: { COMPTABLE: ['GLOBAL'], SECRETARIAT: ['GLOBAL'] } },
  DASHBOARD_FINANCE_GLOBAL: FINANCE_GLOBAL,
  DASHBOARD_FINANCE_CHART: FINANCE_GLOBAL,
});

/** The actor as loaded FROM THE DATABASE (never from JWT claims). */
export type Actor = { id: string; role: Role; isPrincipal: boolean };

/** Facts about THE resource being accessed, loaded from the database by the caller (see AuthorizationService). */
export type ResourceContext = {
  ownerId?: string | null;
  createdById?: string | null;
  dossier?: { responsableId: string | null; collaboratorIds: readonly string[] } | null;
  participantIds?: readonly string[] | null;
};

export function grantedScopes(actor: Actor, permission: Permission, rules: typeof RULES = RULES): ReadonlySet<Scope> {
  const scopes = new Set<Scope>();
  if (ABSOLUTE_PROHIBITIONS.has(permission)) return scopes;
  const rule = rules[permission];
  if (!rule) return scopes;
  for (const scope of rule.roles?.['*'] ?? []) scopes.add(scope);
  for (const scope of rule.roles?.[actor.role] ?? []) scopes.add(scope);
  if (actor.isPrincipal) for (const scope of rule.principal ?? []) scopes.add(scope);
  return scopes;
}

export function isPermitted(actor: Actor, permission: Permission, context: ResourceContext = {}, rules: typeof RULES = RULES): boolean {
  if (!actor?.id) return false;
  for (const scope of grantedScopes(actor, permission, rules)) {
    switch (scope) {
      case 'GLOBAL': return true;
      case 'OWN': if (context.ownerId === actor.id) return true; break;
      case 'CREATOR': if (context.createdById === actor.id) return true; break;
      case 'RESPONSIBLE': if (context.dossier?.responsableId === actor.id) return true; break;
      case 'ASSIGNED':
        if (context.dossier && (context.dossier.responsableId === actor.id || context.dossier.collaboratorIds.includes(actor.id))) return true;
        break;
      case 'PARTICIPANT': if (context.participantIds?.includes(actor.id)) return true; break;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// PERM-05.1 — contextual capabilities returned WITH each resource. Pure data: which business action maps to which permission.
// The decision is always taken by `isPermitted` (same code path as the mutation checks); the API only EXPOSES the verdict so
// the frontend never rebuilds business rules. Keys are the action names the frontend consumes.
// ---------------------------------------------------------------------------------------------------------------------
export const DOSSIER_ACTIONS = {
  read: PERMISSIONS.DOSSIER_READ,
  updateLegal: PERMISSIONS.DOSSIER_UPDATE,
  updateOperational: PERMISSIONS.DOSSIER_UPDATE_OPERATIONAL,
  close: PERMISSIONS.DOSSIER_CLOSE,
  assign: PERMISSIONS.DOSSIER_ASSIGN,
  archive: PERMISSIONS.DOSSIER_ARCHIVE,
  history: PERMISSIONS.DOSSIER_HISTORY_READ,
  suspicionRead: PERMISSIONS.DOSSIER_SUSPICION_READ,
  suspicionWrite: PERMISSIONS.DOSSIER_SUSPICION_WRITE,
  financeLedger: PERMISSIONS.FINANCE_DOSSIER_LEDGER_READ,
  createEvent: PERMISSIONS.EVENT_DOSSIER_CREATE,
  documentUpload: PERMISSIONS.DOCUMENT_UPLOAD,
  manageEvents: PERMISSIONS.EVENT_DOSSIER_MANAGE,
  assignTasks: PERMISSIONS.TASK_ASSIGN_DOSSIER,
  invoiceCreate: PERMISSIONS.INVOICE_CREATE,
  paymentCreate: PERMISSIONS.INVOICE_PAYMENT_CREATE,
  provisionCreate: PERMISSIONS.PROVISION_CREATE,
  expenseCreate: PERMISSIONS.FINANCE_DOSSIER_EXPENSE_CREATE,
  sanctionAlertRead: PERMISSIONS.SANCTION_ALERT_READ,
  sanctionAlertValidate: PERMISSIONS.SANCTION_ALERT_VALIDATE,
  sanctionPieceUpload: PERMISSIONS.SANCTION_PIECE_UPLOAD,
} as const satisfies Record<string, Permission>;

/** Documents follow the dossier they belong to. */
export const DOCUMENT_ACTIONS = {
  read: PERMISSIONS.DOCUMENT_READ,
  download: PERMISSIONS.DOCUMENT_DOWNLOAD,
  delete: PERMISSIONS.DOCUMENT_DELETE,
  restore: PERMISSIONS.DOCUMENT_RESTORE,
  folderManage: PERMISSIONS.DOCUMENT_FOLDER_MANAGE,
} as const satisfies Record<string, Permission>;

/** Clients: relation = assigned (through a dossier) or creator while unlinked. */
export const CLIENT_ACTIONS = {
  update: PERMISSIONS.CLIENT_UPDATE,
  export: PERMISSIONS.CLIENT_EXPORT,
  ledger: PERMISSIONS.CLIENT_LEDGER_READ,
} as const satisfies Record<string, Permission>;

/** General events: participant / creator. Dossier events: the dossier relation (see DOSSIER_ACTIONS). */
export const EVENT_GENERAL_ACTIONS = {
  read: PERMISSIONS.EVENT_GENERAL_READ,
  manage: PERMISSIONS.EVENT_GENERAL_MANAGE,
} as const satisfies Record<string, Permission>;
export const EVENT_DOSSIER_ACTIONS = {
  read: PERMISSIONS.EVENT_DOSSIER_READ,
  manage: PERMISSIONS.EVENT_DOSSIER_MANAGE,
} as const satisfies Record<string, Permission>;

export type Capabilities<A extends Record<string, Permission>> = { [K in keyof A]: boolean };

/** Evaluates every action of a map against ONE resource context. */
export function evaluateActions<A extends Record<string, Permission>>(
  actor: Actor, actions: A, context: ResourceContext, rules: typeof RULES = RULES,
): Capabilities<A> {
  const result = {} as Capabilities<A>;
  for (const key of Object.keys(actions) as (keyof A)[]) result[key] = isPermitted(actor, actions[key], context, rules);
  return result;
}
