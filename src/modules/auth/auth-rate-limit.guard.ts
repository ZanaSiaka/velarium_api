import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Optional, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { isIP } from 'net';
import type { Request, Response } from 'express';

// DEV-01.4 — `legacyOnly`: in-memory limit applied only while the mandatory 2FA is NOT active; in
// REQUIRED mode the route is protected by the persistent AuthRateLimiter (D-03/D-08) instead.
type Policy = { action: string; windowMs: number; ip: number; identity: number; legacyOnly?: boolean };
/** Same value as AUTH_2FA_MODE (login-security/auth-2fa-mode.ts); string token avoids an import cycle. */
export const AUTH_2FA_MODE_FOR_GUARD = 'AUTH_2FA_MODE_FOR_GUARD';
const KEY = 'auth-rate-limit-v1';
export const AuthRateLimit = (policy: Policy) => SetMetadata(KEY, policy);

/**
 * AUTH-02.4.1 — signed client-IP attestation from the TRUSTED frontend server (Next.js), which calls
 * this API on behalf of browsers (Server Actions, NextAuth): the TCP peer is then the frontend
 * server, not the user. INACTIVE unless TRUSTED_CLIENT_IP_ATTESTATION_SECRET (≥ 32 random bytes,
 * base64/base64url/hex, distinct from every other secret) is configured on BOTH servers.
 * The attested IP is used ONLY if the HMAC over (version, method, path, ip, timestamp) is valid and
 * the timestamp is within ±30 s. Otherwise the headers are ignored and the TCP peer is used, exactly
 * as before. X-Forwarded-For / X-Real-IP are NEVER trusted here.
 */
export const CLIENT_IP_ATTESTATION_HEADERS = Object.freeze({
  ip: 'x-velarium-client-ip', timestamp: 'x-velarium-client-ip-ts', signature: 'x-velarium-client-ip-sig',
});
const ATTESTATION_VERSION = 'velarium-client-ip-v1';
const ATTESTATION_MAX_SKEW_MS = 30_000;

export function clientIpAttestationPayload(method: string, path: string, ip: string, timestamp: string) {
  return [ATTESTATION_VERSION, method.toUpperCase(), path, ip, timestamp].join('\n');
}

export function attestedClientIp(req: Pick<Request, 'headers' | 'method' | 'originalUrl'>, now: number, secret = process.env.TRUSTED_CLIENT_IP_ATTESTATION_SECRET): string | null {
  if (!secret || !/^[A-Za-z0-9+/=_-]{43,}$/.test(secret)) return null;
  const read = (name: string) => { const value = req.headers[name]; return typeof value === 'string' ? value : null; };
  const ip = read(CLIENT_IP_ATTESTATION_HEADERS.ip), timestamp = read(CLIENT_IP_ATTESTATION_HEADERS.timestamp);
  const signature = read(CLIENT_IP_ATTESTATION_HEADERS.signature);
  if (!ip || !timestamp || !signature || ip.length > 45 || isIP(ip) === 0 || !/^\d{13}$/.test(timestamp)) return null;
  if (Math.abs(now - Number(timestamp)) > ATTESTATION_MAX_SKEW_MS) return null;
  const path = (req.originalUrl ?? '').split('?')[0];
  const expected = createHmac('sha256', secret).update(clientIpAttestationPayload(req.method, path, ip, timestamp)).digest();
  let provided: Buffer;
  try { provided = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
  return ip;
}

@Injectable()
export class AuthRateLimitGuard implements CanActivate {
  private readonly secret = randomBytes(32);
  private readonly buckets = new Map<string, { count: number; expires: number }>();
  private readonly maxBuckets = 20_000;
  constructor(private readonly reflector: Reflector, @Optional() @Inject(AUTH_2FA_MODE_FOR_GUARD) private readonly mode?: string) {}

  canActivate(context: ExecutionContext) {
    const policy = this.reflector.get<Policy>(KEY, context.getHandler());
    if (!policy) return true;
    if (policy.legacyOnly && this.mode === 'REQUIRED') return true;
    const req = context.switchToHttp().getRequest<Request & { user?: { id?: string } }>();
    const response = context.switchToHttp().getResponse<Response>();
    const now = Date.now();
    // Direct TCP peer, unless the trusted frontend server produced a VALID signed attestation.
    // Never X-Forwarded-For/X-Real-IP. Separate namespaces: an attested IP never shares a bucket
    // with a raw peer address.
    const attested = attestedClientIp(req, now);
    const peer = attested ? `attested:${attested}` : `peer:${req.socket?.remoteAddress || 'unknown-peer'}`;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const identity = req.user?.id || (typeof body.email === 'string' ? body.email.slice(0, 254).trim().toLowerCase()
      : typeof body.token === 'string' ? body.token.slice(0, 256) : 'invalid-identity');
    const keys = [[peer, policy.ip, 'peer'], [identity, policy.identity, 'identity']] as const;
    // Bounded process-local storage, no PII in map keys. Expiry is absolute:
    // rejected requests cannot extend the window and permanently lock a user.
    if (this.buckets.size >= this.maxBuckets) {
      for (const [key, value] of this.buckets) if (value.expires <= now) this.buckets.delete(key);
    }
    const rows = keys.map(([value, limit, scope]) => {
      const key = createHmac('sha256', this.secret).update(JSON.stringify([policy.action, scope, value])).digest('hex');
      const previous = this.buckets.get(key);
      return { key, limit, bucket: previous && previous.expires > now ? previous : { count: 0, expires: now + policy.windowMs } };
    });
    const blocked = rows.find(row => row.bucket.count >= row.limit);
    if (blocked || this.buckets.size + rows.filter(row => !this.buckets.has(row.key)).length > this.maxBuckets) {
      response.setHeader('Retry-After', String(Math.max(1, Math.ceil(((blocked?.bucket.expires ?? now + policy.windowMs) - now) / 1000))));
      throw new HttpException('Trop de tentatives. Réessayez ultérieurement.', HttpStatus.TOO_MANY_REQUESTS);
    }
    for (const row of rows) { row.bucket.count++; this.buckets.set(row.key, row.bucket); }
    return true;
  }
}
