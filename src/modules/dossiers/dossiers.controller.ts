import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common'

import { ApiBearerAuth, ApiTags } from '@nestjs/swagger'

import {
  CurrentUser,
  CurrentUserPayload,
} from '../../common/decorators/current-user.decorator'

import { DossiersService } from './dossiers.service'
import { CreateDossierDto } from './dto/create-dossier.dto'
import { UpdateDossierDto } from './dto/update-dossier.dto'
import { ActivityJournalService } from '../activity-log/activity-journal.service'
import { DossierHistoryQueryDto } from '../activity-log/dto/dossier-history-query.dto'

@ApiTags('dossiers')
@ApiBearerAuth()
@Controller('dossiers')
export class DossiersController {
  constructor(
    private readonly dossiersService: DossiersService,
    private readonly activityJournal: ActivityJournalService,
  ) { }

  // ============================================================
  // LISTE
  // ============================================================

  @Header('Cache-Control', 'private, no-store')
  @Get()
  findAll(@CurrentUser() user: CurrentUserPayload) {
    return this.dossiersService.findAll(user.id)
  }

  // ============================================================
  // DOSSIERS ARCHIVÉS
  // ============================================================

  @Header('Cache-Control', 'private, no-store')
  @Get('archives')
  findArchived(@CurrentUser() user: CurrentUserPayload) {
    return this.dossiersService.findArchived(user.id)
  }

  // ============================================================
  // DÉTAIL
  // ============================================================

  @Get(':id/livre-paiements')
  @Header('Cache-Control', 'private, no-store')
  getLivrePaiements(@Param('id') id: string, @CurrentUser() user: CurrentUserPayload) {
    return this.dossiersService.getLivrePaiements(id, user.role, user.id)
  }

  // PERM-05.1 — no JWT-based @Roles here: the decision (principal + assigned lawyers) is taken from the database below.
  @Get(':id/historique')
  @Header('Cache-Control', 'private, no-store')
  async history(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserPayload,
    @Query() query: DossierHistoryQueryDto,
  ) {
    // PERM-03.2 — principal and assigned lawyers only (decision from the database, scoped to THIS dossier).
    await this.dossiersService.assertHistoryAccess(id, user.id)
    return this.activityJournal.findDossierHistory(id, user.id, query)
  }
  @Header('Cache-Control', 'private, no-store')
  @Get('frais-ouverture')
  findFraisOuverture(@CurrentUser() user: CurrentUserPayload) {
    return this.dossiersService
      .findFraisOuverture(user.role, user.id);
  }

  @Header('Cache-Control', 'private, no-store')
  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() user: CurrentUserPayload) {
    return this.dossiersService.findOne(id, user.id)
  }

  // ============================================================
  // CRÉATION
  // ============================================================

  // FINANCE F03 — Idempotency-Key (UUID v4) required: creation encashes the opening fee.
  @Header('Cache-Control', 'private, no-store')
  @Post()
  create(
    @Body() dto: CreateDossierDto,
    @CurrentUser() user: CurrentUserPayload,
    @Headers('idempotency-key') requestKey?: string,
  ) {
    return this.dossiersService.create(
      dto,
      user.id,
      requestKey,
    )
  }

  // ============================================================
  // MODIFICATION
  // ============================================================

  @Header('Cache-Control', 'private, no-store')
  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateDossierDto,
    @CurrentUser() user: CurrentUserPayload,
  ) {
    return this.dossiersService.update(
      id,
      dto,
      user.id,
    )
  }

  // ============================================================
  // ARCHIVAGE
  // ============================================================

  @Header('Cache-Control', 'private, no-store')
  @Patch(':id/archive')
  archive(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserPayload,
  ) {
    return this.dossiersService.archive(
      id,
      user.id,
    )
  }

  // ============================================================
  // DÉSARCHIVAGE
  // ============================================================

  @Header('Cache-Control', 'private, no-store')
  @Patch(':id/unarchive')
  unarchive(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserPayload,
  ) {
    return this.dossiersService.unarchive(
      id,
      user.id,
    )
  }
}
