import { Module } from '@nestjs/common';

import { PrismaModule } from '../../prisma/prisma.module';
import { S3Module } from '../../common/s3/s3.module';
import { InvitationAuthorityCoreModule } from '../auth/invitations/invitation-authority-core.module';
import { LoginSecurityModule } from '../auth/login-security/login-security.module';

import { UsersService } from './users.service';
import { UserPiecesService } from './user-pieces.service';
import { UsersController } from './users.controller';
import { UserAdministrationService } from './user-administration.service';
import { UserContractsController } from './user-contracts.controller';
import { UserContractsService } from './user-contracts.service';
import { ActivityLogModule } from '../activity-log/activity-log.module';
import { AuthorizationModule } from '../../common/authorization/authorization.module';

@Module({
  imports: [
    PrismaModule,
    S3Module,
    // DEV-09 — journal des ajouts et accès aux contrats.
    ActivityLogModule,
    // PERM-03.1 — central authorization (principal, ownership).
    AuthorizationModule,
    // Provider-only (no controller): principal authority checks for sensitive user operations.
    InvitationAuthorityCoreModule,
    // DEV-01.4 — revocation of sessions/challenges on deactivation (mandatory 2FA, REQUIRED mode only).
    LoginSecurityModule,
  ],
  controllers: [
    UsersController,
    UserContractsController,
  ],
  providers: [
    UsersService,
    UserPiecesService,
    UserAdministrationService,
    UserContractsService,
  ],
})
export class UsersModule { }