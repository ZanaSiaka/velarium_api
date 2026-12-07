import { Module } from '@nestjs/common';

import { AuthorizationModule } from '../../common/authorization/authorization.module';
import { ActivityLogModule } from '../activity-log/activity-log.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { EvenementsService } from './evenements.service';
import { EvenementsController } from './evenements.controller';

@Module({
  imports: [PrismaModule, ActivityLogModule, AuthorizationModule],
  controllers: [EvenementsController],
  providers: [EvenementsService],
})
export class EvenementsModule {}
