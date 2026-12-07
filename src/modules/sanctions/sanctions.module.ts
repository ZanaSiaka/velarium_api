import { Module } from '@nestjs/common';
import { AuthorizationModule } from '../../common/authorization/authorization.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { PersonnesSuiviesController, SanctionsController } from './sanctions.controller';
import { SanctionsService } from './sanctions.service';
import { SanctionsGuard } from './sanctions.guard';
import { SanctionsStorageService } from './sanctions-storage.service';
import { LoginSecurityModule } from '../auth/login-security/login-security.module';
import { SanctionSearchRateLimitGuard } from './sanction-search-rate-limit.guard';

@Module({
  imports: [PrismaModule, AuthorizationModule, LoginSecurityModule],
  controllers: [PersonnesSuiviesController, SanctionsController],
  providers: [SanctionsService, SanctionsGuard, SanctionsStorageService, SanctionSearchRateLimitGuard],
})
export class SanctionsModule {}

