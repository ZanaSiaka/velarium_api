import {
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, Role } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { InvitationAuthorizationService } from '../auth/invitations/invitation-authorization.service';
import { FinancePermissionService } from './finance-permission.service';

export type CancellationPermissionReason =
  'INACTIF' | 'SANS_ACCES_FINANCE' | 'NON_HABILITE';
export type CancellationPermission = Readonly<{
  allowed: boolean;
  reason: CancellationPermissionReason | null;
}>;

/**
 * FINANCE F04.2 — `canCancelFinancialOperation`, decided server-side only (decision D2):
 *   active account
 *   AND a role with Finance access (FinancePermissionService.canViewFinance)
 *   AND (role COMPTABLE  OR  principal responsible designated by AUTH-02).
 * General Finance access is NOT a cancellation right: an ordinary AVOCAT is refused. AUTH-02
 * delegates get nothing from their delegation. AUTH-02 is only READ, through its existing service:
 * an uninitialised or inoperative authority (principal inactive or no longer AVOCAT → 503 in
 * AUTH-02) means "not principal" here; any other error (database, serialization) is rethrown so
 * the enclosing financial transaction can retry.
 */
@Injectable()
export class FinanceCancellationPermissionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly finance: FinancePermissionService,
    private readonly invitations: InvitationAuthorizationService,
  ) {}

  async evaluate(
    actorId: string | undefined,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<CancellationPermission> {
    if (!actorId) return { allowed: false, reason: 'INACTIF' };
    const actor = await db.user.findUnique({
      where: { id: actorId },
      select: { active: true, role: true },
    });
    if (!actor?.active) return { allowed: false, reason: 'INACTIF' };
    if (!this.finance.canViewFinance(actor.role))
      return { allowed: false, reason: 'SANS_ACCES_FINANCE' };
    if (actor.role === Role.COMPTABLE) return { allowed: true, reason: null };
    return (await this.isPrincipal(actorId, db))
      ? { allowed: true, reason: null }
      : { allowed: false, reason: 'NON_HABILITE' };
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

  private async isPrincipal(
    actorId: string,
    db: Prisma.TransactionClient | PrismaService,
  ): Promise<boolean> {
    try {
      return (
        (await this.invitations.capabilities(actorId, db)).kind === 'PRINCIPAL'
      );
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof ServiceUnavailableException ||
        error instanceof UnauthorizedException
      )
        return false;
      throw error;
    }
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
