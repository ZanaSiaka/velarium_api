import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { InvitationDeliveryKeyring, InvitationDeliveryOpener } from './invitation-delivery-crypto';
import { InvitationDeliveryProcessor } from './invitation-delivery.processor';
import { InvitationSettings } from './invitation-settings';
import { INVITATION_EMAIL_TRANSPORT } from './invitation-contracts';
import { BrevoSettings } from './brevo-settings';
import { BrevoInvitationTransport } from './brevo-invitation.transport';
import { InvitationDeliveryWorker } from './invitation-delivery.worker';

// DORMANT: nothing runs at module init. Loaded by the separate entry point invitation-delivery-worker.main.ts
// (explicit flag required) and, since DEPLOY-02, by InternalCronModule for the secret-protected scheduled route.
// Not imported by AuthModule or InvitationFoundationModule.
// The ONLY place providing decryption (InvitationDeliveryOpener) and the Brevo transport; nothing
// is exported. No controller, webhook, scheduler or lifecycle hook: nothing runs at module init.
@Module({ imports: [PrismaModule],
  providers: [InvitationSettings, InvitationDeliveryKeyring, InvitationDeliveryOpener, InvitationDeliveryProcessor,
    BrevoSettings, { provide: INVITATION_EMAIL_TRANSPORT, useClass: BrevoInvitationTransport }, InvitationDeliveryWorker],
  // DEPLOY-02 — only the worker is exported (scheduled one-pass endpoint). Decryption and transport stay private.
  exports: [InvitationDeliveryWorker] })
export class InvitationDeliveryWorkerModule {}
