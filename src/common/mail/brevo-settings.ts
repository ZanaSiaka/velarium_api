import { Injectable } from '@nestjs/common';

/**
 * AUTH-02.3.2 (moved to src/common/mail in DEV-01.3, unchanged) — Brevo transactional configuration,
 * shared by the invitation worker and the login OTP mailer, read from the server environment only.
 *   BREVO_API_KEY          secret, sent ONLY in the `api-key` header (never logged, never in errors)
 *   BREVO_SENDER_EMAIL     verified sender address of the authenticated domain
 *   BREVO_SENDER_NAME      1–70 characters (Brevo limit), no line breaks
 *   BREVO_HTTP_TIMEOUT_MS  1000–30000, default 10000; must stay below the delivery lease
 *   INVITATION_EMAIL_TIMEZONE IANA zone used to display expiry dates, default Africa/Abidjan
 * The endpoint is NOT configurable: a configurable base URL could exfiltrate the API key.
 */
export const BREVO_SEND_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';

export class BrevoConfigurationError extends Error {
  constructor() { super('Brevo configuration unavailable.'); this.name = 'BrevoConfigurationError'; }
}
export type BrevoConfig = Readonly<{ apiKey: string; senderEmail: string; senderName: string; timeoutMs: number; timezone: string }>;

const SIMPLE_EMAIL = /^[^\s@<>()",;:\\[\]]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
export const isSimpleEmail = (value: string) => value.length <= 254 && SIMPLE_EMAIL.test(value);

@Injectable()
export class BrevoSettings {
  /** Throws BrevoConfigurationError (generic, no value echoed) when anything is missing or invalid. */
  read(): BrevoConfig {
    const apiKey = process.env.BREVO_API_KEY ?? '';
    const senderEmail = (process.env.BREVO_SENDER_EMAIL ?? '').trim();
    const senderName = (process.env.BREVO_SENDER_NAME ?? '').trim();
    const rawTimeout = process.env.BREVO_HTTP_TIMEOUT_MS;
    const timeoutMs = rawTimeout === undefined ? 10000 : /^\d+$/.test(rawTimeout) ? Number(rawTimeout) : NaN;
    const timezone = process.env.INVITATION_EMAIL_TIMEZONE ?? 'Africa/Abidjan';
    // Printable ASCII without spaces: rejects CR/LF header injection and pasted whitespace.
    if (!/^[\x21-\x7e]{20,512}$/.test(apiKey)) throw new BrevoConfigurationError();
    if (!isSimpleEmail(senderEmail)) throw new BrevoConfigurationError();
    if (!senderName || senderName.length > 70 || /[\r\n\u0000-\u001f\u007f]/.test(senderName)) throw new BrevoConfigurationError();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) throw new BrevoConfigurationError();
    try { new Intl.DateTimeFormat('fr-FR', { timeZone: timezone }); } catch { throw new BrevoConfigurationError(); }
    return { apiKey, senderEmail, senderName, timeoutMs, timezone };
  }
}
