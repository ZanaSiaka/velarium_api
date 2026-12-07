import { Controller, Get, Header, HttpCode, Post, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { Public } from '../../common/decorators/public.decorator';
import { S3Service } from '../../common/s3/s3.service';
import { TEMP_OBJECT_MAX_AGE_MS } from '../../common/storage/direct-upload';
import { InvitationDeliveryWorker } from '../auth/invitations/invitation-delivery.worker';
import { NotificationEmailService } from '../notifications/notification-email.service';
import { SanctionsStorageService } from '../sanctions/sanctions-storage.service';
import { PrismaService } from '../../prisma/prisma.service';
import { purgeAbandonedUserPieces } from '../users/user-pieces.service';
import { CronSecretGuard } from './cron-secret.guard';

/** Hard budget of one invocation: well below the function duration (the next invocation takes over what is left). */
export const CRON_BUDGET_MS = 40_000;

/**
 * DEPLOY-02 — scheduled work of the hosted deployment (no permanent worker on Vercel). Every route performs ONE bounded
 * pass and returns counts only. Safe to overlap: rows are claimed with leases (FOR UPDATE SKIP LOCKED), the same Brevo
 * idempotency keys are reused by retries, and an in-process flag prevents overlapping runs of the same task.
 */
@ApiExcludeController()
@Public()
@UseGuards(CronSecretGuard)
@Controller('internal/cron')
export class InternalCronController {
  private readonly running = new Set<string>();

  constructor(
    private readonly notifications: NotificationEmailService,
    private readonly invitations: InvitationDeliveryWorker,
    private readonly s3: S3Service,
    private readonly sanctions: SanctionsStorageService,
    private readonly prisma: PrismaService,
  ) {}

  private async once<T>(name: string, work: () => Promise<T>): Promise<T | { skipped: true }> {
    if (this.running.has(name)) return { skipped: true };
    this.running.add(name);
    try { return await work(); } finally { this.running.delete(name); }
  }

  /** Notification e-mails: pending retries, expired leases (one batch). */
  @Get('notifications') @Post('notifications') @HttpCode(200) @Header('Cache-Control', 'no-store')
  notificationsPass() {
    return this.once('notifications', async () => ({ processed: await this.notifications.processDue() }));
  }

  /** Invitation e-mails: recovery, expiry, retention purge and one bounded delivery pass. Disabled unless explicitly enabled. */
  @Get('invitations') @Post('invitations') @HttpCode(200) @Header('Cache-Control', 'no-store')
  invitationsPass() {
    if (process.env.INVITATION_DELIVERY_WORKER_ENABLED !== 'true') throw new ServiceUnavailableException('Envoi des invitations désactivé.');
    return this.once('invitations', async () => {
      await this.invitations.run(new AbortController().signal, { once: true, deadline: Date.now() + CRON_BUDGET_MS });
      return { ran: true };
    });
  }

  /** Abandoned or invalid direct uploads (temporary private zones) and spent one-time markers. */
  @Get('maintenance') @Post('maintenance') @HttpCode(200) @Header('Cache-Control', 'no-store')
  maintenancePass() {
    return this.once('maintenance', async () => ({
      contrats: await this.s3.purgeExpiredUserContractUploads(TEMP_OBJECT_MAX_AGE_MS),
      sanctions: await this.sanctions.purgeExpiredUploads(TEMP_OBJECT_MAX_AGE_MS),
      // PERM-05.1 — administrative pieces uploaded but never registered (generated keys only, 24 h old, no record).
      pieces: await purgeAbandonedUserPieces(this.s3, this.prisma),
    }));
  }
}
