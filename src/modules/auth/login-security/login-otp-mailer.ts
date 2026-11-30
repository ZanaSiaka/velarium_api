import { createHash } from 'crypto';
import { BrevoSettings } from '../../../common/mail/brevo-settings';
import { BrevoSendOutcome, BrevoTransactionalMessage } from '../../../common/mail/brevo-transactional.client';
import { Clock, LOGIN_OTP_POLICY } from './login-otp-policy';
import { LOGIN_OTP_EMAIL, renderLoginOtpEmail } from './login-otp-email.template';

/**
 * DEV-01.3 — e-mail transport boundary of the login OTP. Implemented in production by the shared
 * BrevoTransactionalClient; replaced by a simulated transport in tests. ONE attempt, never throws for
 * expected failures (a thrown error is treated as UNCERTAIN by the mailer).
 */
export interface LoginOtpEmailTransport {
  assertReady(): void;
  send(message: BrevoTransactionalMessage, options: Readonly<{ timeoutCapMs?: number }>): Promise<BrevoSendOutcome>;
}
export const LOGIN_OTP_EMAIL_TRANSPORT = Symbol('LOGIN_OTP_EMAIL_TRANSPORT');

/** Deterministic UUID-shaped idempotency key per (challenge, code version): one key per code ever sent. */
export function loginOtpDeliveryKey(challengeId: string, codeVersion: number): string {
  const h = createHash('sha256').update(JSON.stringify(['velarium.login-otp.delivery.v1', challengeId, codeVersion])).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export type LoginOtpMail = Readonly<{
  challengeId: string;
  codeVersion: number;
  recipientEmail: string;  // ALWAYS the account address read under lock by the challenge service
  recipientName: string;
  code: string;
  codeExpiresAt: Date;
}>;

/**
 * Renders the D-14 e-mail and performs ONE send through the transport, with the D-09 timeout cap
 * (LOGIN_OTP_POLICY.deliveryTimeoutMs). No retry. Never logs. The rendered content (which contains the
 * code) only lives in this call frame and is handed to the transport.
 */
export class LoginOtpMailer {
  constructor(private readonly transport: LoginOtpEmailTransport, private readonly settings: BrevoSettings, private readonly clock: Clock) {}

  /** Fails (generic BrevoConfigurationError) when sending is certainly impossible. No network. */
  assertReady(): void { this.transport.assertReady(); this.settings.read(); }

  async send(mail: LoginOtpMail): Promise<BrevoSendOutcome> {
    let message: BrevoTransactionalMessage;
    try {
      const rendered = renderLoginOtpEmail({ recipientName: mail.recipientName, code: mail.code, codeExpiresAt: mail.codeExpiresAt,
        now: this.clock.now(), timeZone: this.settings.read().timezone });
      message = {
        recipientEmail: mail.recipientEmail, subject: rendered.subject, htmlContent: rendered.htmlContent, textContent: rendered.textContent,
        tags: [LOGIN_OTP_EMAIL.tag], senderName: LOGIN_OTP_EMAIL.senderName,
        idempotencyKey: loginOtpDeliveryKey(mail.challengeId, mail.codeVersion),
      };
    } catch { return { kind: 'REJECTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' }; }
    try {
      return await this.transport.send(message, { timeoutCapMs: LOGIN_OTP_POLICY.deliveryTimeoutMs });
    } catch {
      // A thrown transport error is never proof of non-submission.
      return { kind: 'UNCERTAIN', code: 'AMBIGUOUS_RESPONSE' };
    }
  }
}
