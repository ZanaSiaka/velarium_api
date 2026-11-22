-- CreateEnum
CREATE TYPE "UserInvitationStatus" AS ENUM ('PENDING', 'ACCEPTED', 'EXPIRED', 'REVOKED');

-- CreateEnum
CREATE TYPE "InvitationSecurityAction" AS ENUM ('PRINCIPAL_DESIGNATED', 'PRINCIPAL_TRANSFERRED', 'DELEGATION_GRANTED', 'DELEGATION_REVOKED', 'INVITATION_CREATED', 'INVITATION_RESENT', 'INVITATION_REVOKED', 'INVITATION_EXPIRED', 'INVITATION_ACCEPTED', 'ACTIVATION_REJECTED');

-- CreateTable
CREATE TABLE "InvitationAuthority" (
    "id" TEXT NOT NULL DEFAULT 'cabinet',
    "principalUserId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "designatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "designationReference" VARCHAR(128) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InvitationAuthority_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvitationDelegation" (
    "id" TEXT NOT NULL,
    "delegateUserId" TEXT NOT NULL,
    "grantedById" TEXT NOT NULL,
    "authorityVersion" INTEGER NOT NULL,
    "assignableRoles" "Role"[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,

    CONSTRAINT "InvitationDelegation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserInvitation" (
    "id" TEXT NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "emailCanonical" VARCHAR(254) NOT NULL,
    "role" "Role" NOT NULL,
    "createdById" TEXT NOT NULL,
    "authorityVersion" INTEGER NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "provisionalPasswordHash" VARCHAR(255) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "provisionalExpiresAt" TIMESTAMP(3) NOT NULL,
    "status" "UserInvitationStatus" NOT NULL DEFAULT 'PENDING',
    "acceptedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "activationAttempts" INTEGER NOT NULL DEFAULT 0,
    "activatedUserId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserInvitation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvitationSecurityEvent" (
    "id" TEXT NOT NULL,
    "action" "InvitationSecurityAction" NOT NULL,
    "actorUserId" TEXT,
    "subjectUserId" TEXT,
    "adminOperationReference" VARCHAR(128),
    "authorityVersion" INTEGER NOT NULL,
    "invitationId" TEXT,
    "delegationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvitationSecurityEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InvitationAuthority_principalUserId_key" ON "InvitationAuthority"("principalUserId");

-- CreateIndex
CREATE INDEX "InvitationDelegation_delegateUserId_revokedAt_idx" ON "InvitationDelegation"("delegateUserId", "revokedAt");

-- CreateIndex
CREATE INDEX "InvitationDelegation_grantedById_idx" ON "InvitationDelegation"("grantedById");

-- CreateIndex
CREATE INDEX "InvitationDelegation_revokedById_idx" ON "InvitationDelegation"("revokedById");

-- CreateIndex
CREATE UNIQUE INDEX "UserInvitation_tokenHash_key" ON "UserInvitation"("tokenHash");

-- CreateIndex
CREATE INDEX "UserInvitation_emailCanonical_status_idx" ON "UserInvitation"("emailCanonical", "status");

-- CreateIndex
CREATE INDEX "UserInvitation_createdById_createdAt_idx" ON "UserInvitation"("createdById", "createdAt");

-- CreateIndex
CREATE INDEX "UserInvitation_revokedById_idx" ON "UserInvitation"("revokedById");

-- CreateIndex
CREATE INDEX "UserInvitation_activatedUserId_idx" ON "UserInvitation"("activatedUserId");

-- CreateIndex
CREATE INDEX "UserInvitation_status_expiresAt_idx" ON "UserInvitation"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "InvitationSecurityEvent_actorUserId_createdAt_idx" ON "InvitationSecurityEvent"("actorUserId", "createdAt");

-- CreateIndex
CREATE INDEX "InvitationSecurityEvent_subjectUserId_idx" ON "InvitationSecurityEvent"("subjectUserId");

-- CreateIndex
CREATE INDEX "InvitationSecurityEvent_invitationId_createdAt_idx" ON "InvitationSecurityEvent"("invitationId", "createdAt");

-- CreateIndex
CREATE INDEX "InvitationSecurityEvent_delegationId_idx" ON "InvitationSecurityEvent"("delegationId");

-- AddForeignKey
ALTER TABLE "InvitationAuthority" ADD CONSTRAINT "InvitationAuthority_principalUserId_fkey" FOREIGN KEY ("principalUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvitationDelegation" ADD CONSTRAINT "InvitationDelegation_delegateUserId_fkey" FOREIGN KEY ("delegateUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvitationDelegation" ADD CONSTRAINT "InvitationDelegation_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvitationDelegation" ADD CONSTRAINT "InvitationDelegation_revokedById_fkey" FOREIGN KEY ("revokedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserInvitation" ADD CONSTRAINT "UserInvitation_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserInvitation" ADD CONSTRAINT "UserInvitation_revokedById_fkey" FOREIGN KEY ("revokedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserInvitation" ADD CONSTRAINT "UserInvitation_activatedUserId_fkey" FOREIGN KEY ("activatedUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvitationSecurityEvent" ADD CONSTRAINT "InvitationSecurityEvent_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvitationSecurityEvent" ADD CONSTRAINT "InvitationSecurityEvent_subjectUserId_fkey" FOREIGN KEY ("subjectUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvitationSecurityEvent" ADD CONSTRAINT "InvitationSecurityEvent_invitationId_fkey" FOREIGN KEY ("invitationId") REFERENCES "UserInvitation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvitationSecurityEvent" ADD CONSTRAINT "InvitationSecurityEvent_delegationId_fkey" FOREIGN KEY ("delegationId") REFERENCES "InvitationDelegation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Additional invariants on NEW tables only; no existing row is changed.
ALTER TABLE "InvitationAuthority" ADD CONSTRAINT "InvitationAuthority_singleton_check" CHECK ("id" = 'cabinet' AND "version" > 0 AND length(btrim("designationReference")) > 0);

ALTER TABLE "InvitationDelegation" ALTER COLUMN "assignableRoles" SET NOT NULL;
ALTER TABLE "InvitationDelegation" ADD CONSTRAINT "InvitationDelegation_scope_check" CHECK (
  "delegateUserId" <> "grantedById" AND "authorityVersion" > 0
  AND cardinality("assignableRoles") > 0
  AND array_position("assignableRoles", NULL) IS NULL
  AND NOT ('AVOCAT'::"Role" = ANY("assignableRoles"))
  AND (("revokedAt" IS NULL AND "revokedById" IS NULL) OR ("revokedAt" IS NOT NULL AND "revokedById" IS NOT NULL))
);
CREATE UNIQUE INDEX "InvitationDelegation_one_current_per_delegate" ON "InvitationDelegation" ("delegateUserId") WHERE "revokedAt" IS NULL;

ALTER TABLE "UserInvitation" ADD CONSTRAINT "UserInvitation_dates_and_secrets_check" CHECK (
  "authorityVersion" > 0 AND "activationAttempts" >= 0
  AND "expiresAt" > "createdAt" AND "provisionalExpiresAt" > "createdAt" AND "provisionalExpiresAt" <= "expiresAt"
  AND length(btrim("email")) > 0 AND length(btrim("emailCanonical")) > 0
  AND "tokenHash" ~ '^[a-f0-9]{64}$'
  AND "provisionalPasswordHash" ~ '^[$]2[aby][$][0-9]{2}[$][./A-Za-z0-9]{53}$'
);
ALTER TABLE "UserInvitation" ADD CONSTRAINT "UserInvitation_status_fields_check" CHECK (
  ("status" = 'PENDING' AND "acceptedAt" IS NULL AND "activatedUserId" IS NULL AND "revokedAt" IS NULL AND "revokedById" IS NULL)
  OR ("status" = 'EXPIRED' AND "acceptedAt" IS NULL AND "activatedUserId" IS NULL AND "revokedAt" IS NULL AND "revokedById" IS NULL)
  OR ("status" = 'ACCEPTED' AND "acceptedAt" IS NOT NULL AND "activatedUserId" IS NOT NULL AND "revokedAt" IS NULL AND "revokedById" IS NULL)
  OR ("status" = 'REVOKED' AND "acceptedAt" IS NULL AND "activatedUserId" IS NULL AND "revokedAt" IS NOT NULL AND "revokedById" IS NOT NULL)
);

ALTER TABLE "InvitationSecurityEvent" ADD CONSTRAINT "InvitationSecurityEvent_actor_check" CHECK (
  "authorityVersion" > 0 AND ("actorUserId" IS NOT NULL OR COALESCE(length(btrim("adminOperationReference")), 0) > 0 OR "action" = 'ACTIVATION_REJECTED')
);

-- Canonical email uniqueness is deliberately DEFERRED pending an authorized
-- collision audit of existing User.email identities. No User index is changed.
-- Future proposal after review, NOT executed by this migration:
-- CREATE UNIQUE INDEX "UserInvitation_one_pending_per_email"
--   ON "UserInvitation" ("emailCanonical") WHERE "status" = 'PENDING';
