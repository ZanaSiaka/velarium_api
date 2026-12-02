import {
    BadRequestException,
    ForbiddenException,
    Injectable,
    NotFoundException,
    Optional,
} from '@nestjs/common';

import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { dedupeKeyOf } from '../notifications/notification.contracts';
import { CreateTaskDto } from './dto/create-task.dto';

@Injectable()
export class TasksService {
    constructor(
        private readonly prisma: PrismaService,
        // DEV-02 — optional so that existing direct constructions keep working (no notification then).
        @Optional() private readonly notifications?: NotificationsService,
    ) { }

    /**
     * DEV-02 — notification of a NEW assignee, written INSIDE the business transaction (nothing exists if
     * the operation fails). Never for a self-assignment; one event = one dedupe key
     * (task + assignment number), so a replay or a concurrent identical request cannot duplicate it.
     * Returns the notification id (to be e-mailed after the commit), or null.
     */
    private async notifyAssignee(
        tx: Prisma.TransactionClient,
        task: { id: string; titre: string; priorite: string; dateEcheance: Date | null; assigneAId: string; assignationVersion: number },
        actor: { id: string; name: string },
        reassignation: boolean,
    ): Promise<string | null> {
        if (!this.notifications || task.assigneAId === actor.id) return null;
        const { id } = await this.notifications.createInTransaction(tx, {
            destinataireId: task.assigneAId,
            auteurId: actor.id,
            type: 'TACHE_ASSIGNEE',
            titre: reassignation ? 'Tâche réassignée' : 'Nouvelle tâche assignée',
            message: `${actor.name} vous a ${reassignation ? 'réassigné' : 'assigné'} la tâche « ${task.titre} ».`,
            lien: `/tasks?tache=${encodeURIComponent(task.id)}`,
            entiteType: 'Tache',
            entiteId: task.id,
            dedupeKey: dedupeKeyOf('TACHE_ASSIGNEE', task.id, task.assignationVersion),
            // E-mail: whitelisted, non-confidential values only (no title, no dossier, no client).
            email: { variables: {
                assigneurNom: actor.name, priorite: task.priorite,
                dateEcheance: task.dateEcheance ? task.dateEcheance.toISOString() : null, reassignation,
            } },
        });
        return id;
    }

    /**
     * Créer une tâche
     *
     * AVOCAT :
     * peut assigner la tâche à n'importe quel utilisateur.
     *
     * Autres rôles :
     * doivent obligatoirement s'assigner
     * la tâche à eux-mêmes.
     */
    async create(
        dto: CreateTaskDto,
        createurId: string,
        role: string,
    ) {
        // Vérifier que le créateur existe
        const createur = await this.prisma.user.findUnique({
            where: {
                id: createurId,
            },
        });

        if (!createur) {
            throw new BadRequestException(
                'Utilisateur connecté introuvable.',
            );
        }

        /**
         * Seul l'AVOCAT peut assigner
         * une tâche à un autre utilisateur.
         */
        if (
            role !== 'AVOCAT' &&
            dto.assigneAId !== createurId
        ) {
            throw new ForbiddenException(
                'Vous ne pouvez pas assigner une tâche à un autre utilisateur.',
            );
        }

        // Vérifier que l'utilisateur assigné existe
        const assigneA = await this.prisma.user.findUnique({
            where: {
                id: dto.assigneAId,
            },
        });

        if (!assigneA) {
            throw new NotFoundException(
                'L’utilisateur assigné n’existe pas.',
            );
        }

        // Vérifier que le dossier existe s'il est fourni
        if (dto.dossierId) {
            const dossier =
                await this.prisma.dossier.findUnique({
                    where: {
                        id: dto.dossierId,
                    },
                });

            if (!dossier) {
                throw new NotFoundException(
                    'Le dossier indiqué n’existe pas.',
                );
            }
        }

        // DEV-02 — task and notification are created in ONE transaction; the e-mail leaves after the commit.
        const { task, notificationId } = await this.prisma.$transaction(async (tx) => {
        const created = await tx.tache.create({
            data: {
                titre: dto.titre,

                description: dto.description,

                priorite: dto.priorite,

                ...(dto.statut !== undefined && {
                    statut: dto.statut as any,
                }),

                dateEcheance: dto.dateEcheance
                    ? new Date(dto.dateEcheance)
                    : undefined,

                createurId,

                assigneAId: dto.assigneAId,

                // DEV-02 — assignment number 1: identifies the creation event (notification dedupe key).
                assignationVersion: 1,

                dossierId:
                    dto.dossierId ?? undefined,
            },

            include: {
                createur: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },

                assigneA: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },

                dossier: {
                    select: {
                        id: true,
                        reference: true,
                    },
                },
            },
        });
        const notificationId = await this.notifyAssignee(tx, created, { id: createurId, name: createur.name }, false);
        return { task: created, notificationId };
        });
        this.notifications?.scheduleEmail([notificationId]);
        return task;
    }

    /**
     * Récupérer les tâches
     *
     * AVOCAT :
     * retourne toutes les tâches.
     *
     * Autres rôles :
     * retourne uniquement les tâches
     * qui leur sont assignées.
     */
    async findAll(
        userId: string,
        role: string,
        dossierId?: string,
    ) {
        return this.prisma.tache.findMany({
            where: {
                ...(role === 'AVOCAT' ? {} : { assigneAId: userId }),
                ...(dossierId === undefined ? {} : { dossierId }),
            },

            orderBy: [
                {
                    dateEcheance: 'asc',
                },
                {
                    createdAt: 'desc',
                },
            ],

            include: {
                createur: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },

                assigneA: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },

                dossier: {
                    select: {
                        id: true,
                        reference: true,
                    },
                },
            },
        });
    }

    /**
     * Récupérer une tâche
     *
     * AVOCAT :
     * peut consulter n'importe quelle tâche.
     *
     * Autres rôles :
     * peuvent uniquement consulter
     * une tâche qui leur est assignée.
     */
    async findOne(
        id: string,
        userId: string,
        role: string,
    ) {
        const task =
            await this.prisma.tache.findUnique({
                where: {
                    id,
                },

                include: {
                    createur: {
                        select: {
                            id: true,
                            name: true,
                            email: true,
                        },
                    },

                    assigneA: {
                        select: {
                            id: true,
                            name: true,
                            email: true,
                        },
                    },

                    dossier: {
                        select: {
                            id: true,
                            reference: true,
                        },
                    },
                },
            });

        if (!task) {
            throw new NotFoundException(
                'Tâche introuvable.',
            );
        }

        // Un non-AVOCAT ne peut consulter
        // que sa propre tâche.
        if (
            role !== 'AVOCAT' &&
            task.assigneAId !== userId
        ) {
            throw new ForbiddenException(
                'Vous n’avez pas accès à cette tâche.',
            );
        }

        return task;
    }

    /**
     * Modifier une tâche
     *
     * AVOCAT :
     * peut modifier toutes les tâches.
     *
     * Autres rôles :
     * peuvent uniquement modifier
     * leurs propres tâches.
     */
    async update(
        id: string,
        dto: Partial<CreateTaskDto>,
        userId: string,
        role: string,
    ) {
        const existingTask =
            await this.prisma.tache.findUnique({
                where: {
                    id,
                },
            });

        if (!existingTask) {
            throw new NotFoundException(
                'Tâche introuvable.',
            );
        }

        // Vérifier les droits d'accès
        if (
            role !== 'AVOCAT' &&
            existingTask.assigneAId !== userId
        ) {
            throw new ForbiddenException(
                'Vous n’avez pas accès à cette tâche.',
            );
        }

        /**
         * Seul l'AVOCAT peut changer
         * l'utilisateur assigné.
         */
        if (
            dto.assigneAId !== undefined &&
            role !== 'AVOCAT' &&
            dto.assigneAId !== existingTask.assigneAId
        ) {
            throw new ForbiddenException(
                'Vous ne pouvez pas réassigner cette tâche.',
            );
        }

        // Vérifier le nouvel utilisateur assigné
        if (dto.assigneAId) {
            const assigneA =
                await this.prisma.user.findUnique({
                    where: {
                        id: dto.assigneAId,
                    },
                });

            if (!assigneA) {
                throw new NotFoundException(
                    'L’utilisateur assigné n’existe pas.',
                );
            }
        }

        // Vérifier le nouveau dossier
        if (dto.dossierId) {
            const dossier =
                await this.prisma.dossier.findUnique({
                    where: {
                        id: dto.dossierId,
                    },
                });

            if (!dossier) {
                throw new NotFoundException(
                    'Le dossier indiqué n’existe pas.',
                );
            }
        }

        // DEV-02 — the row is LOCKED, then the change of assignee is decided on its CURRENT state: two
        // concurrent requests assigning the same person produce ONE assignment event, hence ONE notification.
        const actor = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true } });
        const { task, notificationId } = await this.prisma.$transaction(async (tx) => {
        const [current] = await tx.$queryRaw<{ assigneAId: string }[]>`SELECT "assigneAId" FROM "Tache" WHERE "id" = ${id} FOR UPDATE`;
        if (!current) {
            throw new NotFoundException(
                'Tâche introuvable.',
            );
        }
        const assigneeChanged = dto.assigneAId !== undefined && dto.assigneAId !== current.assigneAId;
        const updated = await tx.tache.update({
            where: {
                id,
            },

            data: {
                ...(assigneeChanged && {
                    assignationVersion: { increment: 1 },
                }),

                ...(dto.titre !== undefined && {
                    titre: dto.titre,
                }),

                ...(dto.description !== undefined && {
                    description: dto.description,
                }),

                ...(dto.priorite !== undefined && {
                    priorite: dto.priorite,
                }),

                ...(dto.statut !== undefined && {
                    statut: dto.statut as any,
                }),

                ...(dto.assigneAId !== undefined && {
                    assigneAId: dto.assigneAId,
                }),

                ...(dto.dossierId !== undefined && {
                    dossierId:
                        dto.dossierId || null,
                }),

                ...(dto.dateEcheance !== undefined && {
                    dateEcheance:
                        dto.dateEcheance
                            ? new Date(dto.dateEcheance)
                            : null,
                }),
            },

            include: {
                createur: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },

                assigneA: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },

                dossier: {
                    select: {
                        id: true,
                        reference: true,
                    },
                },
            },
        });
        // Only a NEW assignee is notified (never the previous one, never a self-assignment).
        const notificationId = assigneeChanged && actor
            ? await this.notifyAssignee(tx, updated, actor, true)
            : null;
        return { task: updated, notificationId };
        });
        this.notifications?.scheduleEmail([notificationId]);
        return task;
    }

    /**
     * Changer le statut d'une tâche
     *
     * AVOCAT :
     * peut changer le statut de n'importe quelle tâche.
     *
     * Autres rôles :
     * uniquement leurs propres tâches.
     */
    async updateStatus(
        id: string,
        statut: string,
        userId: string,
        role: string,
    ) {
        const task =
            await this.prisma.tache.findUnique({
                where: {
                    id,
                },
            });

        if (!task) {
            throw new NotFoundException(
                'Tâche introuvable.',
            );
        }

        // Vérifier les droits
        if (
            role !== 'AVOCAT' &&
            task.assigneAId !== userId
        ) {
            throw new ForbiddenException(
                'Vous n’avez pas accès à cette tâche.',
            );
        }

        const statutsAutorises = [
            'A_FAIRE',
            'EN_COURS',
            'TERMINEE',
            'ANNULEE',
        ];

        if (!statutsAutorises.includes(statut)) {
            throw new BadRequestException(
                'Statut de tâche invalide.',
            );
        }

        return this.prisma.tache.update({
            where: {
                id,
            },

            data: {
                statut: statut as any,
            },

            include: {
                createur: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },

                assigneA: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },

                dossier: {
                    select: {
                        id: true,
                        reference: true,
                    },
                },
            },
        });
    }

    /**
     * Supprimer une tâche
     *
     * Seul l'AVOCAT peut supprimer une tâche.
     */
    async remove(
        id: string,
        userId: string,
        role: string,
    ) {
        const task =
            await this.prisma.tache.findUnique({
                where: {
                    id,
                },
            });

        if (!task) {
            throw new NotFoundException(
                'Tâche introuvable.',
            );
        }

        /**
         * Pour l'instant, suppression réservée
         * à l'AVOCAT.
         */
        if (role !== 'AVOCAT') {
            throw new ForbiddenException(
                'Vous n’êtes pas autorisé à supprimer une tâche.',
            );
        }

        await this.prisma.tache.delete({
            where: {
                id,
            },
        });

        return {
            message:
                'Tâche supprimée avec succès.',
        };
    }
}
