import { UseGuards } from '@nestjs/common';
import { FinancialDataGuard } from '../../common/guards/financial-data.guard';
import {
  Body,
  Controller,
  Delete,
  Get,
  GoneException,
  Headers,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';

import {
  ApiBearerAuth,
  ApiTags,
} from '@nestjs/swagger';

import type {
  Request,
} from 'express';

import {
  ProvisionsService,
} from './provisions.service';

import {
  CreateProvisionDto,
} from './dto/create-provision.dto';

import {
  CreateImputationProvisionDto,
} from './dto/create-imputation-provision.dto';

import { WithdrawImputationDto } from './dto/withdraw-imputation.dto';

type AuthenticatedRequest =
  Request & {
    user?: {
      id?: string;
      userId?: string;
      sub?: string;
    };
  };

@UseGuards(FinancialDataGuard)
@ApiTags('provisions')
@ApiBearerAuth()
@Controller('provisions')
export class ProvisionsController {
  constructor(
    private readonly provisionsService:
      ProvisionsService,
  ) { }

  // ============================================================
  // LISTE
  // ============================================================

  @Get()
  findAll(
    @Req()
    request: AuthenticatedRequest,

    @Query('dossierId')
    dossierId?: string,
  ) {
    return this.provisionsService.findAll(
      dossierId,
      this.actor(request),
    );
  }

  // ============================================================
  // ENCAISSEMENT D'UNE PROVISION
  // ============================================================

  // FINANCE F03 — Idempotency-Key (UUID v4) required; see common/finance/idempotency.ts.
  @Post()
  create(
    @Req()
    request: AuthenticatedRequest,

    @Body()
    dto: CreateProvisionDto,

    @Headers('idempotency-key')
    requestKey?: string,
  ) {
    const userId =
      request.user?.id ??
      request.user?.userId ??
      request.user?.sub;

    if (!userId) {
      throw new UnauthorizedException(
        'Utilisateur authentifié introuvable.',
      );
    }

    return this.provisionsService.create(
      dto,
      userId,
      requestKey,
    );
  }
  /** Authenticated user id (same extraction as the other routes of this controller). */
  private actor(request: AuthenticatedRequest) {
    const userId = request.user?.id ?? request.user?.userId ?? request.user?.sub;
    if (!userId) throw new UnauthorizedException('Utilisateur authentifié introuvable.');
    return userId;
  }

  // ============================================================
  // IMPUTATION D'UNE PROVISION
  // ============================================================

  // FINANCE F04.5d.2 — Idempotency-Key (UUID v4) now REQUIRED (F03 convention, 400 when missing):
  // to be deployed together with the frontend of F04.5d.3, which sends it.
  @Post(':id/imputations')
  createImputation(
    @Req() request: AuthenticatedRequest,
    @Param('id') provisionId: string,
    @Body() dto: CreateImputationProvisionDto,
    @Headers('idempotency-key') requestKey?: string,
  ) {
    return this.provisionsService.createImputation(provisionId, dto, this.actor(request), requestKey);
  }

  // ============================================================
  // RETRAIT LOGIQUE D'UNE IMPUTATION — FINANCE F04.5d.2
  // ============================================================

  /** Read-only preview: figures before/after, consequences, eligibility (never an authorisation). */
  @Get(':id/imputations/:imputationId/retrait/apercu')
  previewImputationWithdrawal(
    @Req() request: AuthenticatedRequest,
    @Param('id') provisionId: string,
    @Param('imputationId') imputationId: string,
  ) {
    return this.provisionsService.previewImputationWithdrawal(provisionId, imputationId, this.actor(request));
  }

  /** Confirmation: Idempotency-Key required; body { motif } (10–500 characters once trimmed). */
  @Post(':id/imputations/:imputationId/retrait')
  withdrawImputation(
    @Req() request: AuthenticatedRequest,
    @Param('id') provisionId: string,
    @Param('imputationId') imputationId: string,
    @Body() dto: WithdrawImputationDto,
    @Headers('idempotency-key') requestKey?: string,
  ) {
    return this.provisionsService.withdrawImputation(provisionId, imputationId, this.actor(request), dto, requestKey);
  }

  // FINANCE F04.5d.1 — the physical deletion is gone: an imputation is withdrawn LOGICALLY through
  // POST :id/imputations/:imputationId/retrait. This route answers 410 and writes nothing (access
  // still filtered by FinancialDataGuard).
  @Delete(':id/imputations/:imputationId')
  removeImputation(): never {
    throw new GoneException({
      code: 'RETRAIT_LOGIQUE_REQUIS',
      message: "Le retrait d'une imputation doit être effectué via la procédure de retrait sécurisée.",
    });
  }
}
