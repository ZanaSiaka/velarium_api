import { UseGuards } from '@nestjs/common';
import { FinancialDataGuard } from '../../common/guards/financial-data.guard';
import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import type { LedgerQuery } from '../../common/finance/client-ledger';
import { ClientsService } from './clients.service';
import { CreateClientDto } from './dto/create-client.dto';
import { UpdateClientDto } from './dto/update-client.dto';

@ApiTags('clients')
@ApiBearerAuth()
@Controller('clients')
export class ClientsController {
  constructor(private readonly clientsService: ClientsService) { }

  @Get()
  findAll() {
    return this.clientsService.findAll();
  }
  @UseGuards(FinancialDataGuard)
  @Get(':id/livre-paiements')
  // DEV-08 — filters (dossierId, du, au, type) and backend pagination (limit, offset; 10 by default).
  getLivrePaiements(@Param('id') id: string, @Query() query: LedgerQuery) {
    return this.clientsService.getLivrePaiements(id, query);
  }
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.clientsService.findOne(id);
  }

  @Post()
  create(@Body() dto: CreateClientDto, @CurrentUser() user: CurrentUserPayload) {
    return this.clientsService.create(dto, user.id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateClientDto) {
    return this.clientsService.update(id, dto);
  }
}
