import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { InvitationAuthorityCoreModule } from './invitation-authority-core.module';
import { InvitationManagerGuard, InvitationPrincipalGuard } from './invitation-authorization.guard';
import { InvitationsService } from './invitations.service';
import { InvitationsController } from './invitations.controller';
import { InvitationSettings } from './invitation-settings';
import { InvitationDelegationsService } from './invitation-delegations.service';
import { InvitationDelegationsController } from './invitation-delegations.controller';
import { AuthRateLimitGuard } from '../auth-rate-limit.guard';
import { InvitationDeliveryKeyring, InvitationDeliverySealer } from './invitation-delivery-crypto';

// Do not import into the active application before migration/preflight approval.
// Controllers are declared here but NOT reachable from AppModule/AuthModule.
// No transport binding, bootstrap execution or lifecycle hook.
// Encrypt-only capability here: InvitationDeliveryOpener is NOT provided by this module.
@Module({ imports: [PrismaModule, InvitationAuthorityCoreModule], controllers: [InvitationsController, InvitationDelegationsController],
  providers: [InvitationManagerGuard, InvitationPrincipalGuard,
    InvitationsService, InvitationSettings, InvitationDelegationsService, AuthRateLimitGuard,
    InvitationDeliveryKeyring, InvitationDeliverySealer],
  exports: [InvitationAuthorityCoreModule, InvitationManagerGuard, InvitationPrincipalGuard] })
export class InvitationFoundationModule {}
