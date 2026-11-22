import { Test, TestingModule } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.service';
import { PrismaService } from '../../prisma/prisma.service';

describe('AuthService', () => {
  let service: AuthService;
  const findUnique = jest.fn();
  const $queryRaw = jest.fn();
  const signAsync = jest.fn();

  beforeEach(async () => {
    jest.resetAllMocks();
    // AUTH-02.6.1: canonical fallback lookup (no match by default).
    $queryRaw.mockResolvedValue([]);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: { user: { findUnique }, $queryRaw } },
        { provide: JwtService, useValue: { signAsync } },
      ],
    }).compile();
    service = module.get<AuthService>(AuthService);
  });

  it('resolves the service with isolated Prisma and JWT dependencies', () => {
    expect(service).toBeDefined();
  });

  it.each([null, { active: false }])('rejects login for an absent or inactive user %p', async (user) => {
    findUnique.mockResolvedValue(user);
    await expect(service.login({ email: 'user@example.com', password: 'password' })).rejects.toThrow(UnauthorizedException);
    expect(findUnique).toHaveBeenCalledWith({ where: { email: 'user@example.com' } });
    expect(signAsync).not.toHaveBeenCalled();
  });

  it('rejects an ambiguous canonical identity instead of choosing an account', async () => {
    findUnique.mockResolvedValue(null);
    $queryRaw.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    await expect(service.login({ email: 'User@Example.com', password: 'password' })).rejects.toThrow(UnauthorizedException);
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(signAsync).not.toHaveBeenCalled();
  });
});
