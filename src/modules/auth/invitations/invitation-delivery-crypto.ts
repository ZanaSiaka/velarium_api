import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

/**
 * AUTH-02.3.1 — AES-256-GCM sealing of the temporary invitation delivery payload.
 *
 * Keys come ONLY from the server environment, never from PostgreSQL, the repository or a request:
 *   INVITATION_DELIVERY_KEYRING            "1:<64 hex>,2:<64 hex>" (256-bit keys, one per version)
 *   INVITATION_DELIVERY_ACTIVE_KEY_VERSION "2" (version used to seal new payloads)
 * Old versions stay in the keyring only while undelivered payloads still reference them.
 * Error messages and exceptions never include key material, plaintext or ciphertext.
 *
 * Deliberately separate from google-calendar.crypto.ts: distinct key domain, key versioning,
 * associated data binding the ciphertext to its outbox row, and separate nonce/tag columns.
 */
const ALGORITHM = 'aes-256-gcm';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const PAYLOAD_FORMAT = 1;
const AAD_DOMAIN = 'velarium.invitation-delivery.v1';
const MAX_KEY_VERSION = 1_000_000;

export type InvitationDeliverySecrets = Readonly<{ token: string; provisionalPassword: string }>;
export type InvitationDeliveryBinding = Readonly<{ deliveryKey: string; invitationId: string }>;
export type SealedInvitationDelivery = Readonly<{ ciphertext: Uint8Array<ArrayBuffer>; nonce: Uint8Array<ArrayBuffer>; authTag: Uint8Array<ArrayBuffer>; keyVersion: number }>;

/** Raised when keys are absent/invalid. Generic message: never echoes configuration values. */
export class InvitationDeliveryKeyUnavailableError extends ServiceUnavailableException {
  constructor() { super('Chiffrement des invitations indisponible. Aucune invitation n’a été enregistrée.'); }
}
/** Raised when a stored payload fails authentication or has an unexpected shape. */
export class InvitationDeliveryIntegrityError extends Error {
  constructor() { super('Invitation delivery payload rejected.'); this.name = 'InvitationDeliveryIntegrityError'; }
}

const bytes = (buffer: Buffer) => new Uint8Array(buffer);
const aad = (binding: InvitationDeliveryBinding, keyVersion: number) =>
  Buffer.from([AAD_DOMAIN, binding.deliveryKey, binding.invitationId, String(keyVersion)].join('\u0000'), 'utf8');

/** Internal keyring. Not exported from any Nest module: use the sealer/opener below. */
@Injectable()
export class InvitationDeliveryKeyring {
  private parse(): Map<number, Buffer> {
    const raw = process.env.INVITATION_DELIVERY_KEYRING;
    if (!raw) throw new InvitationDeliveryKeyUnavailableError();
    const keys = new Map<number, Buffer>();
    const seen = new Set<string>();
    const googleKey = (process.env.GOOGLE_TOKEN_ENCRYPTION_KEY ?? '').toLowerCase();
    for (const entry of raw.split(',')) {
      const match = /^\s*(\d{1,7}):([0-9a-fA-F]{64})\s*$/.exec(entry);
      if (!match) throw new InvitationDeliveryKeyUnavailableError();
      const version = Number(match[1]), hex = match[2].toLowerCase();
      // Reject duplicate versions, reused keys, an all-zero key and reuse of another key domain.
      if (!Number.isSafeInteger(version) || version < 1 || version > MAX_KEY_VERSION || keys.has(version) || seen.has(hex)
        || /^0+$/.test(hex) || hex === googleKey) throw new InvitationDeliveryKeyUnavailableError();
      seen.add(hex); keys.set(version, Buffer.from(hex, 'hex'));
    }
    return keys;
  }
  private activeVersion(): number {
    const raw = process.env.INVITATION_DELIVERY_ACTIVE_KEY_VERSION ?? '';
    const version = /^\d{1,7}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(version) || version < 1) throw new InvitationDeliveryKeyUnavailableError();
    return version;
  }
  /** Validates the whole configuration without returning key material. */
  assertReady(): void { this.withActiveKey(() => undefined); }

  withActiveKey<T>(use: (key: Buffer, version: number) => T): T {
    const keys = this.parse(), version = this.activeVersion(), key = keys.get(version);
    try {
      if (!key) throw new InvitationDeliveryKeyUnavailableError();
      return use(key, version);
    } finally { for (const k of keys.values()) k.fill(0); }
  }
  withKey<T>(version: number, use: (key: Buffer) => T): T {
    const keys = this.parse(), key = keys.get(version);
    try {
      if (!key) throw new InvitationDeliveryKeyUnavailableError();
      return use(key);
    } finally { for (const k of keys.values()) k.fill(0); }
  }
}

/** Encrypt-only capability. May be injected into InvitationsService. Cannot decrypt. */
@Injectable()
export class InvitationDeliverySealer {
  constructor(private readonly keyring: InvitationDeliveryKeyring) {}
  assertReady() { this.keyring.assertReady(); }

  seal(binding: InvitationDeliveryBinding, secrets: InvitationDeliverySecrets): SealedInvitationDelivery {
    const plaintext = Buffer.from(JSON.stringify({ f: PAYLOAD_FORMAT, t: secrets.token, p: secrets.provisionalPassword }), 'utf8');
    try {
      return this.keyring.withActiveKey((key, keyVersion) => {
        const nonce = randomBytes(NONCE_BYTES); // fresh random 96-bit nonce for every encryption
        const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
        cipher.setAAD(aad(binding, keyVersion));
        const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        return { ciphertext: bytes(ciphertext), nonce: bytes(nonce), authTag: bytes(cipher.getAuthTag()), keyVersion };
      });
    } finally { plaintext.fill(0); }
  }
}

/**
 * Decrypt capability. RESERVED to the delivery worker: provided only by
 * InvitationDeliveryWorkerModule and never exported, never injected into controllers.
 */
@Injectable()
export class InvitationDeliveryOpener {
  constructor(private readonly keyring: InvitationDeliveryKeyring) {}

  open(binding: InvitationDeliveryBinding, sealed: SealedInvitationDelivery): InvitationDeliverySecrets {
    if (sealed.nonce.length !== NONCE_BYTES || sealed.authTag.length !== TAG_BYTES || !sealed.ciphertext.length) throw new InvitationDeliveryIntegrityError();
    return this.keyring.withKey(sealed.keyVersion, key => {
      let plaintext: Buffer | undefined;
      try {
        const decipher = createDecipheriv(ALGORITHM, key, sealed.nonce, { authTagLength: TAG_BYTES });
        decipher.setAAD(aad(binding, sealed.keyVersion));
        decipher.setAuthTag(sealed.authTag);
        plaintext = Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
        const parsed: unknown = JSON.parse(plaintext.toString('utf8'));
        if (!parsed || typeof parsed !== 'object') throw new Error();
        const { f, t, p } = parsed as Record<string, unknown>;
        if (f !== PAYLOAD_FORMAT || typeof t !== 'string' || !/^[a-f0-9]{64}$/.test(t) || typeof p !== 'string' || !p) throw new Error();
        return { token: t, provisionalPassword: p };
      } catch { throw new InvitationDeliveryIntegrityError(); }
      finally { plaintext?.fill(0); }
    });
  }
}
