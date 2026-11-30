import { IsString, Matches } from 'class-validator';

/**
 * DEV-01.4 — public challenge reference: 32 random bytes, base64url (43 characters). Always sent in the
 * JSON body (never in a URL); the future front keeps it in a short-lived HttpOnly cookie.
 */
const REFERENCE = /^[A-Za-z0-9_-]{43}$/;

export class LoginChallengeDto {
  @IsString()
  @Matches(REFERENCE, { message: 'Référence de connexion invalide.' })
  challenge: string;
}

export class VerifyLoginOtpDto extends LoginChallengeDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Le code doit comporter 6 chiffres.' })
  code: string;
}
