import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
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
  ) { }

  @Get()
  findAll() {
    return this.usersService.findAllForSelect();
  }

  @Roles(Role.AVOCAT)
  @Get('admin')
  findAllAdmin() {
    return this.usersService.findAllAdmin();
  }

  @Roles(Role.AVOCAT)
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.usersService.findOne(id);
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
  @Roles(Role.AVOCAT)
  @Patch(':id')
  @ApiOperation({ deprecated: true, summary: 'Obsolète : utiliser PATCH /users/:id/profile.' })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateUserDto,
  ) {
    return this.usersService.update(id, dto);
  }

  // Profile only (name). Same audience as the legacy route (AVOCAT), no sensitive field accepted.
  @Roles(Role.AVOCAT)
  @Patch(':id/profile')
  updateProfile(
    @Param('id') id: string,
    @Body() dto: UpdateUserProfileDto,
  ) {
    return this.usersService.updateProfile(id, dto);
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
  // PIÈCES ADMINISTRATIVES
  // ============================================================

  @Roles(Role.AVOCAT)
  @Post(':id/pieces/presign')
  presignPieceUpload(
    @Param('id') id: string,
    @Body() dto: PresignUserPieceDto,
  ) {
    return this.userPiecesService.presignUpload(
      id,
      dto,
    );
  }

  @Roles(Role.AVOCAT)
  @Post(':id/pieces')
  createPiece(
    @Param('id') id: string,
    @Body() dto: CreateUserPieceDto,
  ) {
    return this.userPiecesService.create(
      id,
      dto,
    );
  }

  @Roles(Role.AVOCAT)
  @Get(':id/pieces')
  findPieces(@Param('id') id: string) {
    return this.userPiecesService.findAll(id);
  }

  @Roles(Role.AVOCAT)
  @Get(':id/pieces/:pieceId/download')
  downloadPiece(
    @Param('id') id: string,
    @Param('pieceId') pieceId: string,
  ) {
    return this.userPiecesService.getDownloadUrl(
      id,
      pieceId,
    );
  }

  @Roles(Role.AVOCAT)
  @Delete(':id/pieces/:pieceId')
  deletePiece(
    @Param('id') id: string,
    @Param('pieceId') pieceId: string,
  ) {
    return this.userPiecesService.remove(
      id,
      pieceId,
    );
  }
}