import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { isHosted } from '../../config/hosting';
import { NotificationEmailService } from './notification-email.service';
import { NOTIFICATION_EMAIL_POLICY } from './notification.contracts';

/**
 * DEV-02 — periodic recovery of the e-mail outbox: picks up what the immediate post-commit attempt could
 * not finish (Brevo outage, crash between the commit and the send, expired lease, backoff elapsed).
 * In-process, unref'd (never keeps the process alive), no overlap, errors contained. Several instances
 * are safe (rows are claimed with FOR UPDATE SKIP LOCKED + a lease).
 * Disabled with NOTIFICATIONS_EMAIL_SWEEPER=off and under NODE_ENV=test.
 */
@Injectable()
export class NotificationEmailSweeper implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private first: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly email: NotificationEmailService) {}

  onModuleInit(): void {
    // DEPLOY-02 — no permanent timer on a hosted (serverless) environment: the scheduled pass does the sweep.
    if (process.env.NOTIFICATIONS_EMAIL_SWEEPER === 'off' || process.env.NODE_ENV === 'test' || isHosted()) return;
    this.first = setTimeout(() => void this.tick(), NOTIFICATION_EMAIL_POLICY.firstSweepDelayMs);
    this.timer = setInterval(() => void this.tick(), NOTIFICATION_EMAIL_POLICY.sweepIntervalMs);
    this.first.unref?.();
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = this.timer = null;
  }

  /** One pass (also called by tests). */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try { return await this.email.processDue(); }
    catch { return 0; }
    finally { this.running = false; }
  }
}
