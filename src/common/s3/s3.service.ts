import { ForbiddenException, Injectable } from '@nestjs/common';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const USER_CONTRACT_PREFIX = 'user-contracts/';
/** DEPLOY-02 — private temporary zone of the direct uploads (never signed by the generic circuits). */
export const USER_CONTRACT_TMP_PREFIX = 'user-contracts-tmp/';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const USER_CONTRACT_TMP_KEY = new RegExp('^user-contracts-tmp/v1/[A-Za-z0-9]+/' + UUID + '\\.pdf$');
const USER_CONTRACT_MARKER_KEY = new RegExp('^user-contracts-tmp/v1/done/' + UUID + '$');
const USER_CONTRACT_KEY = /^user-contracts\/v1\/[A-Za-z0-9]+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/;

// Client S3-compatible générique : fonctionne avec AWS S3 (laisser
// S3_ENDPOINT vide) ou tout fournisseur compatible (Cloudflare R2, MinIO...)
// en renseignant S3_ENDPOINT.
@Injectable()
export class S3Service {
  private assertGenericKey(key: string) {
    if (key.startsWith('sanctions-private/')) throw new ForbiddenException('Pièce accessible uniquement par son module dédié.');
    // DEV-09 — contrats utilisateurs : espace réservé, jamais signé par les circuits de documents ordinaires.
    if (key.startsWith(USER_CONTRACT_PREFIX) || key.startsWith(USER_CONTRACT_TMP_PREFIX)) throw new ForbiddenException('Contrat accessible uniquement par son module dédié.');
  }
  private assertLegacyKey(key: string) {
    this.assertGenericKey(key);
    if (key.startsWith('finance/')) throw new ForbiddenException('Justificatif accessible uniquement par le module Finance.');
  }
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor() {
    this.bucket = process.env.S3_BUCKET as string;

    const endpoint = process.env.S3_ENDPOINT || undefined;

    this.client = new S3Client({
      region: process.env.S3_REGION || 'auto',
      endpoint,
      forcePathStyle: !!endpoint,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY_ID as string,
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY as string,
      },
      // Le SDK v3 ajoute par défaut un checksum CRC32 (paramètre
      // ?checksum-crc32=... dans l'URL pré-signée) que Cloudflare R2 (et la
      // plupart des fournisseurs S3-compatibles hors AWS) ne gère pas
      // correctement — la requête PUT échoue alors en CORS depuis le
      // navigateur. On désactive ce comportement, inutile pour notre usage.
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  }

  getUploadUrl(key: string, contentType: string) {
    this.assertLegacyKey(key);
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
    });
    return getSignedUrl(this.client, command, { expiresIn: 300 });
  }

  getDownloadUrl(key: string) {
    this.assertLegacyKey(key);
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });
    return getSignedUrl(this.client, command, { expiresIn: 300 });
  }

  getViewUrl(key: string) {
    this.assertLegacyKey(key);
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ResponseContentDisposition: 'inline',
    });

    return getSignedUrl(this.client, command, {
      expiresIn: 300,
    });
  }

  getDocumentUploadUrl(key: string, contentType: string, size: number) {
    this.assertGenericKey(key);
    return getSignedUrl(this.client, new PutObjectCommand({
      Bucket: this.bucket, Key: key, ContentType: contentType, ContentLength: size, IfNoneMatch: '*',
    }), { expiresIn: 300, signableHeaders: new Set(['content-type', 'content-length', 'if-none-match']) });
  }

  /**
   * PERM-05.1 — signed PUT of an administrative piece. The SIGNATURE covers `content-length` (exact announced size: the body
   * sent by the browser is framed by that same header, so any other size is refused by the storage with a signature error),
   * `content-type` (the checked type) and `if-none-match: *` (an existing object is never overwritten). Same mechanism as the
   * contracts and documents. The stored object is still verified (HEAD) when the piece is registered: that remains the authority.
   */
  getUserPieceUploadUrl(key: string, contentType: string, size: number) {
    this.assertGenericKey(key);
    return getSignedUrl(this.client, new PutObjectCommand({
      Bucket: this.bucket, Key: key, ContentType: contentType, ContentLength: size, IfNoneMatch: '*',
    }), { expiresIn: 300, signableHeaders: new Set(['content-type', 'content-length', 'if-none-match']) });
  }

  /**
   * PERM-05.1 — removes ABANDONED administrative-piece uploads: objects whose key has the server-generated shape
   * users/<owner>/pieces/<uuid>.<ext>, older than `olderThanMs`, and referenced by NO piece record (`deleteIfUnreferenced`, which calls `remove` only in that case and reports it). Historical keys
   * (users/<owner>/pieces/<uuid>-<filename>), anything referenced, and anything outside that exact shape are never touched.
   */
  async purgeAbandonedUserPieces(
    olderThanMs: number,
    deleteIfUnreferenced: (key: string, remove: () => Promise<void>) => Promise<boolean>,
    now = Date.now(),
    limit = 200,
  ): Promise<number> {
    const generated = new RegExp('^users/[A-Za-z0-9_-]{1,64}/pieces/' + UUID + '\\.[a-z]{2,4}$');
    let removed = 0;
    let token: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: 'users/', ContinuationToken: token, MaxKeys: 200 }));
      for (const object of page.Contents ?? []) {
        if (removed >= limit) return removed;
        if (!object.Key || !object.LastModified || now - object.LastModified.getTime() < olderThanMs || !generated.test(object.Key)) continue;
        const key = object.Key;
        if (await deleteIfUnreferenced(key, async () => { await this.deleteStoredObject(key); })) removed += 1;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return removed;
  }

  async getDocumentObjectInfo(key: string) {
    this.assertGenericKey(key);
    const object = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    return { taille: object.ContentLength, type: object.ContentType?.split(';')[0].trim().toLowerCase() };
  }

  getDocumentReadUrl(key: string, mime: string, filename: string, preview: boolean) {
    this.assertGenericKey(key);
    // Active content (HTML/SVG/etc.) is downloaded, never rendered inline.
    const inline = preview && ['application/pdf', 'image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mime);
    const disposition = (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
    return getSignedUrl(this.client, new GetObjectCommand({
      Bucket: this.bucket, Key: key,
      ResponseContentType: inline ? mime : 'application/octet-stream',
      ResponseContentDisposition: disposition,
      ResponseCacheControl: 'private, no-store',
    }), { expiresIn: 300 });
  }

  // ---------------------------------------------------------------- DEV-09 : contrats utilisateurs (privés)
  private contractKey(key: string) {
    if (!USER_CONTRACT_KEY.test(key)) throw new ForbiddenException('Clé de contrat invalide.');
    return key;
  }

  /** Upload serveur (le contenu a déjà été contrôlé) : objet privé, jamais écrasé. */
  async putUserContract(key: string, body: Buffer) {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: this.contractKey(key), Body: body, ContentType: 'application/pdf', IfNoneMatch: '*',
      CacheControl: 'private, no-store',
    }));
  }

  /** Lien signé temporaire (5 min) : lecture ou téléchargement d'un contrat PDF, jamais mis en cache. */
  getUserContractReadUrl(key: string, filename: string, preview: boolean) {
    const disposition = (preview ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
    return getSignedUrl(this.client, new GetObjectCommand({
      Bucket: this.bucket, Key: this.contractKey(key),
      ResponseContentType: 'application/pdf', ResponseContentDisposition: disposition, ResponseCacheControl: 'private, no-store',
    }), { expiresIn: 300 });
  }

  // ------------------------------------------------ DEPLOY-02 : envoi direct (zone temporaire privée)
  private tmpKey(key: string) {
    if (!USER_CONTRACT_TMP_KEY.test(key)) throw new ForbiddenException('Clé d’envoi temporaire invalide.');
    return key;
  }
  private markerKey(key: string) {
    if (!USER_CONTRACT_MARKER_KEY.test(key)) throw new ForbiddenException('Clé de marqueur invalide.');
    return key;
  }

  /** Signed PUT (5 min) of the TEMPORARY object only: exact size, PDF type, never overwrites (If-None-Match). */
  getUserContractUploadUrl(tmpKey: string, size: number) {
    return getSignedUrl(this.client, new PutObjectCommand({
      Bucket: this.bucket, Key: this.tmpKey(tmpKey), ContentType: 'application/pdf', ContentLength: size, IfNoneMatch: '*',
    }), { expiresIn: 300, signableHeaders: new Set(['content-type', 'content-length', 'if-none-match']) });
  }

  /** Reads the temporary object, bounded: refuses anything above `maxBytes` even if the metadata lies. */
  async readUserContractTmp(tmpKey: string, maxBytes: number): Promise<{ buffer: Buffer; size: number }> {
    const key = this.tmpKey(tmpKey);
    const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    if ((head.ContentLength ?? maxBytes + 1) > maxBytes) throw new RangeError('too large');
    const object = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const bytes of object.Body as AsyncIterable<Uint8Array>) {
      size += bytes.length;
      if (size > maxBytes) throw new RangeError('too large');
      chunks.push(Buffer.from(bytes));
    }
    return { buffer: Buffer.concat(chunks), size };
  }

  async copyUserContractFromTmp(tmpKey: string, finalKey: string) {
    await this.client.send(new CopyObjectCommand({
      Bucket: this.bucket, Key: this.contractKey(finalKey), CopySource: `${this.bucket}/${this.tmpKey(tmpKey)}`,
      ContentType: 'application/pdf', MetadataDirective: 'REPLACE', CacheControl: 'private, no-store',
    }));
  }

  async deleteUserContractTmp(tmpKey: string) {
    await this.deleteStoredObject(this.tmpKey(tmpKey));
  }

  /** One-time marker: true when THIS call created it, false when it already existed (claim already consumed). */
  async claimUserContractMarker(markerKey: string): Promise<boolean> {
    try {
      await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.markerKey(markerKey), Body: '', IfNoneMatch: '*' }));
      return true;
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      if (status === 412 || (error as { name?: string })?.name === 'PreconditionFailed') return false;
      throw error;
    }
  }

  /** Deletes temporary objects and spent markers older than `olderThanMs`; bounded per call. */
  async purgeExpiredUserContractUploads(olderThanMs: number, now = Date.now(), limit = 500): Promise<number> {
    let removed = 0;
    let token: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: USER_CONTRACT_TMP_PREFIX, ContinuationToken: token, MaxKeys: 200 }));
      for (const object of page.Contents ?? []) {
        if (removed >= limit) return removed;
        if (!object.Key || !object.LastModified || now - object.LastModified.getTime() < olderThanMs) continue;
        if (!USER_CONTRACT_TMP_KEY.test(object.Key) && !USER_CONTRACT_MARKER_KEY.test(object.Key)) continue;
        await this.deleteStoredObject(object.Key);
        removed += 1;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return removed;
  }

  /** Compensation d'un envoi dont l'enregistrement a échoué (objet orphelin) : jamais un contrat enregistré. */
  async discardUncommittedUserContract(key: string) {
    await this.deleteStoredObject(this.contractKey(key));
  }

  async deleteObject(key: string) {
    this.assertLegacyKey(key);
    await this.deleteStoredObject(key);
  }

  async deleteFinanceObject(key: string) {
    if (!key.startsWith('finance/mouvements/')) throw new ForbiddenException('Clé financière invalide.');
    await this.deleteStoredObject(key);
  }

  private async deleteStoredObject(key: string) {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }
}
