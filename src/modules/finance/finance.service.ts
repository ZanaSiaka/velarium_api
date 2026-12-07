import { lockTreasuryAccounts, readTreasuryAccounts, serializeTreasuryAccount, treasuryAmount, treasuryCurrency, treasuryTransaction } from '../../common/finance/treasury';
import { readMovementRelations } from '../../common/finance/dashboard-read';
import { afterCursor, afterCursorDesc, encodeCursor, parsePageQuery, toPage, type PageQuery } from '../../common/pagination/keyset';
import { isUUID, validateSync } from 'class-validator';
import { CreateDossierExpenseDto, DOSSIER_EXPENSE_CATEGORIES } from './dto/create-dossier-expense.dto';
import { assertManualFinanceCategory, assertManualMovementRules } from './finance-categories';
import { assertPaymentMethodAllowed } from '../../common/finance/payment-methods';
import { assertSameRequest, idempotentId, normalizedText, requireIdempotencyKey, sameMoney, sameOptionalDate } from '../../common/finance/idempotency';
import { ACCOUNT_PROOF_VERSION, accountRequest, assertSameAccountRequest, readAccountProof } from '../../common/finance/account-idempotency';
import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Injectable,
    NotFoundException,
    Optional,
} from '@nestjs/common';

import {
    PrismaService,
} from '../../prisma/prisma.service';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { Actor, PERMISSIONS, Permission } from '../../common/authorization/permissions';

import {
    ActivityLogService,
} from '../activity-log/activity-log.service';

import {
} from './finance-permission.service';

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
    MoyenOperationCompte,
    CategorieFinance,
    Prisma,
    Role,
    SourceMouvementFinance,
    TypeCaisse,
} from '../../../generated/prisma/client';

// FINANCE F04.2 — what every movement list exposes about cancellations (no other user data than
// the author's name). The original stays visible; its counter-entry is listed as its own row.
const CANCELLATION_READ_INCLUDE = {
    contrePassation: { select: { id: true, date: true } },
    contrePasseMouvement: { select: { id: true, type: true, date: true } },
    annulationOrigine: { select: { id: true, motif: true, createdAt: true, auteur: { select: { id: true, name: true } } } },
} satisfies Prisma.MouvementFinanceInclude;

// FINANCE F04.4b.1 — invoice of an invoice-payment movement, read through the real relations:
// original encashment → Paiement → Facture; counter-entry → reversed movement → Paiement → Facture.
// Loaded in the same findMany (no N+1). Labels (sourceReference / sourceLibelle) are never parsed.
const INVOICE_SELECT = { facture: { select: { id: true, numero: true } } } satisfies Prisma.PaiementSelect;
// FINANCE F04.5 — provision of a provision movement (original: movement → Provision, receipt on the
// movement; counter-entry: reversed movement → Provision / receipt). Same single findMany.
const PROVISION_SELECT = { id: true, dossierId: true } satisfies Prisma.ProvisionSelect;
const RECEIPT_SELECT = { id: true, numero: true } satisfies Prisma.RecuEncaissementSelect;
const MOVEMENT_INVOICE_READ_INCLUDE = {
    paiement: { select: INVOICE_SELECT },
    provision: { select: PROVISION_SELECT },
    recuEncaissement: { select: RECEIPT_SELECT },
    contrePasseMouvement: { select: { id: true, type: true, date: true, paiement: { select: INVOICE_SELECT },
        provision: { select: PROVISION_SELECT }, recuEncaissement: { select: RECEIPT_SELECT } } },
} satisfies Prisma.MouvementFinanceInclude;

type LinkedProvision = { id: string; dossierId: string } | null;
type LinkedReceipt = { id: string; numero: string } | null;
type MovementInvoiceRow = {
    source: SourceMouvementFinance;
    paiement: { facture: { id: string; numero: string } } | null;
    provision: LinkedProvision;
    recuEncaissement: LinkedReceipt;
    contrePasseMouvement: { id: string; type: string; date: Date; paiement: { facture: { id: string; numero: string } } | null;
        provision: LinkedProvision; recuEncaissement: LinkedReceipt } | null;
};

/**
 * Replaces the internal relations by `facture: {id, numero} | null` and (F04.5)
 * `provision: {id, dossierId, recu: {id, numero} | null} | null`; contrePasseMouvement keeps its F04.2 shape.
 */
export function withMovementInvoice<T extends MovementInvoiceRow>(row: T) {
    const { paiement, provision, recuEncaissement, contrePasseMouvement, ...rest } = row;
    const reversal = row.source === SourceMouvementFinance.CONTRE_PASSATION;
    const reversed = reversal ? contrePasseMouvement?.paiement?.facture : null;
    const invoice = paiement?.facture ?? reversed ?? null;
    const provisionOf = provision
        ? { provision, recu: recuEncaissement }
        : reversal && contrePasseMouvement?.provision
            ? { provision: contrePasseMouvement.provision, recu: contrePasseMouvement.recuEncaissement }
            : null;
    return {
        ...rest,
        contrePasseMouvement: contrePasseMouvement ? { id: contrePasseMouvement.id, type: contrePasseMouvement.type, date: contrePasseMouvement.date } : null,
        facture: invoice ? { id: invoice.id, numero: invoice.numero } : null,
        provision: provisionOf
            ? { id: provisionOf.provision.id, dossierId: provisionOf.provision.dossierId,
                recu: provisionOf.recu ? { id: provisionOf.recu.id, numero: provisionOf.recu.numero } : null }
            : null,
    };
}

const CREATED_MOVEMENT_INCLUDE = {
    caisse: { select: { id: true, nom: true, type: true } },
    caisseDestination: { select: { id: true, nom: true, type: true } },
    user: { select: { id: true, name: true, email: true } },
    dossier: { select: { id: true, reference: true } },
} satisfies Prisma.MouvementFinanceInclude;
type CreatedMouvement = Omit<Prisma.MouvementFinanceGetPayload<{ include: typeof CREATED_MOVEMENT_INCLUDE }>, 'montant'> & { montant: number };
type CreatedMovementRelations = Pick<Prisma.MouvementFinanceGetPayload<{ include: typeof CREATED_MOVEMENT_INCLUDE }>, 'caisse' | 'caisseDestination' | 'user' | 'dossier'>;
/**
 * FINANCE F04.7.2d — the relations of CREATED_MOVEMENT_INCLUDE (same selections), read SEQUENTIALLY on the
 * client of the caller (the write transaction): an `include` made Prisma load them concurrently on that
 * connection. Accounts (source and destination) in one read; user; dossier only when the movement has one.
 */
async function readCreatedMovementRelations(
    db: Prisma.TransactionClient,
    row: { caisseId: string; caisseDestinationId: string | null; userId: string; dossierId: string | null },
): Promise<CreatedMovementRelations> {
    const accountSelect = { ...CREATED_MOVEMENT_INCLUDE.caisse.select, ...CREATED_MOVEMENT_INCLUDE.caisseDestination.select };
    const accountIds = row.caisseDestinationId ? [row.caisseId, row.caisseDestinationId] : [row.caisseId];
    const accounts = new Map((await db.caisse.findMany({ where: { id: { in: accountIds } }, select: accountSelect })).map(account => [account.id, account]));
    const user = await db.user.findUniqueOrThrow({ where: { id: row.userId }, select: CREATED_MOVEMENT_INCLUDE.user.select });
    const dossier = row.dossierId ? await db.dossier.findUnique({ where: { id: row.dossierId }, select: CREATED_MOVEMENT_INCLUDE.dossier.select }) : null;
    return {
        caisse: accounts.get(row.caisseId)!,
        caisseDestination: row.caisseDestinationId ? accounts.get(row.caisseDestinationId) ?? null : null,
        user,
        dossier,
    };
}
/** Status of a movement, as shown on screen: counter-entry, cancelled original, or in force. */
export function movementStatusWhere(status: 'EN_VIGUEUR' | 'ANNULE' | 'CONTRE_PASSATION'): Prisma.MouvementFinanceWhereInput {
    const counterEntry: Prisma.MouvementFinanceWhereInput = { OR: [{ source: SourceMouvementFinance.CONTRE_PASSATION }, { contrePasseMouvementId: { not: null } }] };
    if (status === 'CONTRE_PASSATION') return counterEntry;
    const cancelled: Prisma.MouvementFinanceWhereInput = { OR: [{ annulationOrigine: { isNot: null } }, { contrePassation: { isNot: null } }] };
    return status === 'ANNULE' ? { AND: [{ NOT: counterEntry }, cancelled] } : { AND: [{ NOT: counterEntry }, { NOT: cancelled }] };
}

/**
 * Search over the movement label, references, dossier, accounts, author and category. Case-insensitive; the query is
 * also tried without accents (PostgreSQL compares accents as written, no extension is required).
 */
export function movementSearchWhere(raw: string): Prisma.MouvementFinanceWhereInput {
    const text = raw.trim().slice(0, 100);
    const plain = text.normalize('NFD').replace(/\p{Diacritic}/gu, '');
    const terms = [...new Set([text, plain])].filter(Boolean);
    const normalized = plain.toLowerCase();
    const categories = Object.values(CategorieFinance).filter(value => value.replace(/_/g, ' ').toLowerCase().includes(normalized));
    const contains = (value: string) => ({ contains: value, mode: 'insensitive' as const });
    return { OR: [
        ...terms.flatMap(term => [
            { description: contains(term) }, { reference: contains(term) }, { sourceReference: contains(term) },
            { dossier: { is: { reference: contains(term) } } }, { caisse: { is: { nom: contains(term) } } },
            { caisseDestination: { is: { nom: contains(term) } } }, { user: { is: { name: contains(term) } } },
        ]),
        ...(categories.length ? [{ categorie: { in: categories } }] : []),
    ] };
}

@Injectable()
export class FinanceService {

    constructor(
        private readonly prisma:
            PrismaService,

        private readonly activityLog:
            ActivityLogService,

        // PERM-03.4 — central authorization is MANDATORY (fail-closed): no fallback to role-based rights, no implicit privilege.
        private readonly authorization: AuthorizationService,
    ) { }

    // ============================================================
    // PERM-03.3 — AUTHORIZATION (actor read from the database; GLOBAL for principal and accountant)
    // ============================================================

    /** The actor must hold `permission` (any scope). `db` = the transaction when the decision belongs to a write. */
    private async gate(userId: string | undefined, permission: Permission, db: Prisma.TransactionClient | PrismaService = this.prisma, message = 'Action non autorisée.') {
        const actor = await this.authorization.actor(userId, db);
        if (!this.authorization.can(actor, permission)) throw new ForbiddenException(message);
        return actor;
    }

    // ============================================================
    // HELPERS
    // ============================================================

    private normalizeOptionalText(
        value?: string,
    ): string | null {
        if (
            value === undefined ||
            value === null
        ) {
            return null;
        }

        const normalized =
            value.trim();

        return normalized.length >
            0
            ? normalized
            : null;
    }

    private getDefaultMoyensOperation(
        type: TypeCaisse,
    ): MoyenOperationCompte[] {

        switch (type) {

            case TypeCaisse.BANCAIRE:
                return [
                    MoyenOperationCompte.VIREMENT,
                    MoyenOperationCompte.CHEQUE,
                ];

            case TypeCaisse.EPARGNE:
                return [
                    MoyenOperationCompte.VIREMENT,
                ];

            case TypeCaisse.CARTE_BANCAIRE:
                return [
                    MoyenOperationCompte.CARTE,
                ];

            case TypeCaisse.MOBILE_MONEY:
                return [
                    MoyenOperationCompte.MOBILE_MONEY,
                ];

            case TypeCaisse.ESPECES:
                return [
                    MoyenOperationCompte.ESPECES,
                ];

            default:
                return [];
        }
    }

    // ============================================================
    // COMPTES
    //
    // Le modèle Prisma s'appelle encore "Caisse"
    // pendant la phase de transition.
    // ============================================================

    async findCaisses(role: Role, userId?: string) {
        await this.gate(userId, PERMISSIONS.FINANCE_ACCOUNT_READ, this.prisma, 'Consultation des comptes non autorisée.');
        return this.prisma.$transaction(async tx => (await readTreasuryAccounts(tx)).map(serializeTreasuryAccount), { isolationLevel: 'RepeatableRead' });
    }

    async findCaisse(id: string, role: Role, db: Prisma.TransactionClient | PrismaService = this.prisma, options?: { movementsLimit?: number }, userId?: string) {
        await this.gate(userId, PERMISSIONS.FINANCE_ACCOUNT_READ, db, 'Consultation des comptes non autorisée.');
        const read = async (client: Prisma.TransactionClient) => {
            const account = (await readTreasuryAccounts(client, [id]))[0];
            if (!account) throw new NotFoundException('Compte introuvable.');
        const mouvements =
            await client.mouvementFinance.findMany({
                where: {
                    OR: [
                        {
                            caisseId:
                                id,
                        },

                        {
                            caisseDestinationId:
                                id,
                        },
                    ],
                },

                orderBy: [{ date: 'desc' }, { id: 'desc' }],
                // DEV-12 — the account sheet shows the first page only (the rest is read through GET /finance/mouvements).
                ...(options?.movementsLimit ? { take: options.movementsLimit + 1 } : {}),

                include: {
                    user: {
                        select: {
                            id:
                                true,

                            name:
                                true,

                            email:
                                true,
                        },
                    },

                    dossier: {
                        select: {
                            id:
                                true,

                            reference:
                                true,
                        },
                    },

                    caisse: {
                        select: {
                            id:
                                true,

                            nom:
                                true,

                            type:
                                true,
                        },
                    },

                    caisseDestination: {
                        select: {
                            id:
                                true,

                            nom:
                                true,

                            type:
                                true,
                        },
                    },

                    ...CANCELLATION_READ_INCLUDE,
                    ...MOVEMENT_INVOICE_READ_INCLUDE,
                },
            });


            // DEV-12 — the figures of the sheet come from PostgreSQL over ALL the movements of the account, not from the page.
            const ofAccount: Prisma.MouvementFinanceWhereInput = { OR: [{ caisseId: id }, { caisseDestinationId: id }] };
            const mouvementsCounts = options?.movementsLimit ? {
                ALL: await client.mouvementFinance.count({ where: ofAccount }),
                ENTREE: await client.mouvementFinance.count({ where: { AND: [ofAccount, { type: 'ENTREE' }] } }),
                SORTIE: await client.mouvementFinance.count({ where: { AND: [ofAccount, { type: 'SORTIE' }] } }),
                TRANSFERT: await client.mouvementFinance.count({ where: { AND: [ofAccount, { type: 'TRANSFERT' }] } }),
                transfertsEmis: await client.mouvementFinance.count({ where: { type: 'TRANSFERT', caisseId: id } }),
                transfertsRecus: await client.mouvementFinance.count({ where: { type: 'TRANSFERT', caisseDestinationId: id } }),
            } : undefined;
            const shown = options?.movementsLimit ? mouvements.slice(0, options.movementsLimit) : mouvements;
            const last = shown.at(-1);
            const more = !!options?.movementsLimit && mouvements.length > options.movementsLimit;
            return { ...serializeTreasuryAccount(account), mouvements: shown.map(row => ({
                ...withMovementInvoice(row), montant: row.montant.toNumber(), montantExact: row.montant.toFixed(2),
            })),
            ...(mouvementsCounts ? { mouvementsCounts } : {}),
            ...(options?.movementsLimit ? { mouvementsPagination: { limit: options.movementsLimit, hasMore: more, nextCursor: more && last ? encodeCursor(last.date, last.id) : null } } : {}) };
        };
        return db === this.prisma ? this.prisma.$transaction(read, { isolationLevel: 'RepeatableRead' }) : read(db);
    }

    /**
     * FINANCE F04.7.1c.1 — idempotent creation (`Idempotency-Key` required, id `account-<key>`).
     * The opening balance is the `soldeInitial` column (no cash movement is created). The normalised
     * original request and the historical result are written in the CAISSE_CREEE log, in the same
     * transaction: a replay is recognised from that proof, never from the current state of the account
     * (it may have been modified, deactivated or deleted since). A replay writes nothing.
     */
    async createCaisse(dto: CreateCaisseDto, userId: string, role: Role, rawKey?: unknown) {
        await this.gate(userId, PERMISSIONS.FINANCE_ACCOUNT_MANAGE, this.prisma, 'Création du compte non autorisée.');
        const id = idempotentId('account', requireIdempotencyKey(rawKey));
        if (!dto.nom?.trim() || !dto.type) throw new BadRequestException('Nom et type du compte obligatoires.');
        const initial = treasuryAmount(dto.soldeInitial ?? 0, true);
        const currency = treasuryCurrency(dto.devise ?? 'XOF');
        const values = {
            nom: dto.nom.trim(), type: dto.type, devise: currency, soldeInitial: initial,
            institution: this.normalizeOptionalText(dto.institution), identifiant: this.normalizeOptionalText(dto.identifiant),
            titulaire: this.normalizeOptionalText(dto.titulaire), moyensOperation: dto.moyensOperation ?? this.getDefaultMoyensOperation(dto.type),
            active: dto.active ?? true,
        };
        const requested = accountRequest(values);
        return treasuryTransaction(this.prisma, async tx => {
            // PERM-03.3 — re-decided inside the transaction (principal / accountant only).
            await this.gate(userId, PERMISSIONS.FINANCE_ACCOUNT_MANAGE, tx, 'Création du compte non autorisée.');
            // Replay check BEFORE any write (and before the name/balance rules): a retry after success replays.
            const proofLog = await tx.activityLog.findFirst({ where: { action: 'CAISSE_CREEE', entityType: 'Caisse', entityId: id }, orderBy: { createdAt: 'asc' }, select: { userId: true, metadata: true } });
            const existing = await tx.caisse.findUnique({ where: { id }, select: { id: true } });
            if (proofLog || existing) {
                const proof = proofLog ? readAccountProof(proofLog.metadata) : null;
                if (!proofLog || !proof) throw new ConflictException({ code: 'RESULTAT_HISTORIQUE_INDISPONIBLE',
                    message: 'Cette demande a déjà été traitée, mais la preuve de la création d’origine est introuvable : vérifiez les comptes financiers avant toute nouvelle opération.' });
                assertSameAccountRequest(proof, proofLog.userId, userId, requested);
                // Historical result (as created) + current state (null when the account was deleted since).
                const current = existing ? (await readTreasuryAccounts(tx, [id]))[0] : undefined;
                return { ...proof.resultat, rejeu: true, etatActuel: current ? serializeTreasuryAccount(current) : null };
            }
            const account = await tx.caisse.create({ data: { id, ...values } });
            const result = serializeTreasuryAccount({ ...account, totalEntrees: new Prisma.Decimal(0), totalSorties: new Prisma.Decimal(0), solde: initial, hasHistory: false });
            await this.activityLog.log({ userId, action: 'CAISSE_CREEE', entityType: 'Caisse', entityId: account.id,
                metadata: { nom: account.nom, type: account.type, institution: account.institution, identifiant: account.identifiant,
                    titulaire: account.titulaire, moyensOperation: account.moyensOperation, soldeInitial: initial.toNumber(),
                    idempotence: { version: ACCOUNT_PROOF_VERSION, requete: requested, resultat: JSON.parse(JSON.stringify(result)) as Record<string, unknown> } } }, tx);
            return { ...result, rejeu: false };
        }, { idempotent: true });
    }

    async updateCaisse(id: string, dto: UpdateCaisseDto, userId: string, role: Role) {
        return treasuryTransaction(this.prisma, async tx => {
            await this.gate(userId, PERMISSIONS.FINANCE_ACCOUNT_MANAGE, tx, 'Modification du compte non autorisée.');
            await lockTreasuryAccounts(tx, [id]);
            const current = (await readTreasuryAccounts(tx, [id]))[0];
            if (!current) throw new NotFoundException('Compte introuvable.');
            for (const key of ['nom', 'type', 'devise', 'soldeInitial', 'active', 'moyensOperation'] as const) {
                if (dto[key] === null) throw new BadRequestException('Une valeur obligatoire du compte ne peut pas être effacée.');
            }
            if (dto.nom !== undefined && !dto.nom.trim()) throw new BadRequestException('Le nom du compte ne peut pas être vide.');
            const initial = dto.soldeInitial === undefined ? current.soldeInitial : treasuryAmount(dto.soldeInitial, true);
            // Sending the unchanged currency is allowed; any other value must be XOF (DEV-04.3, treasuryCurrency) and an
            // account with history keeps its currency. After the DEV-04.3 migration every account is XOF (SQL constraint).
            const currency = dto.devise === undefined || dto.devise === current.devise ? current.devise : treasuryCurrency(dto.devise);
            if (current.hasHistory && (!initial.equals(current.soldeInitial) || currency !== current.devise || (dto.type !== undefined && dto.type !== current.type))) {
                throw new BadRequestException('Le solde initial, le type et la devise sont immuables lorsque le compte possède un historique financier.');
            }
            if (dto.active === false && current.active && !current.solde.minus(current.soldeInitial).plus(initial).isZero()) {
                throw new BadRequestException('Le solde du compte doit être nul avant sa désactivation.');
            }
            const updated = await tx.caisse.update({ where: { id }, data: {
                ...(dto.nom !== undefined ? { nom: dto.nom.trim() } : {}),
                ...(dto.type !== undefined ? { type: dto.type } : {}),
                ...(dto.devise !== undefined ? { devise: currency } : {}),
                ...(dto.soldeInitial !== undefined ? { soldeInitial: initial } : {}),
                ...(dto.institution !== undefined ? { institution: this.normalizeOptionalText(dto.institution) } : {}),
                ...(dto.identifiant !== undefined ? { identifiant: this.normalizeOptionalText(dto.identifiant) } : {}),
                ...(dto.titulaire !== undefined ? { titulaire: this.normalizeOptionalText(dto.titulaire) } : {}),
                ...(dto.moyensOperation !== undefined ? { moyensOperation: dto.moyensOperation } :
                    dto.type !== undefined && dto.type !== current.type ? { moyensOperation: this.getDefaultMoyensOperation(dto.type) } : {}),
                ...(dto.active !== undefined ? { active: dto.active } : {}),
            } });
            await this.activityLog.log({ userId, action: 'CAISSE_MODIFIEE', entityType: 'Caisse', entityId: id,
                metadata: { nom: updated.nom, active: updated.active, type: updated.type, devise: updated.devise,
                    institution: updated.institution, identifiant: updated.identifiant, titulaire: updated.titulaire,
                    moyensOperation: updated.moyensOperation, soldeInitial: initial.toNumber() } }, tx);
            return serializeTreasuryAccount({ ...current, ...updated, solde: current.solde.minus(current.soldeInitial).plus(initial) });
        });
    }

    async deleteCaisse(id: string, userId: string, role: Role) {
        return treasuryTransaction(this.prisma, async tx => {
            await this.gate(userId, PERMISSIONS.FINANCE_ACCOUNT_MANAGE, tx, 'Suppression du compte non autorisée.');
            await lockTreasuryAccounts(tx, [id]);
            const current = (await readTreasuryAccounts(tx, [id]))[0];
            if (!current) throw new NotFoundException('Compte introuvable.');
            if (!current.solde.isZero()) throw new BadRequestException('Le solde du compte doit être nul avant sa suppression.');
            if (current.hasHistory) throw new BadRequestException('Ce compte possède un historique financier et ne peut pas être supprimé.');
            await tx.caisse.delete({ where: { id } });
            await this.activityLog.log({ userId, action: 'CAISSE_SUPPRIMEE', entityType: 'Caisse', entityId: id,
                metadata: { nom: current.nom, type: current.type, soldeInitial: current.soldeInitial.toNumber() } }, tx);
            return { success: true };
        });
    }

    async findMouvements(
        role: Role,
        options?: {
            caisseId?: string;
            dossierId?: string;

            type?:
            | 'ENTREE'
            | 'SORTIE'
            | 'TRANSFERT';

            dateDebut?: string;
            dateFin?: string;
            categorie?: string;
            avecTotaux?: boolean;
            /** DEV-12 — server-side search and status (same meaning as the former on-screen filters). */
            q?: string;
            statut?: 'EN_VIGUEUR' | 'ANNULE' | 'CONTRE_PASSATION';
            /** DEV-12 — chronological order of the page (most recent first by default). */
            ordre?: 'asc' | 'desc';
            /** DEV-12 — keyset pagination: ONE PostgreSQL page, counts and totals aggregated by the database. */
            page?: PageQuery;
        },
        userId?: string,
    ) {
        // PERM-03.3 — principal / accountant: every movement; ordinary lawyer: ONLY the movements of his assigned dossiers
        // (transfers and general expenses carry no dossier and are therefore never returned to him). The scope is part of the
        // WHERE clause, so lists, counts, pagination and totals can never reach beyond it.
        let scopeIds: string[] | null = null;
        const readerActor = await this.authorization.actor(userId);
        if (!this.authorization.holds(readerActor, PERMISSIONS.FINANCE_MOVEMENT_READ)) throw new ForbiddenException('Vous n’avez pas les permissions nécessaires pour consulter les mouvements financiers.');
        scopeIds = await this.authorization.financeDossierIds(readerActor, PERMISSIONS.FINANCE_MOVEMENT_READ);

        if (options?.statut !== undefined && !['EN_VIGUEUR', 'ANNULE', 'CONTRE_PASSATION'].includes(options.statut)) throw new BadRequestException('Statut de mouvement invalide.');
        if (options?.q !== undefined && (typeof options.q !== 'string' || options.q.length > 100)) throw new BadRequestException('Recherche invalide.');
        const where: Prisma.MouvementFinanceWhereInput = scopeIds ? { AND: [{ dossierId: { in: scopeIds } }] } : {};
        // UI-02.2.1: the dossier expense projection is not the general movement history.
        // Keep cancelled business expenses, but never classify a payment/provision reversal as an expense.
        const dossierExpenses = !!options?.dossierId && options.type === 'SORTIE' && options.avecTotaux === true;
        if (dossierExpenses) where.source = { not: SourceMouvementFinance.CONTRE_PASSATION };

        if (options?.categorie) {
            if (!Object.values(CategorieFinance).includes(options.categorie as CategorieFinance)) throw new BadRequestException('Catégorie financière invalide.');
            where.categorie = options.categorie as CategorieFinance;
        }

        if (
            options?.caisseId
        ) {
            where.OR = [
                {
                    caisseId:
                        options.caisseId,
                },

                {
                    caisseDestinationId:
                        options.caisseId,
                },
            ];
        }

        if (
            options?.dossierId
        ) {
            where.dossierId =
                options.dossierId;
        }

        if (
            options?.type
        ) {
            where.type =
                options.type;
        }

        if (
            options?.dateDebut ||
            options?.dateFin
        ) {
            where.date = {};

            if (
                options.dateDebut
            ) {
                const dateDebut =
                    new Date(
                        options.dateDebut,
                    );

                if (
                    Number.isNaN(
                        dateDebut.getTime(),
                    )
                ) {
                    throw new BadRequestException(
                        'La date de début est invalide.',
                    );
                }

                where.date.gte =
                    dateDebut;
            }

            if (
                options.dateFin
            ) {
                const dateFin =
                    new Date(
                        options.dateFin,
                    );

                if (
                    Number.isNaN(
                        dateFin.getTime(),
                    )
                ) {
                    throw new BadRequestException(
                        'La date de fin est invalide.',
                    );
                }

                dateFin.setHours(
                    23,
                    59,
                    59,
                    999,
                );

                where.date.lte =
                    dateFin;
            }
        }

                if (options?.ordre !== undefined && options.ordre !== 'asc' && options.ordre !== 'desc') throw new BadRequestException('Ordre de tri invalide.');
        const direction = options?.ordre ?? 'desc';
        const pageRequest = options?.page ? parsePageQuery(options.page) : null;
        const filters: Prisma.MouvementFinanceWhereInput[] = [];
        if (options?.q?.trim()) filters.push(movementSearchWhere(options.q));
        if (options?.statut) filters.push(movementStatusWhere(options.statut));
        const baseWhere: Prisma.MouvementFinanceWhereInput = filters.length ? { AND: [where, ...filters] } : where;
        const pageWhere: Prisma.MouvementFinanceWhereInput = pageRequest ? { AND: [baseWhere, afterCursor('date', pageRequest.cursor, direction)] } : baseWhere;

        const mouvements =
            await this.prisma.mouvementFinance.findMany({
                where: pageWhere,
                orderBy: [{ date: direction }, { id: direction }],
                ...(pageRequest ? { take: pageRequest.limit + 1 } : {}),

                include: {
                    caisse: {
                        select: {
                            id:
                                true,

                            nom:
                                true,

                            type:
                                true,
                            devise: true,
                        },
                    },

                    caisseDestination: {
                        select: {
                            id:
                                true,

                            nom:
                                true,

                            type:
                                true,
                            devise: true,
                        },
                    },

                    user: {
                        select: {
                            id:
                                true,

                            name:
                                true,

                            email:
                                true,
                        },
                    },

                    dossier: {
                        select: {
                            id:
                                true,

                            reference:
                                true,
                        },
                    },

                    ...CANCELLATION_READ_INCLUDE,
                    ...MOVEMENT_INVOICE_READ_INCLUDE,
                },
            });

        if (pageRequest) {
            const page = toPage(mouvements, pageRequest.limit, row => ({ at: row.date, id: row.id }));
            const items = page.items.map(mouvement => ({
                ...withMovementInvoice(mouvement), montant: Number(mouvement.montant), montantExact: mouvement.montant.toFixed(2),
            }));
            return { items, pagination: page.pagination, ...(await this.movementPageAggregates(baseWhere, where, dossierExpenses, options?.avecTotaux === true)) };
        }
        const items = mouvements.map(mouvement => ({
            ...withMovementInvoice(mouvement), montant: Number(mouvement.montant), montantExact: mouvement.montant.toFixed(2),
        }));
        if (!options?.avecTotaux) return items;
        // Same filtered result, one query; no frontend floating-point sums.
        // FINANCE F04.2 — totals cover ACTIVE operations: a cancelled original and its counter-entry
        // are both excluded (the pair nets to zero; excluding only one would count it twice).
        const totals = new Map<string, Prisma.Decimal>();
        let sansDevise = 0;
        for (const row of mouvements) {
            if (row.source === SourceMouvementFinance.CONTRE_PASSATION || row.contrePassation) {
                // A known-currency expense cancelled in full has a confirmed zero total, not an absent total.
                const currency = row.caisse.devise?.trim();
                if (dossierExpenses && currency && !totals.has(currency)) totals.set(currency, new Prisma.Decimal(0));
                continue;
            }
            const devise = row.caisse.devise?.trim();
            if (!devise) { sansDevise++; continue; }
            totals.set(devise, (totals.get(devise) ?? new Prisma.Decimal(0)).plus(row.montant));
        }
        return { items, totauxParDevise: [...totals].map(([devise, montant]) => ({ devise, montant: montant.toFixed(2) })), sansDevise };

    }

    /**
     * DEV-12 — figures of a movement page, computed by PostgreSQL over the WHOLE filtered scope (never from the
     * page): number of operations by type and status, and (dossier expenses) the totals per currency of the ACTIVE
     * operations (a cancelled original and its counter-entry are both excluded, as before).
     */
    private async movementPageAggregates(filtered: Prisma.MouvementFinanceWhereInput, unfiltered: Prisma.MouvementFinanceWhereInput, dossierExpenses: boolean, withTotals: boolean) {
        const count = (where: Prisma.MouvementFinanceWhereInput) => this.prisma.mouvementFinance.count({ where });
        const scope = (extra: Prisma.MouvementFinanceWhereInput): Prisma.MouvementFinanceWhereInput => ({ AND: [filtered, extra] });
        const [total, entrees, sorties, transferts, annules, contrePassations, totalAll] = await Promise.all([
            count(filtered), count(scope({ type: 'ENTREE' })), count(scope({ type: 'SORTIE' })), count(scope({ type: 'TRANSFERT' })),
            count(scope(movementStatusWhere('ANNULE'))), count(scope(movementStatusWhere('CONTRE_PASSATION'))), count(unfiltered),
        ]);
        const counts = { total, ENTREE: entrees, SORTIE: sorties, TRANSFERT: transferts, annules, contrePassations, totalSansRecherche: totalAll };
        if (!withTotals) return { counts };
        const grouped = await this.prisma.mouvementFinance.groupBy({ by: ['caisseId'], where: scope({ NOT: movementStatusWhere('CONTRE_PASSATION'), contrePassation: null }), _sum: { montant: true } });
        const cancelledAccounts = dossierExpenses ? await this.prisma.mouvementFinance.groupBy({ by: ['caisseId'], where: scope({ OR: [movementStatusWhere('CONTRE_PASSATION'), { contrePassation: { isNot: null } }] }) }) : [];
        const accounts = new Map((await this.prisma.caisse.findMany({ where: { id: { in: [...new Set([...grouped.map(row => row.caisseId), ...cancelledAccounts.map(row => row.caisseId)])] } }, select: { id: true, devise: true } })).map(row => [row.id, row.devise?.trim() || null]));
        const totals = new Map<string, Prisma.Decimal>();
        let sansDevise = 0;
        for (const row of grouped) {
            const currency = accounts.get(row.caisseId);
            if (!currency) { sansDevise += 1; continue; }
            totals.set(currency, (totals.get(currency) ?? new Prisma.Decimal(0)).plus(row._sum.montant ?? 0));
        }
        // A known-currency expense cancelled in full has a confirmed zero total, not an absent total.
        for (const row of cancelledAccounts) { const currency = accounts.get(row.caisseId); if (dossierExpenses && currency && !totals.has(currency)) totals.set(currency, new Prisma.Decimal(0)); }
        return { counts, totauxParDevise: [...totals].map(([devise, montant]) => ({ devise, montant: montant.toFixed(2) })), sansDevise };
    }

    // ============================================================
    // CREATION MOUVEMENT
    // ============================================================

    async listDossierExpenseAccounts(role: Role, userId?: string) {
        const actor = await this.authorization.actor(userId);
        if (!this.authorization.holds(actor, PERMISSIONS.FINANCE_DOSSIER_EXPENSE_CREATE)) throw new ForbiddenException('Enregistrement des dépenses non autorisé.');
        return this.prisma.caisse.findMany({
            where: { active: true, devise: 'XOF', type: TypeCaisse.ESPECES }, orderBy: { nom: 'asc' },
            select: { id: true, nom: true, type: true },
        });
    }

    private async dossierExpenseAccount(id: string, db: Prisma.TransactionClient | PrismaService) {
        const caisse = await db.caisse.findUnique({ where: { id } });
        if (!caisse) throw new NotFoundException('Compte sélectionné introuvable.');
        if (!caisse.active) throw new BadRequestException('Le compte sélectionné est inactif.');
        if (caisse.devise !== 'XOF') throw new BadRequestException('Le compte sélectionné est incompatible avec une dépense en XOF. Les devises historiques ne sont pas converties automatiquement.');
        // DEV-11 — a dossier expense is paid in cash: physical cash accounts only (the method is then always ESPECES).
        if (caisse.type !== TypeCaisse.ESPECES) throw new BadRequestException('Une dépense de dossier ne peut être payée que depuis une caisse espèces active en XOF.');
        return caisse;
    }

    private dossierExpensePaymentMethod(_caisse: { type: TypeCaisse }) {
        return MoyenOperationCompte.ESPECES;
    }

    private dossierExpenseTransaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>, idempotent = false) {
        return treasuryTransaction(this.prisma, work, idempotent);
    }

    async createDossierExpense(dossierId: string, dto: CreateDossierExpenseDto, userId: string, role: Role, requestKey?: string) {
        if (!dto || validateSync(Object.assign(new CreateDossierExpenseDto(), dto), { whitelist: true, forbidNonWhitelisted: true }).length ||
            !dto.motif?.trim() || !dto.caisseId?.trim() || !requestKey || !isUUID(requestKey, '4')) {
            throw new BadRequestException('Nature, motif, montant, date, compte et identifiant de demande valides sont requis.');
        }
        const id = 'dossier-expense-' + requestKey;
        const date = new Date(dto.date);
        const amount = new Prisma.Decimal(dto.montant.toString());
        if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== dto.date || amount.greaterThan('9999999999999.99')) {
            throw new BadRequestException('La date ou le montant de la dépense est invalide.');
        }
        return this.dossierExpenseTransaction(async tx => {
            const actor = await tx.user.findUnique({ where: { id: userId }, select: { active: true, role: true } });
            if (!actor?.active) throw new ForbiddenException('Utilisateur absent ou inactif.');
            // PERM-03.3 — principal, accountant, or a lawyer ASSIGNED to this dossier (404 when he is not); decided in the transaction.
            await this.authorization.assertFinanceOnDossier(await this.authorization.actor(userId, tx), PERMISSIONS.FINANCE_DOSSIER_EXPENSE_CREATE, dossierId, tx);
            const dossier = await tx.dossier.findUnique({ where: { id: dossierId }, select: { id: true, reference: true } });
            if (!dossier) throw new NotFoundException('Dossier introuvable.');
            const existing = await tx.mouvementFinance.findUnique({ where: { id } });
            if (existing) {
                if (existing.userId !== userId || existing.dossierId !== dossierId || existing.type !== 'SORTIE' ||
                    existing.caisseId !== dto.caisseId || existing.categorie !== dto.categorie || !existing.montant.equals(amount) ||
                    existing.description !== dto.motif.trim() || existing.date.getTime() !== date.getTime()) {
                    throw new ConflictException('Cette demande a déjà été utilisée avec d’autres données. Vérifiez les dépenses enregistrées.');
                }
                return { id: existing.id };
            }
            await lockTreasuryAccounts(tx, [dto.caisseId]);
            const caisse = await this.dossierExpenseAccount(dto.caisseId, tx);
            const mouvement = await this.createMouvement({
                type: 'SORTIE', dossierId, caisseId: caisse.id, moyenPaiement: this.dossierExpensePaymentMethod(caisse),
                categorie: dto.categorie, description: dto.motif.trim(), montant: dto.montant, date: dto.date,
                source: SourceMouvementFinance.AUTRE, sourceLibelle: 'Dépense du dossier ' + dossier.reference,
            }, userId, actor.role, tx, id);
            return { id: mouvement.id };
        }, true);
    }

    /**
     * FINANCE F03 — POST /finance/mouvements. The movement id is `manual-movement-<key>`: a retry of
     * the same request returns the original movement without any new write; a different request with
     * the same key is refused (409). Rules, locks and audit are those of createMouvement.
     */
    async createManualMouvement(dto: CreateMouvementDto, userId: string, role: Role, rawKey: unknown): Promise<CreatedMouvement> {
        const id = idempotentId('manual-movement', requireIdempotencyKey(rawKey));
        assertManualMovementRules(dto);
        return treasuryTransaction(this.prisma, async tx => {
            // PERM-03.3 — manual movements and transfers: principal and accountant only, decided inside the transaction.
            await this.gate(userId, PERMISSIONS.FINANCE_MOVEMENT_MANUAL, tx, 'Vous n’avez pas les permissions nécessaires pour enregistrer un mouvement financier.');
            // FINANCE F04.7.2d — scalars first, then the relations sequentially (no concurrent relation loads).
            const stored = await tx.mouvementFinance.findUnique({ where: { id } });
            const existing = stored ? { ...stored, ...(await readCreatedMovementRelations(tx, stored)) } : null;
            if (existing) {
                const transfer = dto.type === 'TRANSFERT';
                assertSameRequest([
                    existing.userId === userId, existing.type === dto.type, sameMoney(existing.montant, dto.montant),
                    existing.categorie === dto.categorie, existing.caisseId === dto.caisseId,
                    existing.caisseDestinationId === (transfer ? dto.caisseDestinationId ?? null : null),
                    existing.source === (transfer ? SourceMouvementFinance.TRANSFERT : dto.source),
                    existing.sourceLibelle === normalizedText(dto.sourceLibelle), existing.sourceReference === normalizedText(dto.sourceReference),
                    existing.tiers === normalizedText(dto.tiers), existing.description === normalizedText(dto.description),
                    existing.reference === normalizedText(dto.reference), existing.pieceJointe === normalizedText(dto.pieceJointe),
                    existing.moyenPaiement === (dto.moyenPaiement ?? null), existing.dossierId === (dto.dossierId ?? null),
                    sameOptionalDate(existing.date, dto.date),
                ]);
                return { ...existing, montant: Number(existing.montant) };
            }
            return this.createMouvement(dto, userId, role, tx, id);
        }, true);
    }

    async createMouvement(
        dto: CreateMouvementDto,
        userId: string,
        role: Role,
        tx?: Prisma.TransactionClient,
        movementId?: string,
    ): Promise<CreatedMouvement> {
        const db = tx ?? this.prisma;

        // PERM-03.4 — fail-closed for any DIRECT call (no transaction handed over): internal callers (manual movement, dossier
        // expense) have already decided inside their own transaction and pass it down.
        if (!tx) {
            const actor = await this.authorization.actor(userId);
            const dossierExpense = dto.type === 'SORTIE' && !!dto.dossierId && this.authorization.holds(actor, PERMISSIONS.FINANCE_DOSSIER_EXPENSE_CREATE);
            if (!this.authorization.can(actor, PERMISSIONS.FINANCE_MOVEMENT_MANUAL) && !dossierExpense) {
                throw new ForbiddenException('Vous n’avez pas les permissions nécessaires pour enregistrer un mouvement financier.');
            }
        }

        // FINANCE F02 — every path of this method is manual (route or dossier expense); business
        // modules write their own movements. Checked before any lock or database read.
        assertManualFinanceCategory(dto.categorie);

        if (!tx) return treasuryTransaction(this.prisma, client => this.createMouvement(dto, userId, role, client, movementId));
        const requestedAmount = treasuryAmount(dto.montant);
        await lockTreasuryAccounts(tx, dto.type === 'TRANSFERT' && dto.caisseDestinationId ? [dto.caisseId, dto.caisseDestinationId] : [dto.caisseId]);
        if (dto.type === 'SORTIE' && dto.dossierId) {
            await this.dossierExpenseAccount(dto.caisseId, db);
            if (!DOSSIER_EXPENSE_CATEGORIES.some(category => category === dto.categorie) || !dto.description?.trim() || !dto.date) {
                throw new BadRequestException('Nature, motif, montant et date de dépense sont obligatoires.');
            }
        }

        // ============================================================
        // MONTANT
        // ============================================================

        if (
            !Number.isFinite(
                dto.montant,
            ) ||
            dto.montant <= 0
        ) {
            throw new BadRequestException(
                'Le montant doit être supérieur à zéro.',
            );
        }

        // ============================================================
        // SOURCE
        // ============================================================

        let sourceMouvement:
            SourceMouvementFinance;

        /**
         * Un transfert a toujours TRANSFERT
         * comme source.
         *
         * L'utilisateur n'a donc pas besoin
         * de sélectionner sa source.
         */
        if (
            dto.type ===
            'TRANSFERT'
        ) {
            sourceMouvement =
                SourceMouvementFinance.TRANSFERT;
        } else {
            /**
             * Pour toute ENTREE ou SORTIE manuelle,
             * la source est obligatoire.
             */
            if (!dto.source) {
                throw new BadRequestException(
                    'La source du mouvement est obligatoire.',
                );
            }

            /**
             * Certaines sources ne doivent jamais
             * être créées manuellement depuis Finance.
             *
             * Elles sont générées par leurs modules
             * métier afin d'éviter les doubles entrées.
             */
            const sourcesAutomatiques:
                SourceMouvementFinance[] = [
                    SourceMouvementFinance.PAIEMENT_FACTURE,
                    SourceMouvementFinance.PROVISION,
                    SourceMouvementFinance.FRAIS_OUVERTURE_DOSSIER,
                    SourceMouvementFinance.TRANSFERT,
                    // FINANCE F04.2 — written only by the cancellation engine.
                    SourceMouvementFinance.CONTRE_PASSATION,
                ];

            if (
                sourcesAutomatiques.includes(
                    dto.source,
                )
            ) {
                throw new BadRequestException(
                    'Cette source est générée automatiquement par l’application et ne peut pas être utilisée pour un mouvement manuel.',
                );
            }

            sourceMouvement =
                dto.source;
        }

        const sourceLibelle =
            this.normalizeOptionalText(
                dto.sourceLibelle,
            );

        /**
         * AUTRE signifie que l'utilisateur doit
         * obligatoirement préciser la vraie source.
         */
        if (
            sourceMouvement ===
            SourceMouvementFinance.AUTRE &&
            !sourceLibelle
        ) {
            throw new BadRequestException(
                'Veuillez préciser la source du mouvement.',
            );
        }

        const sourceReference =
            this.normalizeOptionalText(
                dto.sourceReference,
            );

        const tiers =
            this.normalizeOptionalText(
                dto.tiers,
            );

        // ============================================================
        // COMPTE SOURCE
        // ============================================================

        const caisse =
            await db.caisse.findUnique({
                where: {
                    id:
                        dto.caisseId,
                },
            });

        if (!caisse) {
            throw new NotFoundException(
                'Compte source introuvable.',
            );
        }

        if (!caisse.active) {
            throw new BadRequestException(
                'Ce compte est désactivé.',
            );
        }

        if (treasuryCurrency(caisse.devise) !== caisse.devise) throw new BadRequestException('Devise historique incompatible avec une nouvelle opération.');
        if (dto.moyenPaiement) assertPaymentMethodAllowed(caisse, dto.moyenPaiement);
        if (dto.type === 'SORTIE' && dto.dossierId && dto.categorie === CategorieFinance.AUTRE && !dto.description?.trim()) {
            throw new BadRequestException('Veuillez préciser la nature de cette autre dépense.');
        }

        // ============================================================
        // DOSSIER
        // ============================================================

        if (dto.dossierId) {
            const dossier =
                await db.dossier.findUnique({
                    where: {
                        id:
                            dto.dossierId,
                    },
                });

            if (!dossier) {
                throw new NotFoundException(
                    'Dossier introuvable.',
                );
            }
        }

        // ============================================================
        // SOLDE DU COMPTE
        // ============================================================

        const accountBalance = (await readTreasuryAccounts(tx, [dto.caisseId]))[0];
        if (!accountBalance) throw new NotFoundException('Compte source introuvable.');
        if (dto.type === 'SORTIE' && requestedAmount.greaterThan(accountBalance.solde)) {
            throw new BadRequestException(dto.dossierId ? 'Le solde du compte sélectionné est insuffisant pour enregistrer cette dépense.' : 'Le solde du compte source est insuffisant pour cette opération.');
        }

        // ============================================================
        // TRANSFERT
        // ============================================================

        if (
            dto.type ===
            'TRANSFERT'
        ) {
            if (
                !dto.caisseDestinationId
            ) {
                throw new BadRequestException(
                    'Un compte destination est obligatoire pour un transfert.',
                );
            }

            if (
                dto.caisseDestinationId ===
                dto.caisseId
            ) {
                throw new BadRequestException(
                    'Le compte source et le compte destination doivent être différents.',
                );
            }

            const destination =
                await db.caisse.findUnique({
                    where: {
                        id:
                            dto.caisseDestinationId,
                    },
                });

            if (!destination) {
                throw new NotFoundException(
                    'Compte destination introuvable.',
                );
            }

            if (destination.devise !== caisse.devise) throw new BadRequestException('Les comptes du transfert doivent avoir la même devise. Aucune conversion n’est effectuée.');
            if (
                !destination.active
            ) {
                throw new BadRequestException(
                    'Le compte destination est désactivé.',
                );
            }

            if (
                requestedAmount.greaterThan(accountBalance.solde)
            ) {
                throw new BadRequestException(
                    'Le solde du compte source est insuffisant pour ce transfert.',
                );
            }
        }

        // ============================================================
        // DATE
        // ============================================================

        const date =
            dto.date
                ? new Date(
                    dto.date,
                )
                : new Date();

        if (
            Number.isNaN(
                date.getTime(),
            )
        ) {
            throw new BadRequestException(
                'La date du mouvement est invalide.',
            );
        }

        // ============================================================
        // CREATION
        // ============================================================

        const created =
            await db.mouvementFinance.create({
                data: {
                    ...(movementId ? { id: movementId } : {}),
                    type:
                        dto.type,

                    montant:
                        requestedAmount,

                    categorie:
                        dto.categorie,

                    source:
                        sourceMouvement,

                    moyenPaiement: dto.moyenPaiement ?? null,

                    sourceLibelle,

                    sourceReference,

                    tiers,

                    description:
                        this.normalizeOptionalText(
                            dto.description,
                        ),

                    date,

                    reference:
                        this.normalizeOptionalText(
                            dto.reference,
                        ),

                    pieceJointe:
                        this.normalizeOptionalText(
                            dto.pieceJointe,
                        ),

                    caisseId:
                        dto.caisseId,

                    caisseDestinationId:
                        dto.type ===
                            'TRANSFERT'
                            ? dto.caisseDestinationId
                            : null,

                    userId,

                    dossierId:
                        dto.dossierId ??
                        null,
                },
            });
        // FINANCE F04.7.2d — the relations returned with the movement (same selections as
        // CREATED_MOVEMENT_INCLUDE) are read sequentially after the write, on the same transaction client:
        // an `include` made Prisma load them concurrently on that connection.
        const mouvement = { ...created, ...(await readCreatedMovementRelations(db, created)) };

        // ============================================================
        // AUDIT
        // ============================================================

        await this.activityLog.log({
            userId,

            action:
                'MOUVEMENT_FINANCIER_CREE',

            entityType:
                'MouvementFinance',

            entityId:
                mouvement.id,

            dossierId:
                mouvement.dossierId ??
                undefined,

            metadata: {
                montantExact: mouvement.montant.toFixed(2),
                devise: caisse.devise,
                dateMetier: mouvement.date.toISOString(),
                type:
                    mouvement.type,

                montant:
                    Number(
                        mouvement.montant,
                    ),

                categorie:
                    mouvement.categorie,

                source:
                    mouvement.source,

                sourceLibelle:
                    mouvement.sourceLibelle,

                sourceReference:
                    mouvement.sourceReference,

                tiers:
                    mouvement.tiers,

                caisseId:
                    mouvement.caisseId,

                caisseDestinationId:
                    mouvement
                        .caisseDestinationId,
            },
        }, tx);

        return {
            ...mouvement,

            montant:
                Number(
                    mouvement.montant,
                ),
        };
    }

    // ============================================================
    // DASHBOARD
    // ============================================================

    async getDashboard(role: Role, userId?: string) {
        // PERM-03.3 — global balances and flows: principal and accountant only (the general dashboard is finalised in PERM-03.4).
        const reader = await this.gate(userId, PERMISSIONS.FINANCE_DASHBOARD_READ, this.prisma, 'Consultation du tableau de bord financier non autorisée.');
        const financePermissionFlags = await this.permissionsContract(userId, reader);
        return this.prisma.$transaction(async tx => {
            // FINANCE F04.7.2b — ONE transaction connection: every read is sequential (no Promise.all,
            // refused by pg@9), all inside the same RepeatableRead snapshot. The relations of the 10 most
            // recent movements (formerly one Prisma statement per relation, 8) come from ONE statement,
            // merged by id onto the scalar rows; selections are unchanged.
            const accounts = await readTreasuryAccounts(tx);
            const flows = await tx.mouvementFinance.groupBy({ by: ['caisseId', 'type', 'source'], where: { type: { in: ['ENTREE', 'SORTIE'] } }, _sum: { montant: true } });
            const latest = await tx.mouvementFinance.findMany({ orderBy: { date: 'desc' }, take: 10 });
            const relations = await readMovementRelations(tx, latest.map(row => row.id));
            const recent = latest.map(row => {
                const related = relations.get(row.id);
                if (!related) throw new ConflictException('Lecture des derniers mouvements incohérente. Veuillez réessayer.');
                return { ...row, ...related };
            });
            const totals = new Map<string, { solde: Prisma.Decimal; totalEntrees: Prisma.Decimal; totalSorties: Prisma.Decimal }>();
            const accountCurrency = new Map(accounts.map(row => [row.id, row.devise]));
            for (const row of accounts) {
                const total = totals.get(row.devise) ?? { solde: new Prisma.Decimal(0), totalEntrees: new Prisma.Decimal(0), totalSorties: new Prisma.Decimal(0) };
                total.solde = total.solde.plus(row.solde);
                totals.set(row.devise, total);
            }
            for (const row of flows) {
                const total = totals.get(accountCurrency.get(row.caisseId)!);
                if (!total) continue;
                const amount = row._sum.montant ?? 0;
                // FINANCE F04.2 — a counter-entry neutralises the flow it reverses: the reversal of an
                // entry (a SORTIE) reduces the entries, the reversal of an exit (an ENTREE) reduces the
                // exits. Balances are unaffected (they come from readTreasuryAccounts).
                if (row.source === SourceMouvementFinance.CONTRE_PASSATION) {
                    if (row.type === 'SORTIE') total.totalEntrees = total.totalEntrees.minus(amount);
                    if (row.type === 'ENTREE') total.totalSorties = total.totalSorties.minus(amount);
                    continue;
                }
                if (row.type === 'ENTREE') total.totalEntrees = total.totalEntrees.plus(amount);
                if (row.type === 'SORTIE') total.totalSorties = total.totalSorties.plus(amount);
            }
            const currency = totals.size === 0 ? 'XOF' : totals.size === 1 && /^[A-Z]{3}$/.test([...totals.keys()][0]) ? [...totals.keys()][0] : null;
            const global = currency ? totals.get(currency) ?? { solde: new Prisma.Decimal(0), totalEntrees: new Prisma.Decimal(0), totalSorties: new Prisma.Decimal(0) } : null;
            return {
                soldeGlobal: global?.solde.toNumber() ?? null, totalEntrees: global?.totalEntrees.toNumber() ?? null, totalSorties: global?.totalSorties.toNumber() ?? null,
                soldeGlobalExact: global?.solde.toFixed(2) ?? null, totalEntreesExact: global?.totalEntrees.toFixed(2) ?? null, totalSortiesExact: global?.totalSorties.toFixed(2) ?? null,
                deviseGlobale: currency,
                totauxParDevise: [...totals].map(([devise, total]) => ({ devise, solde: total.solde.toFixed(2), totalEntrees: total.totalEntrees.toFixed(2), totalSorties: total.totalSorties.toFixed(2) })),
                nombreCaisses: accounts.length, caisses: accounts.map(serializeTreasuryAccount),
                derniersMouvements: recent.map(row => ({ ...row, montant: row.montant.toNumber(), montantExact: row.montant.toFixed(2) })),
                permissions: financePermissionFlags,
            };
        }, { isolationLevel: 'RepeatableRead' });
    }

    // ============================================================
    // PERM-03.3 — MINIMAL SELECTORS AND PERMISSION CONTRACT
    // ============================================================

    /**
     * Accounts usable for ONE kind of operation, reduced to what the user needs to choose: id, label, type and the compatible
     * payment methods. NEVER a balance, an institution, an identifier, a holder or any movement. The authorization to ASK is the
     * one of the operation (payment / provision / dossier expense / opening fee); compatibility and authorization are checked
     * AGAIN when the operation is recorded.
     */
    async selectAccounts(userId: string | undefined, operation: unknown, moyen?: unknown) {
        const authorization = this.authorization;
        const actor = await authorization.actor(userId);
        if (!authorization.can(actor, PERMISSIONS.FINANCE_ACCOUNT_SELECT)) throw new ForbiddenException('Action non autorisée.');
        const permitted: Record<string, boolean> = {
            PAIEMENT_FACTURE: authorization.holds(actor, PERMISSIONS.INVOICE_PAYMENT_CREATE),
            PROVISION: authorization.holds(actor, PERMISSIONS.PROVISION_CREATE),
            DEPENSE_DOSSIER: authorization.holds(actor, PERMISSIONS.FINANCE_DOSSIER_EXPENSE_CREATE),
            FRAIS_OUVERTURE_DOSSIER: authorization.can(actor, PERMISSIONS.FINANCE_OPENING_FEE_COLLECT),
        };
        if (typeof operation !== 'string' || !(operation in permitted)) throw new BadRequestException('Opération inconnue : PAIEMENT_FACTURE, PROVISION, DEPENSE_DOSSIER ou FRAIS_OUVERTURE_DOSSIER.');
        if (!permitted[operation]) throw new ForbiddenException('Action non autorisée.');
        const legacy: MoyenOperationCompte[] = [MoyenOperationCompte.CARTE, MoyenOperationCompte.MOBILE_MONEY];
        let method: MoyenOperationCompte | undefined;
        if (moyen !== undefined && moyen !== '') {
            if (typeof moyen !== 'string' || !Object.values(MoyenOperationCompte).includes(moyen as MoyenOperationCompte) || legacy.includes(moyen as MoyenOperationCompte)) {
                throw new BadRequestException('Moyen de paiement invalide.');
            }
            method = moyen as MoyenOperationCompte;
        }
        const where: Prisma.CaisseWhereInput = { active: true, devise: 'XOF' };
        // DEV-11 — a dossier expense is paid in cash from a physical cash account, always with the method ESPECES.
        if (operation === 'DEPENSE_DOSSIER') where.type = TypeCaisse.ESPECES;
        if (method && operation !== 'DEPENSE_DOSSIER') where.moyensOperation = { has: method };
        const rows = await this.prisma.caisse.findMany({ where, orderBy: { nom: 'asc' }, select: { id: true, nom: true, type: true, moyensOperation: true } });
        return rows
            .map(row => ({ id: row.id, libelle: row.nom, nom: row.nom, type: row.type,
                moyensOperation: operation === 'DEPENSE_DOSSIER' ? [MoyenOperationCompte.ESPECES] : row.moyensOperation.filter(item => !legacy.includes(item)) }))
            .filter(row => row.moyensOperation.length > 0);
    }

    /**
     * Dossiers usable for ONE financial action (invoice, payment, provision, dossier expense): id, reference and client name only.
     * No legal data, no KYC, no document, no history. Lawyers see only the dossiers where the action is theirs (assigned, or
     * responsible for invoices); the accountant and the principal see every dossier — for the financial action only.
     */
    async selectDossiers(userId: string | undefined, action: unknown, search?: unknown, limit?: unknown) {
        const authorization = this.authorization;
        const actor = await authorization.actor(userId);
        const permissions: Record<string, Permission> = {
            FACTURE: PERMISSIONS.INVOICE_CREATE, PAIEMENT: PERMISSIONS.INVOICE_PAYMENT_CREATE,
            PROVISION: PERMISSIONS.PROVISION_CREATE, DEPENSE: PERMISSIONS.FINANCE_DOSSIER_EXPENSE_CREATE,
        };
        if (typeof action !== 'string' || !(action in permissions)) throw new BadRequestException('Action inconnue : FACTURE, PAIEMENT, PROVISION ou DEPENSE.');
        const permission = permissions[action];
        if (!authorization.holds(actor, permission)) throw new ForbiddenException('Action non autorisée.');
        if (search !== undefined && (typeof search !== 'string' || search.length > 100)) throw new BadRequestException('Recherche invalide.');
        const term = typeof search === 'string' ? search.trim() : '';
        const take = Math.min(Math.max(Number.parseInt(String(limit ?? '20'), 10) || 20, 1), 50);
        const rows = await this.prisma.dossier.findMany({
            where: { AND: [authorization.dossierScopeWhere(actor, permission), term ? { OR: [
                { reference: { contains: term, mode: 'insensitive' } }, { client: { is: { nom: { contains: term, mode: 'insensitive' } } } }] } : {}] },
            orderBy: { reference: 'asc' }, take, select: { id: true, reference: true, client: { select: { nom: true } } },
        });
        return { items: rows.map(row => ({ id: row.id, reference: row.reference, clientNom: row.client.nom })) };
    }

    /** What the frontend may show for this user, from the database (never from the token). `portee` = scope of the financial access. */
    async permissionsContract(userId: string | undefined, loaded?: Actor) {
        const authorization = this.authorization;
        const actor = loaded ?? await authorization.actor(userId);
        const holds = (permission: Permission) => authorization.holds(actor, permission);
        const global = (permission: Permission) => authorization.hasGlobal(actor, permission);
        const portee = global(PERMISSIONS.FINANCE_ACCOUNT_READ) ? 'GLOBAL'
            : holds(PERMISSIONS.INVOICE_READ) ? 'DOSSIERS_AFFECTES'
            : holds(PERMISSIONS.FINANCE_OPENING_RECEIPT_READ) || authorization.can(actor, PERMISSIONS.FINANCE_OPENING_FEE_COLLECT) ? 'FRAIS_OUVERTURE_SEULEMENT' : 'AUCUN';
        return {
            portee,
            canViewFinance: portee !== 'AUCUN' && portee !== 'FRAIS_OUVERTURE_SEULEMENT',
            canViewCaisses: global(PERMISSIONS.FINANCE_ACCOUNT_READ), canCreateCaisse: global(PERMISSIONS.FINANCE_ACCOUNT_MANAGE),
            canUpdateCaisse: global(PERMISSIONS.FINANCE_ACCOUNT_MANAGE), canDeleteCaisse: global(PERMISSIONS.FINANCE_ACCOUNT_MANAGE),
            canViewMouvements: global(PERMISSIONS.FINANCE_MOVEMENT_READ), canViewDossierMouvements: holds(PERMISSIONS.FINANCE_MOVEMENT_READ),
            canCreateMouvement: global(PERMISSIONS.FINANCE_MOVEMENT_MANUAL), canTransferBetweenAccounts: global(PERMISSIONS.FINANCE_MOVEMENT_MANUAL),
            canCreateDossierExpense: holds(PERMISSIONS.FINANCE_DOSSIER_EXPENSE_CREATE),
            canViewInvoices: holds(PERMISSIONS.INVOICE_READ), canCreateInvoice: holds(PERMISSIONS.INVOICE_CREATE),
            canRecordInvoicePayment: holds(PERMISSIONS.INVOICE_PAYMENT_CREATE),
            canViewProvisions: holds(PERMISSIONS.PROVISION_READ), canCreateProvision: holds(PERMISSIONS.PROVISION_CREATE),
            canImputeProvision: global(PERMISSIONS.PROVISION_IMPUTE), canViewReceipts: holds(PERMISSIONS.RECEIPT_READ) || holds(PERMISSIONS.FINANCE_OPENING_RECEIPT_READ),
            canCancelFinancialOperation: global(PERMISSIONS.FINANCE_CANCEL), canCorrectDisplayRate: global(PERMISSIONS.FINANCE_RATE_CORRECT),
            canViewPieceJointes: global(PERMISSIONS.FINANCE_ATTACHMENT_READ), canManagePieceJointes: global(PERMISSIONS.FINANCE_ATTACHMENT_MANAGE),
            canExportFinance: global(PERMISSIONS.FINANCE_EXPORT), canViewDashboard: global(PERMISSIONS.FINANCE_DASHBOARD_READ),
            canSelectAccounts: holds(PERMISSIONS.FINANCE_ACCOUNT_SELECT), canCollectOpeningFee: authorization.can(actor, PERMISSIONS.FINANCE_OPENING_FEE_COLLECT),
            // Financial journal: principal + accountant globally, lawyers on their assigned dossiers.
            canViewAudit: holds(PERMISSIONS.ACTIVITY_LOG_FINANCE_READ),
        };
    }
}
