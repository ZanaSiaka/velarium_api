// The REAL central authorization service over the mocked database of a spec (never a permissive stub: the permission
// registry still decides). `principalId` designates the principal lawyer, as the InvitationAuthority row does.
import { AuthorizationService } from '../../src/common/authorization/authorization.service';

export function specAuthorization(db: Record<string, any>, principalId?: string): AuthorizationService {
  const authority = {
    findUnique: async () => principalId ? { principalUserId: principalId, principal: await db.user.findUnique({ where: { id: principalId } }) ?? { active: false, role: 'AVOCAT' } } : null,
  };
  const view = new Proxy(db, { get: (target, key) => key === 'invitationAuthority' ? authority : target[key as string] });
  const service = new AuthorizationService(view as never, {} as never);
  // Calls that pass a transaction client must read the designation from the same fake authority.
  const actor = service.actor.bind(service);
  service.actor = (userId, tx) => actor(userId, tx ? (new Proxy(tx, { get: (target: any, key) => key === 'invitationAuthority' ? authority : target[key] }) as never) : undefined);
  return service;
}
