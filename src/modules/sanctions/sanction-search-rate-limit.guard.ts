import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import { attestedClientIp } from '../auth/auth-rate-limit.guard';
import { AuthRateLimiter, RateLimitExceededError } from '../auth/login-security/auth-rate-limiter.service';

/**
 * PERM-05.1 — limit of the sanctions SEARCH (a name lookup into sensitive data), per user and per client address, on the
 * PERSISTENT sliding-window limiter (shared by every API instance, unlike the process-local limiter). Answers 429 with
 * Retry-After. The client address is the TCP peer unless the trusted frontend server provides a valid signed attestation
 * (X-Forwarded-For is never trusted); keys are stored as HMAC tags only.
 */
@Injectable()
export class SanctionSearchRateLimitGuard implements CanActivate {
  constructor(private readonly limiter: AuthRateLimiter) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<Request & { user?: { id?: string } }>();
    const response = context.switchToHttp().getResponse<Response>();
    const attested = attestedClientIp(request, Date.now());
    const peer = attested ? `attested:${attested}` : `peer:${request.socket?.remoteAddress || 'unknown-peer'}`;
    try {
      await this.limiter.consume([
        { scope: 'SANCTION_SEARCH_IP', value: peer },
        { scope: 'SANCTION_SEARCH_ACCOUNT', value: request.user?.id || 'anonymous' },
      ]);
      return true;
    } catch (error) {
      if (error instanceof RateLimitExceededError) {
        response.setHeader('Retry-After', String(error.retryAfterSeconds));
        throw new HttpException('Trop de tentatives. Réessayez ultérieurement.', HttpStatus.TOO_MANY_REQUESTS);
      }
      throw error;
    }
  }
}
