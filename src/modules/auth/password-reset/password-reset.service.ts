import { BadRequestException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { randomBytes, randomUUID } from 'crypto';
import { Prisma } from '../../../../generated/prisma/client';
import { BrevoSettings } from '../../../common/mail/brevo-settings';
import { BrevoSendOutcome, BrevoTransactionalMessage } from '../../../common/mail/brevo-transactional.client';
import { webOrigin } from '../../../config/hosting';
import { PrismaService } from '../../../prisma/prisma.service';
import { findAccountByEmail } from '../account-lookup';
import { resetTokenFingerprint } from '../auth-credentials';
import { ForgotPasswordDto } from '../dto/forgot-password.dto';
import { ResetPasswordDto } from '../dto/reset-password.dto';
import { canonicalInvitationEmail, INVITATION_AUTHORITY_ID } from '../invitations/invitation-policy';
import { recordAuthSecurityEvent } from '../login-security/auth-security-events';
import { AuthRateLimiter, RateLimitExceededError } from '../login-security/auth-rate-limiter.service';
import { AuthSessionService } from '../login-security/auth-session.service';
import { LoginChallengeService } from '../login-security/login-challenge.service';
import { LoginOtpCrypto } from '../login-security/login-otp-crypto';
import { LoginOtpEmailTransport } from '../login-security/login-otp-mailer';
import { Clock, LOGIN_SECURITY_CLOCK } from '../login-security/login-otp-policy';
import { LOGIN_SECURITY_TRANSACTION, lockUserExclusive } from '../login-security/login-security-locks';
import { AUTH_ERROR, AuthHttpException, toAuthHttpError } from '../two-factor/auth-http-errors';
import { PasswordResetDispatcher } from './password-reset-dispatcher';
import { PASSWORD_EMAIL, renderPasswordChangedEmail, renderPasswordResetEmail, RenderedPasswordEmail } from './password-reset-email.template';
import { buildPasswordResetLink, PASSWORD_RESET_POLICY } from './password-reset-policy';

/** Transport of the password e-mails: the shared Brevo client (simulated in tests). */
export const PASSWORD_RESET_EMAIL_TRANSPORT = Symbol('PASSWORD_RESET_EMAIL_TRANSPORT');

/** The ONLY successful answer of POST /auth/forgot-password, whatever the account. */
export const FORGOT_PASSWORD_RESPONSE = Object.freeze({
  success: true,
  message: 'Si un compte éligible correspond à cette adresse, un lien de réinitialisation lui est envoyé par e-mail.',
});

const INVALID_LINK = 'Ce lien de réinitialisation est invalide ou a expiré.';
const invalidLink = () => new BadRequestException(INVALID_LINK);

/**
 * RESET-02 — password recovery by e-mail link.
 *
 * Eligible accounts: active users, EXCEPT the principal of the cabinet (InvitationAuthority, the existing
 * business designation; no role is involved). Without a designated principal nobody can be told apart from
 * him: no link is issued and no reset is accepted (fail closed).
 *
 * The request never reads any account: configuration check, IP limit, limit of the SUBMITTED identity (known
 * or not), then a queued job. The lookup, the token and the e-mail happen after the response, so neither the
 * answer nor its duration depends on the account.
 *
 * Lock order (shared with account administration): InvitationAuthority → "User" → challenges → sessions.
 * One live token per account: issuing locks the user row and expires the previous ones. Only the SHA-256
 * fingerprint is stored. Neither the token, the link nor a password is ever logged.
 * A reset never opens a session: the ordinary login with e-mail OTP remains mandatory.
 */
@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger('PasswordReset');

  constructor(
    private readonly prisma: PrismaService,
    private readonly limiter: AuthRateLimiter,
    private readonly challenges: LoginChallengeService,
    private readonly sessions: AuthSessionService,
    private readonly crypto: LoginOtpCrypto,
    private readonly settings: BrevoSettings,
    @Inject(PASSWORD_RESET_EMAIL_TRANSPORT) private readonly transport: LoginOtpEmailTransport,
    private readonly dispatcher: PasswordResetDispatcher,
    @Inject(LOGIN_SECURITY_CLOCK) private readonly clock: Clock,
  ) {}

  /** Checked before anything else: identical 503 for every address, nothing read nor written. */
  private requireConfiguration(): string {
    try {
      this.crypto.assertReady();
      this.transport.assertReady();
      this.settings.read();
      const origin = webOrigin();
      if (origin) return origin;
    } catch { /* same controlled answer: no value is exposed */ }
    this.logger.error('Password recovery unavailable: incomplete configuration.');
    throw new AuthHttpException(HttpStatus.SERVICE_UNAVAILABLE, AUTH_ERROR.AUTH_UNAVAILABLE, 'La réinitialisation du mot de passe est momentanément indisponible.');
  }

  async request(dto: ForgotPasswordDto, clientIp: string) {
    return this.mapped(async () => {
      const origin = this.requireConfiguration();
      await this.limiter.consume([{ scope: 'PASSWORD_RESET_REQUEST_IP', value: clientIp }]);
      let reservation: Awaited<ReturnType<AuthRateLimiter['consume']>>;
      try {
        reservation = await this.limiter.consume([{ scope: 'PASSWORD_RESET_REQUEST_ACCOUNT', value: canonicalInvitationEmail(dto.email) }]);
      } catch (error) {
        // Limit of the submitted identity: silently nothing is sent, the answer stays the same.
        if (error instanceof RateLimitExceededError) return FORGOT_PASSWORD_RESPONSE;
        throw error;
      }
      const email = dto.email;
      if (!this.dispatcher.enqueue(() => this.issueAndSend(email, origin))) await this.limiter.release(reservation);
      return FORGOT_PASSWORD_RESPONSE;
    });
  }

  async confirm(dto: ResetPasswordDto, clientIp: string) {
    return this.mapped(() => this.consumeLink(dto, clientIp));
  }

  private async consumeLink(dto: ResetPasswordDto, clientIp: string) {
    await this.limiter.consume([{ scope: 'PASSWORD_RESET_CONFIRM_IP', value: clientIp }]);
    const fingerprint = resetTokenFingerprint(dto.token);
    const resetToken = await this.prisma.passwordResetToken.findUnique({ where: { token: fingerprint } });
    if (!resetToken || resetToken.expires <= this.clock.now()) throw invalidLink();

    const passwordHash = await bcrypt.hash(dto.password, 10);

    const changed = await this.prisma.$transaction(async tx => {
      const principalId = await this.lockPrincipal(tx);
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "User" WHERE "email" = ${resetToken.identifier} FOR UPDATE`);
      const current = await tx.user.findUnique({ where: { email: resetToken.identifier } });
      const now = this.clock.now();
      if (!current?.active || principalId === null || current.id === principalId) throw invalidLink();
      const consumed = await tx.passwordResetToken.updateMany({
        where: { id: resetToken.id, token: fingerprint, expires: { gt: now } }, data: { expires: now },
      });
      if (consumed.count !== 1) throw invalidLink();
      await tx.user.update({ where: { id: current.id }, data: { passwordHash } });
      // Preserve historical rows; expire all remaining recovery capabilities.
      await tx.passwordResetToken.updateMany({ where: { identifier: current.email, expires: { gt: now } }, data: { expires: now } });
      await this.challenges.revokeAllForUser(current.id, 'CREDENTIALS_CHANGED', tx);
      await this.sessions.revokeAllForUser(current.id, 'PASSWORD_CHANGED', tx);
      await recordAuthSecurityEvent(tx, { type: 'PASSWORD_RESET_COMPLETED', userId: current.id });
      return { userId: current.id, email: current.email, name: current.name, at: now };
    }, LOGIN_SECURITY_TRANSACTION);

    // After the commit: a refused or failed notice never undoes nor fails the reset.
    this.dispatcher.enqueue(() => this.sendChangeNotice(changed));
    return { success: true };
  }

  /** Principal of the cabinet, read under a shared lock (a new designation waits). Null when none. */
  private async lockPrincipal(tx: Prisma.TransactionClient): Promise<string | null> {
    const rows = await tx.$queryRaw<{ principalUserId: string }[]>(
      Prisma.sql`SELECT "principalUserId" FROM "InvitationAuthority" WHERE "id" = ${INVITATION_AUTHORITY_ID} FOR SHARE`,
    );
    return rows[0]?.principalUserId ?? null;
  }

  /** Queued job of a request: silently does nothing for an address that designates no eligible account. */
  private async issueAndSend(email: string, origin: string): Promise<void> {
    const found = await findAccountByEmail(this.prisma, email);
    if (!found) return;
    const token = randomBytes(PASSWORD_RESET_POLICY.tokenBytes).toString('hex');
    const issued = await this.prisma.$transaction(async tx => {
      const principalId = await this.lockPrincipal(tx);
      if (principalId === null) {
        this.logger.warn('Password recovery skipped: no principal designated.');
        return null;
      }
      if (found.id === principalId || !(await lockUserExclusive(tx, found.id))) return null;
      const user = await tx.user.findUnique({ where: { id: found.id }, select: { id: true, email: true, name: true, active: true } });
      if (!user?.active) return null;
      const now = this.clock.now();
      await tx.passwordResetToken.updateMany({ where: { identifier: user.email, expires: { gt: now } }, data: { expires: now } });
      const row = await tx.passwordResetToken.create({
        data: { identifier: user.email, token: resetTokenFingerprint(token), expires: new Date(now.getTime() + PASSWORD_RESET_POLICY.tokenTtlMs) },
        select: { id: true },
      });
      await recordAuthSecurityEvent(tx, { type: 'PASSWORD_RESET_REQUESTED', userId: user.id });
      return { user, tokenId: row.id };
    }, LOGIN_SECURITY_TRANSACTION);
    if (!issued) return;

    const outcome = await this.send(issued.user, PASSWORD_EMAIL.reset.tag,
      () => renderPasswordResetEmail({ recipientName: issued.user.name ?? '', link: buildPasswordResetLink(origin, token) }));
    if (outcome.kind === 'ACCEPTED') return;
    // Certainly not sent: the unusable token is expired. Uncertain: the e-mail may arrive, the link stays valid.
    if (outcome.kind === 'REJECTED') {
      const now = this.clock.now();
      await this.prisma.passwordResetToken.updateMany({ where: { id: issued.tokenId, expires: { gt: now } }, data: { expires: now } });
    }
    await this.recordSendFailure(issued.user.id, `LINK_${outcome.code}`);
  }

  private async sendChangeNotice(change: Readonly<{ userId: string; email: string; name: string | null; at: Date }>): Promise<void> {
    const outcome = await this.send(change, PASSWORD_EMAIL.changed.tag,
      () => renderPasswordChangedEmail({ recipientName: change.name ?? '', changedAt: change.at, timeZone: this.settings.read().timezone }));
    if (outcome.kind !== 'ACCEPTED') await this.recordSendFailure(change.userId, `NOTICE_${outcome.code}`);
  }

  /** ONE attempt, never throws: a thrown transport error is never proof of non-submission. */
  private async send(recipient: Readonly<{ email: string; name: string | null }>, tag: string, render: () => RenderedPasswordEmail): Promise<BrevoSendOutcome> {
    let message: BrevoTransactionalMessage;
    try {
      const rendered = render();
      message = { recipientEmail: recipient.email, subject: rendered.subject, htmlContent: rendered.htmlContent, textContent: rendered.textContent,
        tags: [tag], senderName: PASSWORD_EMAIL.senderName, idempotencyKey: randomUUID() };
    } catch { return { kind: 'REJECTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' }; }
    try {
      return await this.transport.send(message, { timeoutCapMs: PASSWORD_RESET_POLICY.deliveryTimeoutMs });
    } catch {
      return { kind: 'UNCERTAIN', code: 'AMBIGUOUS_RESPONSE' };
    }
  }

  private async recordSendFailure(userId: string, reason: string): Promise<void> {
    this.logger.warn(`Password e-mail not confirmed (${reason}).`);
    await recordAuthSecurityEvent(this.prisma, { type: 'PASSWORD_RESET_SEND_FAILED', userId, reason });
  }

  /** Limiter, configuration and database failures become the controlled errors of the authentication API. */
  private async mapped<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (error) { throw error instanceof BadRequestException ? error : toAuthHttpError(error); }
  }
}
