import { CanActivate, ExecutionContext, HttpStatus, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import { attestedClientIp } from '../auth-rate-limit.guard';
import { AUTH_2FA_MODE, Auth2faMode } from '../login-security/auth-2fa-mode';
import { AUTH_ERROR, AuthHttpException } from './auth-http-errors';

export type AttestedRequest = Request & { attestedClientIp?: string };
export const ATTESTATION_SECRET_FORMAT = /^[A-Za-z0-9+/=_-]{43,}$/;

/** OTP routes exist ONLY in REQUIRED mode: in LEGACY mode they answer 404 (not usable, not revealed). */
@Injectable()
export class Auth2faRequiredGuard implements CanActivate {
  constructor(@Inject(AUTH_2FA_MODE) private readonly mode: Auth2faMode) {}
  canActivate() {
    if (this.mode !== 'REQUIRED') throw new NotFoundException();
    return true;
  }
}

/**
 * DEV-01.4 (D-08, validated: attestation REQUIRED) — in REQUIRED mode, the login routes accept only a
 * request carrying a valid signed client-IP attestation from the trusted Next.js server
 * (HMAC-SHA256 over version, method, API path, IP, timestamp; ±30 s; verified in constant time by
 * attestedClientIp). X-Forwarded-For / X-Real-IP are never read. No fallback to the TCP peer.
 *   secret absent/invalid on the API → 503 CLIENT_IP_ATTESTATION_UNAVAILABLE (startup refuses it anyway)
 *   headers absent, forged, stale, other path/method → 403 CLIENT_IP_ATTESTATION_INVALID
 * In LEGACY mode this guard does nothing (unchanged legacy behaviour).
 * Replay: a captured attestation is usable only for the same method+path+IP within 30 s; it only
 * attributes a request to an IP for counting, it never authenticates anybody.
 */
@Injectable()
export class ClientIpAttestationGuard implements CanActivate {
  constructor(@Inject(AUTH_2FA_MODE) private readonly mode: Auth2faMode) {}
  canActivate(context: ExecutionContext) {
    if (this.mode !== 'REQUIRED') return true;
    const secret = process.env.TRUSTED_CLIENT_IP_ATTESTATION_SECRET;
    if (!secret || !ATTESTATION_SECRET_FORMAT.test(secret)) {
      throw new AuthHttpException(HttpStatus.SERVICE_UNAVAILABLE, AUTH_ERROR.CLIENT_IP_ATTESTATION_UNAVAILABLE, 'Authentification momentanément indisponible.');
    }
    const request = context.switchToHttp().getRequest<AttestedRequest>();
    // Real wall clock on purpose: the attestation timestamp comes from the Next.js server's clock.
    const ip = attestedClientIp(request, Date.now(), secret);
    if (!ip) throw new AuthHttpException(HttpStatus.FORBIDDEN, AUTH_ERROR.CLIENT_IP_ATTESTATION_INVALID, 'Requête non attestée.');
    request.attestedClientIp = ip;
    return true;
  }
}
