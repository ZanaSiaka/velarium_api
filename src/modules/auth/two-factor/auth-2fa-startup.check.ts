import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { AUTH_2FA_MODE, Auth2faConfigurationError, Auth2faMode } from '../login-security/auth-2fa-mode';
import { LoginOtpCrypto } from '../login-security/login-otp-crypto';
import { LoginOtpMailer } from '../login-security/login-otp-mailer';
import { ATTESTATION_SECRET_FORMAT } from './two-factor-guards';

/**
 * DEV-01.4 — explicit failure of a misconfigured REQUIRED mode: the API refuses to START (never a
 * silent password-only fallback). In LEGACY mode nothing is read (the new configuration is not
 * required). Values are never printed: errors carry only the name of the failing element.
 */
@Injectable()
export class Auth2faStartupCheck implements OnModuleInit {
  constructor(@Inject(AUTH_2FA_MODE) private readonly mode: Auth2faMode, private readonly crypto: LoginOtpCrypto, private readonly mailer: LoginOtpMailer) {}

  onModuleInit() {
    if (this.mode !== 'REQUIRED') return;
    if (!process.env.JWT_SECRET) throw new Auth2faConfigurationError('JWT_SECRET');
    try { this.crypto.assertReady(); } catch { throw new Auth2faConfigurationError('AUTH_OTP_KEYRING'); }
    try { this.mailer.assertReady(); } catch { throw new Auth2faConfigurationError('BREVO'); }
    const secret = process.env.TRUSTED_CLIENT_IP_ATTESTATION_SECRET;
    if (!secret || !ATTESTATION_SECRET_FORMAT.test(secret)) throw new Auth2faConfigurationError('TRUSTED_CLIENT_IP_ATTESTATION_SECRET');
  }
}
