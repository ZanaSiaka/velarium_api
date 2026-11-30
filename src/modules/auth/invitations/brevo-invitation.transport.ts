import { Injectable } from '@nestjs/common';
import { CABINET_INFO } from '../../../config/cabinet.config';
import { BrevoSettings, isSimpleEmail } from '../../../common/mail/brevo-settings';
import { BrevoSendOutcome, BrevoTransactionalClient, classifyBrevoFetchError, classifyBrevoHttpResponse } from '../../../common/mail/brevo-transactional.client';
import { InvitationEmailPayload, InvitationEmailTransport, InvitationTransportOutcome } from './invitation-contracts';
import { renderInvitationEmail } from './invitation-email.template';
import { InvitationSettings } from './invitation-settings';
import { parseActivationLink } from './invitation-activation-link';

/**
 * AUTH-02.3.2 — Brevo transport of the invitation delivery worker. DEV-01.3: the HTTP request,
 * timeout and classification now live in the shared BrevoTransactionalClient (src/common/mail);
 * this adapter keeps the invitation contract EXACTLY as before (same request body, same outcomes,
 * characterized by test/auth-dev01-3-invitation-transport.test.ts). Called ONLY by the delivery
 * worker, after commit, outside any Prisma transaction. Never throws for expected failures; never logs.
 */

/** Shared outcome → invitation outcome (1:1, no information added or lost). */
export function toInvitationOutcome(outcome: BrevoSendOutcome): InvitationTransportOutcome {
  if (outcome.kind === 'ACCEPTED') return { kind: 'SUBMITTED', provider: 'BREVO', messageId: outcome.messageId, submittedAt: outcome.acceptedAt };
  if (outcome.kind === 'UNCERTAIN') return { kind: 'AMBIGUOUS', code: outcome.code };
  return { kind: 'NOT_SUBMITTED', retryable: outcome.retryable, code: outcome.code };
}

/** Pure classification of an HTTP response (unchanged contract, delegated to the shared client). */
export function classifyBrevoResponse(status: number, bodyText: string, now = new Date()): InvitationTransportOutcome {
  return toInvitationOutcome(classifyBrevoHttpResponse(status, bodyText, now));
}

/** Pure classification of a fetch rejection (unchanged contract, delegated to the shared client). */
export function classifyBrevoNetworkError(error: unknown): InvitationTransportOutcome {
  return toInvitationOutcome(classifyBrevoFetchError(error));
}

@Injectable()
export class BrevoInvitationTransport implements InvitationEmailTransport {
  private readonly client: BrevoTransactionalClient;
  constructor(private readonly brevo: BrevoSettings, private readonly invitations: InvitationSettings) {
    this.client = new BrevoTransactionalClient(brevo);
  }

  async sendInvitation(payload: InvitationEmailPayload, options: Readonly<{ idempotencyKey: string }>): Promise<InvitationTransportOutcome> {
    // Local preparation: any failure is CERTAINLY before network I/O.
    let email: { subject: string; htmlContent: string; textContent: string };
    try {
      const config = this.brevo.read();
      // Exact trusted origin, /auth/activate, no query string, token ONLY in `#token=` (AUTH-02.3.3).
      if (!parseActivationLink(payload.activationUrl, this.invitations.activationOrigin())) throw new Error();
      if (!isSimpleEmail(payload.recipientEmail) || !/^[0-9a-f-]{36}$/i.test(options.idempotencyKey)) throw new Error();
      email = renderInvitationEmail(payload, { firmName: CABINET_INFO.nom, timeZone: config.timezone });
    } catch { return { kind: 'NOT_SUBMITTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' }; }

    return toInvitationOutcome(await this.client.send({
      recipientEmail: payload.recipientEmail,
      subject: email.subject, htmlContent: email.htmlContent, textContent: email.textContent,
      tags: ['velarium-invitation'],
      idempotencyKey: options.idempotencyKey,
      // Non-secret correlation id, echoed by Brevo webhooks as X-Mailin-custom.
      correlation: `velarium-delivery:${options.idempotencyKey}`,
    }));
  }
}
