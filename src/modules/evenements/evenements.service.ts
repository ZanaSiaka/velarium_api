import { DOSSIER_REFERENCE_SELECT } from '../../common/dossier-projections';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { validateSync } from 'class-validator';

import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { Actor, PERMISSIONS } from '../../common/authorization/permissions';
import { CreateEvenementDto } from './dto/create-evenement.dto';
import { UpdateEvenementDto } from './dto/update-evenement.dto';

const INCLUDE = {
  dossier: { select: DOSSIER_REFERENCE_SELECT },
  participants: { select: { userId: true, user: { select: { id: true, name: true } } } },
} satisfies Prisma.EvenementInclude;
type EventRow = Prisma.EvenementGetPayload<{ include: typeof INCLUDE }>;
const MAX_PARTICIPANTS = 50;

@Injectable()
export class EvenementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activityLog: ActivityLogService,
    private readonly authorization: AuthorizationService,
  ) {}

  // ------------------------------------------------------------------ PERM-03.2 : consultation ≠ modification

  /** Rows the actor may READ: general events as participant (principal: all), dossier events on assigned dossiers (principal: all). */
  private readScope(actor: Actor): Prisma.EvenementWhereInput {
    const general: Prisma.EvenementWhereInput = this.authorization.hasGlobal(actor, PERMISSIONS.EVENT_GENERAL_READ)
      ? { dossierId: null }
      : { dossierId: null, participants: { some: { userId: actor.id } } };
    const linked: Prisma.EvenementWhereInput = { dossierId: { not: null }, dossier: this.authorization.dossierScopeWhere(actor, PERMISSIONS.EVENT_DOSSIER_READ) };
    return { OR: [general, linked] };
  }

  private canRead(actor: Actor, event: EventRow, dossier: { responsableId: string | null; collaboratorIds: readonly string[] } | null): boolean {
    return event.dossierId
      ? this.authorization.can(actor, PERMISSIONS.EVENT_DOSSIER_READ, { dossier })
      : this.authorization.can(actor, PERMISSIONS.EVENT_GENERAL_READ, { participantIds: event.participants.map(row => row.userId) });
  }

  /** Modification / deletion right (does NOT imply the right to read): 404 when the actor can neither read nor manage, 403 when only read. */
  private async assertManage(actor: Actor, event: EventRow, db: Prisma.TransactionClient) {
    if (event.dossierId) {
      // 404 when the dossier is not visible, 403 when visible but the actor is not the responsible lawyer / principal.
      await this.authorization.assertOnVisibleDossier(actor, PERMISSIONS.EVENT_DOSSIER_MANAGE, event.dossierId, db);
      return;
    }
    if (this.authorization.can(actor, PERMISSIONS.EVENT_GENERAL_MANAGE, { createdById: event.createdById })) return;
    if (this.canRead(actor, event, null)) throw new ForbiddenException('Action non autorisée.');
    throw new NotFoundException('Événement introuvable.');
  }

  private async attachableDossier(actor: Actor, dossierId: string, db: Prisma.TransactionClient) {
    // Creating / attaching an event to a dossier: principal and assigned users only (404 otherwise).
    await this.authorization.assertOnVisibleDossier(actor, PERMISSIONS.EVENT_DOSSIER_CREATE, dossierId, db);
  }

  private async participants(db: Prisma.TransactionClient, ids: readonly string[] | undefined, creatorId: string) {
    const unique = [...new Set([creatorId, ...(ids ?? [])])];
    if (unique.length > MAX_PARTICIPANTS) throw new BadRequestException('Trop de participants.');
    const users = await db.user.findMany({ where: { id: { in: unique }, active: true }, select: { id: true } });
    if (users.length !== unique.length) throw new BadRequestException('Un ou plusieurs participants sont introuvables ou inactifs.');
    return unique;
  }

  private async serializable<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await this.prisma.$transaction(work, { isolationLevel: 'Serializable' }); }
      catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'P2034') throw error;
        if (attempt === 2) throw new ConflictException('Événement modifié simultanément. Veuillez réessayer.');
      }
    }
    throw new ConflictException('Veuillez réessayer cette opération.');
  }

  async findAll(userId: string, dossierId?: string) {
    const actor = await this.authorization.actor(userId);
    if (dossierId) await this.authorization.assertOnVisibleDossier(actor, PERMISSIONS.EVENT_DOSSIER_READ, dossierId);
    const rows = await this.prisma.evenement.findMany({
      where: { AND: [this.readScope(actor), dossierId ? { dossierId } : {}] },
      orderBy: { start: 'asc' },
      include: INCLUDE,
    });
    return this.withCapabilities(actor, rows);
  }

  /** PERM-05.1 — read / manage decided by the registry for every event of the page (ONE query for all the dossiers involved). */
  private async withCapabilities(actor: Actor, rows: EventRow[]) {
    const contexts = await this.authorization.dossierContexts(rows.map(row => row.dossierId));
    return rows.map(row => ({
      ...row,
      capabilities: this.authorization.eventCapabilities(
        actor, { dossierId: row.dossierId, createdById: row.createdById, participantIds: row.participants.map(p => p.userId) }, row.dossierId ? contexts.get(row.dossierId) : null),
    }));
  }

  async findOne(id: string, userId: string) {
    const actor = await this.authorization.actor(userId);
    const evenement = await this.prisma.evenement.findFirst({ where: { AND: [{ id }, this.readScope(actor)] }, include: INCLUDE });
    if (!evenement) throw new NotFoundException('Événement introuvable.');
    return (await this.withCapabilities(actor, [evenement]))[0];
  }

  private validateDto(dto: CreateEvenementDto | UpdateEvenementDto, update = false) {
    const instance = update ? new UpdateEvenementDto() : new CreateEvenementDto();
    if (!dto || typeof dto !== 'object' || Array.isArray(dto) ||
        validateSync(Object.assign(instance, dto), { whitelist: true, forbidNonWhitelisted: true }).length) {
      throw new BadRequestException('Données de l’événement invalides.');
    }
    if (dto.title !== undefined && !dto.title.trim()) throw new BadRequestException('Le titre est obligatoire.');
  }

  private optionalText(value: string | null | undefined) {
    return value === undefined ? undefined : value?.trim() || null;
  }

  private eventDate(value: string): Date {
    // Legacy API dates without an offset are interpreted as UTC, independently of the server timezone.
    const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value);
    const date = new Date(naive ? value.replace(' ', 'T') + 'Z' : value);
    if (!Number.isFinite(date.getTime())) throw new BadRequestException('Date d’événement invalide.');
    return date;
  }

  private chronology(start: Date, end: Date | null) {
    if (end && end.getTime() < start.getTime()) throw new BadRequestException('La fin de l’événement ne peut pas précéder son début.');
  }

  async create(dto: CreateEvenementDto, createdById: string) {
    this.validateDto(dto);
    const start = this.eventDate(dto.start);
    const end = dto.end ? this.eventDate(dto.end) : null;
    this.chronology(start, end);
    const dossierId = this.optionalText(dto.dossierId) ?? null;
    if (dossierId && dto.participantIds?.length) throw new BadRequestException('Les participants ne s’appliquent pas aux événements liés à un dossier.');
    return this.serializable(async tx => {
      const actor = await this.authorization.actor(createdById, tx);
      if (dossierId) await this.attachableDossier(actor, dossierId, tx);
      else this.authorization.assert(actor, PERMISSIONS.EVENT_GENERAL_CREATE);
      const participantIds = dossierId ? [] : await this.participants(tx, dto.participantIds, actor.id);
      const created = await tx.evenement.create({
        data: {
          title: dto.title,
          description: this.optionalText(dto.description),
          start, end,
          color: this.optionalText(dto.color),
          eventType: dto.eventType,
          location: this.optionalText(dto.location),
          dossierId,
          createdById: actor.id,
          // The creator is always a participant of a general event: otherwise they could not read what they just created.
          participants: { create: participantIds.map(userId => ({ userId })) },
        },
        include: INCLUDE,
      });
      await this.activityLog.log({ userId: actor.id, action: 'EVENEMENT_CREE', entityType: 'Evenement', entityId: created.id, dossierId: dossierId ?? undefined }, tx);
      return created;
    });
  }

  async update(id: string, dto: UpdateEvenementDto, userId: string) {
    this.validateDto(dto, true);
    return this.serializable(async tx => {
      const actor = await this.authorization.actor(userId, tx);
      const current = await tx.evenement.findUnique({ where: { id }, include: INCLUDE });
      if (!current) throw new NotFoundException('Événement introuvable.');
      await this.assertManage(actor, current, tx);
      const start = dto.start === undefined ? current.start : this.eventDate(dto.start);
      const end = dto.end === undefined ? current.end : dto.end === null ? null : this.eventDate(dto.end);
      this.chronology(start, end);
      const target = dto.dossierId === undefined ? current.dossierId : this.optionalText(dto.dossierId) ?? null;
      if (target !== current.dossierId) {
        // Moving: the destination must be authorized too (never a move towards an out-of-scope dossier).
        if (target) await this.attachableDossier(actor, target, tx);
        else this.authorization.assert(actor, PERMISSIONS.EVENT_GENERAL_CREATE);
      }
      if (target && dto.participantIds?.length) throw new BadRequestException('Les participants ne s’appliquent pas aux événements liés à un dossier.');
      const moved = target !== current.dossierId;
      if (target) {
        // A dossier event has no participants: visibility follows the assignment.
        if (moved) await tx.evenementParticipant.deleteMany({ where: { evenementId: id } });
      } else if (dto.participantIds !== undefined || moved) {
        const ids = await this.participants(tx, dto.participantIds ?? (current.dossierId ? [] : current.participants.map(row => row.userId)), current.createdById);
        await tx.evenementParticipant.deleteMany({ where: { evenementId: id } });
        await tx.evenementParticipant.createMany({ data: ids.map(participant => ({ evenementId: id, userId: participant })) });
      }
      const updated = await tx.evenement.update({
        where: { id },
        data: {
          title: dto.title,
          description: this.optionalText(dto.description),
          start: dto.start === undefined ? undefined : start,
          end: dto.end === undefined ? undefined : end,
          color: this.optionalText(dto.color),
          eventType: dto.eventType,
          location: this.optionalText(dto.location),
          dossierId: target,
        },
        include: INCLUDE,
      });
      await this.activityLog.log({ userId: actor.id, action: 'EVENEMENT_MODIFIE', entityType: 'Evenement', entityId: id, dossierId: target ?? undefined }, tx);
      // Modification right ≠ read right: a non-participant who may modify gets an acknowledgement, never the content.
      const dossier = updated.dossierId ? await this.authorization.dossierContext(updated.dossierId, tx) : null;
      return this.canRead(actor, updated, dossier) ? updated : { id: updated.id, success: true };
    });
  }

  async remove(id: string, userId: string) {
    return this.serializable(async tx => {
      const actor = await this.authorization.actor(userId, tx);
      const current = await tx.evenement.findUnique({ where: { id }, include: INCLUDE });
      if (!current) throw new NotFoundException('Événement introuvable.');
      await this.assertManage(actor, current, tx);
      await tx.evenement.delete({ where: { id } });
      await this.activityLog.log({ userId: actor.id, action: 'EVENEMENT_SUPPRIME', entityType: 'Evenement', entityId: id, dossierId: current.dossierId ?? undefined }, tx);
      return { success: true };
    });
  }
}
