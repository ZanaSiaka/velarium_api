import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthSessionService } from './login-security/auth-session.service';
import { LoginChallengeService } from './login-security/login-challenge.service';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';

import { PrismaService } from '../../prisma/prisma.service';
import { Prisma, User } from '../../../generated/prisma/client';
import { credentialTag } from './auth-credentials';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { findAccountByEmail } from './account-lookup';

/**
 * DEV-01.6d.2 — mandatory e-mail 2FA BY CONSTRUCTION. This service never issues a token after the
 * password alone: the only JWT issuer is `issueSessionToken`, called by TwoFactorLoginService after the
 * OTP verification transaction committed. The historical password-only login and TOTP are removed.
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly challenges: LoginChallengeService,
    private readonly sessions: AuthSessionService,
  ) { }

  /**
   * DEV-01.4 — credential check of the two-step login (same lookup, same dummy bcrypt work for an
   * unknown e-mail, same generic outcome). Never issues anything.
   */
  async verifyCredentials(dto: LoginDto): Promise<{ ok: true; user: User } | { ok: false; userId: string | null; reason: 'UNKNOWN_IDENTITY' | 'ACCOUNT_INACTIVE' | 'INVALID_PASSWORD' }> {
    const user = await findAccountByEmail(this.prisma, dto.email);
    // Same bcrypt work for an unknown email; no account-status disclosure.
    const valid = await bcrypt.compare(dto.password, user?.passwordHash ?? '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy');
    if (!user) return { ok: false, userId: null, reason: 'UNKNOWN_IDENTITY' };
    if (!valid) return { ok: false, userId: user.id, reason: 'INVALID_PASSWORD' };
    if (!user.active) return { ok: false, userId: user.id, reason: 'ACCOUNT_INACTIVE' };
    return { ok: true, user };
  }

  /** DEV-01.4 — revokes challenges and sessions inside the caller's transaction (user row already locked). */
  private async revokeAuthenticationState(tx: Prisma.TransactionClient, userId: string) {
    await this.challenges.revokeAllForUser(userId, 'CREDENTIALS_CHANGED', tx);
    await this.sessions.revokeAllForUser(userId, 'PASSWORD_CHANGED', tx);
  }

  async register(_dto: RegisterDto): Promise<never> {
    throw new ForbiddenException('L’inscription publique est fermée. Contactez le cabinet.');
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('Utilisateur introuvable.');
    }
    return this.toPublicUser(user);
  }

  async changePassword(userId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('Utilisateur introuvable.');
    }

    const valid = await bcrypt.compare(dto.oldPassword, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException('Le mot de passe actuel est incorrect.');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, 10);
    await this.prisma.$transaction(async tx => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`);
      const current = await tx.user.findUnique({ where: { id: userId } });
      if (!current?.active || current.passwordHash !== user.passwordHash) throw new UnauthorizedException('Les identifiants ont changé. Reconnectez-vous.');
      await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      await tx.passwordResetToken.updateMany({ where: { identifier: current.email, expires: { gt: new Date() } }, data: { expires: new Date() } });
      await this.revokeAuthenticationState(tx, userId);
    });

    return { success: true };
  }

  /**
   * DEV-01.4 — JWT of a 2FA session, issued ONLY after the verification transaction committed.
   * Claims: sub, email, role, credentialTag (unchanged conventions) + sid (server session),
   * amr ["pwd","otp"] and typ "access", all set by the server. exp ≤ session expiry (never beyond).
   */
  issueSessionToken(user: User, session: Readonly<{ id: string; expiresAt: Date }>, now: Date) {
    const seconds = Math.floor((session.expiresAt.getTime() - now.getTime()) / 1000);
    if (seconds < 1) throw new ServiceUnavailableException('Authentification momentanément indisponible.');
    const payload = { sub: user.id, email: user.email, role: user.role, credentialTag: credentialTag(user), sid: session.id, amr: ['pwd', 'otp'], typ: 'access' };
    return { accessToken: this.jwtService.sign(payload, { expiresIn: Math.min(seconds, 7 * 24 * 3600) }), expiresAt: session.expiresAt, user: this.toPublicUser(user) };
  }

  /** DEV-01.6d.2 — explicit allow-list (GET /auth/me, OTP verification response). No TOTP state. */
  private toPublicUser(user: Pick<User, 'id' | 'name' | 'email' | 'role' | 'image'>) {
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      image: user.image,
    };
  }
}
