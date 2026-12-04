import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { BrevoSettings } from '../../../common/mail/brevo-settings';
import { BrevoTransactionalClient } from '../../../common/mail/brevo-transactional.client';
import { readAuthRateLimits } from './auth-rate-limit-policy';
import { AUTH_RATE_LIMITS } from './auth-rate-limit.tokens';
import { AuthRateLimiter } from './auth-rate-limiter.service';
import { AuthSessionService } from './auth-session.service';
import { LoginChallengeService } from './login-challenge.service';
import { LoginOtpCrypto, LoginOtpKeyring } from './login-otp-crypto';
import { LoginOtpDeliveryService } from './login-otp-delivery.service';
import { LOGIN_OTP_EMAIL_TRANSPORT, LoginOtpEmailTransport, LoginOtpMailer } from './login-otp-mailer';
import { Clock, LOGIN_SECURITY_CLOCK, systemClock } from './login-otp-policy';

// DEV-01.4 — imported by AuthModule and UsersModule. DEV-01.6d.2: the e-mail 2FA is mandatory by
// construction (no mode). The persistent rate-limit thresholds are read at startup: an invalid
// override refuses to start.
@Module({
  imports: [PrismaModule],
  providers: [
    { provide: LOGIN_SECURITY_CLOCK, useValue: systemClock },
    { provide: AUTH_RATE_LIMITS, useFactory: () => readAuthRateLimits(process.env) },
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
  exports: [LOGIN_SECURITY_CLOCK, BrevoSettings, LOGIN_OTP_EMAIL_TRANSPORT, LoginOtpCrypto, LoginOtpMailer, LoginOtpDeliveryService,
    LoginChallengeService, AuthSessionService, AuthRateLimiter],
})
export class LoginSecurityModule {}
