import { Injectable } from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';
import { Prisma } from '../../../generated/prisma/client';

/**
 * Append-only WRITER of the activity journal. PERM-03.4: reading is a different responsibility with its own mandatory
 * authorization (ActivityJournalService); this service never reads, updates or deletes an entry, so bare
 * `new ActivityLogService(prisma)` constructions (business transactions, tests) carry no authorization concern.
 * Secrets, passwords, one-time codes, tokens and storage keys must NEVER be passed in `metadata`.
 */
@Injectable()
export class ActivityLogService {
  constructor(private readonly prisma: PrismaService) {}

  log(params: {
    userId: string;
    action: string;
    entityType: string;
    entityId: string;
    dossierId?: string;
    metadata?: Record<string, unknown>;
  }, db: Pick<Prisma.TransactionClient, 'activityLog'> = this.prisma) {
    return db.activityLog.create({
      data: {
        userId: params.userId,
        action: params.action,
        entityType: params.entityType,
        entityId: params.entityId,
        dossierId: params.dossierId,
        metadata: params.metadata as Prisma.InputJsonValue | undefined,
      },
    });
  }
}
