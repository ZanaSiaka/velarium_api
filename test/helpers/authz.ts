// PERM-03.2 — shared construction of the central authorization service for the integration suites.
import { AuthorizationService } from '../../src/common/authorization/authorization.service';
import { InvitationAuthorizationService } from '../../src/modules/auth/invitations/invitation-authorization.service';
import type { PrismaService } from '../../src/prisma/prisma.service';

export const authzFor = (prisma: PrismaService) => new AuthorizationService(prisma, new InvitationAuthorizationService(prisma));

/** PERM-03.4 — read services take a user id (the actor is loaded from the database): any active user of the role, created when absent. */
const cache = new WeakMap<object, Map<string, string>>();
export async function roleUserId(prisma: PrismaService, role: string): Promise<string> {
  const per = cache.get(prisma) ?? new Map<string, string>(); cache.set(prisma, per);
  const known = per.get(role); if (known) return known;
  const found = await prisma.user.findFirst({ where: { role: role as any, active: true }, select: { id: true }, orderBy: { createdAt: 'asc' } });
  const id = found?.id ?? (await prisma.user.create({ data: { name: `${role}-fixture`, email: `${role.toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2)}@fixture.test`, passwordHash: 'x', role: role as any } })).id;
  per.set(role, id); return id;
}
