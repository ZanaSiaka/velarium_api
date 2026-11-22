import { Injectable, ServiceUnavailableException } from '@nestjs/common';

@Injectable()
export class InvitationSettings {
  private integer(name: string, fallback: number, min: number, max: number) {
    const raw = process.env[name];
    const value = raw === undefined ? fallback : /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new ServiceUnavailableException('Configuration des invitations indisponible.');
    return value;
  }
  read() {
    const linkSeconds = this.integer('INVITATION_LINK_TTL_SECONDS', 172800, 60, 604800);
    const provisionalSeconds = this.integer('INVITATION_PASSWORD_TTL_SECONDS', 172800, 60, 172800);
    if (provisionalSeconds > linkSeconds) throw new ServiceUnavailableException('Configuration des invitations indisponible.');
    return { linkSeconds, provisionalSeconds,
      maxAttempts: this.integer('INVITATION_MAX_ACTIVATION_ATTEMPTS', 5, 1, 20),
      resendCooldownSeconds: this.integer('INVITATION_RESEND_COOLDOWN_SECONDS', 60, 1, 86400),
      maxPerIdentityPerDay: this.integer('INVITATION_MAX_PER_IDENTITY_PER_DAY', 5, 1, 100) };
  }
  /** AUTH-02.3.1 outbox policy. Encryption keys are read separately by InvitationDeliveryKeyring. */
  delivery() {
    const { provisionalSeconds } = this.read();
    const minRemainingSeconds = this.integer('INVITATION_DELIVERY_MIN_REMAINING_SECONDS', 3600, 0, 86400);
    // A delivery deadline must leave the recipient a usable provisional password.
    if (minRemainingSeconds >= provisionalSeconds) throw new ServiceUnavailableException('Configuration des invitations indisponible.');
    return { minRemainingSeconds,
      maxAttempts: this.integer('INVITATION_DELIVERY_MAX_ATTEMPTS', 3, 1, 10),
      leaseSeconds: this.integer('INVITATION_DELIVERY_LEASE_SECONDS', 60, 15, 600),
      retryBaseSeconds: this.integer('INVITATION_DELIVERY_RETRY_BASE_SECONDS', 60, 10, 3600) };
  }
  /** AUTH-02.3.2 worker loop parameters (the worker is never started automatically). */
  worker() {
    return { pollSeconds: this.integer('INVITATION_DELIVERY_WORKER_POLL_SECONDS', 30, 5, 3600),
      batchSize: this.integer('INVITATION_DELIVERY_WORKER_BATCH_SIZE', 10, 1, 100),
      // Time kept free after the HTTP timeout to record the outcome before the lease expires.
      recordMarginSeconds: this.integer('INVITATION_DELIVERY_RECORD_MARGIN_SECONDS', 15, 5, 120) };
  }
  activationOrigin() {
    try {
      const url = new URL(process.env.WEB_URL ?? '');
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) throw new Error();
      return url.origin;
    } catch { throw new ServiceUnavailableException('Origine d’activation indisponible.'); }
  }
}
