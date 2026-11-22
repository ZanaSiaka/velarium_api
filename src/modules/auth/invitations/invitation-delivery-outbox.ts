import { randomUUID } from 'crypto';
import { Prisma } from '../../../../generated/prisma/client';
import { InvitationDeliveryErrorCode, INVITATION_DELIVERY_PUBLIC_SELECT } from './invitation-contracts';
import { InvitationDeliverySealer, InvitationDeliverySecrets } from './invitation-delivery-crypto';

/** Columns that hold the temporary encrypted payload; nulled together by every purge. */
export const PURGED_PAYLOAD = { payloadCiphertext: null, payloadNonce: null, payloadAuthTag: null, keyVersion: null } as const;

/**
 * Inserts the encrypted delivery request INSIDE the caller's invitation transaction.
 * If that transaction rolls back, the request disappears with it. No network call here.
 */
export async function enqueueInvitationDelivery(tx: Prisma.TransactionClient, sealer: InvitationDeliverySealer,
  invitation: Readonly<{ id: string; createdAt: Date; provisionalExpiresAt: Date }>, secrets: InvitationDeliverySecrets, minRemainingSeconds: number) {
  const deliveryKey = randomUUID();
  const sealed = sealer.seal({ deliveryKey, invitationId: invitation.id }, secrets);
  // Stop trying while the recipient still has a usable provisional password.
  const deadlineAt = new Date(invitation.provisionalExpiresAt.getTime() - minRemainingSeconds * 1000);
  return tx.invitationDelivery.create({ data: { invitationId: invitation.id, deliveryKey, status: 'PENDING',
    nextAttemptAt: invitation.createdAt, deadlineAt, createdAt: invitation.createdAt,
    payloadCiphertext: sealed.ciphertext, payloadNonce: sealed.nonce, payloadAuthTag: sealed.authTag, keyVersion: sealed.keyVersion },
  select: INVITATION_DELIVERY_PUBLIC_SELECT });
}

/**
 * Called in the SAME transaction that moves an invitation out of PENDING (revoke, resend,
 * expiry, acceptance, delegation withdrawal). A PENDING delivery becomes EXPIRED and its
 * ciphertext is deleted. An UNKNOWN delivery keeps its status (uncertainty is preserved for
 * reconciliation) but loses its ciphertext: the old secrets are now useless anyway.
 * A lease in progress is left untouched so a late SUBMITTED result can still be recorded.
 */
export async function invalidateInvitationDeliveries(tx: Prisma.TransactionClient, invitationIds: readonly string[], code: InvitationDeliveryErrorCode) {
  if (!invitationIds.length) return;
  const now = new Date(), ids = [...invitationIds];
  await tx.invitationDelivery.updateMany({ where: { invitationId: { in: ids }, status: 'PENDING' },
    data: { status: 'EXPIRED', processedAt: now, lastErrorCode: code, payloadPurgedAt: now, ...PURGED_PAYLOAD } });
  await tx.invitationDelivery.updateMany({ where: { invitationId: { in: ids }, status: 'UNKNOWN', payloadCiphertext: { not: null } },
    data: { payloadPurgedAt: now, ...PURGED_PAYLOAD } });
}
