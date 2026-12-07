import { Module } from '@nestjs/common';
import { AuthorizationModule } from '../../common/authorization/authorization.module';
import { InvitationAuthorityCoreModule } from '../auth/invitations/invitation-authority-core.module';
import { PermissionsController } from './permissions.controller';
import { PermissionsContractService } from './permissions.service';

@Module({
  imports: [AuthorizationModule, InvitationAuthorityCoreModule],
  controllers: [PermissionsController],
  providers: [PermissionsContractService],
})
export class PermissionsModule {}
