import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../../prisma/prisma.service';
import { validCredentialTag } from './auth-credentials';
import { AUTH_2FA_MODE, Auth2faMode } from './login-security/auth-2fa-mode';
import { AuthSessionService } from './login-security/auth-session.service';

export type JwtPayload = {
  sub: string;
  email: string;
  role: string;
  credentialTag?: string;
  // DEV-01.4 — 2FA sessions only, set exclusively by the server (AuthService.issueSessionToken).
  sid?: string;
  amr?: unknown;
  typ?: string;
};

const unauthorized = (code: string, message: string) => new UnauthorizedException({ statusCode: 401, code, message });

/**
 * LEGACY mode: unchanged AUTH-01 validation (user active + credentialTag), new tables never read.
 * REQUIRED mode (DEV-01.4): a token is accepted only if it carries the server-issued OTP proof
 * (typ "access", amr ⊇ ["otp"], sid) AND its server session is found, belongs to `sub`, is neither
 * revoked nor expired, the account is active and the credentialTag still matches — in ONE indexed
 * read (session + user), which replaces the legacy user read. No cache: a revocation is effective on
 * the next request. Tokens issued before the switch (no sid/amr) are refused: OTP_AUTHENTICATION_REQUIRED.
 * Role guards and business permissions are untouched (they keep reading request.user / the database).
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(AUTH_2FA_MODE) private readonly mode: Auth2faMode,
    private readonly sessions: AuthSessionService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: process.env.JWT_SECRET as string,
    });
  }

  async validate(payload: JwtPayload) {
    if (typeof payload.sub !== 'string' || !payload.sub) throw new UnauthorizedException('Session invalide.');
    if (this.mode === 'REQUIRED') return this.validateTwoFactorSession(payload);

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true, role: true, active: true, passwordHash: true },
    });

    if (!user || !user.active || !validCredentialTag(payload.credentialTag, user)) {
      throw new UnauthorizedException(
        'Session expirée ou compte inactif.',
      );
    }

    return { id: user.id, email: user.email, role: user.role };
  }

  private async validateTwoFactorSession(payload: JwtPayload) {
    const amr = Array.isArray(payload.amr) ? payload.amr : [];
    if (payload.typ !== 'access' || !amr.includes('otp') || typeof payload.sid !== 'string') {
      throw unauthorized('OTP_AUTHENTICATION_REQUIRED', 'Vérification par e-mail requise. Reconnectez-vous.');
    }
    const state = await this.sessions.inspect(payload.sid, payload.sub);
    switch (state.kind) {
      case 'REVOKED': throw unauthorized('SESSION_REVOKED', 'Session révoquée. Reconnectez-vous.');
      case 'EXPIRED': throw unauthorized('SESSION_EXPIRED', 'Session expirée. Reconnectez-vous.');
      case 'INVALID': throw unauthorized('SESSION_INVALID', 'Session invalide. Reconnectez-vous.');
      case 'ACCOUNT_INACTIVE': throw unauthorized('SESSION_INVALID', 'Session expirée ou compte inactif.');
    }
    const account = state.account;
    if (!validCredentialTag(payload.credentialTag, { id: account.userId, passwordHash: account.passwordHash })) {
      throw unauthorized('SESSION_INVALID', 'Session expirée ou compte inactif.');
    }
    return { id: account.userId, email: account.email, role: account.role, sessionId: account.sessionId };
  }
}
