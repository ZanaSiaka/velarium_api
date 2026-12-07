import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';

import { UpdateUserDto } from './dto/update-user.dto';

import { UpdateUserProfileDto } from './dto/update-user-profile.dto';
import { USER_ADMIN_SELECT, USER_DETAIL_SELECT, USER_DIRECTORY_SELECT, UserAdminView, UserDetailView } from './user-response.contract';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { Permission, PERMISSIONS } from '../../common/authorization/permissions';

// DEV-01.6d.2 — every serialized user goes through an explicit Prisma `select` (allow-list,
// user-response.contract.ts). The former "full row minus passwordHash/twoFactorSecret" is removed.

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    // PERM-03.4 — central authorization is MANDATORY: every read and write decides on the actor loaded from the database.
    private readonly authorization: AuthorizationService,
  ) { }

  /**
   * Directory of ACTIVE accounts, minimal identity (id, name, role). Principal, lawyers and secretariat only; other profiles
   * receive the identities their own resources require through those resources, never the whole directory. The `User` model
   * has a single `name` field (no separate first name): it is returned as is.
   */
  async directory(actorId: string | undefined) {
    const actor = await this.authorization.actor(actorId);
    this.authorization.assert(actor, PERMISSIONS.USER_DIRECTORY_READ);
    return this.prisma.user.findMany({ where: { active: true }, orderBy: { name: 'asc' }, select: USER_DIRECTORY_SELECT });
  }

  /**
   * PERM-05.1 — CONTEXTUAL selectors: the minimal identity (id, name, role) needed by ONE authorized business action, for
   * ACTIVE accounts only. They never open the directory: each purpose requires the permission of the action it serves.
   * - dossier-create: DOSSIER_CREATE (choose the responsible lawyer / collaborators of a new dossier);
   * - dossier-assign: DOSSIER_ASSIGN on THE dossier (change the responsible lawyer / collaborators);
   * - task-assignee: general task = TASK_ASSIGN_GENERAL; dossier task = TASK_ASSIGN_DOSSIER on THE dossier, and only the people who
   *   can already read that dossier are returned (a task never grants access);
   * - event-participants: EVENT_GENERAL_CREATE (participants of a general event).
   */
  async selection(actorId: string | undefined, purpose: string, dossierId?: string) {
    const actor = await this.authorization.actor(actorId);
    const select = { id: true, name: true, role: true } as const;
    const active = () => this.prisma.user.findMany({ where: { active: true }, orderBy: { name: 'asc' }, select });
    switch (purpose) {
      case 'dossier-create':
        this.authorization.assert(actor, PERMISSIONS.DOSSIER_CREATE);
        return active();
      case 'dossier-assign':
        if (!dossierId) throw new BadRequestException('Dossier requis.');
        await this.authorization.assertOnVisibleDossier(actor, PERMISSIONS.DOSSIER_ASSIGN, dossierId);
        return active();
      case 'event-participants':
        this.authorization.assert(actor, PERMISSIONS.EVENT_GENERAL_CREATE);
        return active();
      case 'task-assignee': {
        if (!dossierId) {
          this.authorization.assert(actor, PERMISSIONS.TASK_ASSIGN_GENERAL);
          return active();
        }
        const context = await this.authorization.assertOnVisibleDossier(actor, PERMISSIONS.TASK_ASSIGN_DOSSIER, dossierId);
        const [users, principalId] = await Promise.all([active(), this.authorization.activePrincipalId()]);
        return users.filter(user => user.id === principalId || user.id === context.responsableId || context.collaboratorIds.includes(user.id));
      }
      default:
        throw new BadRequestException('Sélecteur inconnu.');
    }
  }

  /** Administrative list (every account, inactive ones included, e-mail, dates): principal only. */
  async findAllAdmin(actorId: string | undefined): Promise<UserAdminView[]> {
    const actor = await this.authorization.actor(actorId);
    this.authorization.assert(actor, PERMISSIONS.USER_ADMIN_READ);
    return this.prisma.user.findMany({ orderBy: { name: 'asc' }, select: USER_ADMIN_SELECT });
  }

  /** The principal edits or reads anybody; every other user only his own profile (never his role or permissions). */
  private async authorizeProfile(actorId: string | undefined, targetId: string, permission: Permission, adminPermission: Permission) {
    const actor = await this.authorization.actor(actorId);
    if (!this.authorization.can(actor, adminPermission) && !this.authorization.can(actor, permission, { ownerId: targetId })) {
      throw new ForbiddenException('Action non autorisée.');
    }
    return actor;
  }

  /**
   * DEPRECATED legacy PATCH /users/:id (AUTH-02.3.4). Sensitive fields are REFUSED explicitly:
   * role/active changes go through UserAdministrationService (principal only).
   */
  async update(actorId: string | undefined, id: string, dto: UpdateUserDto) {
    if (dto.role !== undefined || dto.active !== undefined) {
      throw new ForbiddenException(
        'La modification du rôle ou du statut n’est plus possible par cette route. '
        + 'Utilisez les opérations dédiées réservées au responsable principal.',
      );
    }
    if (dto.name === undefined) {
      throw new BadRequestException('Aucune modification de profil fournie.');
    }
    return this.updateProfile(actorId, id, { name: dto.name });
  }

  /** Profile fields only (`name`). Never role, active, email, password or security fields. */
  async updateProfile(actorId: string | undefined, id: string, dto: UpdateUserProfileDto): Promise<UserAdminView> {
    await this.authorizeProfile(actorId, id, PERMISSIONS.USER_PROFILE_UPDATE, PERMISSIONS.USER_ADMIN_UPDATE);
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

  /**
   * Administrative file (profile, legacy contracts, administrative pieces): the principal, or the person concerned. The legacy
   * contracts and the pieces of a user are NEVER reachable by anybody else, ordinary lawyers included.
   */
  async findOne(actorId: string | undefined, id: string): Promise<UserDetailView> {
    await this.authorizeProfile(actorId, id, PERMISSIONS.USER_PROFILE_READ, PERMISSIONS.USER_ADMIN_READ);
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
