import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { InvitationAuthorityCoreModule } from '../../modules/auth/invitations/invitation-authority-core.module';
import { AuthorizationService } from './authorization.service';

// PERM-03.1 — provider-only module (no controller). Migrated modules import it explicitly.
@Module({
  imports: [PrismaModule, InvitationAuthorityCoreModule],
  providers: [AuthorizationService],
  exports: [AuthorizationService],
})
export class AuthorizationModule {}
