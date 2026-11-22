import { Prisma, Role } from '../../../../generated/prisma/client';

/** Delivery state safe to expose: no ciphertext, nonce, tag, key version, lease or provider id. */
export const INVITATION_DELIVERY_PUBLIC_SELECT = {
  status: true, deadlineAt: true, submittedAt: true,
} satisfies Prisma.InvitationDeliverySelect;

/** Must be used instead of returning full rows from the future invitation API. */
export const INVITATION_MANAGEMENT_SELECT = {
  id: true, email: true, role: true, createdById: true, authorityVersion: true,
  createdAt: true, expiresAt: true, provisionalExpiresAt: true, status: true,
  acceptedAt: true, revokedAt: true, revokedById: true, activatedUserId: true,
  delivery: { select: INVITATION_DELIVERY_PUBLIC_SELECT },
} satisfies Prisma.UserInvitationSelect;

/** Internal transport boundary only; never a controller response or log payload. */
export type InvitationEmailPayload = Readonly<{
  invitationId: string;
  recipientEmail: string;
  role: Role;
  /** `<WEB_URL origin>/auth/activate#token=<64 hex>` — fragment only, never a query string. */
  activationUrl: string;
  provisionalPassword: string;
  expiresAt: Date;
  provisionalExpiresAt: Date;
}>;

/** Controlled error codes persisted in InvitationDelivery.lastErrorCode. Never provider bodies. */
export type InvitationDeliveryErrorCode =
  | 'PROVIDER_REJECTED' | 'PROVIDER_AUTH_REJECTED' | 'PROVIDER_ACCOUNT_BLOCKED' | 'DUPLICATE_SUBMISSION' | 'LEASE_TOO_SHORT'
  | 'PROVIDER_RATE_LIMITED' | 'PROVIDER_UNAVAILABLE' | 'NETWORK_BEFORE_SEND'
  | 'TIMEOUT' | 'AMBIGUOUS_RESPONSE' | 'LEASE_EXPIRED' | 'ATTEMPTS_EXHAUSTED' | 'DEADLINE_PASSED'
  | 'INVITATION_NOT_PENDING' | 'INVITATION_EXPIRED' | 'INVITATION_REVOKED' | 'INVITATION_ACCEPTED'
  | 'PAYLOAD_INTEGRITY' | 'TOKEN_MISMATCH' | 'KEY_UNAVAILABLE' | 'CONFIGURATION_UNAVAILABLE';

/**
 * Classified outcome of ONE submission attempt (AUTH-02.3.1). A transport must not throw for
 * expected failures; any thrown error is treated by the worker as AMBIGUOUS (never auto-resent).
 * - SUBMITTED: provider accepted the request. Not proof of inbox delivery.
 * - NOT_SUBMITTED: provider CERTAINLY did not accept (e.g. refused before sending, explicit 4xx/429).
 * - AMBIGUOUS: acceptance cannot be ruled out (timeout, reset after send, 5xx...). Becomes UNKNOWN.
 */
export type InvitationTransportOutcome =
  | Readonly<{ kind: 'SUBMITTED'; provider: 'BREVO'; messageId: string; submittedAt: Date }>
  | Readonly<{ kind: 'NOT_SUBMITTED'; retryable: boolean; code: InvitationDeliveryErrorCode }>
  | Readonly<{ kind: 'AMBIGUOUS'; code: InvitationDeliveryErrorCode }>;

export interface InvitationEmailTransport {
  /** idempotencyKey = stable InvitationDelivery.deliveryKey. Provider support MUST be verified (AUTH-02.3.2). */
  sendInvitation(payload: InvitationEmailPayload, options: Readonly<{ idempotencyKey: string }>): Promise<InvitationTransportOutcome>;
}
export const INVITATION_EMAIL_TRANSPORT = Symbol('INVITATION_EMAIL_TRANSPORT');
// No provider implementation, key, SDK, fake success or transport binding here.
// The transport is never called inside a PostgreSQL transaction (AUTH-02.3.1 outbox).
