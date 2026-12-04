import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';

import { PrismaModule } from '../../prisma/prisma.module';
import { AuthService } from './auth.service';
import { LOGIN_OTP_EMAIL_TRANSPORT } from './login-security/login-otp-mailer';
import { PasswordResetDispatcher } from './password-reset/password-reset-dispatcher';
import { PASSWORD_RESET_EMAIL_TRANSPORT, PasswordResetService } from './password-reset/password-reset.service';
import { AuthController } from './auth.controller';
import { JwtStrategy } from './jwt.strategy';
import { AuthRateLimitGuard } from './auth-rate-limit.guard';
import { LoginSecurityModule } from './login-security/login-security.module';
import { TwoFactorLoginService } from './two-factor/two-factor-login.service';
import { ClientIpAttestationGuard } from './two-factor/two-factor-guards';
import { Auth2faStartupCheck } from './two-factor/auth-2fa-startup.check';

@Module({
  imports: [
    PrismaModule,
    PassportModule,
    JwtModule.register({
      secret: process.env.JWT_SECRET,
      signOptions: { expiresIn: '7d' },
    }),
    // DEV-01.6d.2 — mandatory e-mail 2FA by construction (no switch); startup refused if misconfigured.
    LoginSecurityModule,
  ],
  controllers: [AuthController],
  providers: [AuthService, JwtStrategy, AuthRateLimitGuard, TwoFactorLoginService, ClientIpAttestationGuard, Auth2faStartupCheck,
    // RESET-02 — password recovery: same Brevo transport as the login e-mails.
    PasswordResetService, PasswordResetDispatcher, { provide: PASSWORD_RESET_EMAIL_TRANSPORT, useExisting: LOGIN_OTP_EMAIL_TRANSPORT }],
})
export class AuthModule {}
