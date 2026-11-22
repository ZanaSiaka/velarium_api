/**
 * AUTH-02.3.3 — single source of truth for the activation link format:
 *   <trusted origin>/auth/activate#token=<64 lowercase hex>
 * The token lives ONLY in the URL fragment: browsers never send the fragment in HTTP requests,
 * Referer headers or server access logs. A query-string token (?token=) is never produced and is
 * rejected by parseActivationLink. Token generation/format are unchanged (randomBytes(32) hex).
 */
export const ACTIVATION_PATH = '/auth/activate';
const TOKEN = /^[a-f0-9]{64}$/;
const FRAGMENT = /^#token=([a-f0-9]{64})$/;

/** Builds the link from an origin ALREADY validated by InvitationSettings.activationOrigin(). */
export function buildActivationLink(trustedOrigin: string, token: string): string {
  if (!TOKEN.test(token)) throw new Error('Invalid activation token format.');
  const url = new URL(ACTIVATION_PATH, trustedOrigin);
  url.hash = `token=${token}`;
  return url.toString();
}

/**
 * Strict check of a link against the trusted origin: exact origin and path, no credentials,
 * NO query string at all, fragment exactly `token=<64 hex>`. Returns the token or null.
 */
export function parseActivationLink(link: string, trustedOrigin: string): string | null {
  let url: URL;
  try { url = new URL(link); } catch { return null; }
  if (url.origin !== trustedOrigin || url.pathname !== ACTIVATION_PATH || url.username || url.password || url.search !== '') return null;
  const match = FRAGMENT.exec(url.hash);
  return match ? match[1] : null;
}
