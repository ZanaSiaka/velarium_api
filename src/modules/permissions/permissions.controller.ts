import { Controller, Get, Header } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import { PermissionsContractService } from './permissions.service';

// No @Roles: the contract is computed for the caller from the database. It adapts the interface; it never grants anything.
@ApiTags('permissions')
@ApiBearerAuth()
@Controller('permissions')
export class PermissionsController {
  constructor(private readonly contract: PermissionsContractService) {}

  @Get('me')
  @Header('Cache-Control', 'private, no-store')
  me(@CurrentUser() user: CurrentUserPayload) {
    return this.contract.describe(user.id);
  }
}
