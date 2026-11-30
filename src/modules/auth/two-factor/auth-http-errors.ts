import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { BrevoConfigurationError } from '../../../common/mail/brevo-settings';
import { RateLimitExceededError } from '../login-security/auth-rate-limiter.service';
import { LoginOtpConfigurationError } from '../login-security/login-otp-crypto';
import { OtpDeliveryError } from '../login-security/login-otp-delivery.service';
import { LoginChallengeError } from '../login-security/login-security-errors';

/**
 * DEV-01.4 — stable business error codes of the 2FA authentication API. Body (Nest convention, read
 * by the front ApiError: `message`, `code`, other fields as details):
 *   { statusCode, code, message, ...details }   + `Retry-After` header for temporary limits.
 * Internal Prisma/Brevo errors are NEVER exposed: they become AUTH_UNAVAILABLE (503).
 */
export const AUTH_ERROR = Object.freeze({
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  CHALLENGE_INVALID: 'CHALLENGE_INVALID',
  CHALLENGE_EXPIRED: 'CHALLENGE_EXPIRED',
  CHALLENGE_REVOKED: 'CHALLENGE_REVOKED',
  CHALLENGE_CONSUMED: 'CHALLENGE_CONSUMED',
  CHALLENGE_REJECTED: 'CHALLENGE_REJECTED',
  OTP_INVALID: 'OTP_INVALID',
  OTP_INVALID_FORMAT: 'OTP_INVALID_FORMAT',
  OTP_EXPIRED: 'OTP_EXPIRED',
  OTP_ATTEMPTS_EXHAUSTED: 'OTP_ATTEMPTS_EXHAUSTED',
  OTP_RESEND_TOO_EARLY: 'OTP_RESEND_TOO_EARLY',
  OTP_RESEND_LIMIT: 'OTP_RESEND_LIMIT',
  ACCOUNT_RATE_LIMITED: 'ACCOUNT_RATE_LIMITED',
  IP_RATE_LIMITED: 'IP_RATE_LIMITED',
  OTP_DELIVERY_FAILED: 'OTP_DELIVERY_FAILED',
  OTP_DELIVERY_UNAVAILABLE: 'OTP_DELIVERY_UNAVAILABLE',
  OTP_DELIVERY_UNCERTAIN: 'OTP_DELIVERY_UNCERTAIN',   // notice in a 200 response, not an error
  SESSION_REVOKED: 'SESSION_REVOKED',
  SESSION_EXPIRED: 'SESSION_EXPIRED',
  SESSION_INVALID: 'SESSION_INVALID',
  OTP_AUTHENTICATION_REQUIRED: 'OTP_AUTHENTICATION_REQUIRED',
  CLIENT_IP_ATTESTATION_INVALID: 'CLIENT_IP_ATTESTATION_INVALID',
  CLIENT_IP_ATTESTATION_UNAVAILABLE: 'CLIENT_IP_ATTESTATION_UNAVAILABLE',
  TOTP_RETIRED: 'TOTP_RETIRED',
  AUTH_2FA_MISCONFIGURED: 'AUTH_2FA_MISCONFIGURED',
  AUTH_UNAVAILABLE: 'AUTH_UNAVAILABLE',
});
export type AuthErrorCode = (typeof AUTH_ERROR)[keyof typeof AUTH_ERROR];

export class AuthHttpException extends HttpException {
  constructor(status: HttpStatus, readonly code: AuthErrorCode, message: string,
    details: Readonly<Record<string, unknown>> = {}, readonly retryAfterSeconds?: number) {
    super({ statusCode: status, code, message, ...details }, status);
  }
}

/** Applied to AuthController only: adds Retry-After, keeps the Nest JSON body. */
@Catch(AuthHttpException)
export class AuthHttpExceptionFilter implements ExceptionFilter {
  catch(exception: AuthHttpException, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    if (exception.retryAfterSeconds) response.setHeader('Retry-After', String(Math.max(1, Math.ceil(exception.retryAfterSeconds))));
    response.setHeader('Cache-Control', 'private, no-store');
    response.status(exception.getStatus()).json(exception.getResponse());
  }
}

const logger = new Logger('Auth2fa');
const S = HttpStatus;

/** Maps every error of the 2FA routes to a controlled HTTP error (no internal detail exposed). */
export function toAuthHttpError(error: unknown): AuthHttpException {
  if (error instanceof AuthHttpException) return error;
  if (error instanceof RateLimitExceededError) {
    return error.perIp
      ? new AuthHttpException(S.TOO_MANY_REQUESTS, AUTH_ERROR.IP_RATE_LIMITED, 'Trop de requêtes depuis cette adresse. Réessayez ultérieurement.', {}, error.retryAfterSeconds)
      : new AuthHttpException(S.TOO_MANY_REQUESTS, AUTH_ERROR.ACCOUNT_RATE_LIMITED, 'Trop de tentatives. Réessayez ultérieurement.', {}, error.retryAfterSeconds);
  }
  if (error instanceof LoginChallengeError) {
    const d = error.details;
    switch (error.code) {
      case 'CHALLENGE_CLOSED':
        if (d.state === 'CONSUMED') return new AuthHttpException(S.GONE, AUTH_ERROR.CHALLENGE_CONSUMED, 'Ce code a déjà été utilisé. Reconnectez-vous.');
        if (d.state === 'REVOKED') return new AuthHttpException(S.GONE, AUTH_ERROR.CHALLENGE_REVOKED, 'Cette demande de connexion a été annulée. Reconnectez-vous.');
        return new AuthHttpException(S.GONE, AUTH_ERROR.CHALLENGE_INVALID, 'Demande de connexion invalide. Reconnectez-vous.');
      case 'CHALLENGE_EXPIRED': return new AuthHttpException(S.GONE, AUTH_ERROR.CHALLENGE_EXPIRED, 'Cette demande de connexion a expiré. Reconnectez-vous.');
      case 'CODE_EXPIRED': return new AuthHttpException(S.BAD_REQUEST, AUTH_ERROR.OTP_EXPIRED, 'Ce code a expiré. Demandez un nouveau code.', { attemptsRemaining: d.attemptsRemaining });
      case 'INVALID_CODE_FORMAT': return new AuthHttpException(S.BAD_REQUEST, AUTH_ERROR.OTP_INVALID_FORMAT, 'Le code doit comporter 6 chiffres.');
      case 'INVALID_CODE': return new AuthHttpException(S.BAD_REQUEST, AUTH_ERROR.OTP_INVALID, 'Code incorrect.', { attemptsRemaining: d.attemptsRemaining });
      case 'ATTEMPTS_EXHAUSTED': return new AuthHttpException(S.GONE, AUTH_ERROR.OTP_ATTEMPTS_EXHAUSTED, 'Nombre maximal de tentatives atteint. Reconnectez-vous.', { attemptsRemaining: 0 });
      case 'RESEND_TOO_EARLY': return new AuthHttpException(S.TOO_MANY_REQUESTS, AUTH_ERROR.OTP_RESEND_TOO_EARLY, 'Veuillez patienter avant de demander un nouveau code.', { retryAfterSeconds: d.retryAfterSeconds }, d.retryAfterSeconds);
      case 'RESEND_LIMIT': return new AuthHttpException(S.CONFLICT, AUTH_ERROR.OTP_RESEND_LIMIT, 'Nombre maximal de renvois atteint pour cette demande.');
      case 'ACCOUNT_UNAVAILABLE': return new AuthHttpException(S.UNAUTHORIZED, AUTH_ERROR.CHALLENGE_REJECTED, 'Cette demande de connexion n’est plus valable. Reconnectez-vous.');
    }
  }
  if (error instanceof OtpDeliveryError) {
    const d = error.details;
    if (error.code === 'DELIVERY_UNAVAILABLE') return new AuthHttpException(S.SERVICE_UNAVAILABLE, AUTH_ERROR.OTP_DELIVERY_UNAVAILABLE, 'L’envoi du code est momentanément indisponible.');
    return new AuthHttpException(S.SERVICE_UNAVAILABLE, AUTH_ERROR.OTP_DELIVERY_FAILED,
      d.previousCodeInvalidated ? 'Le nouveau code n’a pas pu être envoyé. Le code précédent n’est plus valable.' : 'Le code n’a pas pu être envoyé.',
      { challengeRevoked: d.challengeRevoked ?? false, previousCodeInvalidated: d.previousCodeInvalidated ?? false,
        ...(d.retryAfterSeconds ? { retryAfterSeconds: d.retryAfterSeconds } : {}), ...(d.resendsRemaining !== undefined ? { resendsRemaining: d.resendsRemaining } : {}) },
      d.retryAfterSeconds);
  }
  if (error instanceof LoginOtpConfigurationError || error instanceof BrevoConfigurationError) {
    return new AuthHttpException(S.SERVICE_UNAVAILABLE, AUTH_ERROR.AUTH_2FA_MISCONFIGURED, 'Authentification momentanément indisponible.');
  }
  // Prisma, network or programming error: controlled message only (never the raw error).
  logger.error(`2FA route failed (${error instanceof Error ? error.name : 'unknown'})`);
  return new AuthHttpException(S.SERVICE_UNAVAILABLE, AUTH_ERROR.AUTH_UNAVAILABLE, 'Authentification momentanément indisponible.');
}
