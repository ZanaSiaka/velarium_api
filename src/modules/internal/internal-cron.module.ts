import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { S3Module } from '../../common/s3/s3.module';
import { InvitationDeliveryWorkerModule } from '../auth/invitations/invitation-delivery-worker.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SanctionsStorageService } from '../sanctions/sanctions-storage.service';
import { CronSecretGuard } from './cron-secret.guard';
import { InternalCronController } from './internal-cron.controller';

/** DEPLOY-02 — scheduled passes for the hosted deployment (Vercel Cron / external scheduler). Secured by CRON_SECRET. */
@Module({
  imports: [PrismaModule, S3Module, NotificationsModule, InvitationDeliveryWorkerModule],
  controllers: [InternalCronController],
  providers: [CronSecretGuard, SanctionsStorageService],
})
export class InternalCronModule {}
