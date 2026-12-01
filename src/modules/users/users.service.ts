import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';

import { UpdateUserDto } from './dto/update-user.dto';

import { UpdateUserProfileDto } from './dto/update-user-profile.dto';
import { USER_ADMIN_SELECT, USER_DETAIL_SELECT, UserAdminView, UserDetailView } from './user-response.contract';

// DEV-01.6d.2 — every serialized user goes through an explicit Prisma `select` (allow-list,
// user-response.contract.ts). The former "full row minus passwordHash/twoFactorSecret" is removed.

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) { }

  findAllForSelect() {
    return this.prisma.user.findMany({
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        role: true,
      },
    });
  }

  findAllAdmin(): Promise<UserAdminView[]> {
    return this.prisma.user.findMany({
      orderBy: { name: 'asc' },
      select: USER_ADMIN_SELECT,
    });
  }

  /**
   * DEPRECATED legacy PATCH /users/:id (AUTH-02.3.4). Sensitive fields are REFUSED explicitly:
   * role/active changes go through UserAdministrationService (principal only).
   */
  async update(id: string, dto: UpdateUserDto) {
    if (dto.role !== undefined || dto.active !== undefined) {
      throw new ForbiddenException(
        'La modification du rôle ou du statut n’est plus possible par cette route. '
        + 'Utilisez les opérations dédiées réservées au responsable principal.',
      );
    }
    if (dto.name === undefined) {
      throw new BadRequestException('Aucune modification de profil fournie.');
    }
    return this.updateProfile(id, { name: dto.name });
  }

  /** Profile fields only (`name`). Never role, active, email, password or security fields. */
  async updateProfile(id: string, dto: UpdateUserProfileDto): Promise<UserAdminView> {
    const name = typeof dto.name === 'string' ? dto.name.trim() : '';
    if (!name || name.length > 255) {
      throw new BadRequestException('Nom invalide.');
    }

    const existing = await this.prisma.user.findUnique({
      where: { id },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundException('Utilisateur introuvable.');
    }

    return this.prisma.user.update({
      where: { id },
      data: { name },
      select: USER_ADMIN_SELECT,
    });
  }

  async findOne(id: string): Promise<UserDetailView> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: USER_DETAIL_SELECT,
    });

    if (!user) {
      throw new NotFoundException(
        'Utilisateur introuvable.',
      );
    }

    return user;
  }
}