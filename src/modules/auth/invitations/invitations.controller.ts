import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, CurrentUserPayload } from '../../../common/decorators/current-user.decorator';
import { Public } from '../../../common/decorators/public.decorator';
import { AuthRateLimit, AuthRateLimitGuard } from '../auth-rate-limit.guard';
import { InvitationManagerGuard } from './invitation-authorization.guard';
import { InvitationAuthorizationService } from './invitation-authorization.service';
import { InvitationDraftDto } from './dto/invitation-foundation.dto';
import { ActivateInvitationDto, InvitationListQueryDto, ValidateInvitationActivationDto } from './dto/invitation-lifecycle.dto';
import { InvitationsService } from './invitations.service';

/** Declared in the dormant module ONLY. No current application route is exposed. */
@Controller('invitations')
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService, private readonly authorization: InvitationAuthorizationService) {}

  @Post() @UseGuards(InvitationManagerGuard, AuthRateLimitGuard)
  @AuthRateLimit({ action: 'invitation-create', windowMs: 300000, ip: 30, identity: 10 })
  @Header('Cache-Control', 'private, no-store')
  create(@CurrentUser() actor: CurrentUserPayload, @Body() dto: InvitationDraftDto) { return this.invitations.create(actor.id, dto); }

  @Get() @UseGuards(InvitationManagerGuard) @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() actor: CurrentUserPayload, @Query() query: InvitationListQueryDto) { return this.invitations.list(actor.id, query); }

  /**
   * AUTH-02.4.1 — the caller's OWN capabilities. JWT only (global guard): an authenticated user
   * without authority receives kind NONE (200). Uninitialized authority / schema → 503, never NONE.
   * Declared BEFORE ':id' so that "capabilities" is never captured as an invitation id.
   */
  @Get('capabilities') @Header('Cache-Control', 'private, no-store')
  capabilities(@CurrentUser() actor: CurrentUserPayload) { return this.authorization.describeCapabilities(actor?.id); }

  @Get(':id') @UseGuards(InvitationManagerGuard) @Header('Cache-Control', 'private, no-store')
  detail(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string) { return this.invitations.detail(actor.id, id); }

  @Post(':id/revoke') @HttpCode(200) @UseGuards(InvitationManagerGuard, AuthRateLimitGuard)
  @AuthRateLimit({ action: 'invitation-revoke', windowMs: 300000, ip: 30, identity: 10 })
  @Header('Cache-Control', 'private, no-store')
  revoke(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string) { return this.invitations.revoke(actor.id, id); }

  @Post(':id/resend') @UseGuards(InvitationManagerGuard, AuthRateLimitGuard)
  @AuthRateLimit({ action: 'invitation-resend', windowMs: 300000, ip: 20, identity: 5 })
  @Header('Cache-Control', 'private, no-store')
  resend(@CurrentUser() actor: CurrentUserPayload, @Param('id') id: string) { return this.invitations.resend(actor.id, id); }

  @Public() @Post('activation/validate') @HttpCode(200) @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit({ action: 'invitation-validate', windowMs: 300000, ip: 20, identity: 10 })
  @Header('Cache-Control', 'private, no-store')
  validate(@Body() dto: ValidateInvitationActivationDto) { return this.invitations.validateActivation(dto); }

  @Public() @Post('activation/complete') @HttpCode(200) @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit({ action: 'invitation-activate', windowMs: 300000, ip: 20, identity: 10 })
  @Header('Cache-Control', 'private, no-store')
  activate(@Body() dto: ActivateInvitationDto) { return this.invitations.activate(dto); }
}
