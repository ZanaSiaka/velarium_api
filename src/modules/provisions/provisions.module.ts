import { FinanceCancellationPermissionService } from '../finance/finance-cancellation-permission.service';
import { FinancialDataGuard } from '../../common/guards/financial-data.guard';
import { Module } from '@nestjs/common';

import { PrismaModule } from '../../prisma/prisma.module';
import { InvitationAuthorityCoreModule } from '../auth/invitations/invitation-authority-core.module';
import { ProvisionsService } from './provisions.service';
import { ProvisionsController } from './provisions.controller';
import { AuthorizationModule } from '../../common/authorization/authorization.module';

@Module({
  // FINANCE F04.5 (D7) — read-only use of the AUTH-02 principal for canCancelFinancialOperation,
  // exactly as FinanceModule does. PERM-03.3 — plus the central authorization (dossier assignments).
  imports: [PrismaModule, InvitationAuthorityCoreModule, AuthorizationModule],
  controllers: [ProvisionsController],
  providers: [FinancialDataGuard, FinanceCancellationPermissionService, ProvisionsService],
})
export class ProvisionsModule {}
