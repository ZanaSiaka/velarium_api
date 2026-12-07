import { UseGuards } from '@nestjs/common';
import { FinancialDataGuard } from '../../common/guards/financial-data.guard';
import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import { PaiementsService } from './paiements.service';

@UseGuards(FinancialDataGuard)
@ApiTags('paiements')
@ApiBearerAuth()
@Controller('paiements')
export class PaiementsController {
    constructor(
        private readonly paiementsService: PaiementsService,
    ) { }

    @Get()
    findAll(@CurrentUser() user: CurrentUserPayload) {
        return this.paiementsService.findAll(user.id);
    }
}
