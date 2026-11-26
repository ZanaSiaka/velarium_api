import { FinancePermissionService } from '../finance/finance-permission.service';
import { FinanceCancellationPermissionService } from '../finance/finance-cancellation-permission.service';
import { FinancialDataGuard } from '../../common/guards/financial-data.guard';
import { Module } from '@nestjs/common';

import { PrismaModule } from '../../prisma/prisma.module';
import { InvitationAuthorityCoreModule } from '../auth/invitations/invitation-authority-core.module';
import { ProvisionsService } from './provisions.service';
import { ProvisionsController } from './provisions.controller';

@Module({
  // FINANCE F04.5 (D7) — read-only use of the AUTH-02 principal for canCancelFinancialOperation,
  // exactly as FinanceModule does.
  imports: [PrismaModule, InvitationAuthorityCoreModule],
  controllers: [ProvisionsController],
  providers: [FinancialDataGuard, FinancePermissionService, FinanceCancellationPermissionService, ProvisionsService],
})
export class ProvisionsModule {}
