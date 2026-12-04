import {
    Body,
    Controller,
    Delete,
    Get,
    Logger,
    NotFoundException,
    BadRequestException,
    Param,
    Patch,
    Post,
    Query,
    Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
    CurrentUser,
    CurrentUserPayload,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { webOrigin } from '../../config/hosting';
import { GoogleCalendarEventWriteDto } from './dto/google-calendar-event-write.dto';
import { GoogleCalendarEventsQueryDto } from './dto/google-calendar-events-query.dto';
import { GoogleCalendarService } from './google-calendar.service';


@ApiTags('google-calendar')
@Controller('google-calendar')
export class GoogleCalendarController {
    private readonly logger = new Logger(GoogleCalendarController.name);

    constructor(private readonly googleCalendarService: GoogleCalendarService) { }

    @Get('connect')
    @ApiBearerAuth()
    @ApiOperation({ summary: "Obtenir l'URL de connexion Google Calendar" })
    connect(@CurrentUser() user: CurrentUserPayload) {
        return this.googleCalendarService.getConnectUrl(user.id);
    }

    @Get('callback')
    @Public()
    @ApiOperation({ summary: 'Terminer la connexion OAuth Google Calendar' })
    async callback(
        @Query('code') code: string | undefined,
        @Query('state') state: string | undefined,
        @Res() response: Response,
    ) {
        // DEPLOY-02 — the return address comes from WEB_URL (never a hard-coded domain); without it nothing is redirected.
        const origin = webOrigin();
        if (!origin) { response.status(503).json({ message: 'Adresse de retour de l’application non configurée (WEB_URL).' }); return; }
        const redirectUrl = new URL('/settings/integrations', origin);
        try {
            await this.googleCalendarService.handleCallback(code, state);
            redirectUrl.searchParams.set('googleCalendar', 'connected');
        } catch (error) {
            this.logger.error(
                'Google Calendar OAuth callback failed',
                error instanceof Error ? error.stack : error,
            );
            if (error instanceof NotFoundException) {
                redirectUrl.searchParams.set('googleCalendar', 'user_inactive');
            } else if (error instanceof BadRequestException) {
                redirectUrl.searchParams.set('googleCalendar', 'oauth_failed');
            } else {
                redirectUrl.searchParams.set('googleCalendar', 'error');
            }
        }
        response.redirect(redirectUrl.toString());
    }

    @Get('status')
    @ApiBearerAuth()
    @ApiOperation({ summary: 'Consulter le statut de connexion Google Calendar' })
    getStatus(@CurrentUser() user: CurrentUserPayload) {
        return this.googleCalendarService.getStatus(user.id);
    }

    @Get('events')
    @ApiBearerAuth()
    @ApiOperation({
        summary: 'Lister les événements Google Calendar synchronisés',
    })
    getEvents(
        @CurrentUser() user: CurrentUserPayload,
        @Query() query: GoogleCalendarEventsQueryDto,
    ) {
        return this.googleCalendarService.getEvents(user.id, query);
    }

    @Post('events')
    @ApiBearerAuth()
    @ApiOperation({ summary: 'Créer un événement Google Calendar' })
    createEvent(
        @CurrentUser() user: CurrentUserPayload,
        @Body() dto: GoogleCalendarEventWriteDto,
    ) {
        return this.googleCalendarService.createEvent(user.id, dto);
    }

    @Patch('events/:googleEventId')
    @ApiBearerAuth()
    @ApiOperation({ summary: 'Mettre à jour un événement Google Calendar' })
    updateEvent(
        @CurrentUser() user: CurrentUserPayload,
        @Param('googleEventId') googleEventId: string,
        @Body() dto: GoogleCalendarEventWriteDto,
    ) {
        return this.googleCalendarService.updateEvent(
            user.id,
            googleEventId,
            dto,
        );
    }

    @Delete('events/:googleEventId')
    @ApiBearerAuth()
    @ApiOperation({ summary: 'Supprimer un événement Google Calendar' })
    deleteEvent(
        @CurrentUser() user: CurrentUserPayload,
        @Param('googleEventId') googleEventId: string,
    ) {
        return this.googleCalendarService.deleteEvent(user.id, googleEventId);
    }

    @Post('sync')
    @ApiBearerAuth()
    @ApiOperation({ summary: 'Synchroniser Google Calendar' })
    sync(@CurrentUser() user: CurrentUserPayload) {
        return this.googleCalendarService.syncForUser(user.id).then((result) => ({
            success: true,
            ...result,
        }));
    }

    @Delete('disconnect')
    @ApiBearerAuth()
    @ApiOperation({ summary: 'Révoquer et supprimer le cache Google Calendar' })
    disconnect(@CurrentUser() user: CurrentUserPayload) {
        return this.googleCalendarService.disconnect(user.id);
    }
}
