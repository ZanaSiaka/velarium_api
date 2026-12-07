import {
  Body,
  Controller,
  Delete,
  BadRequestException,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';

import {
  ApiBearerAuth,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';

import { Roles } from '../../common/decorators/roles.decorator';

import { Role } from '../../../generated/prisma/client';

import { UsersService } from './users.service';
import { UserPiecesService } from './user-pieces.service';
import { UserAdministrationService } from './user-administration.service';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { PERMISSIONS } from '../../common/authorization/permissions';

import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateUserProfileDto } from './dto/update-user-profile.dto';
import { ChangeUserRoleDto } from './dto/change-user-role.dto';
import { PresignUserPieceDto } from './dto/presign-user-piece.dto';
import { CreateUserPieceDto } from './dto/create-user-piece.dto';

@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly userPiecesService: UserPiecesService,
    private readonly userAdministration: UserAdministrationService,
    private readonly authorization: AuthorizationService,
  ) { }

  // PERM-03.4 — no @Roles on these routes: the decision (principal, lawyers, secretariat for the directory; principal for the
  // administrative list; principal or the person concerned for a file) is taken by the services from the database.
  @Get()
  @Header('Cache-Control', 'private, no-store')
  findAll(@CurrentUser() actor: CurrentUserPayload) {
    return this.usersService.directory(actor.id);
  }

  // PERM-05.1 — contextual selectors (id, name, role of active accounts), each tied to the permission of the action it serves.
  @Get('selection')
  @Header('Cache-Control', 'private, no-store')
  selection(@CurrentUser() actor: CurrentUserPayload, @Query('purpose') purpose: string, @Query('dossierId') dossierId?: string) {
    // PERM-05.2 — a supplied but malformed dossierId (repeated, empty, oversized) is refused: ignoring it would silently
    // answer the selector WITHOUT dossier, decided on another permission.
    if (dossierId !== undefined && (typeof dossierId !== 'string' || !dossierId || dossierId.length > 64)) throw new BadRequestException('Dossier invalide.');
    return this.usersService.selection(actor.id, typeof purpose === 'string' ? purpose : '', dossierId);
  }

  @Get('admin')
  @Header('Cache-Control', 'private, no-store')
  findAllAdmin(@CurrentUser() actor: CurrentUserPayload) {
    return this.usersService.findAllAdmin(actor.id);
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  findOne(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string) {
    return this.usersService.findOne(actor.id, id);
  }

  // AUTH-02.3.4 — direct account creation is CLOSED. The route is kept (explicit 403, body never
  // read or validated) so existing clients fail visibly. Accounts are created only by invitation.
  @Roles(Role.AVOCAT)
  @Post()
  @ApiOperation({ deprecated: true, summary: 'Fermée : création de compte uniquement par invitation.' })
  create() {
    throw new ForbiddenException(
      'La création directe de compte est fermée. Les nouveaux comptes sont créés uniquement par invitation.',
    );
  }

  // DEPRECATED (AUTH-02.3.4): name only; role/active are refused with an explicit 403.
  @Patch(':id')
  @ApiOperation({ deprecated: true, summary: 'Obsolète : utiliser PATCH /users/:id/profile.' })
  update(
    @CurrentUser() actor: CurrentUserPayload,
    @Param('id') id: string,
    @Body() dto: UpdateUserDto,
  ) {
    return this.usersService.update(actor.id, id, dto);
  }

  // Profile only (name): everybody edits his OWN profile, the principal edits anybody's. No sensitive field accepted.
  @Patch(':id/profile')
  updateProfile(
    @CurrentUser() actor: CurrentUserPayload,
    @Param('id') id: string,
    @Body() dto: UpdateUserProfileDto,
  ) {
    return this.usersService.updateProfile(actor.id, id, dto);
  }

  // Sensitive operations: @Roles is only a first filter; the PRINCIPAL authority recorded in
  // InvitationAuthority is verified in base inside a Serializable transaction (503 until set up).
  @Roles(Role.AVOCAT)
  @Post(':id/role')
  @HttpCode(200)
  changeRole(
    @CurrentUser() actor: CurrentUserPayload,
    @Param('id') id: string,
    @Body() dto: ChangeUserRoleDto,
  ) {
    return this.userAdministration.changeRole(actor.id, id, dto.role);
  }

  @Roles(Role.AVOCAT)
  @Post(':id/deactivate')
  @HttpCode(200)
  deactivate(
    @CurrentUser() actor: CurrentUserPayload,
    @Param('id') id: string,
  ) {
    return this.userAdministration.deactivate(actor.id, id);
  }

  @Roles(Role.AVOCAT)
  @Post(':id/reactivate')
  @HttpCode(200)
  reactivate(
    @CurrentUser() actor: CurrentUserPayload,
    @Param('id') id: string,
  ) {
    return this.userAdministration.reactivate(actor.id, id);
  }

  // ============================================================
  // PIÈCES ADMINISTRATIVES (PERM-03.1)
  // Pas de @Roles : le droit (principal = toutes ; chacun = les siennes) est décidé par le service à partir de la base.
  // ============================================================

  @Post(':id/pieces/presign')
  presignPieceUpload(
    @CurrentUser() actor: CurrentUserPayload,
    @Param('id') id: string,
    @Body() dto: PresignUserPieceDto,
  ) {
    return this.userPiecesService.presignUpload(actor.id, id, dto);
  }

  @Post(':id/pieces')
  createPiece(
    @CurrentUser() actor: CurrentUserPayload,
    @Param('id') id: string,
    @Body() dto: CreateUserPieceDto,
  ) {
    return this.userPiecesService.create(actor.id, id, dto);
  }

  @Get(':id/pieces')
  findPieces(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string) {
    return this.userPiecesService.findAll(actor.id, id);
  }

  @Get(':id/pieces/:pieceId/download')
  downloadPiece(
    @CurrentUser() actor: CurrentUserPayload,
    @Param('id') id: string,
    @Param('pieceId') pieceId: string,
  ) {
    return this.userPiecesService.getDownloadUrl(actor.id, id, pieceId);
  }

  @Delete(':id/pieces/:pieceId')
  deletePiece(
    @CurrentUser() actor: CurrentUserPayload,
    @Param('id') id: string,
    @Param('pieceId') pieceId: string,
  ) {
    return this.userPiecesService.remove(actor.id, id, pieceId);
  }
}
