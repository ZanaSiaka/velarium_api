-- AUTH-02.3.4 — security events for principal-only user administration. PREPARED, NOT EXECUTED.
-- Requires 20261117000000_add_invitation_foundations (creates the enum and table altered here).
-- Additive only: three enum values, two nullable columns and one CHECK on InvitationSecurityEvent.
-- No change to "User", no INSERT/UPDATE/DELETE/DROP, no backfill.
-- PostgreSQL >= 12 required (ADD VALUE inside a transaction). The new values are NOT used as enum
-- literals below (unsafe in the same transaction): the CHECK compares "action"::text instead.

-- AlterEnum
ALTER TYPE "InvitationSecurityAction" ADD VALUE 'USER_ROLE_CHANGED';
ALTER TYPE "InvitationSecurityAction" ADD VALUE 'USER_DEACTIVATED';
ALTER TYPE "InvitationSecurityAction" ADD VALUE 'USER_REACTIVATED';

-- AlterTable
ALTER TABLE "InvitationSecurityEvent" ADD COLUMN "newRole" "Role",
ADD COLUMN "previousRole" "Role";

-- User administration events always name a distinct actor and subject; only a role change carries
-- (and must carry) a real before/after pair. Every other action keeps both role columns NULL.
ALTER TABLE "InvitationSecurityEvent" ADD CONSTRAINT "InvitationSecurityEvent_user_admin_check" CHECK (
  ("action"::text = 'USER_ROLE_CHANGED'
    AND "actorUserId" IS NOT NULL AND "subjectUserId" IS NOT NULL AND "actorUserId" <> "subjectUserId"
    AND "previousRole" IS NOT NULL AND "newRole" IS NOT NULL AND "previousRole" <> "newRole")
  OR ("action"::text IN ('USER_DEACTIVATED', 'USER_REACTIVATED')
    AND "actorUserId" IS NOT NULL AND "subjectUserId" IS NOT NULL AND "actorUserId" <> "subjectUserId"
    AND "previousRole" IS NULL AND "newRole" IS NULL)
  OR ("action"::text NOT IN ('USER_ROLE_CHANGED', 'USER_DEACTIVATED', 'USER_REACTIVATED')
    AND "previousRole" IS NULL AND "newRole" IS NULL)
);
