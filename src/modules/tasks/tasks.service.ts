import {
    BadRequestException,
    ForbiddenException,
    Injectable,
    NotFoundException,
    ConflictException,
    Optional,
} from '@nestjs/common';

import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { Actor, PERMISSIONS } from '../../common/authorization/permissions';
import { dedupeKeyOf } from '../notifications/notification.contracts';
import { CreateTaskDto } from './dto/create-task.dto';

@Injectable()
export class TasksService {
    constructor(
        private readonly prisma: PrismaService,
        // PERM-03.2 — central authorization: every decision from the database (assignment, responsibility, principal).
        private readonly authorization: AuthorizationService,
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

    // ====================================================================================================
    // PERM-03.2 — permissions (decisions from the database; the `role` arguments are kept for call
    // compatibility and are IGNORED: they come from the token and are never trusted).
    // ====================================================================================================

    private readonly include = {
        createur: { select: { id: true, name: true } },
        assigneA: { select: { id: true, name: true } },
        dossier: { select: { id: true, reference: true } },
    } satisfies Prisma.TacheInclude;

    private async serializable<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
        for (let attempt = 0; attempt < 10; attempt++) {
            try { return await this.prisma.$transaction(work, { isolationLevel: 'Serializable' }); }
            catch (error) {
                if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'P2034') throw error;
                if (attempt === 9) throw new ConflictException('Tâche modifiée simultanément. Veuillez réessayer.');
                await new Promise(resolve => setTimeout(resolve, 10 + Math.floor(Math.random() * 40)));
            }
        }
        throw new ConflictException('Veuillez réessayer cette opération.');
    }

    /**
     * What the actor may do with an existing task, from CURRENT rows:
     * - read: principal; the assignee (while still having access to the dossier of a dossier task); the
     *   supervisor (responsible lawyer of the dossier, or the creator of a general task who is still allowed to assign);
     * - manage (edit fields, reassign, delete): principal, supervisor, or the creator of their own personal task.
     */
    private async facts(
        actor: Actor,
        task: { createurId: string; assigneAId: string; dossierId: string | null },
        db: Pick<PrismaService, 'dossier'>,
    ) {
        const dossier = task.dossierId ? await this.authorization.dossierContext(task.dossierId, db) : null;
        const global = this.authorization.hasGlobal(actor, PERMISSIONS.TASK_READ_ALL);
        const readsDossier = !task.dossierId || (!!dossier && this.authorization.can(actor, PERMISSIONS.DOSSIER_READ, { dossier }));
        const supervisor = task.dossierId
            ? !!dossier && this.authorization.can(actor, PERMISSIONS.TASK_ASSIGN_DOSSIER, { dossier })
            : task.createurId === actor.id && this.authorization.can(actor, PERMISSIONS.TASK_ASSIGN_GENERAL);
        const assignee = task.assigneAId === actor.id && readsDossier;
        const personalOwner = task.createurId === actor.id && task.assigneAId === actor.id && readsDossier;
        return { canRead: global || supervisor || assignee, canManage: global || supervisor || personalOwner };
    }

    /**
     * Who may be given a task. Assigning to oneself is always allowed (on a dossier: if the dossier is visible to them);
     * assigning to someone else needs the assignment right (general: principal and lawyers; dossier: principal and the
     * responsible lawyer), and the recipient of a dossier task must ALREADY have access to the dossier — a task never
     * grants an assignment.
     */
    private async assertAssignable(actor: Actor, assigneeId: string, dossierId: string | null | undefined, db: Prisma.TransactionClient, newAssignee = true) {
        const assignee = await db.user.findUnique({ where: { id: assigneeId }, select: { id: true, role: true, active: true } });
        if (!assignee) throw new NotFoundException('L’utilisateur assigné n’existe pas.');
        // PERM-03.4 — a NEW assignment to an inactive account is refused; an existing assignee is never rewritten.
        if (newAssignee && !assignee.active) throw new BadRequestException('Le destinataire est inactif : il ne peut pas se voir assigner une tâche.');
        const self = assigneeId === actor.id;
        if (!dossierId) {
            if (!self) {
                if (!this.authorization.can(actor, PERMISSIONS.TASK_ASSIGN_GENERAL)) throw new ForbiddenException('Vous ne pouvez pas assigner une tâche à un autre utilisateur.');
            }
            return;
        }
        const context = await this.authorization.assertOnVisibleDossier(actor, self ? PERMISSIONS.DOSSIER_READ : PERMISSIONS.TASK_ASSIGN_DOSSIER, dossierId, db);
        if (!self) {
            const recipient: Actor = { id: assignee.id, role: assignee.role, isPrincipal: (await this.authorization.activePrincipalId(db)) === assignee.id };
            if (!this.authorization.can(recipient, PERMISSIONS.DOSSIER_READ, { dossier: context })) {
                throw new BadRequestException('Le destinataire n’a pas accès à ce dossier : affectez-le d’abord au dossier.');
            }
        }
    }

    /**
     * Derived flag (a dossier task whose assignee is no longer assigned to the dossier needs a new assignee) and PERM-05.1
     * capabilities decided by the registry: `manage` (edit fields, delete) and `reassign`. Dossier facts of the whole page are
     * read in ONE query; they are used for the decisions only and never serialised.
     */
    private async flagged<T extends { createurId: string; dossierId: string | null; assigneAId: string }>(tasks: T[], actor: Actor): Promise<(T & { reaffectationRequise: boolean; capabilities: { manage: boolean; reassign: boolean } })[]> {
        const [contexts, principalId] = await Promise.all([
            this.authorization.dossierContexts(tasks.map(task => task.dossierId)),
            tasks.some(task => task.dossierId) ? this.authorization.activePrincipalId() : Promise.resolve(null),
        ]);
        const global = this.authorization.hasGlobal(actor, PERMISSIONS.TASK_READ_ALL);
        return tasks.map(task => {
            const dossier = task.dossierId ? contexts.get(task.dossierId) ?? null : null;
            const readsDossier = !task.dossierId || (!!dossier && this.authorization.can(actor, PERMISSIONS.DOSSIER_READ, { dossier }));
            const supervisor = task.dossierId
                ? !!dossier && this.authorization.can(actor, PERMISSIONS.TASK_ASSIGN_DOSSIER, { dossier })
                : task.createurId === actor.id && this.authorization.can(actor, PERMISSIONS.TASK_ASSIGN_GENERAL);
            const personalOwner = task.createurId === actor.id && task.assigneAId === actor.id && readsDossier;
            const assignedHere = !!dossier && (dossier.responsableId === task.assigneAId || dossier.collaboratorIds.includes(task.assigneAId));
            return {
                ...task,
                reaffectationRequise: !!task.dossierId && task.assigneAId !== principalId && !assignedHere,
                capabilities: { manage: global || supervisor || personalOwner, reassign: global || supervisor },
            };
        });
    }

    /** Créer une tâche : pour soi (tout profil) ou pour autrui selon le droit d'attribution. */
    async create(
        dto: CreateTaskDto,
        createurId: string,
        _role?: string,
    ) {
        void _role;
        // DEV-02 — task and notification are created in ONE transaction; the e-mail leaves after the commit.
        const { task, notificationId } = await this.serializable(async (tx) => {
            const actor = await this.authorization.actor(createurId, tx).catch(() => null);
            if (!actor) throw new BadRequestException('Utilisateur connecté introuvable.');
            await this.assertAssignable(actor, dto.assigneAId, dto.dossierId, tx);
            const created = await tx.tache.create({
                data: {
                    titre: dto.titre,
                    description: dto.description,
                    priorite: dto.priorite,
                    ...(dto.statut !== undefined && { statut: dto.statut as any }),
                    dateEcheance: dto.dateEcheance ? new Date(dto.dateEcheance) : undefined,
                    createurId,
                    assigneAId: dto.assigneAId,
                    // DEV-02 — assignment number 1: identifies the creation event (notification dedupe key).
                    assignationVersion: 1,
                    dossierId: dto.dossierId ?? undefined,
                },
                include: this.include,
            });
            const notificationId = await this.notifyAssignee(tx, created, { id: createurId, name: (await tx.user.findUniqueOrThrow({ where: { id: createurId }, select: { name: true } })).name }, false);
            return { task: created, notificationId };
        });
        this.notifications?.scheduleEmail([notificationId]);
        return task;
    }

    /** Tâches visibles : principal = toutes ; sinon les siennes (accès au dossier requis), celles qu'il supervise. */
    async findAll(
        userId: string,
        _role?: string,
        dossierId?: string,
    ) {
        void _role;
        const actor = await this.authorization.actor(userId);
        const visible: Prisma.TacheWhereInput = this.authorization.hasGlobal(actor, PERMISSIONS.TASK_READ_ALL) ? {} : {
            OR: [
                { assigneAId: actor.id, OR: [{ dossierId: null }, { dossier: this.authorization.dossierScopeWhere(actor, PERMISSIONS.DOSSIER_READ) }] },
                { dossierId: { not: null }, dossier: this.authorization.dossierScopeWhere(actor, PERMISSIONS.TASK_ASSIGN_DOSSIER) },
                ...(this.authorization.holds(actor, PERMISSIONS.TASK_ASSIGN_GENERAL) ? [{ createurId: actor.id, dossierId: null }] : []),
            ],
        };
        const tasks = await this.prisma.tache.findMany({
            where: { AND: [visible, dossierId === undefined ? {} : { dossierId }] },
            orderBy: [{ dateEcheance: 'asc' }, { createdAt: 'desc' }],
            include: this.include,
        });
        return this.flagged(tasks, actor);
    }

    async findOne(
        id: string,
        userId: string,
        _role?: string,
    ) {
        void _role;
        const actor = await this.authorization.actor(userId);
        const task = await this.prisma.tache.findUnique({ where: { id }, include: this.include });
        if (!task || !(await this.facts(actor, task, this.prisma)).canRead) throw new NotFoundException('Tâche introuvable.');
        return (await this.flagged([task], actor))[0];
    }

    /**
     * Modifier une tâche. Le destinataire ne change que le STATUT ; tout autre champ (titre, description, priorité,
     * échéance, dossier, destinataire) exige un droit de gestion. Les valeurs inchangées ne comptent pas comme
     * modification (un formulaire complet renvoyé tel quel reste un simple changement de statut).
     */
    async update(
        id: string,
        dto: Partial<CreateTaskDto>,
        userId: string,
        _role?: string,
    ) {
        void _role;
        // The task row is locked FIRST (FOR UPDATE, read-committed as before DEV-02): concurrent writers queue on the row
        // and each decision (authorization facts included) is taken on the state committed by the previous one.
        const { task, notificationId } = await this.prisma.$transaction(async (tx) => {
            // DEV-02 — the row is LOCKED FIRST (before any other read, so the snapshot is taken after the lock), then the
            // change of assignee is decided on its CURRENT state: concurrent requests assigning the same person produce
            // ONE assignment event, hence ONE notification.
            const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Tache" WHERE "id" = ${id} FOR UPDATE`;
            const actor = await this.authorization.actor(userId, tx);
            const current = locked ? await tx.tache.findUnique({ where: { id } }) : null;
            if (!current) throw new NotFoundException('Tâche introuvable.');
            const facts = await this.facts(actor, current, tx);
            if (!facts.canRead) throw new NotFoundException('Tâche introuvable.');
            const targetDossier = dto.dossierId === undefined ? current.dossierId : dto.dossierId || null;
            const assigneeChanged = dto.assigneAId !== undefined && dto.assigneAId !== current.assigneAId;
            const dossierChanged = targetDossier !== current.dossierId;
            const sameDate = dto.dateEcheance === undefined || (dto.dateEcheance ? new Date(dto.dateEcheance).getTime() : null) === (current.dateEcheance?.getTime() ?? null);
            const fieldsChanged = assigneeChanged || dossierChanged || !sameDate ||
                (dto.titre !== undefined && dto.titre !== current.titre) ||
                (dto.description !== undefined && (dto.description ?? null) !== current.description) ||
                (dto.priorite !== undefined && dto.priorite !== current.priorite);
            if (fieldsChanged && !facts.canManage) {
                throw new ForbiddenException(assigneeChanged ? 'Vous ne pouvez pas réassigner cette tâche.' : 'Seul le statut de cette tâche peut être modifié par son destinataire.');
            }
            if (assigneeChanged || dossierChanged) {
                await this.assertAssignable(actor, dto.assigneAId ?? current.assigneAId, targetDossier, tx, assigneeChanged);
            }
            const updated = await tx.tache.update({
                where: { id },
                data: {
                    ...(assigneeChanged && { assignationVersion: { increment: 1 } }),
                    ...(dto.titre !== undefined && { titre: dto.titre }),
                    ...(dto.description !== undefined && { description: dto.description }),
                    ...(dto.priorite !== undefined && { priorite: dto.priorite }),
                    ...(dto.statut !== undefined && { statut: dto.statut as any }),
                    ...(dto.assigneAId !== undefined && { assigneAId: dto.assigneAId }),
                    ...(dto.dossierId !== undefined && { dossierId: dto.dossierId || null }),
                    ...(dto.dateEcheance !== undefined && { dateEcheance: dto.dateEcheance ? new Date(dto.dateEcheance) : null }),
                },
                include: this.include,
            });
            // Only a NEW assignee is notified (never the previous one, never a self-assignment).
            const author = assigneeChanged ? await tx.user.findUnique({ where: { id: userId }, select: { id: true, name: true } }) : null;
            const notificationId = assigneeChanged && author ? await this.notifyAssignee(tx, updated, author, true) : null;
            return { task: updated, notificationId };
        });
        this.notifications?.scheduleEmail([notificationId]);
        return task;
    }

    async updateStatus(
        id: string,
        statut: string,
        userId: string,
        _role?: string,
    ) {
        if (!['A_FAIRE', 'EN_COURS', 'TERMINEE', 'ANNULEE'].includes(statut)) throw new BadRequestException('Statut de tâche invalide.');
        return this.update(id, { statut: statut as CreateTaskDto['statut'] }, userId, _role);
    }

    /** Suppression : principal, superviseur (avocat responsable du dossier / créateur habilité) ou créateur de sa tâche personnelle. */
    async remove(
        id: string,
        userId: string,
        _role?: string,
    ) {
        void _role;
        return this.serializable(async (tx) => {
            const actor = await this.authorization.actor(userId, tx);
            const task = await tx.tache.findUnique({ where: { id } });
            if (!task) throw new NotFoundException('Tâche introuvable.');
            const facts = await this.facts(actor, task, tx);
            if (!facts.canRead) throw new NotFoundException('Tâche introuvable.');
            if (!facts.canManage) throw new ForbiddenException('Vous n’êtes pas autorisé à supprimer une tâche.');
            await tx.tache.delete({ where: { id } });
            return { message: 'Tâche supprimée avec succès.' };
        });
    }
}
