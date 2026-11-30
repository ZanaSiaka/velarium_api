/** DEV-01.3 — shared helpers for transactional e-mail rendering (no dependency). */

/** Escapes every dynamic value inserted in HTML text or in a DOUBLE-QUOTED attribute. */
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

// C0 controls (incl. CR/LF), DEL, and the Unicode line/paragraph separators U+2028/U+2029.
// Intentional control-character matching (they are removed).
// eslint-disable-next-line no-control-regex
const CONTROLS = new RegExp('[\\u0000-\\u001f\\u007f\\u2028\\u2029]+', 'g');

/** Strips control characters and collapses whitespace: safe single-line value. */
export const singleLine = (value: string) => value.replace(CONTROLS, ' ').replace(/\s{2,}/g, ' ').trim();
