import { CanActivate, ExecutionContext, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';

export const CRON_SECRET_MIN_LENGTH = 32;

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * DEPLOY-02 — internal scheduled endpoints (Vercel Cron sends « Authorization: Bearer <CRON_SECRET> »).
 * The routes are public for the JWT guard and protected ONLY by this secret:
 *  - CRON_SECRET missing or shorter than 32 characters → 503 (never open by default);
 *  - missing, malformed or wrong credentials → 401, constant-time comparison, no hint;
 *  - the secret is never logged nor echoed.
 */
@Injectable()
export class CronSecretGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const secret = process.env.CRON_SECRET;
    if (!secret || secret.length < CRON_SECRET_MIN_LENGTH) throw new ServiceUnavailableException('Tâches planifiées non configurées.');
    const request = context.switchToHttp().getRequest<{ headers: Record<string, string | string[] | undefined> }>();
    const header = request.headers.authorization;
    const value = typeof header === 'string' && /^Bearer \S+$/.test(header) ? header.slice(7) : '';
    if (!value || !timingSafeEqual(digest(value), digest(secret))) throw new UnauthorizedException('Accès refusé.');
    return true;
  }
}
