import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, HeadObjectCommand, CopyObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const SANCTION_MAX_FILE = 5 * 1024 * 1024;
export const SANCTION_PREFIX = 'sanctions-private/v1/';
/** DEPLOY-02 — private temporary zone of the direct uploads (same private bucket, never reachable by generic circuits). */
export const SANCTION_TMP_PREFIX = 'sanctions-private/tmp/v1/';
const TMP_KEY = /^sanctions-private\/tmp\/v1\/[a-f0-9-]{36}$/;
const MARKER_KEY = /^sanctions-private\/tmp\/v1\/done\/[a-f0-9-]{36}$/;
export type SanctionFile = { buffer: Buffer; size: number; mimetype: string };

// Separate object namespace: no generic Document record, no signed bearer URL.
@Injectable()
export class SanctionsStorageService {
  // Deliberate opt-in: do not silently reuse a possibly public generic bucket.
  private readonly bucket = process.env.SANCTIONS_S3_BUCKET;
  private readonly client = new S3Client({
    region: process.env.S3_REGION || 'auto', endpoint: process.env.S3_ENDPOINT || undefined,
    forcePathStyle: !!process.env.S3_ENDPOINT,
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID as string, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY as string },
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  private key(key: string) {
    if (!this.bucket) throw new ServiceUnavailableException('Stockage privé des justificatifs non configuré.');
    if (!/^sanctions-private\/v1\/[a-f0-9-]{36}$/.test(key)) throw new ServiceUnavailableException('Justificatif indisponible.');
    return key;
  }
  async put(key: string, file: SanctionFile) {
    try {
      await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.key(key), Body: file.buffer, ContentType: file.mimetype }));
    } catch { throw new ServiceUnavailableException('Stockage du justificatif indisponible.'); }
  }
  async read(key: string): Promise<Buffer> {
    try {
      const object = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(key) }));
      if (!object.Body || (object.ContentLength ?? SANCTION_MAX_FILE + 1) > SANCTION_MAX_FILE) throw new Error();
      // Bounded stream even if ContentLength is misleading; no unbounded transformToByteArray.
      const chunks: Buffer[] = []; let size = 0;
      const stream = object.Body as AsyncIterable<Uint8Array> & { destroy?: () => void };
      for await (const bytes of stream) {
        size += bytes.length;
        if (size > SANCTION_MAX_FILE) { stream.destroy?.(); throw new Error(); }
        chunks.push(Buffer.from(bytes));
      }
      return Buffer.concat(chunks);
    } catch { throw new ServiceUnavailableException('Justificatif indisponible.'); }
  }
  async remove(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.key(key) }));
  }
  // ------------------------------------------------------------------ DEPLOY-02 : envoi direct
  private tmp(key: string) {
    if (!this.bucket) throw new ServiceUnavailableException('Stockage privé des justificatifs non configuré.');
    if (!TMP_KEY.test(key)) throw new ServiceUnavailableException('Justificatif indisponible.');
    return key;
  }
  private marker(key: string) {
    if (!this.bucket) throw new ServiceUnavailableException('Stockage privé des justificatifs non configuré.');
    if (!MARKER_KEY.test(key)) throw new ServiceUnavailableException('Justificatif indisponible.');
    return key;
  }
  /** Signed PUT (5 min) of the TEMPORARY object only: exact size and type, never overwrites (If-None-Match). */
  async presignUpload(tmpKey: string, mimeType: string, size: number): Promise<string> {
    try {
      return await getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.bucket, Key: this.tmp(tmpKey), ContentType: mimeType, ContentLength: size, IfNoneMatch: '*' }),
        { expiresIn: 300, signableHeaders: new Set(['content-type', 'content-length', 'if-none-match']) });
    } catch { throw new ServiceUnavailableException('Stockage du justificatif indisponible.'); }
  }
  /** Reads the temporary object, bounded (refuses anything above the limit even if the metadata lies). */
  async readTmp(tmpKey: string): Promise<{ buffer: Buffer; size: number; mimeType: string | undefined }> {
    const key = this.tmp(tmpKey);
    const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    if ((head.ContentLength ?? SANCTION_MAX_FILE + 1) > SANCTION_MAX_FILE) throw new RangeError('too large');
    const object = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const chunks: Buffer[] = []; let size = 0;
    for await (const bytes of object.Body as AsyncIterable<Uint8Array>) {
      size += bytes.length;
      if (size > SANCTION_MAX_FILE) throw new RangeError('too large');
      chunks.push(Buffer.from(bytes));
    }
    return { buffer: Buffer.concat(chunks), size, mimeType: head.ContentType?.split(';')[0].trim().toLowerCase() };
  }
  async copyFromTmp(tmpKey: string, finalKey: string, mimeType: string) {
    await this.client.send(new CopyObjectCommand({ Bucket: this.bucket, Key: this.key(finalKey), CopySource: `${this.bucket}/${this.tmp(tmpKey)}`,
      ContentType: mimeType, MetadataDirective: 'REPLACE', CacheControl: 'private, no-store' }));
  }
  async removeTmp(tmpKey: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.tmp(tmpKey) }));
  }
  /** One-time marker: true when THIS call created it, false when the claim was already consumed. */
  async claimMarker(markerKey: string): Promise<boolean> {
    try {
      await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.marker(markerKey), Body: '', IfNoneMatch: '*' }));
      return true;
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      if (status === 412 || (error as { name?: string })?.name === 'PreconditionFailed') return false;
      throw error;
    }
  }
  /** Deletes temporary objects and spent markers older than `olderThanMs`; bounded per call. */
  async purgeExpiredUploads(olderThanMs: number, now = Date.now(), limit = 500): Promise<number> {
    if (!this.bucket) return 0;
    let removed = 0; let token: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: SANCTION_TMP_PREFIX, ContinuationToken: token, MaxKeys: 200 }));
      for (const object of page.Contents ?? []) {
        if (removed >= limit) return removed;
        if (!object.Key || !object.LastModified || now - object.LastModified.getTime() < olderThanMs) continue;
        if (!TMP_KEY.test(object.Key) && !MARKER_KEY.test(object.Key)) continue;
        await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: object.Key }));
        removed += 1;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return removed;
  }
}
