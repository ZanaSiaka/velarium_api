import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { BrevoSettings } from '../../../common/mail/brevo-settings';
import { BrevoTransactionalClient } from '../../../common/mail/brevo-transactional.client';
import { AUTH_2FA_MODE_FOR_GUARD } from '../auth-rate-limit.guard';
import { AUTH_2FA_MODE, Auth2faMode, readAuth2faMode } from './auth-2fa-mode';
import { DEFAULT_AUTH_RATE_LIMITS, readAuthRateLimits } from './auth-rate-limit-policy';
import { AUTH_RATE_LIMITS } from './auth-rate-limit.tokens';
import { AuthRateLimiter } from './auth-rate-limiter.service';
import { AuthSessionService } from './auth-session.service';
import { LoginChallengeService } from './login-challenge.service';
import { LoginOtpCrypto, LoginOtpKeyring } from './login-otp-crypto';
import { LoginOtpDeliveryService } from './login-otp-delivery.service';
import { LOGIN_OTP_EMAIL_TRANSPORT, LoginOtpEmailTransport, LoginOtpMailer } from './login-otp-mailer';
import { Clock, LOGIN_SECURITY_CLOCK, systemClock } from './login-otp-policy';

// DEV-01.4 — imported by AuthModule and UsersModule. The mode (AUTH_2FA_REQUIRED) is read ONCE at
// startup: an invalid value refuses to start. In LEGACY mode, every provider here is constructed but
// nothing reads the new tables, the OTP keyring, Brevo or the rate-limit overrides (lazy configuration).
@Module({
  imports: [PrismaModule],
  providers: [
    { provide: AUTH_2FA_MODE, useFactory: (): Auth2faMode => readAuth2faMode(process.env) },
    { provide: AUTH_2FA_MODE_FOR_GUARD, useExisting: AUTH_2FA_MODE },
    { provide: LOGIN_SECURITY_CLOCK, useValue: systemClock },
    { provide: AUTH_RATE_LIMITS, useFactory: (mode: Auth2faMode) => (mode === 'REQUIRED' ? readAuthRateLimits(process.env) : DEFAULT_AUTH_RATE_LIMITS), inject: [AUTH_2FA_MODE] },
    { provide: LoginOtpKeyring, useFactory: () => new LoginOtpKeyring(process.env) },
    { provide: LoginOtpCrypto, useFactory: (keyring: LoginOtpKeyring) => new LoginOtpCrypto(keyring), inject: [LoginOtpKeyring] },
    BrevoSettings,
    BrevoTransactionalClient,
    { provide: LOGIN_OTP_EMAIL_TRANSPORT, useExisting: BrevoTransactionalClient },
    { provide: LoginOtpMailer, useFactory: (transport: LoginOtpEmailTransport, settings: BrevoSettings, clock: Clock) => new LoginOtpMailer(transport, settings, clock),
      inject: [LOGIN_OTP_EMAIL_TRANSPORT, BrevoSettings, LOGIN_SECURITY_CLOCK] },
    AuthSessionService,
    LoginChallengeService,
    AuthRateLimiter,
    { provide: LoginOtpDeliveryService, useFactory: (challenges: LoginChallengeService, mailer: LoginOtpMailer, clock: Clock) => new LoginOtpDeliveryService(challenges, mailer, clock),
      inject: [LoginChallengeService, LoginOtpMailer, LOGIN_SECURITY_CLOCK] },
  ],
  exports: [AUTH_2FA_MODE, AUTH_2FA_MODE_FOR_GUARD, LOGIN_SECURITY_CLOCK, LoginOtpCrypto, LoginOtpMailer, LoginOtpDeliveryService,
    LoginChallengeService, AuthSessionService, AuthRateLimiter],
})
export class LoginSecurityModule {}
