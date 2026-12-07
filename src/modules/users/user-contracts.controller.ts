import { Body, Controller, Get, Header, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsString, MaxLength } from 'class-validator';

import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import { UserContractsService } from './user-contracts.service';

export class PrepareContractUploadDto {
  @IsString() @MaxLength(400) intitule: string;
  @Type(() => Number) @IsInt() taille: number;
}

export class ConfirmContractUploadDto {
  @IsString() @MaxLength(8192) uploadToken: string;
}

// DEV-09 / DEPLOY-02 / PERM-03.4 — contrats des utilisateurs : aucun @Roles, la décision est prise par le service à chaque appel
// à partir de la base (consultation : responsable principal et personne concernée ; ajout : responsable principal). L'import se fait en deux temps, directement vers R2 (zone
// temporaire privée) puis confirmation serveur : aucun fichier ne transite par la fonction. Aucune route de
// suppression ni de modification.
@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class UserContractsController {
  constructor(private readonly contracts: UserContractsService) {}

  // Personal contracts of the connected user: same service, target = the caller (never a path identifier).
  @Get('me/contrats')
  @Header('Cache-Control', 'private, no-store')
  listMine(@CurrentUser() actor: CurrentUserPayload) {
    return this.contracts.list(actor.id, actor.id);
  }

  @Get('me/contrats/:contratId/acces')
  @Header('Cache-Control', 'private, no-store')
  accessMine(@CurrentUser() actor: CurrentUserPayload, @Param('contratId') contratId: string, @Query('mode') mode?: string) {
    return this.contracts.access(actor.id, actor.id, contratId, mode);
  }

  @Get(':id/contrats')
  @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string) {
    return this.contracts.list(actor.id, id);
  }

  @Post(':id/contrats/envoi')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  prepare(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string, @Body() dto: PrepareContractUploadDto) {
    return this.contracts.prepareUpload(actor.id, id, dto);
  }

  @Post(':id/contrats/confirmation')
  @Header('Cache-Control', 'private, no-store')
  confirm(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string, @Body() dto: ConfirmContractUploadDto) {
    return this.contracts.confirmUpload(actor.id, id, dto);
  }

  @Get(':id/contrats/:contratId/acces')
  @Header('Cache-Control', 'private, no-store')
  access(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string, @Param('contratId') contratId: string, @Query('mode') mode?: string) {
    return this.contracts.access(actor.id, id, contratId, mode);
  }
}
