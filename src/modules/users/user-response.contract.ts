import { Prisma } from '../../../generated/prisma/client';

/**
 * DEV-01.6d.2 — explicit response contract of every endpoint that serializes a `User`.
 * ALLOW-LIST ONLY: a field reaches an HTTP response only if it is listed here. Never a full row
 * followed by the removal of sensitive fields (a forgotten exclusion would leak it).
 * Never listed: passwordHash, twoFactorSecret, twoFactorEnabled (historical TOTP, DEV-01.6d.3),
 * nor any token, hash or authentication internal.
 */
export const USER_ADMIN_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  image: true,
  active: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.UserSelect;

/** Minimal directory entry (PERM-03.4): identity and role only — no e-mail, no status, no dates. */
export const USER_DIRECTORY_SELECT = {
  id: true,
  name: true,
  role: true,
} as const satisfies Prisma.UserSelect;

/** GET /users/:id — the admin fields plus the employment contracts and documents (unchanged content). */
export const USER_DETAIL_SELECT = {
  ...USER_ADMIN_SELECT,
  contrats: { orderBy: { dateDebut: 'desc' }, include: { pieces: true } },
  pieces: { orderBy: { createdAt: 'desc' }, include: { contrat: true } },
} as const satisfies Prisma.UserSelect;

export type UserAdminView = Prisma.UserGetPayload<{ select: typeof USER_ADMIN_SELECT }>;
export type UserDetailView = Prisma.UserGetPayload<{ select: typeof USER_DETAIL_SELECT }>;

/** Fields that must never appear in a serialized user (contract tests). */
export const FORBIDDEN_USER_RESPONSE_FIELDS = Object.freeze([
  'passwordHash', 'password', 'twoFactorSecret', 'twoFactorEnabled', 'credentialTag', 'tokenHash', 'token',
  'provisionalPassword', 'provisionalPasswordHash', 'resetToken', 'accessToken', 'refreshToken', 'codeHmac', 'secret',
] as const);
