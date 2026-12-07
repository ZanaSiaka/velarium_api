import { CreateDossierExpenseDto } from './dto/create-dossier-expense.dto';
import {
    Body,
    Headers,
    Header,
    DefaultValuePipe,
    ParseBoolPipe,
    Controller,
    Delete,
    Get,
    Param,
    Patch,
    Post,
    Query,
} from '@nestjs/common';

import {
    ApiBearerAuth,
    ApiTags,
} from '@nestjs/swagger';

import {
    CurrentUser,
    CurrentUserPayload,
} from '../../common/decorators/current-user.decorator';

import {
    FinanceService,
} from './finance.service';
import { FinanceCancellationService } from './finance-cancellation.service';
import { FinanceCancellationPermissionService } from './finance-cancellation-permission.service';
import { CreateAnnulationDto } from './dto/create-annulation.dto';

import {
    FinanceAttachmentsService,
} from './finance-attachments.service';

import {
    CreateCaisseDto,
} from './dto/create-caisse.dto';

import {
    UpdateCaisseDto,
} from './dto/update-caisse.dto';

import {
    CreateMouvementDto,
} from './dto/create-mouvement.dto';

import {
    PresignFinanceAttachmentDto,
} from './dto/presign-finance-attachment.dto';

import {
    CreateFinanceAttachmentDto,
} from './dto/create-finance-attachment.dto';

@ApiTags('finance')
@ApiBearerAuth()
@Controller('finance')
export class FinanceController {
    constructor(
        private readonly financeService:
            FinanceService,

        private readonly financeAttachmentsService:
            FinanceAttachmentsService,
        private readonly cancellations: FinanceCancellationService,
        private readonly cancellationPermissions: FinanceCancellationPermissionService,
    ) { }

    @Get('permissions')
    @Header('Cache-Control', 'private, no-store')
    async getPermissions(@CurrentUser() user: CurrentUserPayload) {
        // FINANCE F04.2 — the cancellation right is evaluated from the database (role, active,
        // AUTH-02 principal), never inferred from general Finance access.
        const cancellation = await this.cancellationPermissions.evaluate(user.id);
        // PERM-03.3 — the contract is computed from the database (account, principal designation, role), never from the token:
        // global rights for the principal and the accountant, `portee` = DOSSIERS_AFFECTES for ordinary lawyers, etc.
        return { ...(await this.financeService.permissionsContract(user.id)), canCancelFinancialOperation: cancellation.allowed };
    }

    // ============================================================
    // SÉLECTEURS MINIMAUX (PERM-03.3) — jamais de solde ni de donnée juridique
    // ============================================================

    /** Accounts usable for one operation: id, libellé, type, compatible methods. `operation` = PAIEMENT_FACTURE | PROVISION | DEPENSE_DOSSIER | FRAIS_OUVERTURE_DOSSIER. */
    @Get('comptes/selection')
    @Header('Cache-Control', 'private, no-store')
    selectAccounts(@CurrentUser() user: CurrentUserPayload, @Query('operation') operation?: string, @Query('moyen') moyen?: string) {
        return this.financeService.selectAccounts(user.id, operation, moyen);
    }

    /** Dossiers usable for one financial action: id, reference, clientNom. `action` = FACTURE | PAIEMENT | PROVISION | DEPENSE. */
    @Get('dossiers/selection')
    @Header('Cache-Control', 'private, no-store')
    selectDossiers(@CurrentUser() user: CurrentUserPayload, @Query('action') action?: string, @Query('q') q?: string, @Query('limit') limit?: string) {
        return this.financeService.selectDossiers(user.id, action, q, limit);
    }

    // ============================================================
    // ANNULATIONS (FINANCE F04.2 — contre-passation)
    // ============================================================

    @Get('annulations/apercu')
    @Header('Cache-Control', 'private, no-store')
    previewCancellation(@Query('cible') cible: string, @Query('id') id: string, @CurrentUser() user: CurrentUserPayload) {
        return this.cancellations.preview(cible, id, user.id);
    }

    @Post('annulations')
    @Header('Cache-Control', 'private, no-store')
    cancel(@Body() dto: CreateAnnulationDto, @CurrentUser() user: CurrentUserPayload, @Headers('idempotency-key') requestKey?: string) {
        return this.cancellations.cancel(dto, user.id, requestKey);
    }

    @Get('annulations')
    @Header('Cache-Control', 'private, no-store')
    listCancellations(
        @CurrentUser() user: CurrentUserPayload,
        @Query('dossierId') dossierId?: string,
        @Query('auteurId') auteurId?: string,
        @Query('du') du?: string,
        @Query('au') au?: string,
        @Query('limit') limit?: string,
    ) {
        return this.cancellations.list(user.id, { dossierId, auteurId, du, au, limit });
    }

    // ============================================================
    // DASHBOARD
    // ============================================================

    @Get('dashboard')
    getDashboard(
        @CurrentUser()
        user:
            CurrentUserPayload,
    ) {
        return this.financeService.getDashboard(
            user.role,
            user.id,
        );
    }

    // ============================================================
    // CAISSES
    // ============================================================

    @Get('caisses')
    findCaisses(
        @CurrentUser()
        user:
            CurrentUserPayload,
    ) {
        return this.financeService.findCaisses(
            user.role,
            user.id,
        );
    }

    @Get('caisses/:id')
    findCaisse(
        @Param('id')
        id:
            string,

        @CurrentUser()
        user:
            CurrentUserPayload,
    ) {
        // DEV-12 — the account sheet carries the first page of movements (10); the rest comes from GET /finance/mouvements?caisseId=.
        return this.financeService.findCaisse(
            id,
            user.role,
            undefined,
            { movementsLimit: 10 },
            user.id,
        );
    }

    @Post('caisses')
    createCaisse(
        @Body()
        dto:
            CreateCaisseDto,

        @CurrentUser()
        user:
            CurrentUserPayload,

        // FINANCE F04.7.1c.1 — required (UUID v4): one key = one account creation intention.
        @Headers('idempotency-key') requestKey?: string,
    ) {
        return this.financeService.createCaisse(
            dto,
            user.id,
            user.role,
            requestKey,
        );
    }

    @Patch('caisses/:id')
    updateCaisse(
        @Param('id')
        id:
            string,

        @Body()
        dto:
            UpdateCaisseDto,

        @CurrentUser()
        user:
            CurrentUserPayload,
    ) {
        return this.financeService.updateCaisse(
            id,
            dto,
            user.id,
            user.role,
        );
    }

    @Delete('caisses/:id')
    deleteCaisse(
        @Param('id')
        id:
            string,

        @CurrentUser()
        user:
            CurrentUserPayload,
    ) {
        return this.financeService.deleteCaisse(
            id,
            user.id,
            user.role,
        );
    }

    // ============================================================
    // MOUVEMENTS
    // ============================================================

    @Get('mouvements')
    findMouvements(
        @CurrentUser()
        user:
            CurrentUserPayload,

        @Query('caisseId')
        caisseId?:
            string,

        @Query('dossierId')
        dossierId?:
            string,

        @Query('type')
        type?:
            | 'ENTREE'
            | 'SORTIE'
            | 'TRANSFERT',

        @Query('dateDebut')
        dateDebut?:
            string,

        @Query('dateFin')
        dateFin?:
            string,

        @Query('categorie') categorie?: string,
        @Query('avecTotaux', new DefaultValuePipe(false), ParseBoolPipe) avecTotaux?: boolean,
        // DEV-12 — search, status and keyset pagination (10 by default).
        @Query('q') q?: string,
        @Query('statut') statut?: string,
        @Query('ordre') ordre?: string,
        @Query('limit') limit?: string,
        @Query('cursor') cursor?: string,
    ) {
        return this.financeService.findMouvements(
            user.role,
            {
                caisseId,
                dossierId,
                type,
                dateDebut,
                dateFin,
                categorie,
                avecTotaux,
                q,
                ordre: ordre as 'asc' | 'desc' | undefined,
                statut: statut as 'EN_VIGUEUR' | 'ANNULE' | 'CONTRE_PASSATION' | undefined,
                page: { limit, cursor },
            },
            user.id,
        );
    }

    @Get('comptes-depenses')
    @Header('Cache-Control', 'private, no-store')
    listDossierExpenseAccounts(@CurrentUser() user: CurrentUserPayload) {
        return this.financeService.listDossierExpenseAccounts(user.role, user.id);
    }

    @Post('dossiers/:dossierId/depenses')
    createDossierExpense(
        @Param('dossierId') dossierId: string,
        @Body() dto: CreateDossierExpenseDto,
        @CurrentUser() user: CurrentUserPayload,
        @Headers('idempotency-key') requestKey?: string,
    ) {
        return this.financeService.createDossierExpense(dossierId, dto, user.id, user.role, requestKey);
    }

    // FINANCE F03 — Idempotency-Key (UUID v4) required; see common/finance/idempotency.ts.
    @Post('mouvements')
    @Header('Cache-Control', 'private, no-store')
    createMouvement(
        @Body()
        dto:
            CreateMouvementDto,

        @CurrentUser()
        user:
            CurrentUserPayload,

        @Headers('idempotency-key') requestKey?: string,
    ) {
        return this.financeService.createManualMouvement(
            dto,
            user.id,
            user.role,
            requestKey,
        );
    }

    // ============================================================
    // PIECES JOINTES FINANCE
    // ============================================================

    /**
     * Génère une URL présignée permettant au navigateur
     * d'envoyer directement le fichier vers Cloudflare R2.
     *
     * Selon FinancePermissionService.
     */
    @Post(
        'mouvements/:mouvementId/pieces-jointes/presign',
    )
    presignFinanceAttachment(
        @Param('mouvementId')
        mouvementId:
            string,

        @Body()
        dto:
            PresignFinanceAttachmentDto,

        @CurrentUser()
        user:
            CurrentUserPayload,
    ) {
        return this.financeAttachmentsService.presignUpload(
            mouvementId,
            dto,
            user.role,
            user.id,
        );
    }

    /**
     * Retourne les justificatifs d'un mouvement.
     *
     * AVOCAT + COMPTABLE.
     */
    @Get(
        'mouvements/:mouvementId/pieces-jointes',
    )
    @Header('Cache-Control', 'private, no-store')
    findFinanceAttachments(
        @Param('mouvementId')
        mouvementId:
            string,

        @CurrentUser()
        user:
            CurrentUserPayload,
    ) {
        return this.financeAttachmentsService.findAll(
            mouvementId,
            user.role,
            user.id,
        );
    }

    /**
     * Enregistre en base les métadonnées d'un fichier
     * déjà envoyé dans R2.
     *
     * Selon FinancePermissionService.
     */
    @Post(
        'mouvements/:mouvementId/pieces-jointes',
    )
    createFinanceAttachment(
        @Param('mouvementId')
        mouvementId:
            string,

        @Body()
        dto:
            CreateFinanceAttachmentDto,

        @CurrentUser()
        user:
            CurrentUserPayload,
    ) {
        return this.financeAttachmentsService.create(
            mouvementId,
            dto,
            user.id,
            user.role,
        );
    }

    /**
     * Génère une URL temporaire d'affichage inline.
     *
     * AVOCAT + COMPTABLE.
     */
    @Get(
        'pieces-jointes/:id/view',
    )
    @Header('Cache-Control', 'private, no-store')
    viewFinanceAttachment(
        @Param('id')
        id:
            string,

        @CurrentUser()
        user:
            CurrentUserPayload,
    ) {
        return this.financeAttachmentsService.getViewUrl(
            id,
            user.id,
            user.role,
        );
    }

    /**
     * Génère une URL temporaire de téléchargement.
     *
     * AVOCAT + COMPTABLE.
     */
    @Get(
        'pieces-jointes/:id/download',
    )
    @Header('Cache-Control', 'private, no-store')
    downloadFinanceAttachment(
        @Param('id')
        id:
            string,

        @CurrentUser()
        user:
            CurrentUserPayload,
    ) {
        return this.financeAttachmentsService.getDownloadUrl(
            id,
            user.id,
            user.role,
        );
    }

    /**
     * Supprime le fichier R2 puis son entrée Prisma.
     *
     * Selon FinancePermissionService.
     */
    @Delete(
        'pieces-jointes/:id',
    )
    deleteFinanceAttachment(
        @Param('id')
        id:
            string,

        @CurrentUser()
        user:
            CurrentUserPayload,
    ) {
        return this.financeAttachmentsService.remove(
            id,
            user.id,
            user.role,
        );
    }
}
