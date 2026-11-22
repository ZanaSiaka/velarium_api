import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Prisma } from '../../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { InvitationDeliveryErrorCode, InvitationEmailPayload, InvitationTransportOutcome } from './invitation-contracts';
import { InvitationDeliveryIntegrityError, InvitationDeliveryKeyUnavailableError, InvitationDeliveryOpener } from './invitation-delivery-crypto';
import { invalidateInvitationDeliveries, PURGED_PAYLOAD } from './invitation-delivery-outbox';
import { invitationTokenFingerprint } from './invitation-policy';
import { InvitationSettings } from './invitation-settings';
import { buildActivationLink } from './invitation-activation-link';

export type InvitationDeliveryClaim = Readonly<{ deliveryId: string; invitationId: string; deliveryKey: string; leaseToken: string; leaseExpiresAt: Date; attempt: number }>;
export type ClaimResult = Readonly<{ kind: 'CLAIMED'; claim: InvitationDeliveryClaim }> | Readonly<{ kind: 'SKIPPED' | 'EMPTY' }>;
export type PrepareResult =
  | Readonly<{ kind: 'READY'; payload: InvitationEmailPayload; idempotencyKey: string; leaseExpiresAt: Date }>
  | Readonly<{ kind: 'ABANDONED'; status: 'PENDING' | 'FAILED' | 'EXPIRED'; code: InvitationDeliveryErrorCode }>
  | Readonly<{ kind: 'LEASE_LOST' }>;
export type RecordResult = 'SUBMITTED' | 'PENDING' | 'FAILED' | 'UNKNOWN' | 'EVIDENCE_ON_EXPIRED' | 'LEASE_LOST';

const invitationBlocker = (row: { status: string; expiresAt: Date; provisionalExpiresAt: Date } | null, now: Date): InvitationDeliveryErrorCode | null => {
  if (!row) return 'INVITATION_NOT_PENDING';
  if (row.status === 'REVOKED') return 'INVITATION_REVOKED';
  if (row.status === 'ACCEPTED') return 'INVITATION_ACCEPTED';
  if (row.status !== 'PENDING') return 'INVITATION_NOT_PENDING';
  if (row.expiresAt <= now || row.provisionalExpiresAt <= now) return 'INVITATION_EXPIRED';
  return null;
};

/**
 * AUTH-02.3.1 — outbox processing steps for the FUTURE worker. PREPARED, NOT SCHEDULED.
 * Nothing here calls a transport, sends an email or runs on a timer. Intended sequence (AUTH-02.3.2):
 *   claimNext → prepare → transport.sendInvitation (OUTSIDE any transaction) → recordOutcome
 * plus periodic recoverExpiredLeases / expireOverdue / purgeRetainedPayloads.
 *
 * Guarantees aimed at: at most one worker holds a lease; an attempt whose result is unknown is
 * NEVER retried automatically (UNKNOWN). This is at-most-once-per-attempt, not exactly-once
 * delivery: the provider may still accept a request whose acknowledgement is lost.
 */
@Injectable()
export class InvitationDeliveryProcessor {
  constructor(private readonly prisma: PrismaService, private readonly settings: InvitationSettings,
    private readonly opener: InvitationDeliveryOpener) {}

  /** Exclusive claim: SKIP LOCKED + conditional update + attempt counted BEFORE any network I/O. */
  async claimNext(now = new Date()): Promise<ClaimResult> {
    const policy = this.settings.delivery();
    return this.prisma.$transaction(async tx => {
      const [candidate] = await tx.$queryRaw<{ id: string; invitationId: string; deliveryKey: string; attempts: number }[]>(Prisma.sql`
        SELECT "id", "invitationId", "deliveryKey"::text AS "deliveryKey", "attempts" FROM "InvitationDelivery"
        WHERE "status" = 'PENDING' AND "leaseToken" IS NULL AND "nextAttemptAt" <= ${now} AND "deadlineAt" > ${now}
        ORDER BY "nextAttemptAt", "id" LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (!candidate) return { kind: 'EMPTY' as const };
      // FOR SHARE: a concurrent revoke/resend/activation waits for this claim to commit, then invalidates it.
      const [invitation] = await tx.$queryRaw<{ status: string; expiresAt: Date; provisionalExpiresAt: Date }[]>(Prisma.sql`
        SELECT "status"::text AS "status", "expiresAt", "provisionalExpiresAt" FROM "UserInvitation" WHERE "id" = ${candidate.invitationId} FOR SHARE`);
      const blocker = invitationBlocker(invitation ?? null, now);
      if (blocker) { await invalidateInvitationDeliveries(tx, [candidate.invitationId], blocker); return { kind: 'SKIPPED' as const }; }
      if (candidate.attempts >= policy.maxAttempts) {
        await tx.invitationDelivery.update({ where: { id: candidate.id }, data: { status: 'FAILED', processedAt: now,
          lastErrorCode: 'ATTEMPTS_EXHAUSTED', payloadPurgedAt: now, ...PURGED_PAYLOAD } });
        return { kind: 'SKIPPED' as const };
      }
      const leaseToken = randomUUID(), leaseExpiresAt = new Date(now.getTime() + policy.leaseSeconds * 1000);
      const claimed = await tx.invitationDelivery.updateMany({ where: { id: candidate.id, status: 'PENDING', leaseToken: null },
        data: { leaseToken, leaseExpiresAt, attempts: { increment: 1 } } });
      if (claimed.count !== 1) return { kind: 'SKIPPED' as const };
      return { kind: 'CLAIMED' as const, claim: { deliveryId: candidate.id, invitationId: candidate.invitationId,
        deliveryKey: candidate.deliveryKey, leaseToken, leaseExpiresAt, attempt: candidate.attempts + 1 } };
    }, { maxWait: 5000, timeout: 10000 });
  }

  /**
   * Re-validates the invitation and decrypts the payload for the lease holder only.
   * The returned payload holds secrets: pass it straight to the transport, never log/persist it.
   */
  async prepare(claim: InvitationDeliveryClaim, now = new Date()): Promise<PrepareResult> {
    const row = await this.prisma.invitationDelivery.findFirst({ where: { id: claim.deliveryId, leaseToken: claim.leaseToken, status: 'PENDING', leaseExpiresAt: { gt: now } },
      select: { deliveryKey: true, invitationId: true, payloadCiphertext: true, payloadNonce: true, payloadAuthTag: true, keyVersion: true,
        invitation: { select: { status: true, email: true, role: true, tokenHash: true, expiresAt: true, provisionalExpiresAt: true } } } });
    if (!row) return { kind: 'LEASE_LOST' };
    const blocker = invitationBlocker(row.invitation, now);
    if (blocker) return this.abandon(claim, 'EXPIRED', blocker, now);
    if (!row.payloadCiphertext || !row.payloadNonce || !row.payloadAuthTag || !row.keyVersion) return this.abandon(claim, 'FAILED', 'PAYLOAD_INTEGRITY', now);
    let origin: string;
    try { origin = this.settings.activationOrigin(); }
    catch { return this.releaseUnsent(claim, 'CONFIGURATION_UNAVAILABLE', now); }
    let secrets: { token: string; provisionalPassword: string };
    try {
      secrets = this.opener.open({ deliveryKey: row.deliveryKey, invitationId: row.invitationId },
        { ciphertext: row.payloadCiphertext, nonce: row.payloadNonce, authTag: row.payloadAuthTag, keyVersion: row.keyVersion });
    } catch (error) {
      if (error instanceof InvitationDeliveryKeyUnavailableError) return this.releaseUnsent(claim, 'KEY_UNAVAILABLE', now);
      if (error instanceof InvitationDeliveryIntegrityError) return this.abandon(claim, 'FAILED', 'PAYLOAD_INTEGRITY', now);
      throw error;
    }
    // The sealed token must still match the invitation fingerprint (no superseded/foreign secret).
    if (invitationTokenFingerprint(secrets.token) !== row.invitation.tokenHash) return this.abandon(claim, 'FAILED', 'TOKEN_MISMATCH', now);
    return { kind: 'READY', idempotencyKey: row.deliveryKey, leaseExpiresAt: claim.leaseExpiresAt, payload: {
      invitationId: row.invitationId, recipientEmail: row.invitation.email, role: row.invitation.role, activationUrl: buildActivationLink(origin, secrets.token),
      provisionalPassword: secrets.provisionalPassword, expiresAt: row.invitation.expiresAt, provisionalExpiresAt: row.invitation.provisionalExpiresAt } };
  }

  /** Before ANY network I/O only (e.g. lease too short to cover the HTTP timeout). Counts the attempt. */
  async abortBeforeSend(claim: InvitationDeliveryClaim, code: InvitationDeliveryErrorCode, now = new Date()) {
    return this.releaseUnsent(claim, code, now);
  }

  /** A thrown transport error is never proof of non-submission. */
  static outcomeFromThrown(): InvitationTransportOutcome { return { kind: 'AMBIGUOUS', code: 'AMBIGUOUS_RESPONSE' }; }

  /** Records ONE attempt's classified outcome; only the lease holder may write. */
  async recordOutcome(claim: InvitationDeliveryClaim, outcome: InvitationTransportOutcome, now = new Date()): Promise<RecordResult> {
    const mine = { id: claim.deliveryId, leaseToken: claim.leaseToken };
    if (outcome.kind === 'SUBMITTED') {
      const valid = outcome.provider === 'BREVO' && typeof outcome.messageId === 'string' && outcome.messageId.trim().length > 0
        && outcome.messageId.length <= 255 && outcome.submittedAt instanceof Date && Number.isFinite(outcome.submittedAt.getTime());
      if (!valid) return this.recordOutcome(claim, InvitationDeliveryProcessor.outcomeFromThrown(), now);
      const evidence = { submittedAt: outcome.submittedAt, providerMessageId: outcome.messageId };
      // PENDING, or UNKNOWN after a lease timeout: positive evidence settles it.
      const done = await this.prisma.invitationDelivery.updateMany({ where: { ...mine, status: { in: ['PENDING', 'UNKNOWN'] } },
        data: { ...evidence, status: 'SUBMITTED', processedAt: now, lastErrorCode: null, leaseToken: null, leaseExpiresAt: null, payloadPurgedAt: now, ...PURGED_PAYLOAD } });
      if (done.count === 1) return 'SUBMITTED';
      // Invalidated meanwhile (revoke/resend): keep EXPIRED but record that the provider accepted it.
      const late = await this.prisma.invitationDelivery.updateMany({ where: { ...mine, status: 'EXPIRED', submittedAt: null }, data: evidence });
      return late.count === 1 ? 'EVIDENCE_ON_EXPIRED' : 'LEASE_LOST';
    }
    if (outcome.kind === 'AMBIGUOUS') {
      // No automatic resubmission. Payload retained only until deadline for a reconciliation decision.
      const done = await this.prisma.invitationDelivery.updateMany({ where: { ...mine, status: 'PENDING' },
        data: { status: 'UNKNOWN', processedAt: now, lastErrorCode: outcome.code, leaseToken: null, leaseExpiresAt: null } });
      return done.count === 1 ? 'UNKNOWN' : 'LEASE_LOST';
    }
    if (outcome.retryable) {
      const released = await this.releaseUnsent(claim, outcome.code, now);
      return released.kind === 'ABANDONED' ? released.status === 'PENDING' ? 'PENDING' : 'FAILED' : 'LEASE_LOST';
    }
    const failed = await this.prisma.invitationDelivery.updateMany({ where: { ...mine, status: 'PENDING' },
      data: { status: 'FAILED', processedAt: now, lastErrorCode: outcome.code, leaseToken: null, leaseExpiresAt: null, payloadPurgedAt: now, ...PURGED_PAYLOAD } });
    return failed.count === 1 ? 'FAILED' : 'LEASE_LOST';
  }

  /**
   * A lease that expired without a recorded outcome may hide an accepted submission (crash,
   * hang after send). It becomes UNKNOWN — NEVER re-claimed. The lease token is kept so a
   * late SUBMITTED result from the original holder can still settle it.
   */
  async recoverExpiredLeases(now = new Date()) {
    const { count } = await this.prisma.invitationDelivery.updateMany({ where: { status: 'PENDING', leaseExpiresAt: { lte: now } },
      data: { status: 'UNKNOWN', processedAt: now, lastErrorCode: 'LEASE_EXPIRED' } });
    return count;
  }

  /** Unleased PENDING rows past their deadline, or whose invitation is no longer PENDING. */
  async expireOverdue(now = new Date()) {
    const data = { status: 'EXPIRED' as const, processedAt: now, payloadPurgedAt: now, ...PURGED_PAYLOAD };
    const late = await this.prisma.invitationDelivery.updateMany({ where: { status: 'PENDING', leaseToken: null, deadlineAt: { lte: now } },
      data: { ...data, lastErrorCode: 'DEADLINE_PASSED' } });
    const orphan = await this.prisma.invitationDelivery.updateMany({ where: { status: 'PENDING', leaseToken: null, invitation: { is: { status: { not: 'PENDING' } } } },
      data: { ...data, lastErrorCode: 'INVITATION_NOT_PENDING' } });
    return late.count + orphan.count;
  }

  /** Retention: UNKNOWN ciphertext is deleted at the deadline or once the invitation is no longer PENDING. */
  async purgeRetainedPayloads(now = new Date()) {
    const { count } = await this.prisma.invitationDelivery.updateMany({ where: { status: 'UNKNOWN', payloadCiphertext: { not: null },
      OR: [{ deadlineAt: { lte: now } }, { invitation: { is: { status: { not: 'PENDING' } } } }] },
    data: { payloadPurgedAt: now, ...PURGED_PAYLOAD } });
    return count;
  }

  /** Local failure CERTAINLY before any network I/O: bounded backoff, or FAILED when exhausted. */
  private async releaseUnsent(claim: InvitationDeliveryClaim, code: InvitationDeliveryErrorCode, now: Date): Promise<PrepareResult> {
    const policy = this.settings.delivery();
    const row = await this.prisma.invitationDelivery.findFirst({ where: { id: claim.deliveryId, leaseToken: claim.leaseToken, status: 'PENDING' },
      select: { attempts: true, deadlineAt: true } });
    if (!row) return { kind: 'LEASE_LOST' };
    const nextAttemptAt = new Date(now.getTime() + policy.retryBaseSeconds * 1000 * 2 ** Math.max(0, row.attempts - 1));
    const finalCode: InvitationDeliveryErrorCode | null = row.attempts >= policy.maxAttempts ? 'ATTEMPTS_EXHAUSTED' : nextAttemptAt >= row.deadlineAt ? 'DEADLINE_PASSED' : null;
    if (finalCode) return this.abandon(claim, 'FAILED', finalCode, now);
    const done = await this.prisma.invitationDelivery.updateMany({ where: { id: claim.deliveryId, leaseToken: claim.leaseToken, status: 'PENDING' },
      data: { nextAttemptAt, lastErrorCode: code, leaseToken: null, leaseExpiresAt: null } });
    return done.count === 1 ? { kind: 'ABANDONED', status: 'PENDING', code } : { kind: 'LEASE_LOST' };
  }

  private async abandon(claim: InvitationDeliveryClaim, status: 'FAILED' | 'EXPIRED', code: InvitationDeliveryErrorCode, now: Date): Promise<PrepareResult> {
    const done = await this.prisma.invitationDelivery.updateMany({ where: { id: claim.deliveryId, leaseToken: claim.leaseToken, status: 'PENDING' },
      data: { status, processedAt: now, lastErrorCode: code, leaseToken: null, leaseExpiresAt: null, payloadPurgedAt: now, ...PURGED_PAYLOAD } });
    return done.count === 1 ? { kind: 'ABANDONED', status, code } : { kind: 'LEASE_LOST' };
  }
}
