import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NewNotification, NotificationView } from './notification.contracts';
import { NotificationEmailService } from './notification-email.service';

export const NOTIFICATION_LIST_MAX = 50;
export const NOTIFICATION_LIST_DEFAULT = 20;

const VIEW_SELECT = {
  id: true, type: true, titre: true, message: true, lien: true, entiteType: true, entiteId: true, luLe: true, createdAt: true,
  auteur: { select: { id: true, name: true } },
} satisfies Prisma.NotificationSelect;

/**
 * DEV-02 — persistent in-app notifications. STRICT confidentiality: every read and write is filtered by
 * the authenticated recipient (`destinataireId`); a notification of another user is indistinguishable
 * from a missing one (404), so ids cannot be probed.
 */
@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService, @Optional() private readonly email?: NotificationEmailService) {}

  /** Optional clock override (tests). Default: the clock of the e-mail sender. */
  clock?: () => Date;

  /**
   * Writes the notification INSIDE the caller's transaction (so it exists only if the business operation
   * commits). Idempotent on `dedupeKey`: a second call for the same event creates nothing and returns
   * `created: false`. When an e-mail is requested the outbox row is created in the same statement
   * (EN_ATTENTE, due now): the send itself happens after the commit (see `scheduleEmail`).
   */
  async createInTransaction(tx: Prisma.TransactionClient, input: NewNotification, now?: Date): Promise<{ id: string | null; created: boolean }> {
    // Same clock as the e-mail sender: a row is due exactly when the sender's clock says so.
    const dueAt = now ?? this.clock?.() ?? this.email?.clock() ?? new Date();
    const rows = await tx.notification.createManyAndReturn({
      data: [{
        destinataireId: input.destinataireId, auteurId: input.auteurId, type: input.type,
        titre: input.titre.slice(0, 200), message: input.message.slice(0, 500), lien: input.lien,
        entiteType: input.entiteType, entiteId: input.entiteId, dedupeKey: input.dedupeKey,
        ...(input.email
          ? { emailStatut: 'EN_ATTENTE' as const, emailVariables: input.email.variables, emailProchaineTentativeLe: dueAt }
          : {}),
      }],
      skipDuplicates: true,
      select: { id: true },
    });
    return rows.length ? { id: rows[0].id, created: true } : { id: null, created: false };
  }

  /** After the COMMIT of the business transaction: asynchronous, never awaited by the caller, never throws. */
  scheduleEmail(ids: readonly (string | null)[]): void {
    const list = ids.filter((id): id is string => typeof id === 'string');
    if (list.length) this.email?.schedule(list);
  }

  async list(userId: string, options: { limit?: number; nonLuesSeulement?: boolean } = {}): Promise<{ items: NotificationView[]; nonLues: number }> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? NOTIFICATION_LIST_DEFAULT) || NOTIFICATION_LIST_DEFAULT, 1), NOTIFICATION_LIST_MAX);
    const [items, nonLues] = await Promise.all([
      this.prisma.notification.findMany({
        where: { destinataireId: userId, ...(options.nonLuesSeulement ? { luLe: null } : {}) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit, select: VIEW_SELECT,
      }),
      this.countUnread(userId),
    ]);
    return { items, nonLues };
  }

  countUnread(userId: string): Promise<number> {
    return this.prisma.notification.count({ where: { destinataireId: userId, luLe: null } });
  }

  /** Marks ONE notification of the caller as read (idempotent: the first reading date is kept). */
  async markRead(userId: string, id: string): Promise<{ id: string; luLe: Date; nonLues: number }> {
    const owned = await this.prisma.notification.findFirst({ where: { id, destinataireId: userId }, select: { id: true, luLe: true } });
    if (!owned) throw new NotFoundException('Notification introuvable.');
    // Guarded update: concurrent readings keep the earliest date; nothing can be un-read.
    await this.prisma.notification.updateMany({ where: { id, destinataireId: userId, luLe: null }, data: { luLe: new Date() } });
    const row = await this.prisma.notification.findFirstOrThrow({ where: { id, destinataireId: userId }, select: { id: true, luLe: true } });
    return { id: row.id, luLe: row.luLe as Date, nonLues: await this.countUnread(userId) };
  }

  /** Marks every unread notification of the caller as read; other users are never touched. */
  async markAllRead(userId: string): Promise<{ marquees: number; nonLues: number }> {
    const result = await this.prisma.notification.updateMany({ where: { destinataireId: userId, luLe: null }, data: { luLe: new Date() } });
    return { marquees: result.count, nonLues: await this.countUnread(userId) };
  }
}
