import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';

import { UpdateUserDto } from './dto/update-user.dto';

import { UpdateUserProfileDto } from './dto/update-user-profile.dto';

function toPublicUser(user: any) {
  const {
    passwordHash: _passwordHash,
    twoFactorSecret: _twoFactorSecret,
    ...rest
  } = user;

  return rest;
}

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

  async findAllAdmin() {
    const users = await this.prisma.user.findMany({
      orderBy: { name: 'asc' },
    });

    return users.map(toPublicUser);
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
  async updateProfile(id: string, dto: UpdateUserProfileDto) {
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

    const user = await this.prisma.user.update({
      where: { id },
      data: { name },
    });

    return toPublicUser(user);
  }

  async findOne(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: {
        contrats: {
          orderBy: {
            dateDebut: 'desc',
          },
          include: {
            pieces: true,
          },
        },
        pieces: {
          orderBy: {
            createdAt: 'desc',
          },
          include: {
            contrat: true,
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException(
        'Utilisateur introuvable.',
      );
    }

    return toPublicUser(user);
  }
}