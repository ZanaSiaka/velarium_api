import { BadRequestException } from '@nestjs/common';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

// DEV-10 — telephone numbers. New or changed numbers are validated and stored in E.164 (« +2250700000000 »).
// A number WITHOUT international prefix is read as an Ivorian number (default country), which keeps national
// entries and spreadsheet imports usable. Historical values are never rewritten: an unchanged value is left
// exactly as stored (see phoneForUpdate), valid or not.

export const DEFAULT_PHONE_COUNTRY = 'CI';
export const PHONE_ERROR = 'Numéro de téléphone invalide. Saisissez un numéro valide avec son indicatif (ex. +225 07 00 00 00 00).';

/** E.164 form of a valid number, or null when the text is not a valid phone number. */
export function toE164(raw: string | null | undefined): string | null {
  const text = raw?.trim();
  if (!text) return null;
  // « 00 » is the international call prefix of most countries: read it as « + ».
  const normalized = /^00(?!0)/.test(text) ? `+${text.slice(2)}` : text;
  try {
    const parsed = parsePhoneNumberFromString(normalized, DEFAULT_PHONE_COUNTRY);
    return parsed?.isValid() ? parsed.number : null;
  } catch {
    return null;
  }
}

/** Create path: empty → null, valid → E.164, anything else → 400. */
export function normalizePhoneForWrite(raw: string | null | undefined): string | null {
  const text = raw?.trim();
  if (!text) return null;
  const e164 = toE164(text);
  if (!e164) throw new BadRequestException(PHONE_ERROR);
  return e164;
}

/**
 * Update path. `undefined` = leave the column untouched:
 *  - the field is not sent, or
 *  - it is sent UNCHANGED (even if the stored value is a non-conforming historical one: an unrelated edit must
 *    never be blocked nor silently rewrite it).
 * Clearing is allowed (null). Any other new value must be valid and is stored in E.164.
 */
export function phoneForUpdate(incoming: string | null | undefined, stored: string | null | undefined): string | null | undefined {
  if (incoming === undefined) return undefined;
  const text = incoming?.trim() ?? '';
  if (text === (stored?.trim() ?? '')) return undefined;
  if (!text) return null;
  return normalizePhoneForWrite(text);
}
