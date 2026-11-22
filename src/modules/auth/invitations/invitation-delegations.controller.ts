import { Body, Controller, Get, Header, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { CurrentUser, CurrentUserPayload } from '../../../common/decorators/current-user.decorator';
import { InvitationPrincipalGuard } from './invitation-authorization.guard';
import { GrantInvitationDelegationDto } from './dto/invitation-foundation.dto';
import { InvitationDelegationsService } from './invitation-delegations.service';

@Controller('invitation-delegations')
@UseGuards(InvitationPrincipalGuard)
export class InvitationDelegationsController {
  constructor(private readonly delegations: InvitationDelegationsService) {}
  @Get() @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() actor: CurrentUserPayload) { return this.delegations.list(actor.id); }
  @Post() @Header('Cache-Control', 'private, no-store')
  grant(@CurrentUser() actor: CurrentUserPayload, @Body() dto: GrantInvitationDelegationDto) { return this.delegations.grant(actor.id, dto); }
  @Post(':id/revoke') @HttpCode(200) @Header('Cache-Control', 'private, no-store')
  revoke(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string) { return this.delegations.revoke(actor.id, id); }
}
