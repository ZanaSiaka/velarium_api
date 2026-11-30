import { brevoOutcomeCategory, BrevoOutcomeCategory, BrevoSendOutcome } from '../../../common/mail/brevo-transactional.client';
import { IssuedLoginChallenge, LoginChallengeService } from './login-challenge.service';
import { LoginOtpMailer } from './login-otp-mailer';
import { Clock } from './login-otp-policy';

/**
 * DEV-01.3 — orchestration of challenge emission and OTP e-mail. PREPARED, NOT WIRED to any route.
 *
 * Transaction boundaries (no PostgreSQL transaction or row lock is EVER held during the HTTP call):
 *   T1  challenge created / code reissued + CHALLENGE_CREATED|OTP_CODE_REISSUED + OTP_SEND_REQUESTED  (commit)
 *   --  ONE Brevo attempt (≤ 10 s, no retry), outside any transaction
 *   T2  OTP_SEND_ACCEPTED | OTP_SEND_FAILED | OTP_SEND_UNCERTAIN (+ revocation if the INITIAL send certainly failed)
 *
 * The code exists in memory only between T1 and the transport call; it is never logged, persisted in
 * clear, nor returned: the result carries the public reference and display metadata only.
 * An ACCEPTED result means "accepted by Brevo", never "delivered". No result of this service ever
 * creates a session: only LoginChallengeService.verify does, with a correct code.
 * Exactly-once delivery between PostgreSQL and Brevo is NOT guaranteed (see the DEV-01.3 report).
 */
export type OtpDeliveryStatus = 'ACCEPTED' | 'UNCERTAIN';

export type OtpDispatchResult = Readonly<{
  /** Public challenge reference (future HttpOnly cookie). Never the code. */
  reference: string;
  delivery: OtpDeliveryStatus;
  maskedEmail: string;
  codeExpiresAt: Date;
  expiresAt: Date;
  resendAvailableAt: Date;
  resendsRemaining: number;
  attemptsRemaining: number;
}>;

export type OtpDeliveryErrorCode =
  | 'DELIVERY_UNAVAILABLE'  // configuration not usable: checked BEFORE any write, nothing created or consumed
  | 'DELIVERY_FAILED';      // Brevo certainly did not accept the message

export class OtpDeliveryError extends Error {
  constructor(
    readonly code: OtpDeliveryErrorCode,
    readonly details: Readonly<{
      category?: BrevoOutcomeCategory;
      /** Initial emission: the challenge was revoked, a new login is required. */
      challengeRevoked?: boolean;
      /** Resend: the previous code is NO LONGER valid and the new one was not sent (explicit, validated). */
      previousCodeInvalidated?: boolean;
      retryAfterSeconds?: number;
      resendsRemaining?: number;
    }> = {},
  ) {
    super(`Login OTP delivery failed (${code}).`);
    this.name = 'OtpDeliveryError';
  }
}

/** "prenom.nom@exemple.ci" → "p•••••••••@e••••••.ci". Display only; never used for routing. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '•••';
  const local = email.slice(0, at), domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain, tld = dot > 0 ? domain.slice(dot) : '';
  const mask = (part: string) => part.slice(0, 1) + '•'.repeat(Math.max(2, Math.min(part.length - 1, 10)));
  return `${mask(local)}@${mask(host)}${tld}`;
}

const seconds = (until: Date, now: Date) => Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000));

export class LoginOtpDeliveryService {
  constructor(private readonly challenges: LoginChallengeService, private readonly mailer: LoginOtpMailer, private readonly clock: Clock) {}

  /** Password ALREADY verified by the caller. Opens a challenge and sends its first code. */
  async start(userId: string): Promise<OtpDispatchResult> {
    this.ensureReady();
    const issued = await this.challenges.create(userId, { deliveryRequested: true });   // T1
    return this.dispatch(issued, 'INITIAL');
  }

  /** Controlled resend (60 s cooldown, 3 resends, attempts kept, previous code invalidated). */
  async resend(reference: string): Promise<OtpDispatchResult> {
    this.ensureReady();
    const issued = await this.challenges.reissue(reference, { deliveryRequested: true }); // T1 (refusals journaled there)
    return this.dispatch(issued, 'RESEND');
  }

  private ensureReady() {
    try { this.mailer.assertReady(); }
    catch { throw new OtpDeliveryError('DELIVERY_UNAVAILABLE', { category: 'CONFIGURATION_ERROR' }); }
  }

  private async dispatch(issued: IssuedLoginChallenge, kind: 'INITIAL' | 'RESEND'): Promise<OtpDispatchResult> {
    const { code, recipient, ...meta } = issued;
    // Outside any transaction. The code leaves this frame only towards the transport.
    const outcome: BrevoSendOutcome = await this.mailer.send({ challengeId: meta.challengeId, codeVersion: meta.codeVersion,
      recipientEmail: recipient.email, recipientName: recipient.name, code, codeExpiresAt: meta.codeExpiresAt });
    const settled = await this.challenges.settleDelivery({                                // T2
      challengeId: meta.challengeId, userId: meta.userId, codeVersion: meta.codeVersion,
      outcome: outcome.kind === 'ACCEPTED' ? 'ACCEPTED' : outcome.kind === 'REJECTED' ? 'FAILED' : 'UNCERTAIN',
      reason: outcome.kind === 'ACCEPTED' ? undefined : outcome.code,
      revokeOnFailure: kind === 'INITIAL',
    });
    if (outcome.kind === 'REJECTED') {
      throw new OtpDeliveryError('DELIVERY_FAILED', kind === 'INITIAL'
        ? { category: brevoOutcomeCategory(outcome), challengeRevoked: settled.revoked }
        : { category: brevoOutcomeCategory(outcome), previousCodeInvalidated: true,
            retryAfterSeconds: seconds(meta.resendAvailableAt, this.clock.now()), resendsRemaining: meta.resendsRemaining });
    }
    return {
      reference: meta.reference, delivery: outcome.kind, maskedEmail: maskEmail(recipient.email),
      codeExpiresAt: meta.codeExpiresAt, expiresAt: meta.expiresAt, resendAvailableAt: meta.resendAvailableAt,
      resendsRemaining: meta.resendsRemaining, attemptsRemaining: meta.attemptsRemaining,
    };
  }
}
