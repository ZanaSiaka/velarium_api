import { Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import { NotificationsService } from './notifications.service';

/**
 * DEV-02 — notifications of the authenticated user ONLY (the user id always comes from the token, never
 * from the request). Static routes are declared before ':id'. Any authenticated role may use them: each
 * user reads and updates exclusively their own notifications.
 */
@ApiTags('notifications')
@ApiBearerAuth()
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  /** Latest notifications of the caller + unread counter. `nonLues=true`: unread only. `limite`: 1–50. */
  @Get()
  list(@CurrentUser() user: CurrentUserPayload, @Query('limite') limite?: string, @Query('nonLues') nonLues?: string) {
    return this.notifications.list(user.id, { limit: limite && /^\d{1,3}$/.test(limite) ? Number(limite) : undefined, nonLuesSeulement: nonLues === 'true' });
  }

  /** Light polling endpoint of the bell. */
  @Get('non-lues/compteur')
  async unreadCount(@CurrentUser() user: CurrentUserPayload) {
    return { nonLues: await this.notifications.countUnread(user.id) };
  }

  /** Marks every unread notification of the caller as read. */
  @Post('lire-toutes')
  @HttpCode(200)
  markAllRead(@CurrentUser() user: CurrentUserPayload) {
    return this.notifications.markAllRead(user.id);
  }

  /** Marks one notification of the caller as read (404 for a missing one OR another user's). */
  @Patch(':id/lue')
  markRead(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string) {
    return this.notifications.markRead(user.id, id);
  }
}
