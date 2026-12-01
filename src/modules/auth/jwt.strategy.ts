import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { validCredentialTag } from './auth-credentials';
import { AuthSessionService } from './login-security/auth-session.service';
import { requireJwtSecret } from './two-factor/auth-2fa-startup.check';

export type JwtPayload = {
  sub: string;
  email: string;
  role: string;
  credentialTag?: string;
  // DEV-01.4 — set exclusively by the server (AuthService.issueSessionToken).
  sid?: string;
  amr?: unknown;
  typ?: string;
};

const unauthorized = (code: string, message: string) => new UnauthorizedException({ statusCode: 401, code, message });

/**
 * DEV-01.6d.2 — the ONLY validation (mandatory e-mail 2FA by construction, no mode): a token is accepted
 * only if it carries the server-issued OTP proof (typ "access", amr ⊇ ["otp"], sid) AND its server
 * session is found, belongs to `sub`, is neither revoked nor expired, the account is active and the
 * credentialTag still matches — in ONE indexed read (session + user). No cache: a revocation is
 * effective on the next request. Tokens without this proof (historical password-only JWT) are refused:
 * OTP_AUTHENTICATION_REQUIRED. Role guards and business permissions keep reading request.user / the DB.
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(private readonly sessions: AuthSessionService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: requireJwtSecret(process.env),
    });
  }

  async validate(payload: JwtPayload) {
    if (typeof payload.sub !== 'string' || !payload.sub) throw new UnauthorizedException('Session invalide.');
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
