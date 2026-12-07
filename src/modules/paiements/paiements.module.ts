import { FinancialDataGuard } from '../../common/guards/financial-data.guard';
import { Module } from '@nestjs/common';

import { PrismaModule } from '../../prisma/prisma.module';

import { PaiementsController } from './paiements.controller';
import { PaiementsService } from './paiements.service';
import { AuthorizationModule } from '../../common/authorization/authorization.module';

@Module({
    imports: [PrismaModule, AuthorizationModule],
    controllers: [PaiementsController],
    providers: [FinancialDataGuard, PaiementsService],
})
export class PaiementsModule { }
