import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { AuthorizationService } from '../authorization/authorization.service';
import { PERMISSIONS } from '../authorization/permissions';

/**
 * Coarse first gate on endpoints that return financial data: an ACTIVE account (loaded from the database, never from the
 * token) that holds some financial right — principal, accountant or a lawyer (assigned dossiers). It grants NOTHING by itself:
 * every service decides on the actor, the resource and the dossier assignments (AuthorizationService). PERM-03.4: the decision
 * comes ONLY from the central foundation; there is no role list kept here.
 */
@Injectable()
export class FinancialDataGuard implements CanActivate {
  constructor(private readonly authorization: AuthorizationService) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest();
    const actor = await this.authorization.actor(request.user?.id);
    if (!this.authorization.holds(actor, PERMISSIONS.INVOICE_READ) && !this.authorization.holds(actor, PERMISSIONS.FINANCE_MOVEMENT_READ)) {
      throw new ForbiddenException('Accès aux informations financières refusé.');
    }
    context.switchToHttp().getResponse().setHeader('Cache-Control', 'private, no-store');
    return true;
  }
}

/**
 * Receipts only: same as FinancialDataGuard plus the secretariat, which may reach ONLY the opening-fee receipt it issued
 * (the service restricts the rows; this guard grants nothing else).
 */
@Injectable()
export class FinancialReceiptGuard implements CanActivate {
  constructor(private readonly authorization: AuthorizationService) {}
  async canActivate(context: ExecutionContext) {
    const actor = await this.authorization.actor(context.switchToHttp().getRequest().user?.id);
    if (!this.authorization.holds(actor, PERMISSIONS.RECEIPT_READ) && !this.authorization.holds(actor, PERMISSIONS.FINANCE_OPENING_RECEIPT_READ)) {
      throw new ForbiddenException('Accès aux informations financières refusé.');
    }
    context.switchToHttp().getResponse().setHeader('Cache-Control', 'private, no-store');
    return true;
  }
}
