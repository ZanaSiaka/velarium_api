import { UseGuards } from '@nestjs/common';
import { FinancialDataGuard } from '../../common/guards/financial-data.guard';
import { Body, Controller, Get, Headers, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import { FacturesService } from './factures.service';
import { CorrectionTauxAffichageDto, CreateFactureDto } from './dto/create-facture.dto';
import { CreatePaiementDto } from './dto/create-paiement.dto';

@UseGuards(FinancialDataGuard)
@ApiTags('factures')
@ApiBearerAuth()
@Controller('factures')
export class FacturesController {
  constructor(private readonly facturesService: FacturesService) {}

  @Get()
  findAll(@Query('dossierId') dossierId?: string) {
    return this.facturesService.findAll(dossierId);
  }

  // DEV-04.4 — declared BEFORE ':id': last display rate per currency, proposed (never imposed).
  @Get('taux-affichage/derniers')
  derniersTauxAffichage() {
    return this.facturesService.derniersTauxAffichage();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.facturesService.findOne(id);
  }

  @Post('preview')
  preview(@Body() dto: CreateFactureDto) {
    return this.facturesService.preview(dto);
  }

  // FINANCE F03 — Idempotency-Key (UUID v4) required on both creations; see common/finance/idempotency.ts.
  @Post()
  create(@Body() dto: CreateFactureDto, @CurrentUser() user: CurrentUserPayload, @Headers('idempotency-key') requestKey?: string) {
    return this.facturesService.create(dto, user.id, requestKey);
  }

  @Post(':id/paiements')
  addPaiement(
    @Param('id') id: string,
    @Body() dto: CreatePaiementDto,
    @CurrentUser() user: CurrentUserPayload,
    @Headers('idempotency-key') requestKey?: string,
  ) {
    return this.facturesService.addPaiement(id, dto, user.id, requestKey);
  }

  // DEV-04.4 — correct / add / withdraw the indicative display currency (COMPTABLE or principal responsible).
  @Post(':id/taux-affichage')
  corrigerTauxAffichage(
    @Param('id') id: string,
    @Body() dto: CorrectionTauxAffichageDto,
    @CurrentUser() user: CurrentUserPayload,
    @Headers('idempotency-key') requestKey?: string,
  ) {
    return this.facturesService.corrigerTauxAffichage(id, dto, user.id, requestKey);
  }
}
