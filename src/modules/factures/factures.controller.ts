import { UseGuards } from '@nestjs/common';
import { FinancialDataGuard } from '../../common/guards/financial-data.guard';
import { Body, Controller, Get, Headers, Param, Post, Query, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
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
  findAll(@CurrentUser() user: CurrentUserPayload, @Query('dossierId') dossierId?: string) {
    return this.facturesService.findAll(dossierId, user.id);
  }

  // DEV-04.4 — declared BEFORE ':id': last display rate per currency, proposed (never imposed).
  @Get('taux-affichage/derniers')
  derniersTauxAffichage(@CurrentUser() user: CurrentUserPayload) {
    return this.facturesService.derniersTauxAffichage(user.id);
  }

  // DEV-07 — PDF of the invoice (same permissions as the invoice sheet). `inline=1` serves it for printing.
  @Get(':id/pdf')
  async pdf(@Param('id') id: string, @CurrentUser() user: CurrentUserPayload, @Query('inline') inline: string | undefined, @Res({ passthrough: true }) response: Response) {
    const { buffer, filename } = await this.facturesService.generatePdf(id, user.id);
    response.setHeader('Content-Type', 'application/pdf');
    response.setHeader('Content-Disposition', `${inline === '1' ? 'inline' : 'attachment'}; filename="${filename}"`);
    response.setHeader('Content-Length', buffer.length);
    response.setHeader('Cache-Control', 'private, no-store');
    return new StreamableFile(buffer);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() user: CurrentUserPayload) {
    return this.facturesService.findOne(id, user.id);
  }

  @Post('preview')
  preview(@Body() dto: CreateFactureDto, @CurrentUser() user: CurrentUserPayload) {
    return this.facturesService.preview(dto, user.id);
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
