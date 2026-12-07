import { Controller, Get, Header, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { ActivityJournalService } from './activity-journal.service';
import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import { ActivityLogQueryDto, DossierHistoryQueryDto, ExportQueryDto } from './dto/dossier-history-query.dto';

// PERM-03.4 — no @Roles: every route decides on the actor read from the database (AuthorizationService).
@ApiTags('activity-log')
@ApiBearerAuth()
@Controller('activity-logs')
export class ActivityLogController {
  constructor(private readonly journal: ActivityJournalService) {}

  /** General journal — principal only. */
  @Get()
  @Header('Cache-Control', 'private, no-store')
  findAll(@CurrentUser() user: CurrentUserPayload, @Query() query: ActivityLogQueryDto) {
    return this.journal.findAll(user.id, query);
  }

  /** Personal history — every user, within his current permissions. */
  @Get('me')
  @Header('Cache-Control', 'private, no-store')
  findPersonal(@CurrentUser() user: CurrentUserPayload, @Query() query: DossierHistoryQueryDto) {
    return this.journal.findPersonal(user.id, query);
  }

  /** Financial journal — principal and accountant globally, lawyers on assigned dossiers. */
  @Get('finance')
  @Header('Cache-Control', 'private, no-store')
  findFinance(@CurrentUser() user: CurrentUserPayload, @Query() query: ActivityLogQueryDto) {
    return this.journal.findFinance(user.id, query);
  }

  /** Security and administration journal — principal only. */
  @Get('security')
  @Header('Cache-Control', 'private, no-store')
  findSecurity(@CurrentUser() user: CurrentUserPayload, @Query() query: ActivityLogQueryDto) {
    return this.journal.findSecurity(user.id, query);
  }

  /** Export of the general journal — principal only. */
  @Get('export')
  @Header('Cache-Control', 'private, no-store')
  export(@CurrentUser() user: CurrentUserPayload, @Query() query: ExportQueryDto) {
    return this.journal.exportGeneral(user.id, query);
  }
}
