import { BadRequestException, ConflictException, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { randomBytes, randomUUID } from 'crypto';
import * as bcrypt from 'bcryptjs';
import { InvitationSecurityAction, Prisma, UserInvitation, UserInvitationStatus } from '../../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { InvitationAuthorizationService } from './invitation-authorization.service';
import { INVITATION_DELIVERY_PUBLIC_SELECT, INVITATION_MANAGEMENT_SELECT } from './invitation-contracts';
import { canonicalInvitationEmail, assertInvitationTransition, invitationTokenFingerprint } from './invitation-policy';
import { InvitationDraftDto } from './dto/invitation-foundation.dto';
import { ActivateInvitationDto, InvitationListQueryDto, ValidateInvitationActivationDto } from './dto/invitation-lifecycle.dto';
import { InvitationSettings } from './invitation-settings';
import { existingCanonicalUser, invitationReadTransaction, invitationTransaction, lockInvitationActors, lockInvitationAuthority, lockInvitationIdentity, mapInvitationPersistenceError } from './invitation-transactions';
import { InvitationDeliverySealer } from './invitation-delivery-crypto';
import { enqueueInvitationDelivery, invalidateInvitationDeliveries } from './invitation-delivery-outbox';

const fingerprint = invitationTokenFingerprint;
const expired = (row: Pick<UserInvitation, 'expiresAt' | 'provisionalExpiresAt'>, now: Date) => row.expiresAt <= now || row.provisionalExpiresAt <= now;
type Secrets = { token: string; provisional: string; tokenHash: string; passwordHash: string };

@Injectable()
export class InvitationsService {
  constructor(private readonly prisma: PrismaService, private readonly authorization: InvitationAuthorizationService,
    private readonly settings: InvitationSettings, private readonly sealer: InvitationDeliverySealer) {}

  /** Fails closed (503) BEFORE any secret generation or write if config or keys are missing/invalid. */
  private assertDeliveryReady() {
    this.settings.read(); this.settings.activationOrigin();
    const delivery = this.settings.delivery(); this.sealer.assertReady();
    return delivery;
  }
  private async secrets(): Promise<Secrets> {
    const token = randomBytes(32).toString('hex'), provisional = randomBytes(24).toString('base64url');
    return { token, provisional, tokenHash: fingerprint(token), passwordHash: await bcrypt.hash(provisional, 12) };
  }
  private async event(tx: Prisma.TransactionClient, action: InvitationSecurityAction, row: Pick<UserInvitation, 'id' | 'authorityVersion'>, actorUserId?: string, operationReference?: string) {
    await tx.invitationSecurityEvent.create({ data: { action, invitationId: row.id, authorityVersion: row.authorityVersion,
      actorUserId: actorUserId ?? null, adminOperationReference: operationReference ?? null } });
  }
  private async expirePending(tx: Prisma.TransactionClient, canonical: string, now: Date, actorId: string) {
    const rows = await tx.userInvitation.findMany({ where: { emailCanonical: canonical, status: 'PENDING',
      OR: [{ expiresAt: { lte: now } }, { provisionalExpiresAt: { lte: now } }] }, select: { id: true, authorityVersion: true } });
    for (const row of rows) {
      await tx.userInvitation.update({ where: { id: row.id }, data: { status: 'EXPIRED' } });
      await this.event(tx, 'INVITATION_EXPIRED', row, actorId);
    }
    await invalidateInvitationDeliveries(tx, rows.map(row => row.id), 'INVITATION_EXPIRED');
  }
  private async available(tx: Prisma.TransactionClient, canonical: string, now: Date) {
    if (await existingCanonicalUser(tx, canonical)) throw new ConflictException('Cette identité possède déjà un compte ou nécessite une vérification administrative.');
    if (await tx.userInvitation.findFirst({ where: { emailCanonical: canonical, status: 'PENDING' }, select: { id: true } })) {
      throw new ConflictException('Une invitation est déjà en attente pour cette identité.');
    }
    const count = await tx.userInvitation.count({ where: { emailCanonical: canonical, createdAt: { gte: new Date(now.getTime() - 86_400_000) } } });
    if (count >= this.settings.read().maxPerIdentityPerDay) throw new ConflictException('Limite quotidienne atteinte pour cette identité.');
  }
  /**
   * AUTH-02.3.1: invitation + hashes + security event + ENCRYPTED delivery request are written
   * in ONE transaction. No transport/network call happens here or before commit; the delivery
   * worker submits after commit. Raw secrets leave this method only sealed.
   */
  private async insertAndEnqueue(tx: Prisma.TransactionClient, actorId: string, dto: InvitationDraftDto, version: number,
    secrets: Secrets, minRemainingSeconds: number, operationReference?: string) {
    const policy = this.settings.read(), now = new Date();
    const { delivery: _absent, ...invitation } = await tx.userInvitation.create({ data: { email: dto.email.trim(), emailCanonical: canonicalInvitationEmail(dto.email),
      role: dto.role, createdById: actorId, authorityVersion: version, tokenHash: secrets.tokenHash, provisionalPasswordHash: secrets.passwordHash,
      createdAt: now, expiresAt: new Date(now.getTime() + policy.linkSeconds * 1000),
      provisionalExpiresAt: new Date(now.getTime() + policy.provisionalSeconds * 1000) }, select: INVITATION_MANAGEMENT_SELECT });
    await this.event(tx, 'INVITATION_CREATED', invitation, actorId, operationReference);
    const delivery = await enqueueInvitationDelivery(tx, this.sealer, invitation,
      { token: secrets.token, provisionalPassword: secrets.provisional }, minRemainingSeconds);
    // Recorded and awaiting the worker: NOT submitted to Brevo. Never return token/secret/hashes.
    return { invitation: { ...invitation, delivery }, delivery: { status: delivery.status, emailSubmitted: false as const } };
  }
  async create(actorId: string, dto: InvitationDraftDto) {
    await this.authorization.assertCanInvite(actorId, dto.role);
    const delivery = this.assertDeliveryReady();
    const secrets = await this.secrets(), canonical = canonicalInvitationEmail(dto.email);
    return invitationTransaction(this.prisma, async tx => {
      const authority = await lockInvitationAuthority(tx); await lockInvitationIdentity(tx, canonical);
      await lockInvitationActors(tx, [actorId, authority.principalUserId]);
      const permissions = await this.authorization.assertCanInvite(actorId, dto.role, tx);
      await this.expirePending(tx, canonical, new Date(), actorId);
      await this.available(tx, canonical, new Date());
      return this.insertAndEnqueue(tx, actorId, dto, permissions.authorityVersion, secrets, delivery.minRemainingSeconds);
    });
  }
  async list(actorId: string, query: InvitationListQueryDto) {
    return invitationReadTransaction(this.prisma, async tx => {
      const scope = await this.authorization.managementWhere(actorId, tx);
      const where: Prisma.UserInvitationWhereInput = { AND: [scope.where, ...(query.status ? [{ status: query.status }] : [])] };
      const items = await tx.userInvitation.findMany({ where, select: INVITATION_MANAGEMENT_SELECT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (query.page - 1) * query.limit, take: query.limit });
      return { items, total: await tx.userInvitation.count({ where }), page: query.page, limit: query.limit };
    });
  }
  async detail(actorId: string, id: string) {
    return invitationReadTransaction(this.prisma, async tx => {
      await this.authorization.assertCanManage(actorId, id, tx);
      return tx.userInvitation.findUniqueOrThrow({ where: { id }, select: INVITATION_MANAGEMENT_SELECT });
    });
  }
  async revoke(actorId: string, id: string) {
    const result = await invitationTransaction(this.prisma, async tx => {
      const authority = await lockInvitationAuthority(tx);
      const initial = await tx.userInvitation.findUnique({ where: { id }, select: { emailCanonical: true } });
      if (!initial) throw new BadRequestException('Invitation introuvable.');
      await lockInvitationIdentity(tx, initial.emailCanonical); await lockInvitationActors(tx, [actorId, authority.principalUserId]);
      await this.authorization.assertCanManage(actorId, id, tx);
      const row = await tx.userInvitation.findUniqueOrThrow({ where: { id } });
      if (row.status !== 'PENDING') throw new ConflictException('Cette invitation est déjà terminée.');
      if (expired(row, new Date())) {
        await tx.userInvitation.update({ where: { id }, data: { status: 'EXPIRED' } });
        await this.event(tx, 'INVITATION_EXPIRED', row, actorId);
        await invalidateInvitationDeliveries(tx, [id], 'INVITATION_EXPIRED');
        return { expired: true as const };
      }
      assertInvitationTransition(row.status, UserInvitationStatus.REVOKED);
      const invitation = await tx.userInvitation.update({ where: { id }, data: { status: 'REVOKED', revokedAt: new Date(), revokedById: actorId }, select: INVITATION_MANAGEMENT_SELECT });
      await this.event(tx, 'INVITATION_REVOKED', row, actorId);
      await invalidateInvitationDeliveries(tx, [id], 'INVITATION_REVOKED');
      const delivery = await tx.invitationDelivery.findUnique({ where: { invitationId: id }, select: INVITATION_DELIVERY_PUBLIC_SELECT });
      return { expired: false as const, invitation: { ...invitation, delivery } };
    });
    if (result.expired) throw new ConflictException('Cette invitation a expiré.');
    return result.invitation;
  }
  async resend(actorId: string, id: string) {
    await this.authorization.assertCanManage(actorId, id);
    const delivery = this.assertDeliveryReady();
    const secrets = await this.secrets();
    return invitationTransaction(this.prisma, async tx => {
      const authority = await lockInvitationAuthority(tx);
      const initial = await tx.userInvitation.findUnique({ where: { id }, select: { emailCanonical: true } });
      if (!initial) throw new BadRequestException('Invitation introuvable.');
      await lockInvitationIdentity(tx, initial.emailCanonical); await lockInvitationActors(tx, [actorId, authority.principalUserId]);
      const capabilities = await this.authorization.assertCanManage(actorId, id, tx);
      const row = await tx.userInvitation.findUniqueOrThrow({ where: { id } });
      await this.authorization.assertCanInvite(actorId, row.role, tx);
      if (row.status !== 'PENDING' && row.status !== 'EXPIRED') throw new ConflictException('Cette invitation ne peut pas être renvoyée.');
      const now = new Date();
      if (now.getTime() - row.createdAt.getTime() < this.settings.read().resendCooldownSeconds * 1000) throw new ConflictException('Veuillez patienter avant de renvoyer une invitation.');
      if (row.status === 'PENDING') {
        const isExpired = expired(row, now);
        await tx.userInvitation.update({ where: { id }, data: isExpired ? { status: 'EXPIRED' } : { status: 'REVOKED', revokedAt: now, revokedById: actorId } });
        await this.event(tx, isExpired ? 'INVITATION_EXPIRED' : 'INVITATION_REVOKED', row, actorId);
        // The previous delivery must never submit superseded secrets.
        await invalidateInvitationDeliveries(tx, [row.id], isExpired ? 'INVITATION_EXPIRED' : 'INVITATION_REVOKED');
      } else {
        await invalidateInvitationDeliveries(tx, [row.id], 'INVITATION_EXPIRED');
      }
      await this.expirePending(tx, row.emailCanonical, now, actorId);
      await this.available(tx, row.emailCanonical, now);
      const operationReference = 'RESEND:' + randomUUID();
      await this.event(tx, 'INVITATION_RESENT', row, actorId, operationReference);
      return this.insertAndEnqueue(tx, actorId, { email: row.email, role: row.role }, capabilities.authorityVersion, secrets, delivery.minRemainingSeconds, operationReference);
    });
  }

  private async activation(dto: ValidateInvitationActivationDto, complete?: ActivateInvitationDto) {
    const policy = this.settings.read(), tokenHash = fingerprint(dto.token);
    // Public route: a schema not yet migrated must answer 503, not a raw 500.
    const initial = await this.prisma.userInvitation.findUnique({ where: { tokenHash } }).catch(mapInvitationPersistenceError);
    if (!initial) throw new BadRequestException('Informations d’activation invalides ou indisponibles.');
    const passwordValid = await bcrypt.compare(dto.provisionalPassword, initial.provisionalPasswordHash);
    const canonical = canonicalInvitationEmail(dto.email);
    const personalValid = !complete || (complete.newPassword === complete.confirmPassword && complete.newPassword !== dto.provisionalPassword);
    const personalHash = complete && passwordValid && canonical === initial.emailCanonical && personalValid ? await bcrypt.hash(complete.newPassword, 10) : undefined;
    const outcome = await invitationTransaction(this.prisma, async tx => {
      const authority = await lockInvitationAuthority(tx); await lockInvitationIdentity(tx, initial.emailCanonical);
      await lockInvitationActors(tx, [authority.principalUserId, initial.createdById]);
      const row = await tx.userInvitation.findUniqueOrThrow({ where: { id: initial.id } });
      const reject = async (countAttempt: boolean, expireRow = false) => {
        const terminal = expireRow || (countAttempt && row.activationAttempts + 1 >= policy.maxAttempts);
        if (countAttempt || terminal) await tx.userInvitation.update({ where: { id: row.id }, data: {
          ...(countAttempt ? { activationAttempts: { increment: 1 } } : {}), ...(terminal ? { status: 'EXPIRED' as const } : {}),
        } });
        await this.event(tx, 'ACTIVATION_REJECTED', row);
        if (terminal) await invalidateInvitationDeliveries(tx, [row.id], 'INVITATION_EXPIRED');
        return { ok: false as const };
      };
      if (row.status !== 'PENDING') return { ok: false as const };
      if (row.activationAttempts >= policy.maxAttempts) return reject(false, true);
      if (expired(row, new Date())) return reject(true, true);
      if (row.authorityVersion !== authority.version) return reject(true);
      try { await this.authorization.assertCanInvite(row.createdById, row.role, tx); }
      catch (error) { if (error instanceof ForbiddenException || error instanceof UnauthorizedException) return reject(true); throw error; }
      if (canonical !== row.emailCanonical || !passwordValid || !personalValid || row.tokenHash !== tokenHash || row.provisionalPasswordHash !== initial.provisionalPasswordHash) return reject(true);
      if (await tx.userInvitation.count({ where: { emailCanonical: canonical, status: 'PENDING' } }) !== 1) return reject(true);
      if (await existingCanonicalUser(tx, canonical)) return reject(true);
      if (!complete) return { ok: true as const, activated: false as const };
      if (!personalHash) return reject(true);
      const now = new Date();
      // Consumption and account creation commit together, never overwrite an existing User.
      const consumed = await tx.userInvitation.updateMany({ where: { id: row.id, status: 'PENDING', activationAttempts: { lt: policy.maxAttempts },
        expiresAt: { gt: now }, provisionalExpiresAt: { gt: now } }, data: { activationAttempts: { increment: 1 } } });
      if (consumed.count !== 1) return reject(false);
      const user = await tx.user.create({ data: { email: row.emailCanonical, name: complete.name.trim(), role: row.role, passwordHash: personalHash, active: true }, select: { id: true } });
      assertInvitationTransition(row.status, UserInvitationStatus.ACCEPTED);
      await tx.userInvitation.update({ where: { id: row.id }, data: { status: 'ACCEPTED', acceptedAt: now, activatedUserId: user.id } });
      await invalidateInvitationDeliveries(tx, [row.id], 'INVITATION_ACCEPTED');
      await tx.invitationSecurityEvent.create({ data: { action: 'INVITATION_ACCEPTED', invitationId: row.id, authorityVersion: row.authorityVersion, subjectUserId: user.id, actorUserId: user.id } });
      return { ok: true as const, activated: true as const };
    });
    // Throw AFTER commit, so counted failures and audit events are not rolled back.
    if (!outcome.ok) throw new BadRequestException('Informations d’activation invalides ou indisponibles.');
    return outcome.activated ? { activated: true, sessionIssued: false, activationSessionAvailable: false } : { valid: true, sessionIssued: false };
  }
  validateActivation(dto: ValidateInvitationActivationDto) { return this.activation(dto); }
  activate(dto: ActivateInvitationDto) { return this.activation(dto, dto); }
}
