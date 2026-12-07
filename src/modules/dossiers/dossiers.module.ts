import { AuthorizationModule } from '../../common/authorization/authorization.module';
import { Module } from '@nestjs/common';

import { PrismaModule } from '../../prisma/prisma.module';
import { ActivityLogModule } from '../activity-log/activity-log.module';
import { DossiersService } from './dossiers.service';
import { DossiersController } from './dossiers.controller';
import { NotificationsModule } from '../notifications/notifications.module';


@Module({
  imports: [PrismaModule, ActivityLogModule, NotificationsModule, AuthorizationModule],
  controllers: [DossiersController],
  providers: [DossiersService],
})
export class DossiersModule {}
