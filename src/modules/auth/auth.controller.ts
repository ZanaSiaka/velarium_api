import { Body, Controller, Get, Header, Headers, HttpCode, Post, Req, UseFilters, UseGuards } from '@nestjs/common';
import { AuthRateLimit, AuthRateLimitGuard } from './auth-rate-limit.guard';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser, CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { Enable2faDto } from './dto/enable-2fa.dto';
import { LoginChallengeDto, VerifyLoginOtpDto } from './dto/login-otp.dto';
import { AuthHttpExceptionFilter } from './two-factor/auth-http-errors';
import { Auth2faRequiredGuard, AttestedRequest, ClientIpAttestationGuard } from './two-factor/two-factor-guards';
import { TwoFactorLoginService } from './two-factor/two-factor-login.service';

@ApiTags('auth')
@Controller('auth')
@UseFilters(AuthHttpExceptionFilter)
export class AuthController {
  constructor(private readonly authService: AuthService, private readonly twoFactor: TwoFactorLoginService) {}

  @Public()
  @Post('register')
  register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  /**
   * LEGACY mode: unchanged password-only login (JWT). REQUIRED mode (DEV-01.4): attested client IP,
   * persistent limits, credentials, then challenge + OTP e-mail; the response NEVER contains a token.
   * The in-memory limiter applies to the legacy login only (`legacyOnly`).
   */
  @Public()
  @HttpCode(200)
  @Post('login')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AuthRateLimitGuard, ClientIpAttestationGuard)
  @AuthRateLimit({ action: 'login', windowMs: 300_000, ip: 30, identity: 10, legacyOnly: true })
  login(@Body() dto: LoginDto, @Req() request: AttestedRequest) {
    if (this.authService.twoFactorRequired) return this.twoFactor.login(dto, request.attestedClientIp as string);
    return this.authService.login(dto);
  }

  // ------------------------------------------------------------------ DEV-01.4 — OTP step (REQUIRED mode only, 404 otherwise)

  @Public()
  @HttpCode(200)
  @Post('login/verify')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(Auth2faRequiredGuard, ClientIpAttestationGuard)
  verifyLogin(@Body() dto: VerifyLoginOtpDto, @Req() request: AttestedRequest) {
    return this.twoFactor.verify(dto.challenge, dto.code, request.attestedClientIp as string);
  }

  @Public()
  @HttpCode(200)
  @Post('login/resend')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(Auth2faRequiredGuard, ClientIpAttestationGuard)
  resendLogin(@Body() dto: LoginChallengeDto, @Req() request: AttestedRequest) {
    return this.twoFactor.resend(dto.challenge, request.attestedClientIp as string);
  }

  @Public()
  @HttpCode(204)
  @Post('login/abandon')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(Auth2faRequiredGuard, ClientIpAttestationGuard)
  async abandonLogin(@Body() dto: LoginChallengeDto, @Req() request: AttestedRequest) {
    await this.twoFactor.abandon(dto.challenge, request.attestedClientIp as string);
  }

  @Public()
  @HttpCode(200)
  @Post('login/status')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(Auth2faRequiredGuard, ClientIpAttestationGuard)
  loginStatus(@Body() dto: LoginChallengeDto, @Req() request: AttestedRequest) {
    return this.twoFactor.status(dto.challenge, request.attestedClientIp as string);
  }

  /**
   * DEV-01.4 — server logout of the current session (REQUIRED mode). Verifies the bearer itself so a
   * repeated call answers 204 without side effect. LEGACY mode: no server session exists → 204 no-op
   * (new tables never read).
   */
  @Public()
  @HttpCode(204)
  @Post('logout')
  @Header('Cache-Control', 'private, no-store')
  async logout(@Headers('authorization') authorization: string | undefined) {
    if (this.authService.twoFactorRequired) await this.twoFactor.logout(authorization);
  }

  // ------------------------------------------------------------------ unchanged routes

  @Public()
  @HttpCode(200)
  @Post('forgot-password')
  @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit({ action: 'forgot', windowMs: 900_000, ip: 10, identity: 3 })
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto);
  }

  @Public()
  @HttpCode(200)
  @Post('reset-password')
  @UseGuards(AuthRateLimitGuard)
  @AuthRateLimit({ action: 'reset', windowMs: 900_000, ip: 20, identity: 5 })
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }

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

  // Historical TOTP routes: unchanged in LEGACY mode, 403 TOTP_RETIRED in REQUIRED mode (DEV-01.4).

  @ApiBearerAuth()
  @Post('2fa/setup')
  setupTwoFactor(@CurrentUser() user: CurrentUserPayload) {
    return this.authService.setupTwoFactor(user.id);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('2fa/enable')
  enableTwoFactor(@CurrentUser() user: CurrentUserPayload, @Body() dto: Enable2faDto) {
    return this.authService.enableTwoFactor(user.id, dto);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('2fa/disable')
  disableTwoFactor(@CurrentUser() user: CurrentUserPayload) {
    return this.authService.disableTwoFactor(user.id);
  }
}
