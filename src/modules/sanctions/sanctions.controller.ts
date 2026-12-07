import { Body, CallHandler, Controller, ExecutionContext, Get, Header, HttpCode, Injectable, NestInterceptor, Param, Patch, Post, Query, StreamableFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import { SanctionsGuard } from './sanctions.guard';
import { SanctionSearchRateLimitGuard } from './sanction-search-rate-limit.guard';
import { SanctionsService } from './sanctions.service';
import { ConfirmSanctionPieceDto, CreatePersonneSuivieDto, CreateSanctionDto, PrepareSanctionPieceDto, LienDossierPersonneDto, ListeSanctionsDto, PageSanctionsDto, PatchPersonneSuivieDto, PatchSanctionDto, RecherchePersonnesDto, TransitionSanctionDto } from './sanctions.dto';

@Injectable()
export class SanctionsNoStoreInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    context.switchToHttp().getResponse().setHeader('Cache-Control', 'private, no-store');
    return next.handle();
  }
}

@ApiTags('sanctions') @ApiBearerAuth() @UseGuards(SanctionsGuard)
@Controller('personnes-suivies')
@UseInterceptors(SanctionsNoStoreInterceptor)
export class PersonnesSuiviesController {
  constructor(private readonly sanctions: SanctionsService) {}
  // PERM-03.4 — the search is a name lookup into sensitive data: bounded per user and per client address (429 + Retry-After).
  @Get() @UseGuards(SanctionSearchRateLimitGuard)
  list(@CurrentUser() user: CurrentUserPayload, @Query() dto: RecherchePersonnesDto) { return this.sanctions.listPersonnes(user.id, dto); }
  @Post() create(@CurrentUser() user: CurrentUserPayload, @Body() dto: CreatePersonneSuivieDto) { return this.sanctions.createPersonne(user.id, dto); }
  @Get(':id/sanctions') sanctionsList(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Query() dto: ListeSanctionsDto) { return this.sanctions.listSignalements(user.id, id, dto); }
  @Post(':id/sanctions') createSanction(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Body() dto: CreateSanctionDto) { return this.sanctions.createSignalement(user.id, id, dto); }
  @Get(':id/dossiers') dossiers(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Query() dto: PageSanctionsDto) { return this.sanctions.listDossiers(user.id, id, dto); }
  @Post(':id/dossiers') link(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Body() dto: LienDossierPersonneDto) { return this.sanctions.linkDossier(user.id, id, dto); }
  @Get(':id/historique') history(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Query() dto: PageSanctionsDto) { return this.sanctions.historyList(user.id, id, dto, true); }
  @Get(':id') get(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string) { return this.sanctions.getPersonne(user.id, id); }
  @Patch(':id') patch(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Body() dto: PatchPersonneSuivieDto) { return this.sanctions.patchPersonne(user.id, id, dto); }
}

@ApiTags('sanctions') @ApiBearerAuth() @UseGuards(SanctionsGuard)
@Controller('sanctions')
@UseInterceptors(SanctionsNoStoreInterceptor)
export class SanctionsController {
  constructor(private readonly sanctions: SanctionsService) {}
  @Get(':id/historique') history(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Query() dto: PageSanctionsDto) { return this.sanctions.historyList(user.id, id, dto); }
  @Get(':id/pieces') pieces(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Query() dto: PageSanctionsDto) { return this.sanctions.listPieces(user.id, id, dto); }
  // DEPLOY-02 — direct upload: announce, the browser writes the TEMPORARY private object, the server confirms.
  @Post(':id/pieces/envoi') @HttpCode(200) prepare(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Body() dto: PrepareSanctionPieceDto) { return this.sanctions.prepareUpload(user.id, id, dto); }
  @Post(':id/pieces/confirmation') confirm(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Body() dto: ConfirmSanctionPieceDto) { return this.sanctions.confirmUpload(user.id, id, dto); }
  @Get(':id/pieces/:pieceId/contenu')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Content-Security-Policy', "default-src 'none'; sandbox")
  async download(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Param('pieceId') pieceId: string) {
    const file = await this.sanctions.downloadPiece(user.id, id, pieceId);
    return new StreamableFile(file.bytes, { type: file.mimeType, disposition: 'attachment; filename="justificatif"', length: file.bytes.length });
  }
  @Post(':id/transitions') transition(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Body() dto: TransitionSanctionDto) { return this.sanctions.transition(user.id, id, dto); }
  @Patch(':id') patch(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string, @Body() dto: PatchSanctionDto) { return this.sanctions.patchSignalement(user.id, id, dto); }
  @Get(':id') get(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string) { return this.sanctions.getSignalement(user.id, id); }
}

