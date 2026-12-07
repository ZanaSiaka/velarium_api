import { Module } from '@nestjs/common';

import { AuthorizationModule } from '../../common/authorization/authorization.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { NotificationsModule } from '../notifications/notifications.module';

import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';

@Module({
    imports: [PrismaModule, NotificationsModule, AuthorizationModule],
    controllers: [TasksController],
    providers: [TasksService],
})
export class TasksModule { }