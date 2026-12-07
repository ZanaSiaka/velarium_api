import { FinancialReceiptGuard } from '../../common/guards/financial-data.guard';
import {
    Module,
} from '@nestjs/common';

import {
    PrismaModule,
} from '../../prisma/prisma.module';
import { AuthorizationModule } from '../../common/authorization/authorization.module';

import {
    RecusController,
} from './recus.controller';

import {
    RecusService,
} from './recus.service';

@Module({
    imports: [
        PrismaModule,
        // PERM-03.3 — central authorization: receipts follow the dossier assignments (secretariat: its own opening-fee receipts only).
        AuthorizationModule,
    ],

    controllers: [
        RecusController,
    ],

    providers: [FinancialReceiptGuard,
        RecusService,
    ],

    exports: [
        RecusService,
    ],
})
export class RecusModule { }
