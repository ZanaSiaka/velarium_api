import { Injectable } from '@nestjs/common';
import { BREVO_SEND_ENDPOINT, BrevoSettings, isSimpleEmail } from './brevo-settings';

/**
 * DEV-01.3 — shared Brevo transactional client (POST /v3/smtp/email, `api-key` header), extracted
 * unchanged from the AUTH-02.3.2 invitation transport. Native fetch, no SDK, no new dependency.
 * Used by: invitation delivery worker (dormant process), login OTP mailer, future notifications.
 *
 * Centralizes authentication, sender, request construction, timeout, error classification and
 * protection of secrets. Guarantees:
 * - exactly ONE HTTP attempt per call: no automatic retry, ever;
 * - never throws for expected failures (configuration, HTTP, network) and never logs anything;
 * - never returns or stores the provider body: only `messageId` (201) and `code` (400) are read;
 * - the API key is only placed in the `api-key` header; the endpoint is not configurable.
 * ACCEPTED means "accepted by Brevo for sending", NOT "delivered to the inbox".
 */
export type BrevoErrorCode =
  | 'CONFIGURATION_UNAVAILABLE'   // local: missing/invalid config or message, certainly not sent
  | 'NETWORK_BEFORE_SEND'         // connection never established, certainly not sent
  | 'PROVIDER_REJECTED'           // definitive refusal (400 generic, 404, 405, 406)
  | 'PROVIDER_AUTH_REJECTED'      // 401/403 or 400 unauthorized: API key / sender problem
  | 'PROVIDER_ACCOUNT_BLOCKED'    // 402 or 400 credits
  | 'PROVIDER_RATE_LIMITED'       // 429: certainly not sent, temporary
  | 'PROVIDER_UNAVAILABLE'        // 5xx: temporary provider error, acceptance cannot be ruled out
  | 'DUPLICATE_SUBMISSION'        // 400 duplicate: an earlier request with this key may have been processed
  | 'TIMEOUT'                     // timeout after the request may have reached Brevo
  | 'AMBIGUOUS_RESPONSE';         // anything else whose acceptance cannot be ruled out

export type BrevoSendOutcome =
  | Readonly<{ kind: 'ACCEPTED'; messageId: string; acceptedAt: Date }>
  | Readonly<{ kind: 'REJECTED'; retryable: boolean; code: BrevoErrorCode }>
  | Readonly<{ kind: 'UNCERTAIN'; code: BrevoErrorCode }>;

/** Operational category (for the journal and the future API mapping); derived, never stored raw. */
export type BrevoOutcomeCategory = 'ACCEPTED' | 'CONFIGURATION_ERROR' | 'RATE_LIMITED' | 'PERMANENT_FAILURE'
  | 'TEMPORARY_FAILURE' | 'PROVIDER_TEMPORARY_ERROR' | 'UNCERTAIN';

export function brevoOutcomeCategory(outcome: BrevoSendOutcome): BrevoOutcomeCategory {
  if (outcome.kind === 'ACCEPTED') return 'ACCEPTED';
  if (outcome.kind === 'UNCERTAIN') return outcome.code === 'PROVIDER_UNAVAILABLE' ? 'PROVIDER_TEMPORARY_ERROR' : 'UNCERTAIN';
  if (outcome.code === 'CONFIGURATION_UNAVAILABLE' || outcome.code === 'PROVIDER_AUTH_REJECTED' || outcome.code === 'PROVIDER_ACCOUNT_BLOCKED') return 'CONFIGURATION_ERROR';
  if (outcome.code === 'PROVIDER_RATE_LIMITED') return 'RATE_LIMITED';
  return outcome.retryable ? 'TEMPORARY_FAILURE' : 'PERMANENT_FAILURE';
}

export type BrevoTransactionalMessage = Readonly<{
  recipientEmail: string;
  subject: string;
  htmlContent: string;
  textContent: string;
  tags: readonly string[];
  /** UUID; sent as Brevo `idempotencyKey` header (defence in depth only, never relied upon). */
  idempotencyKey: string;
  /** Overrides BREVO_SENDER_NAME for this message (the sender ADDRESS always comes from configuration). */
  senderName?: string;
  /** Non-secret correlation id echoed by Brevo webhooks (X-Mailin-custom). */
  correlation?: string;
}>;

const MAX_BODY_CHARS = 16_384;
const MESSAGE_ID = /^<?[\x21-\x3b\x3d\x3f-\x7e]{1,250}>?$/; // printable ASCII, no spaces, optional <…>
const UUID = /^[0-9a-f-]{36}$/i;
const TAG = /^[a-z0-9-]{1,50}$/;
// Intentional: control characters are matched precisely to REJECT them (header injection).
// eslint-disable-next-line no-control-regex
const SAFE_LINE = /^[^\r\n\u0000-\u001f\u007f]{1,255}$/;

/** Network failures where the request CERTAINLY never reached Brevo (no connection established). */
const PRE_CONNECTION_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID']);

const parseJson = (text: string): Record<string, unknown> | null => {
  if (!text || text.length > MAX_BODY_CHARS) return null;
  try { const v: unknown = JSON.parse(text); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null; }
  catch { return null; }
};

/** Pure classification of an HTTP response (documented behaviour only; anything else is UNCERTAIN). */
export function classifyBrevoHttpResponse(status: number, bodyText: string, now = new Date()): BrevoSendOutcome {
  const body = parseJson(bodyText);
  if (status === 201) {
    const messageId = body?.messageId;
    if (typeof messageId === 'string' && MESSAGE_ID.test(messageId)) return { kind: 'ACCEPTED', messageId, acceptedAt: now };
    // Accepted but without the identifier our contract requires: uncertain, never resent.
    return { kind: 'UNCERTAIN', code: 'AMBIGUOUS_RESPONSE' };
  }
  if (status === 400) {
    const code = typeof body?.code === 'string' ? body.code : '';
    // A previous request with the same idempotency key may have been processed: not a refusal.
    if (/duplicate|already processed/i.test(code)) return { kind: 'UNCERTAIN', code: 'DUPLICATE_SUBMISSION' };
    if (/credit/i.test(code)) return { kind: 'REJECTED', retryable: false, code: 'PROVIDER_ACCOUNT_BLOCKED' };
    if (/unauthori[sz]ed|authentication/i.test(code)) return { kind: 'REJECTED', retryable: false, code: 'PROVIDER_AUTH_REJECTED' };
    return { kind: 'REJECTED', retryable: false, code: 'PROVIDER_REJECTED' };
  }
  if (status === 401 || status === 403) return { kind: 'REJECTED', retryable: false, code: 'PROVIDER_AUTH_REJECTED' };
  if (status === 402) return { kind: 'REJECTED', retryable: false, code: 'PROVIDER_ACCOUNT_BLOCKED' };
  if (status === 404 || status === 405 || status === 406) return { kind: 'REJECTED', retryable: false, code: 'PROVIDER_REJECTED' };
  if (status === 429) return { kind: 'REJECTED', retryable: true, code: 'PROVIDER_RATE_LIMITED' };
  if (status >= 500 && status <= 599) return { kind: 'UNCERTAIN', code: 'PROVIDER_UNAVAILABLE' };
  // 202 (scheduled: never requested), redirects, other codes: undocumented here, so uncertain.
  return { kind: 'UNCERTAIN', code: 'AMBIGUOUS_RESPONSE' };
}

/** Pure classification of a fetch rejection. Only a certain pre-connection failure is a REJECTED (retryable). */
export function classifyBrevoFetchError(error: unknown): BrevoSendOutcome {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
  if (name === 'TimeoutError' || name === 'AbortError') return { kind: 'UNCERTAIN', code: 'TIMEOUT' };
  const cause = error && typeof error === 'object' && 'cause' in error ? (error as { cause?: unknown }).cause : undefined;
  const code = cause && typeof cause === 'object' && 'code' in cause ? String((cause as { code?: unknown }).code) : '';
  if (PRE_CONNECTION_CODES.has(code)) return { kind: 'REJECTED', retryable: true, code: 'NETWORK_BEFORE_SEND' };
  return { kind: 'UNCERTAIN', code: 'AMBIGUOUS_RESPONSE' };
}

@Injectable()
export class BrevoTransactionalClient {
  constructor(private readonly settings: BrevoSettings) {}

  /** Throws BrevoConfigurationError (generic) when the configuration is not usable. No network. */
  assertReady(): void { this.settings.read(); }

  /** Configured HTTP timeout, optionally capped by the caller (e.g. 10 s for login OTP). */
  timeoutMs(cap?: number): number {
    const configured = this.settings.read().timeoutMs;
    return cap === undefined ? configured : Math.min(configured, cap);
  }

  /** ONE attempt. `timeoutCapMs` lowers (never raises) the configured BREVO_HTTP_TIMEOUT_MS. */
  async send(message: BrevoTransactionalMessage, options: Readonly<{ timeoutCapMs?: number }> = {}): Promise<BrevoSendOutcome> {
    // Everything below up to fetch() is local: any failure is CERTAINLY before network I/O.
    let request: { body: string; apiKey: string; timeoutMs: number };
    try {
      const config = this.settings.read();
      if (!isSimpleEmail(message.recipientEmail) || !UUID.test(message.idempotencyKey)) throw new Error();
      if (!SAFE_LINE.test(message.subject) || !message.htmlContent || !message.textContent) throw new Error();
      if (!message.tags.length || message.tags.some(tag => !TAG.test(tag))) throw new Error();
      if (message.correlation !== undefined && !SAFE_LINE.test(message.correlation)) throw new Error();
      const senderName = message.senderName ?? config.senderName;
      if (!senderName || senderName.length > 70 || !SAFE_LINE.test(senderName)) throw new Error();
      const cap = options.timeoutCapMs;
      if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < 1000)) throw new Error();
      const timeoutMs = cap === undefined ? config.timeoutMs : Math.min(config.timeoutMs, cap);
      request = { apiKey: config.apiKey, timeoutMs, body: JSON.stringify({
        sender: { name: senderName, email: config.senderEmail },
        to: [{ email: message.recipientEmail }],
        subject: message.subject, htmlContent: message.htmlContent, textContent: message.textContent,
        tags: [...message.tags],
        headers: {
          // Documented at developers.brevo.com/docs/heterogenous-versions-batch-emails (UUID, 30 min TTL).
          // Defence in depth only: safety never depends on it (casing is inconsistent across Brevo pages).
          idempotencyKey: message.idempotencyKey,
          ...(message.correlation === undefined ? {} : { 'X-Mailin-custom': message.correlation }),
        },
      }) };
    } catch { return { kind: 'REJECTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' }; }

    let response: Response;
    try {
      response = await fetch(BREVO_SEND_ENDPOINT, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(request.timeoutMs),
        headers: { 'api-key': request.apiKey, 'content-type': 'application/json', accept: 'application/json' }, body: request.body });
    } catch (error) { return classifyBrevoFetchError(error); }
    let text = '';
    try { text = await response.text(); }
    catch {
      // Status known but body lost (timeout/reset while reading): a 201 without messageId stays uncertain.
      return classifyBrevoHttpResponse(response.status, '');
    }
    return classifyBrevoHttpResponse(response.status, text);
  }
}
