import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

// DEPLOY-02 — direct browser → R2 uploads (Vercel functions cannot receive bodies above ~4.5 MB).
//
// The browser never writes a CONFIRMED object. It writes ONE temporary object (private temporary zone, short signed
// PUT bound to the exact size, content type and « If-None-Match: * »). The server then:
//   1. verifies the signed claim (actor, subject, key, size, expiry);
//   2. reads the temporary object back and validates size, REAL content and integrity;
//   3. atomically consumes a one-time marker (R2 conditional write, « If-None-Match: * »): a claim can be confirmed
//      once, so an upload URL — or the token — can never be replayed to add or alter another document;
//   4. copies the object to its confirmed key (never presigned for writing) and records it.
// Abandoned or invalid temporary objects (and spent markers) are purged by the maintenance cron.

export const UPLOAD_URL_TTL_SECONDS = 300;
/** The signed claim outlives the upload URL a little (browser upload, then confirmation). */
export const UPLOAD_CLAIM_TTL_MS = 15 * 60_000;
/** Temporary objects and spent markers older than this are purged (claim lifetime + margin). */
export const TEMP_OBJECT_MAX_AGE_MS = 60 * 60_000;

export type UploadClaim = {
  purpose: string;
  actorId: string;
  subjectId: string;
  /** Temporary key the browser writes to. */
  key: string;
  /** One-time marker key consumed at confirmation. */
  marker: string;
  mime: string;
  size: number;
  /** Purpose specific data fixed at preparation time (title, version, reference…). Never trusted from the browser. */
  data: Record<string, string | number>;
  expires: number;
};

function secret(): string {
  const value = process.env.JWT_SECRET;
  if (!value) throw new ServiceUnavailableException('Confirmation d’envoi indisponible.');
  return value;
}
const mac = (purpose: string, payload: string) => createHmac('sha256', secret()).update(`direct-upload-v1.${purpose}.${payload}`).digest();

export function newUploadId(): string { return randomUUID(); }

export function signUploadClaim(claim: Omit<UploadClaim, 'expires'>, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ ...claim, expires: now + UPLOAD_CLAIM_TTL_MS })).toString('base64url');
  return `${payload}.${mac(claim.purpose, payload).toString('base64url')}`;
}

/** Verifies signature, purpose, expiry, actor and subject. Anything else is refused without detail. */
export function verifyUploadClaim(token: unknown, expected: { purpose: string; actorId: string; subjectId: string }, now = Date.now()): UploadClaim {
  if (typeof token !== 'string' || token.length > 8192) throw new BadRequestException('Confirmation d’envoi requise.');
  let claim: UploadClaim;
  try {
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra !== undefined) throw new Error();
    const received = Buffer.from(signature, 'base64url');
    const wanted = mac(expected.purpose, payload);
    if (received.length !== wanted.length || !timingSafeEqual(received, wanted)) throw new Error();
    claim = JSON.parse(Buffer.from(payload, 'base64url').toString()) as UploadClaim;
    if (claim.purpose !== expected.purpose || !Number.isSafeInteger(claim.expires) || claim.expires <= now) throw new Error();
  } catch (error) {
    if (error instanceof ServiceUnavailableException) throw error;
    throw new BadRequestException('Confirmation d’envoi invalide ou expirée.');
  }
  if (claim.actorId !== expected.actorId || claim.subjectId !== expected.subjectId) {
    throw new ForbiddenException('Cette confirmation ne correspond pas à cet utilisateur ou à cet élément.');
  }
  return claim;
}

/** Same-origin check of the object really stored: size and (optionally) the declared content type. */
export function assertStoredSize(claim: Pick<UploadClaim, 'size'>, stored: number | undefined): void {
  if (stored !== claim.size) throw new BadRequestException('Le fichier reçu ne correspond pas à la taille annoncée.');
}
