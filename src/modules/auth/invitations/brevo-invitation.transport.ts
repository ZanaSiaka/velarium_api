import { Injectable } from '@nestjs/common';
import { CABINET_INFO } from '../../../config/cabinet.config';
import { InvitationEmailPayload, InvitationEmailTransport, InvitationTransportOutcome } from './invitation-contracts';
import { renderInvitationEmail } from './invitation-email.template';
import { InvitationSettings } from './invitation-settings';
import { BREVO_SEND_ENDPOINT, BrevoSettings, isSimpleEmail } from './brevo-settings';
import { parseActivationLink } from './invitation-activation-link';

/**
 * AUTH-02.3.2 — Brevo transactional transport (POST /v3/smtp/email, `api-key` header), using the
 * native Node fetch: no SDK, no new dependency. Called ONLY by the delivery worker, after commit,
 * outside any Prisma transaction. Never throws for expected failures; never logs; never returns or
 * stores the raw provider body (only the `messageId` on 201 and the `code` on 400 are read).
 */
const MAX_BODY_CHARS = 16_384;
const MESSAGE_ID = /^<?[\x21-\x3b\x3d\x3f-\x7e]{1,250}>?$/; // printable ASCII, no spaces, optional <…>

/** Network failures where the request CERTAINLY never reached Brevo (no connection established). */
const PRE_CONNECTION_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID']);

const parseJson = (text: string): Record<string, unknown> | null => {
  if (!text || text.length > MAX_BODY_CHARS) return null;
  try { const v: unknown = JSON.parse(text); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null; }
  catch { return null; }
};

/** Pure classification of an HTTP response (documented behaviour only; anything else is AMBIGUOUS). */
export function classifyBrevoResponse(status: number, bodyText: string, now = new Date()): InvitationTransportOutcome {
  const body = parseJson(bodyText);
  if (status === 201) {
    const messageId = body?.messageId;
    if (typeof messageId === 'string' && MESSAGE_ID.test(messageId)) return { kind: 'SUBMITTED', provider: 'BREVO', messageId, submittedAt: now };
    // Accepted but without the identifier our contract requires: uncertain, never resent.
    return { kind: 'AMBIGUOUS', code: 'AMBIGUOUS_RESPONSE' };
  }
  if (status === 400) {
    const code = typeof body?.code === 'string' ? body.code : '';
    // A previous request with the same idempotency key may have been processed: not a refusal.
    if (/duplicate|already processed/i.test(code)) return { kind: 'AMBIGUOUS', code: 'DUPLICATE_SUBMISSION' };
    if (/credit/i.test(code)) return { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_ACCOUNT_BLOCKED' };
    if (/unauthori[sz]ed|authentication/i.test(code)) return { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_AUTH_REJECTED' };
    return { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_REJECTED' };
  }
  if (status === 401 || status === 403) return { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_AUTH_REJECTED' };
  if (status === 402) return { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_ACCOUNT_BLOCKED' };
  if (status === 404 || status === 405 || status === 406) return { kind: 'NOT_SUBMITTED', retryable: false, code: 'PROVIDER_REJECTED' };
  if (status === 429) return { kind: 'NOT_SUBMITTED', retryable: true, code: 'PROVIDER_RATE_LIMITED' };
  if (status >= 500 && status <= 599) return { kind: 'AMBIGUOUS', code: 'PROVIDER_UNAVAILABLE' };
  // 202 (scheduled: never requested), redirects, other codes: undocumented here, so uncertain.
  return { kind: 'AMBIGUOUS', code: 'AMBIGUOUS_RESPONSE' };
}

/** Pure classification of a fetch rejection. Only a certain pre-connection failure is retryable. */
export function classifyBrevoNetworkError(error: unknown): InvitationTransportOutcome {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
  if (name === 'TimeoutError' || name === 'AbortError') return { kind: 'AMBIGUOUS', code: 'TIMEOUT' };
  const cause = error && typeof error === 'object' && 'cause' in error ? (error as { cause?: unknown }).cause : undefined;
  const code = cause && typeof cause === 'object' && 'code' in cause ? String((cause as { code?: unknown }).code) : '';
  if (PRE_CONNECTION_CODES.has(code)) return { kind: 'NOT_SUBMITTED', retryable: true, code: 'NETWORK_BEFORE_SEND' };
  return { kind: 'AMBIGUOUS', code: 'AMBIGUOUS_RESPONSE' };
}

@Injectable()
export class BrevoInvitationTransport implements InvitationEmailTransport {
  constructor(private readonly brevo: BrevoSettings, private readonly invitations: InvitationSettings) {}

  async sendInvitation(payload: InvitationEmailPayload, options: Readonly<{ idempotencyKey: string }>): Promise<InvitationTransportOutcome> {
    // Everything below up to fetch() is local: any failure is CERTAINLY before network I/O.
    let request: { body: string; apiKey: string; timeoutMs: number };
    try {
      const config = this.brevo.read();
      // Exact trusted origin, /auth/activate, no query string, token ONLY in `#token=` (AUTH-02.3.3).
      if (!parseActivationLink(payload.activationUrl, this.invitations.activationOrigin())) throw new Error();
      if (!isSimpleEmail(payload.recipientEmail) || !/^[0-9a-f-]{36}$/i.test(options.idempotencyKey)) throw new Error();
      const email = renderInvitationEmail(payload, { firmName: CABINET_INFO.nom, timeZone: config.timezone });
      request = { apiKey: config.apiKey, timeoutMs: config.timeoutMs, body: JSON.stringify({
        sender: { name: config.senderName, email: config.senderEmail },
        to: [{ email: payload.recipientEmail }],
        subject: email.subject, htmlContent: email.htmlContent, textContent: email.textContent,
        tags: ['velarium-invitation'],
        headers: {
          // Documented at developers.brevo.com/docs/heterogenous-versions-batch-emails (UUID, 30 min TTL).
          // Defence in depth only: safety never depends on it (casing is inconsistent across Brevo pages).
          idempotencyKey: options.idempotencyKey,
          // Non-secret correlation id, echoed by Brevo webhooks as X-Mailin-custom.
          'X-Mailin-custom': `velarium-delivery:${options.idempotencyKey}`,
        },
      }) };
    } catch { return { kind: 'NOT_SUBMITTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' }; }

    let response: Response;
    try {
      response = await fetch(BREVO_SEND_ENDPOINT, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(request.timeoutMs),
        headers: { 'api-key': request.apiKey, 'content-type': 'application/json', accept: 'application/json' }, body: request.body });
    } catch (error) { return classifyBrevoNetworkError(error); }
    let text = '';
    try { text = await response.text(); }
    catch {
      // Status known but body lost (timeout/reset while reading): a 201 without messageId stays uncertain.
      return classifyBrevoResponse(response.status, '');
    }
    return classifyBrevoResponse(response.status, text);
  }
}
