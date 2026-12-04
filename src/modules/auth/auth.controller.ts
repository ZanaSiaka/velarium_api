import { Body, Controller, Get, Header, Headers, HttpCode, Post, Req, UseFilters, UseGuards } from '@nestjs/common';
import { AuthRateLimit, AuthRateLimitGuard } from './auth-rate-limit.guard';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import { AuthService } from './auth.service';
import { PasswordResetService } from './password-reset/password-reset.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { LoginChallengeDto, VerifyLoginOtpDto } from './dto/login-otp.dto';
import { AuthHttpExceptionFilter } from './two-factor/auth-http-errors';
import { AttestedRequest, ClientIpAttestationGuard } from './two-factor/two-factor-guards';
import { TwoFactorLoginService } from './two-factor/two-factor-login.service';

@ApiTags('auth')
@Controller('auth')
@UseFilters(AuthHttpExceptionFilter)
export class AuthController {
  constructor(private readonly authService: AuthService, private readonly twoFactor: TwoFactorLoginService, private readonly passwordReset: PasswordResetService) {}

  @Public()
  @Post('register')
  register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  /**
   * The ONLY login (DEV-01.6d.2: mandatory e-mail 2FA by construction): attested client IP, persistent
   * limits, credentials, then challenge + OTP e-mail. The response NEVER contains a token: a JWT is
   * issued exclusively by /login/verify, after the OTP, with a revocable server session.
   */
  @Public()
  @HttpCode(200)
  @Post('login')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ClientIpAttestationGuard)
  login(@Body() dto: LoginDto, @Req() request: AttestedRequest) {
    return this.twoFactor.login(dto, request.attestedClientIp as string);
  }

  // ------------------------------------------------------------------ DEV-01.4 — OTP step

  @Public()
  @HttpCode(200)
  @Post('login/verify')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ClientIpAttestationGuard)
  verifyLogin(@Body() dto: VerifyLoginOtpDto, @Req() request: AttestedRequest) {
    return this.twoFactor.verify(dto.challenge, dto.code, request.attestedClientIp as string);
  }

  @Public()
  @HttpCode(200)
  @Post('login/resend')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ClientIpAttestationGuard)
  resendLogin(@Body() dto: LoginChallengeDto, @Req() request: AttestedRequest) {
    return this.twoFactor.resend(dto.challenge, request.attestedClientIp as string);
  }

  @Public()
  @HttpCode(204)
  @Post('login/abandon')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ClientIpAttestationGuard)
  async abandonLogin(@Body() dto: LoginChallengeDto, @Req() request: AttestedRequest) {
    await this.twoFactor.abandon(dto.challenge, request.attestedClientIp as string);
  }

  @Public()
  @HttpCode(200)
  @Post('login/status')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ClientIpAttestationGuard)
  loginStatus(@Body() dto: LoginChallengeDto, @Req() request: AttestedRequest) {
    return this.twoFactor.status(dto.challenge, request.attestedClientIp as string);
  }

  /**
   * DEV-01.4 — server logout of the current session. Verifies the bearer itself so a repeated call
   * answers 204 without side effect.
   */
  @Public()
  @HttpCode(204)
  @Post('logout')
  @Header('Cache-Control', 'private, no-store')
  async logout(@Headers('authorization') authorization: string | undefined) {
    await this.twoFactor.logout(authorization);
  }

  // ------------------------------------------------------------------ RESET-02 — password recovery
  // Attested client IP and persistent limits; the answer of the request never depends on the account.

  @Public()
  @HttpCode(200)
  @Post('forgot-password')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ClientIpAttestationGuard)
  forgotPassword(@Body() dto: ForgotPasswordDto, @Req() request: AttestedRequest) {
    return this.passwordReset.request(dto, request.attestedClientIp as string);
  }

  @Public()
  @HttpCode(200)
  @Post('reset-password')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ClientIpAttestationGuard)
  resetPassword(@Body() dto: ResetPasswordDto, @Req() request: AttestedRequest) {
    return this.passwordReset.confirm(dto, request.attestedClientIp as string);
  }

  // ------------------------------------------------------------------ account routes

  @ApiBearerAuth()
  @Get('me')
  @Header('Cache-Control', 'private, no-store')
  me(@CurrentUser() user: CurrentUserPayload) {
    return this.authService.me(user.id);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('change-password')
  @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit({ action: 'change', windowMs: 300_000, ip: 30, identity: 5 })
  changePassword(
    @CurrentUser() user: CurrentUserPayload,
    @Body() dto: ChangePasswordDto,
  ) {
    return this.authService.changePassword(user.id, dto);
  }

  // DEV-01.6d.2 (D-2) — the historical TOTP routes (/auth/2fa/setup, /enable, /disable) no longer exist.
}
