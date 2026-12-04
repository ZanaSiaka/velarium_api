import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { BrevoSettings } from '../../common/mail/brevo-settings';
import { BrevoTransactionalClient } from '../../common/mail/brevo-transactional.client';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { NOTIFICATION_EMAIL_TRANSPORT, NotificationEmailService } from './notification-email.service';
import { NotificationEmailSweeper } from './notification-email.sweeper';

/**
 * DEV-02 — reusable notification mechanism. A business module imports this module and calls
 * `NotificationsService.createInTransaction` inside its transaction, then `scheduleEmail` after the commit.
 */
@Module({
  imports: [PrismaModule],
  controllers: [NotificationsController],
  providers: [
    BrevoSettings,
    BrevoTransactionalClient,
    { provide: NOTIFICATION_EMAIL_TRANSPORT, useExisting: BrevoTransactionalClient },
    NotificationEmailService,
    NotificationEmailSweeper,
    NotificationsService,
  ],
  // DEPLOY-02 — the scheduled pass (InternalCronModule) runs the outbox sweep explicitly.
  exports: [NotificationsService, NotificationEmailService],
})
export class NotificationsModule {}
