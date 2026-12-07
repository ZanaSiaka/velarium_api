import { DOSSIER_REFERENCE_SELECT } from '../../common/dossier-projections';
import { BILLING_CASH_INCLUDE, isCancelledCash, paymentCancellation } from '../../common/finance/billing';
import {
    ForbiddenException,
    Injectable,
    Optional,
} from '@nestjs/common';

import {
    PrismaService,
} from '../../prisma/prisma.service';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { PERMISSIONS } from '../../common/authorization/permissions';

@Injectable()
export class PaiementsService {
    constructor(
        private readonly prisma:
            PrismaService,
        // PERM-03.4 — central authorization is MANDATORY (fail-closed).
        private readonly authorization: AuthorizationService,
    ) { }

    async findAll(userId?: string) {
        // PERM-03.3 — principal / accountant: every payment and provision; ordinary lawyer: those of his ASSIGNED dossiers only,
        // and the account is reduced to what identifies it (no institution, account number or holder).
        const actor = await this.authorization.actor(userId);
        if (!this.authorization.holds(actor, PERMISSIONS.INVOICE_READ)) throw new ForbiddenException('Action non autorisée.');
        const allowed: string[] | null = await this.authorization.financeDossierIds(actor, PERMISSIONS.INVOICE_READ);
        const restricted = allowed !== null;
        const account = <T extends { id: string; nom: string; type: unknown } | null>(value: T) =>
            !restricted || !value ? value : ({ id: value.id, nom: value.nom, type: value.type } as T);
        const [
            paiements,
            provisions,
        ] =
            await Promise.all([
                this.prisma.paiement.findMany({
                    where: allowed ? { facture: { dossierId: { in: allowed } } } : undefined,
                    orderBy: {
                        datePaiement:
                            'desc',
                    },

                    include: {
                        facture: {
                            include: {
                                client:
                                    true,

                                dossier: { select: DOSSIER_REFERENCE_SELECT },
                            },
                        },

                        mouvementFinance: {
                            include: {
                                caisse: {
                                    select: {
                                        id:
                                            true,

                                        nom:
                                            true,

                                        type:
                                            true,

                                        institution:
                                            true,

                                        identifiant:
                                            true,

                                        titulaire:
                                            true,
                                    },
                                },

                                // FINANCE F04.4 — cancellation state (same rule as billing.ts).
                                contrePassation: BILLING_CASH_INCLUDE.contrePassation,

                                annulationOrigine: BILLING_CASH_INCLUDE.annulationOrigine,
                            },
                        },
                    },
                }),

                this.prisma.provision.findMany({
                    where: allowed ? { dossierId: { in: allowed } } : undefined,
                    orderBy: {
                        datePaiement:
                            'desc',
                    },

                    include: {
                        dossier: {
                            select: { ...DOSSIER_REFERENCE_SELECT,
                                client:
                                    true,
                            },
                        },

                        facture:
                            true,

                        mouvementFinance: {
                            include: {
                                // FINANCE F04.5 — cancellation state of the provision (same rule as payments).
                                contrePassation: BILLING_CASH_INCLUDE.contrePassation,
                                annulationOrigine: BILLING_CASH_INCLUDE.annulationOrigine,
                                caisse: {
                                    select: {
                                        id:
                                            true,

                                        nom:
                                            true,

                                        type:
                                            true,

                                        institution:
                                            true,

                                        identifiant:
                                            true,

                                        titulaire:
                                            true,
                                    },
                                },
                            },
                        },
                    },
                }),
            ]);

        const paiementsNormalises =
            paiements.map(
                (paiement) => ({
                    id:
                        paiement.id,

                    type:
                        'PAIEMENT' as const,

                    date:
                        paiement.datePaiement,

                    montant:
                        Number(
                            paiement.montant,
                        ),
                    montantExact: paiement.montant.toFixed(2),

                    moyenPaiement:
                        paiement.moyenPaiement,

                    note:
                        paiement.note,

                    client: {
                        id:
                            paiement.facture
                                .client.id,

                        nom:
                            paiement.facture
                                .client.nom,
                    },

                    dossier: {
                        id:
                            paiement.facture
                                .dossier.id,

                        reference:
                            paiement.facture
                                .dossier.reference,
                    },

                    facture: {
                        id:
                            paiement.facture.id,

                        numero:
                            paiement.facture
                                .numero,
                    },

                    mouvementFinance:
                        paiement.mouvementFinance
                            ? {
                                id:
                                    paiement
                                        .mouvementFinance
                                        .id,

                                source:
                                    paiement
                                        .mouvementFinance
                                        .source,

                                reference:
                                    paiement
                                        .mouvementFinance
                                        .reference,

                                compte:
                                    account(paiement
                                        .mouvementFinance
                                        .caisse),
                            }
                            : null,

                    // FINANCE F04.4 — kept in the list, flagged as cancelled.
                    annule: isCancelledCash(paiement.mouvementFinance),

                    annulation: paymentCancellation(paiement.mouvementFinance),
                }),
            );

        const provisionsNormalisees =
            provisions.map(
                (provision) => ({
                    id:
                        provision.id,

                    type:
                        'PROVISION' as const,

                    date:
                        provision.datePaiement,

                    montant:
                        Number(
                            provision.montant,
                        ),
                    montantExact: provision.montant.toFixed(2),

                    moyenPaiement:
                        provision.moyenPaiement,

                    note:
                        provision.note,

                    client: {
                        id:
                            provision.dossier
                                .client.id,

                        nom:
                            provision.dossier
                                .client.nom,
                    },

                    dossier: {
                        id:
                            provision.dossier.id,

                        reference:
                            provision.dossier
                                .reference,
                    },

                    // FINANCE F04.5 — a cancelled provision stays listed with its cancellation metadata.
                    annule: isCancelledCash(provision.mouvementFinance),
                    annulation: paymentCancellation(provision.mouvementFinance),

                    facture:
                        provision.facture
                            ? {
                                id:
                                    provision
                                        .facture.id,

                                numero:
                                    provision
                                        .facture.numero,
                            }
                            : null,

                    mouvementFinance:
                        provision.mouvementFinance
                            ? {
                                id:
                                    provision
                                        .mouvementFinance
                                        .id,

                                source:
                                    provision
                                        .mouvementFinance
                                        .source,

                                reference:
                                    provision
                                        .mouvementFinance
                                        .reference,

                                compte:
                                    account(provision
                                        .mouvementFinance
                                        .caisse),
                            }
                            : null,
                }),
            );

        return [
            ...paiementsNormalises,
            ...provisionsNormalisees,
        ].sort(
            (a, b) =>
                new Date(
                    b.date,
                ).getTime() -
                new Date(
                    a.date,
                ).getTime(),
        );
    }
}
