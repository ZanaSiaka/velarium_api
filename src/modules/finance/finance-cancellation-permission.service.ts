import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Prisma, Role } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { PERMISSIONS } from '../../common/authorization/permissions';

export type CancellationPermissionReason =
  'INACTIF' | 'SANS_ACCES_FINANCE' | 'NON_HABILITE';
export type CancellationPermission = Readonly<{
  allowed: boolean;
  reason: CancellationPermissionReason | null;
}>;

/**
 * FINANCE F04.2 / PERM-03.4 — `canCancelFinancialOperation`, decided server-side only and now UNIFIED with the central
 * authorization foundation (PERM-03.1): the decision is the permission FINANCE_CANCEL (principal lawyer + accountant), read
 * from the database. There is no second source of truth any more (no direct InvitationAuthorizationService call, no role
 * list kept here). Reasons are kept for the existing messages only. Fail-closed: any unknown or inactive actor is refused.
 */
@Injectable()
export class FinanceCancellationPermissionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: AuthorizationService,
  ) {}

  async evaluate(
    actorId: string | undefined,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<CancellationPermission> {
    if (!actorId) return { allowed: false, reason: 'INACTIF' };
    let actor;
    try { actor = await this.authorization.actor(actorId, db); }
    catch (error) {
      if (error instanceof UnauthorizedException) return { allowed: false, reason: 'INACTIF' };
      throw error;
    }
    if (this.authorization.can(actor, PERMISSIONS.FINANCE_CANCEL)) return { allowed: true, reason: null };
    // Reason only refines the message: a profile that never holds any financial right vs a profile that holds some.
    return actor.role === Role.AVOCAT || actor.role === Role.COMPTABLE
      ? { allowed: false, reason: 'NON_HABILITE' }
      : { allowed: false, reason: 'SANS_ACCES_FINANCE' };
  }

  async require(
    actorId: string | undefined,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    const permission = await this.evaluate(actorId, db);
    if (!permission.allowed)
      throw new ForbiddenException(
        CANCELLATION_PERMISSION_MESSAGES[permission.reason!],
      );
  }
}

export const CANCELLATION_PERMISSION_MESSAGES: Readonly<
  Record<CancellationPermissionReason, string>
> = {
  INACTIF: 'Compte absent ou inactif.',
  SANS_ACCES_FINANCE:
    'Annulation financière non autorisée : votre rôle ne donne pas accès à Finance.',
  NON_HABILITE:
    'Annulation financière réservée au rôle COMPTABLE et au responsable principal.',
};
