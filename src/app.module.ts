import { Module } from '@nestjs/common';
import { SanctionsModule } from './modules/sanctions/sanctions.module';
import { APP_GUARD } from '@nestjs/core';

import { RecusModule } from './modules/recus/recus.module';
import { TasksModule } from './modules/tasks/tasks.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './modules/auth/auth.module';
import { InvitationFoundationModule } from './modules/auth/invitations/invitation-foundation.module';
import { UsersModule } from './modules/users/users.module';
import { ClientsModule } from './modules/clients/clients.module';
import { DossiersModule } from './modules/dossiers/dossiers.module';
import { EvenementsModule } from './modules/evenements/evenements.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { FacturesModule } from './modules/factures/factures.module';
import { ProvisionsModule } from './modules/provisions/provisions.module';
import { ActivityLogModule } from './modules/activity-log/activity-log.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { PaiementsModule } from './modules/paiements/paiements.module';
import { FinanceModule } from './modules/finance/finance.module';
import { GoogleCalendarModule } from './modules/google-calendar/google-calendar.module';
import { InternalCronModule } from './modules/internal/internal-cron.module';
import { PermissionsModule } from './modules/permissions/permissions.module';
@Module({
  imports: [
    SanctionsModule,
    PrismaModule,
    AuthModule,
    // AUTH-02.6.5 — local activation (development database only). Routes /invitations and
    // /invitation-delegations. No worker, no Brevo transport and no decryption in this module:
    // emails are sent only by the separate worker process (INVITATION_DELIVERY_WORKER_ENABLED).
    InvitationFoundationModule,
    UsersModule,
    ClientsModule,
    DossiersModule,
    EvenementsModule,
    DocumentsModule,
    FacturesModule,
    ProvisionsModule,
    ActivityLogModule,
    DashboardModule,
    TasksModule,
    NotificationsModule,
    RecusModule,
    PaiementsModule,
    FinanceModule,
    GoogleCalendarModule,
    // DEPLOY-02 — scheduled passes (secured by CRON_SECRET); no permanent worker on Vercel.
    InternalCronModule,
    // PERM-03.4 — central permission contract of the connected user (frontend adaptation only).
    PermissionsModule,
  ],

  controllers: [AppController],
  providers: [
    AppService,
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
})
export class AppModule { }
