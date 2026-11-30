import { createHash, createHmac, hkdfSync, randomBytes, randomInt, timingSafeEqual } from 'crypto';

/**
 * DEV-01.2 — cryptographic primitives of the mandatory e-mail 2FA (native node:crypto only).
 *
 * Configuration (server environment only; NOT yet present in any .env — coordinated activation
 * at the final integration, see docs/dev-01-2-fondations-securite-2fa.md §15):
 *   AUTH_OTP_KEYRING             "1:<64 hex>[,2:<64 hex>…]" — 256-bit master keys, one per version
 *   AUTH_OTP_ACTIVE_KEY_VERSION  "1" — version used for new codes
 * Nothing reads these variables at application start: the current login keeps working without them.
 *
 * Separation of uses: each master key is never used directly; HKDF-SHA256 derives one sub-key per
 * purpose (code HMAC, account binding). A master key equal to another configured secret (JWT,
 * Auth.js, Google, IP attestation, invitation keyring, Brevo) is refused.
 * Error messages never contain key material, codes or digests; nothing here logs.
 */
export const AUTH_OTP_ENV = Object.freeze({ keyring: 'AUTH_OTP_KEYRING', activeVersion: 'AUTH_OTP_ACTIVE_KEY_VERSION' });

const MAX_KEY_VERSION = 1_000_000;
const CODE_SPACE = 1_000_000; // 6 digits, leading zeros kept
const CODE = /^\d{6}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const REFERENCE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url without padding
const HKDF_SALT = Buffer.from('velarium.login-otp.hkdf.v1', 'utf8');
const PURPOSES = Object.freeze({
  code: 'velarium/login-otp/code-hmac/v1',
  binding: 'velarium/login-otp/account-binding/v1',
  // DEV-01.4 — keys of the persistent rate-limit counters (identity / user / IP never stored in clear).
  rateLimit: 'velarium/login-otp/rate-limit-key/v1',
});
type Purpose = keyof typeof PURPOSES;

/** Secrets that must never double as an OTP key (compared by value, never printed). */
const FOREIGN_SECRETS = ['JWT_SECRET', 'AUTH_SECRET', 'NEXTAUTH_SECRET', 'GOOGLE_TOKEN_ENCRYPTION_KEY', 'GOOGLE_OAUTH_STATE_SECRET',
  'GOOGLE_CLIENT_SECRET', 'TRUSTED_CLIENT_IP_ATTESTATION_SECRET', 'BREVO_API_KEY'] as const;

export type SecretSource = Readonly<Record<string, string | undefined>>;

export class LoginOtpConfigurationError extends Error {
  constructor() { super('Login OTP configuration unavailable.'); this.name = 'LoginOtpConfigurationError'; }
}

function foreignKeyMaterial(env: SecretSource): Set<string> {
  const forms = new Set<string>();
  for (const name of FOREIGN_SECRETS) {
    const value = env[name]?.trim();
    if (!value) continue;
    forms.add(value.toLowerCase());
    forms.add(Buffer.from(value, 'utf8').toString('hex'));
  }
  for (const entry of (env.INVITATION_DELIVERY_KEYRING ?? '').split(',')) {
    const match = /:\s*([0-9a-fA-F]{64})\s*$/.exec(entry);
    if (match) forms.add(match[1].toLowerCase());
  }
  return forms;
}

/** Server keyring. Keys are parsed on demand and wiped after each use. */
export class LoginOtpKeyring {
  constructor(private readonly env: SecretSource) {}

  private parse(): Map<number, Buffer> {
    const raw = this.env[AUTH_OTP_ENV.keyring];
    if (!raw) throw new LoginOtpConfigurationError();
    const foreign = foreignKeyMaterial(this.env);
    const keys = new Map<number, Buffer>();
    const seen = new Set<string>();
    try {
      for (const entry of raw.split(',')) {
        const match = /^\s*(\d{1,7}):([0-9a-fA-F]{64})\s*$/.exec(entry);
        if (!match) throw new LoginOtpConfigurationError();
        const version = Number(match[1]);
        const hex = match[2].toLowerCase();
        // Duplicate version or key, single repeated byte (e.g. all zeros), reuse of another secret.
        if (!Number.isSafeInteger(version) || version < 1 || version > MAX_KEY_VERSION || keys.has(version) || seen.has(hex)
          || /^([0-9a-f]{2})\1{31}$/.test(hex) || foreign.has(hex)) throw new LoginOtpConfigurationError();
        seen.add(hex);
        keys.set(version, Buffer.from(hex, 'hex'));
      }
    } catch (error) {
      for (const key of keys.values()) key.fill(0);
      throw error;
    }
    return keys;
  }

  activeVersion(): number {
    const raw = this.env[AUTH_OTP_ENV.activeVersion] ?? '';
    const version = /^\d{1,7}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(version) || version < 1) throw new LoginOtpConfigurationError();
    const keys = this.parse();
    try {
      if (!keys.has(version)) throw new LoginOtpConfigurationError();
      return version;
    } finally { for (const key of keys.values()) key.fill(0); }
  }

  /** Validates the whole configuration without returning key material. */
  assertReady(): void { this.activeVersion(); }

  /** Runs `use` with the HKDF sub-key of `purpose` for `version`; every buffer is wiped afterwards. */
  withDerivedKey<T>(version: number, purpose: Purpose, use: (key: Buffer) => T): T {
    const keys = this.parse();
    try {
      const master = keys.get(version);
      if (!master) throw new LoginOtpConfigurationError();
      const derived = Buffer.from(hkdfSync('sha256', master, HKDF_SALT, PURPOSES[purpose], 32));
      try { return use(derived); } finally { derived.fill(0); }
    } finally { for (const key of keys.values()) key.fill(0); }
  }
}

export type CodeBinding = Readonly<{ challengeId: string; userId: string; codeVersion: number; keyVersion: number }>;
export type AccountBinding = Readonly<{ userId: string; email: string; passwordHash: string; keyVersion: number }>;
export type RandomIntSource = (maxExclusive: number) => number;

const nonEmpty = (value: unknown, max = 128) => typeof value === 'string' && value.length > 0 && value.length <= max;
const positiveInt = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_KEY_VERSION;

function assertCodeBinding(input: CodeBinding) {
  if (!nonEmpty(input.challengeId) || !nonEmpty(input.userId) || !positiveInt(input.codeVersion) || !positiveInt(input.keyVersion)) {
    throw new TypeError('Invalid OTP binding.');
  }
}
function equalHex(actualHex: string, expectedHex: string) {
  if (!HEX64.test(expectedHex)) return false;
  return timingSafeEqual(Buffer.from(actualHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

export class LoginOtpCrypto {
  /** `random` is injectable for tests only; production uses crypto.randomInt (uniform, rejection sampling). */
  constructor(private readonly keyring: LoginOtpKeyring, private readonly random: RandomIntSource = max => randomInt(0, max)) {}

  assertReady(): void { this.keyring.assertReady(); }
  activeKeyVersion(): number { return this.keyring.activeVersion(); }

  /** Uniform 6-digit code, leading zeros preserved ("000042"). CSPRNG only, never a non-cryptographic PRNG. */
  generateCode(): string {
    const value = this.random(CODE_SPACE);
    if (!Number.isSafeInteger(value) || value < 0 || value >= CODE_SPACE) throw new RangeError('Invalid random source.');
    return String(value).padStart(6, '0');
  }

  /** Public challenge reference: 256 bits from the CSPRNG, base64url (43 characters). */
  generateReference(): string { return randomBytes(32).toString('base64url'); }

  static isReference(value: unknown): value is string { return typeof value === 'string' && REFERENCE.test(value); }
  static isCodeFormat(value: unknown): value is string { return typeof value === 'string' && CODE.test(value); }

  /**
   * Stored lookup key of a reference. A plain domain-separated SHA-256 is sufficient HERE because the
   * reference carries 256 bits of entropy (unlike the 6-digit code, which is protected by a keyed HMAC).
   */
  referenceHash(reference: string): string {
    if (!LoginOtpCrypto.isReference(reference)) throw new TypeError('Invalid challenge reference.');
    return createHash('sha256').update('velarium.login-challenge-reference.v1\u0000' + reference).digest('hex');
  }

  /** HMAC of the code bound to challenge, user and code version (a resent code changes the version). */
  codeHmac(input: CodeBinding & Readonly<{ code: string }>): string {
    assertCodeBinding(input);
    if (!LoginOtpCrypto.isCodeFormat(input.code)) throw new TypeError('Invalid OTP format.');
    const message = JSON.stringify(['login-otp-code', input.challengeId, input.userId, input.codeVersion, input.code]);
    return this.keyring.withDerivedKey(input.keyVersion, 'code', key => createHmac('sha256', key).update(message).digest('hex'));
  }

  /** Constant-time verification. A malformed code or digest is simply rejected. */
  verifyCode(input: CodeBinding & Readonly<{ code: string; expectedHmac: string }>): boolean {
    if (!LoginOtpCrypto.isCodeFormat(input.code) || !HEX64.test(input.expectedHmac)) return false;
    return equalHex(this.codeHmac(input), input.expectedHmac);
  }

  /** Binds a challenge to the account state: e-mail (canonical) and current password hash. */
  bindingTag(input: AccountBinding): string {
    if (!nonEmpty(input.userId) || typeof input.email !== 'string' || !nonEmpty(input.passwordHash, 1024) || !positiveInt(input.keyVersion)) {
      throw new TypeError('Invalid account binding.');
    }
    const message = JSON.stringify(['login-otp-account', input.userId, input.email.trim().toLowerCase(), input.passwordHash]);
    return this.keyring.withDerivedKey(input.keyVersion, 'binding', key => createHmac('sha256', key).update(message).digest('hex'));
  }

  /**
   * DEV-01.4 — opaque, keyed tag of a rate-limit key (always with the ACTIVE key version: a key
   * rotation simply restarts the sliding windows). The value is never stored in clear.
   */
  rateLimitTag(scope: string, value: string | readonly string[]): string {
    if (!/^[A-Z][A-Z_]{0,63}$/.test(scope) || (typeof value === 'string' ? !value : !value.length || value.some(v => typeof v !== 'string' || !v))) {
      throw new TypeError('Invalid rate-limit key.');
    }
    const message = JSON.stringify(['auth-rate-limit', scope, value]);
    return this.keyring.withDerivedKey(this.keyring.activeVersion(), 'rateLimit', key => createHmac('sha256', key).update(message).digest('hex'));
  }

  verifyBinding(input: AccountBinding & Readonly<{ expectedTag: string }>): boolean {
    if (!HEX64.test(input.expectedTag)) return false;
    return equalHex(this.bindingTag(input), input.expectedTag);
  }
}
