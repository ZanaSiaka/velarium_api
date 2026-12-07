import {
    Module,
} from '@nestjs/common';

import {
    FinanceController,
} from './finance.controller';

import {
    FinanceService,
} from './finance.service';


import {
    FinanceAttachmentsService,
} from './finance-attachments.service';

import {
    PrismaModule,
} from '../../prisma/prisma.module';

import {
    ActivityLogModule,
} from '../activity-log/activity-log.module';

import {
    S3Module,
} from '../../common/s3/s3.module';
import { InvitationAuthorityCoreModule } from '../auth/invitations/invitation-authority-core.module';
import { AuthorizationModule } from '../../common/authorization/authorization.module';
import { FinanceCancellationService } from './finance-cancellation.service';
import { FinanceCancellationPermissionService } from './finance-cancellation-permission.service';

@Module({
    imports: [
        PrismaModule,

        ActivityLogModule,

        /**
         * Fournit le S3Service déjà utilisé
         * par le module Documents.
         *
         * On réutilise donc exactement
         * la même infrastructure Cloudflare R2.
         */
        S3Module,

        // FINANCE F04.2 — read-only use of the AUTH-02 principal (InvitationAuthorizationService).
        InvitationAuthorityCoreModule,

        // PERM-03.3 — central authorization (actor, principal, dossier assignments).
        AuthorizationModule,
    ],

    controllers: [
        FinanceController,
    ],

    providers: [
        FinanceService,

        FinanceAttachmentsService,

        FinanceCancellationService,

        FinanceCancellationPermissionService,
    ],

    exports: [
        FinanceService,

        FinanceAttachmentsService,
    ],
})
export class FinanceModule { }