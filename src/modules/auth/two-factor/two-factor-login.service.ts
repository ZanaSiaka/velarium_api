import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthService } from '../auth.service';
import { LoginDto } from '../dto/login.dto';
import { canonicalInvitationEmail } from '../invitations/invitation-policy';
import { recordAuthSecurityEvent } from '../login-security/auth-security-events';
import { AuthRateLimiter, RateLimitReservation } from '../login-security/auth-rate-limiter.service';
import { AuthSessionService } from '../login-security/auth-session.service';
import { LoginChallengeService, VerifiedLoginChallenge } from '../login-security/login-challenge.service';
import { LoginOtpDeliveryService, maskEmail, OtpDeliveryError, OtpDispatchResult } from '../login-security/login-otp-delivery.service';
import { Clock, LOGIN_SECURITY_CLOCK } from '../login-security/login-otp-policy';
import { LoginChallengeError } from '../login-security/login-security-errors';
import { AUTH_ERROR, AuthHttpException, toAuthHttpError } from './auth-http-errors';

/** Response of POST /auth/login in REQUIRED mode: never a token, never the code. */
export type OtpRequiredResponse = Readonly<{
  status: 'OTP_REQUIRED';
  challenge: string;
  maskedEmail: string;
  delivery: 'ACCEPTED' | 'UNCERTAIN';
  notice?: typeof AUTH_ERROR.OTP_DELIVERY_UNCERTAIN;
  codeExpiresAt: string;
  expiresAt: string;
  resendAvailableAt: string;
  resendsRemaining: number;
  attemptsRemaining: number;
}>;

const iso = (date: Date) => date.toISOString();
const dispatchBody = (result: OtpDispatchResult) => ({
  delivery: result.delivery,
  ...(result.delivery === 'UNCERTAIN' ? { notice: AUTH_ERROR.OTP_DELIVERY_UNCERTAIN } : {}),
  codeExpiresAt: iso(result.codeExpiresAt), expiresAt: iso(result.expiresAt), resendAvailableAt: iso(result.resendAvailableAt),
  resendsRemaining: result.resendsRemaining, attemptsRemaining: result.attemptsRemaining,
});

/**
 * DEV-01.4 — two-step login. DEV-01.6d.2: the ONLY login of the application (no other mode exists).
 *
 * Every step runs its rate limits FIRST (persistent, atomic, keyed by HMAC tags), then the action.
 * Failure-only limits use reservations released when the action did not count. No PostgreSQL lock or
 * transaction is held across bcrypt or the Brevo call. The JWT is signed only AFTER the verification
 * transaction (challenge CONSUMED + session) committed. If that response is lost, the session exists
 * but no one holds its token: the user simply logs in again (new challenge, new code). There is no
 * replay endpoint and the consumed challenge can never produce a second session.
 * All errors are mapped to controlled codes (toAuthHttpError); nothing falls back to password-only.
 */
@Injectable()
export class TwoFactorLoginService {
  constructor(
    private readonly auth: AuthService,
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly limiter: AuthRateLimiter,
    private readonly challenges: LoginChallengeService,
    private readonly sessions: AuthSessionService,
    private readonly delivery: LoginOtpDeliveryService,
    @Inject(LOGIN_SECURITY_CLOCK) private readonly clock: Clock,
  ) {}

  async login(dto: LoginDto, clientIp: string): Promise<OtpRequiredResponse> {
    return this.mapped(async () => {
      const identity = canonicalInvitationEmail(dto.email);
      await this.limiter.consume([{ scope: 'LOGIN_ATTEMPT_IP', value: clientIp }]);
      // Failure-only limit, identical for known and unknown identities (no enumeration).
      const passwordReservation = await this.limiter.consume([
        { scope: 'PASSWORD_FAILURE_ACCOUNT_IP', value: [identity, clientIp] },
        { scope: 'PASSWORD_FAILURE_ACCOUNT', value: identity },
      ]);
      const credentials = await this.auth.verifyCredentials(dto);
      if (!credentials.ok) {
        await recordAuthSecurityEvent(this.prisma, { type: 'LOGIN_REJECTED', userId: credentials.userId, reason: credentials.reason });
        throw new AuthHttpException(HttpStatus.UNAUTHORIZED, AUTH_ERROR.INVALID_CREDENTIALS, 'Email ou mot de passe incorrect.');
      }
      await this.limiter.release(passwordReservation);
      const user = credentials.user;
      const emission = await this.limiter.consume([
        { scope: 'CHALLENGE_CREATION_IP', value: clientIp },
        { scope: 'CHALLENGE_CREATION_ACCOUNT', value: user.id },
        { scope: 'OTP_SEND_ACCOUNT', value: user.id },
      ]);
      let result: OtpDispatchResult;
      try { result = await this.delivery.start(user.id); }
      catch (error) {
        // Nothing was created or sent: the emission does not count.
        if ((error instanceof OtpDeliveryError && error.code === 'DELIVERY_UNAVAILABLE') || error instanceof LoginChallengeError) await this.limiter.release(emission);
        throw error;
      }
      return { status: 'OTP_REQUIRED', challenge: result.reference, maskedEmail: result.maskedEmail, ...dispatchBody(result) };
    });
  }

  async verify(reference: string, code: string, clientIp: string) {
    return this.mapped(async () => {
      await this.limiter.consume([{ scope: 'OTP_VERIFY_IP', value: clientIp }]);
      const owner = await this.challenges.ownerOf(reference);
      const failure: RateLimitReservation | null = owner ? await this.limiter.consume([{ scope: 'OTP_FAILURE_ACCOUNT', value: owner.userId }]) : null;
      let verified: VerifiedLoginChallenge;
      try { verified = await this.challenges.verify(reference, code); }
      catch (error) {
        if (!(error instanceof LoginChallengeError && error.details.attemptCounted)) await this.limiter.release(failure);
        throw error;
      }
      await this.limiter.release(failure);
      // Transaction committed: challenge CONSUMED exactly once, session created. Only now sign.
      const user = await this.prisma.user.findUniqueOrThrow({ where: { id: verified.userId } });
      return this.auth.issueSessionToken(user, verified.session, this.clock.now());
    });
  }

  async resend(reference: string, clientIp: string) {
    return this.mapped(async () => {
      await this.limiter.consume([{ scope: 'OTP_RESEND_IP', value: clientIp }]);
      const owner = await this.challenges.ownerOf(reference);
      const send = owner ? await this.limiter.consume([{ scope: 'OTP_SEND_ACCOUNT', value: owner.userId }]) : null;
      try { return dispatchBody(await this.delivery.resend(reference)); }
      catch (error) {
        // A send attempt happened only for DELIVERY_FAILED: everything else sent nothing.
        if (!(error instanceof OtpDeliveryError && error.code === 'DELIVERY_FAILED')) await this.limiter.release(send);
        throw error;
      }
    });
  }

  /** Idempotent, generic: same 204 whatever the reference designates. Never creates a session. */
  async abandon(reference: string, clientIp: string): Promise<void> {
    return this.mapped(async () => {
      await this.limiter.consume([{ scope: 'OTP_VERIFY_IP', value: clientIp }]);
      await this.challenges.abandon(reference);
    });
  }

  /** Read-only: never extends nor materializes anything. */
  async status(reference: string, clientIp: string) {
    return this.mapped(async () => {
      await this.limiter.consume([{ scope: 'OTP_VERIFY_IP', value: clientIp }]);
      const d = await this.challenges.describe(reference);
      if (!d) throw new LoginChallengeError('CHALLENGE_CLOSED', { state: 'UNKNOWN' });
      if (d.state !== 'PENDING') {
        if (d.state === 'EXPIRED') throw new LoginChallengeError('CHALLENGE_EXPIRED');
        if (d.state === 'LOCKED') throw new LoginChallengeError('ATTEMPTS_EXHAUSTED', { attemptsRemaining: 0 });
        throw new LoginChallengeError('CHALLENGE_CLOSED', { state: d.state });
      }
      return {
        status: 'PENDING' as const, maskedEmail: maskEmail(d.recipientEmail), codeExpiresAt: iso(d.codeExpiresAt), codeExpired: d.codeExpired,
        expiresAt: iso(d.expiresAt), resendAvailableAt: iso(d.resendAvailableAt), canResend: d.canResend,
        resendsRemaining: d.resendsRemaining, attemptsRemaining: d.attemptsRemaining,
      };
    });
  }

  /**
   * Server logout of the CURRENT session only. The bearer is verified (signature + expiry) here, so a
   * repeated call with the same, now revoked, token still answers 204 without side effect.
   */
  async logout(authorization: string | undefined): Promise<void> {
    return this.mapped(async () => {
      const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization ?? '')?.[1];
      let payload: { sub?: unknown; sid?: unknown };
      try { payload = token ? this.jwt.verify(token) : (() => { throw new Error(); })(); }
      catch { throw new AuthHttpException(HttpStatus.UNAUTHORIZED, AUTH_ERROR.SESSION_INVALID, 'Session invalide.'); }
      if (typeof payload.sid === 'string' && typeof payload.sub === 'string') await this.sessions.logout(payload.sid, payload.sub);
    });
  }

  private async mapped<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) { throw toAuthHttpError(error); }
  }
}
