import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { InvitationAuthorizationService } from './invitation-authorization.service';

// AUTH-02.3.4 — provider-only module: NO controller, NO lifecycle hook, NO transport, NO crypto.
// Lets the active UsersModule verify the principal authority WITHOUT importing
// InvitationFoundationModule (which would expose the dormant invitation routes).
// While the AUTH-02.1 tables are absent, every caller fails closed (controlled 503).
@Module({ imports: [PrismaModule], providers: [InvitationAuthorizationService], exports: [InvitationAuthorizationService] })
export class InvitationAuthorityCoreModule {}
