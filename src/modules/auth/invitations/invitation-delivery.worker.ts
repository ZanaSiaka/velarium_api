import { Inject, Injectable, Logger } from '@nestjs/common';
import { INVITATION_EMAIL_TRANSPORT, InvitationEmailTransport, InvitationTransportOutcome } from './invitation-contracts';
import { InvitationDeliveryProcessor, RecordResult } from './invitation-delivery.processor';
import { InvitationSettings } from './invitation-settings';
import { BrevoSettings } from './brevo-settings';

export type DeliveryStepResult = 'EMPTY' | 'SKIPPED' | 'LEASE_LOST' | 'ABANDONED' | RecordResult;

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done, { once: true });
});

/**
 * AUTH-02.3.2 — orchestration of the EXISTING InvitationDeliveryProcessor:
 *   claimNext → prepare → transport (after commit, outside any transaction) → recordOutcome
 * The HTTP application never starts it by itself: run() is called by invitation-delivery-worker.main.ts and,
 * for one bounded pass, by the secret-protected scheduled route (DEPLOY-02, serverless hosting only).
 * Logs contain counts and controlled codes only — never addresses, URLs, secrets or provider bodies.
 */
@Injectable()
export class InvitationDeliveryWorker {
  private readonly logger = new Logger('InvitationDeliveryWorker');
  constructor(private readonly processor: InvitationDeliveryProcessor, private readonly settings: InvitationSettings,
    private readonly brevo: BrevoSettings, @Inject(INVITATION_EMAIL_TRANSPORT) private readonly transport: InvitationEmailTransport) {}

  /** Fails fast (no DB access) when the lease cannot cover the HTTP timeout plus the recording margin. */
  assertConfiguration() {
    const { leaseSeconds } = this.settings.delivery(), { recordMarginSeconds } = this.settings.worker();
    const { timeoutMs } = this.brevo.read();
    this.settings.activationOrigin();
    if (timeoutMs + recordMarginSeconds * 1000 >= leaseSeconds * 1000) throw new Error('INVITATION_DELIVERY_LEASE_SECONDS must exceed BREVO_HTTP_TIMEOUT_MS plus the record margin.');
  }

  /** Recovery, expiry and retention purge. Idempotent conditional updates; no network I/O. */
  async maintenance(now = new Date()) {
    const recovered = await this.processor.recoverExpiredLeases(now);
    const expired = await this.processor.expireOverdue(now);
    const purged = await this.processor.purgeRetainedPayloads(now);
    return { recovered, expired, purged };
  }

  /** Processes at most ONE delivery. */
  async processOne(): Promise<DeliveryStepResult> {
    const claimed = await this.processor.claimNext();
    if (claimed.kind !== 'CLAIMED') return claimed.kind;
    const { claim } = claimed;
    const prepared = await this.processor.prepare(claim);
    if (prepared.kind !== 'READY') return prepared.kind;
    // Do not start an HTTP call that could outlive the lease (it would end UNKNOWN).
    const { timeoutMs } = this.brevo.read(), { recordMarginSeconds } = this.settings.worker();
    if (prepared.leaseExpiresAt.getTime() - Date.now() < timeoutMs + recordMarginSeconds * 1000) {
      const released = await this.processor.abortBeforeSend(claim, 'LEASE_TOO_SHORT');
      return released.kind === 'LEASE_LOST' ? 'LEASE_LOST' : 'ABANDONED';
    }
    let outcome: InvitationTransportOutcome;
    try { outcome = await this.transport.sendInvitation(prepared.payload, { idempotencyKey: prepared.idempotencyKey }); }
    catch { outcome = InvitationDeliveryProcessor.outcomeFromThrown(); }
    return this.record(claim, outcome);
  }

  /**
   * Retrying the DATABASE write is safe (conditional on the lease token); it never resends the email.
   * If it still fails, the lease expires and recovery marks the delivery UNKNOWN.
   */
  private async record(claim: Parameters<InvitationDeliveryProcessor['recordOutcome']>[0], outcome: InvitationTransportOutcome): Promise<RecordResult> {
    for (let attempt = 1; ; attempt++) {
      try { return await this.processor.recordOutcome(claim, outcome); }
      catch (error) {
        if (attempt >= 3 || claim.leaseExpiresAt.getTime() <= Date.now()) throw error;
        await new Promise(resolve => setTimeout(resolve, 500 * attempt));
      }
    }
  }

  /** Loop until `signal` aborts. An in-flight send is never aborted by shutdown (that would be ambiguous). */
  async run(signal: AbortSignal, options: Readonly<{ once?: boolean; deadline?: number }> = {}) {
    this.assertConfiguration();
    const { pollSeconds, batchSize } = this.settings.worker();
    this.logger.log('Invitation delivery worker started.');
    while (!signal.aborted) {
      const counts: Record<string, number> = {};
      try {
        const m = await this.maintenance();
        for (let i = 0; i < batchSize && !signal.aborted && (options.deadline === undefined || Date.now() < options.deadline); i++) {
          const result = await this.processOne();
          counts[result] = (counts[result] ?? 0) + 1;
          if (result === 'EMPTY') break;
        }
        if (m.recovered || m.expired || m.purged || Object.keys(counts).some(k => k !== 'EMPTY')) {
          this.logger.log(`cycle recovered=${m.recovered} expired=${m.expired} purged=${m.purged} results=${JSON.stringify(counts)}`);
        }
      } catch (error) {
        // Controlled message only: Prisma/driver errors may embed values, so they are not printed.
        this.logger.error(`cycle failed (${error instanceof Error ? error.name : 'unknown'})`);
      }
      if (options.once) break;
      await sleep(pollSeconds * 1000, signal);
    }
    this.logger.log('Invitation delivery worker stopped.');
  }
}
