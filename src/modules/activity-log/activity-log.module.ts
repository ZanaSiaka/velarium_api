import { Module } from '@nestjs/common';

import { AuthorizationModule } from '../../common/authorization/authorization.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { ActivityLogService } from './activity-log.service';
import { ActivityJournalService } from './activity-journal.service';
import { ActivityLogController } from './activity-log.controller';

@Module({
  imports: [PrismaModule, AuthorizationModule],
  controllers: [ActivityLogController],
  providers: [ActivityLogService, ActivityJournalService],
  exports: [ActivityLogService, ActivityJournalService],
})
export class ActivityLogModule {}
