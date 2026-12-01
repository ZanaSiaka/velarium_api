import { FinancePermissionService } from '../finance/finance-permission.service';
import { FinancialDataGuard } from '../../common/guards/financial-data.guard';
// import { Module } from '@nestjs/common';

// import { PrismaModule } from '../../prisma/prisma.module';
// import { ActivityLogModule } from '../activity-log/activity-log.module';
// import { FacturesService } from './factures.service';
// import { FacturesController } from './factures.controller';

// @Module({
//   imports: [PrismaModule, ActivityLogModule],
//   controllers: [FacturesController],
//   providers: [FacturesService],
// })
// export class FacturesModule {}

import { Module } from '@nestjs/common';

import { FacturesController } from './factures.controller';
import { FacturesService } from './factures.service';

import { PrismaModule } from '../../prisma/prisma.module';
import { ActivityLogModule } from '../activity-log/activity-log.module';
import { FinanceModule } from '../finance/finance.module';
import { InvitationAuthorityCoreModule } from '../auth/invitations/invitation-authority-core.module';
import { FinanceCancellationPermissionService } from '../finance/finance-cancellation-permission.service';

@Module({
  imports: [
    PrismaModule,
    ActivityLogModule,
    FinanceModule,
    // DEV-04.4 — read-only AUTH-02 principal for the display-rate correction right (as ProvisionsModule).
    InvitationAuthorityCoreModule,
  ],

  controllers: [
    FacturesController,
  ],

  providers: [FinancialDataGuard, FinancePermissionService, FinanceCancellationPermissionService,
    FacturesService,
  ],

  exports: [
    FacturesService,
  ],
})
export class FacturesModule { }
