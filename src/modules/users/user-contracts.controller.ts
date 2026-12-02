import { Body, Controller, Get, Header, Param, Post, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../../generated/prisma/client';
import { CONTRACT_MAX_BYTES, UserContractsService } from './user-contracts.service';
import type { ContractUpload } from './user-contracts.service';

// DEV-09 — contrats des utilisateurs : @Roles est seulement un premier filtre ; le responsable principal est
// re-vérifié en base par le service à chaque appel. Aucune route de suppression ni de modification.
@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class UserContractsController {
  constructor(private readonly contracts: UserContractsService) {}

  @Roles(Role.AVOCAT)
  @Get(':id/contrats')
  @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string) {
    return this.contracts.list(actor.id, id);
  }

  @Roles(Role.AVOCAT)
  @Post(':id/contrats')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: CONTRACT_MAX_BYTES, files: 1, fields: 2, fieldSize: 2048, parts: 4 } }))
  upload(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string, @Body() body: { intitule?: unknown }, @UploadedFile() file: ContractUpload | undefined) {
    return this.contracts.upload(actor.id, id, body, file);
  }

  @Roles(Role.AVOCAT)
  @Get(':id/contrats/:contratId/acces')
  @Header('Cache-Control', 'private, no-store')
  access(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string, @Param('contratId') contratId: string, @Query('mode') mode?: string) {
    return this.contracts.access(actor.id, id, contratId, mode);
  }
}
