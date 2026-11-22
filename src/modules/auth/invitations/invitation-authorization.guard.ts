import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { InvitationAuthorizationService } from './invitation-authorization.service';
import { invitationReadTransaction } from './invitation-transactions';

// AUTH-02.4.1 — guards evaluate capabilities inside a read snapshot with the shared error mapping:
// schema not migrated / authority not initialized → 503, not a raw 500.
// Each write must still re-check role/scope inside its own Serializable transaction.

@Injectable()
export class InvitationManagerGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService, private readonly authorization: InvitationAuthorizationService) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<{ user?: { id?: string } }>();
    await invitationReadTransaction(this.prisma, tx => this.authorization.capabilities(request.user?.id, tx));
    return true;
  }
}

@Injectable()
export class InvitationPrincipalGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService, private readonly authorization: InvitationAuthorizationService) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<{ user?: { id?: string } }>();
    await invitationReadTransaction(this.prisma, tx => this.authorization.assertPrincipal(request.user?.id, tx));
    return true;
  }
}
