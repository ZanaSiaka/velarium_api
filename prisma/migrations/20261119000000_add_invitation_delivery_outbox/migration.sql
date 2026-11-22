-- AUTH-02.3.1 — encrypted invitation delivery outbox. PREPARED, NOT EXECUTED.
-- Additive only: one enum, one table, indexes, one FK to UserInvitation and CHECKs on the NEW table.
-- Requires 20261117000000_add_invitation_foundations. No INSERT/UPDATE/DELETE/DROP, no change to existing tables.
-- No encryption key is stored in PostgreSQL: keyVersion only references a server-side key.
-- CreateEnum
CREATE TYPE "InvitationDeliveryStatus" AS ENUM ('PENDING', 'SUBMITTED', 'FAILED', 'UNKNOWN', 'EXPIRED');

-- CreateTable
CREATE TABLE "InvitationDelivery" (
    "id" TEXT NOT NULL,
    "invitationId" TEXT NOT NULL,
    "deliveryKey" UUID NOT NULL,
    "status" "InvitationDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deadlineAt" TIMESTAMP(3) NOT NULL,
    "payloadCiphertext" BYTEA,
    "payloadNonce" BYTEA,
    "payloadAuthTag" BYTEA,
    "keyVersion" INTEGER,
    "payloadPurgedAt" TIMESTAMP(3),
    "leaseToken" UUID,
    "leaseExpiresAt" TIMESTAMP(3),
    "providerMessageId" VARCHAR(255),
    "lastErrorCode" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "InvitationDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InvitationDelivery_invitationId_key" ON "InvitationDelivery"("invitationId");

-- CreateIndex
CREATE UNIQUE INDEX "InvitationDelivery_deliveryKey_key" ON "InvitationDelivery"("deliveryKey");

-- CreateIndex
CREATE INDEX "InvitationDelivery_status_nextAttemptAt_idx" ON "InvitationDelivery"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "InvitationDelivery_status_leaseExpiresAt_idx" ON "InvitationDelivery"("status", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "InvitationDelivery_status_deadlineAt_idx" ON "InvitationDelivery"("status", "deadlineAt");

-- AddForeignKey
ALTER TABLE "InvitationDelivery" ADD CONSTRAINT "InvitationDelivery_invitationId_fkey" FOREIGN KEY ("invitationId") REFERENCES "UserInvitation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Additional invariants on the NEW table only.
ALTER TABLE "InvitationDelivery" ADD CONSTRAINT "InvitationDelivery_counters_check" CHECK (
  "attempts" >= 0 AND "deadlineAt" > "createdAt"
  AND ("lastErrorCode" IS NULL OR "lastErrorCode" ~ '^[A-Z][A-Z_]{0,63}$')
);

-- Encrypted payload is all-or-nothing: AES-256-GCM nonce = 12 bytes, tag = 16 bytes.
ALTER TABLE "InvitationDelivery" ADD CONSTRAINT "InvitationDelivery_payload_check" CHECK (
  ("payloadCiphertext" IS NULL AND "payloadNonce" IS NULL AND "payloadAuthTag" IS NULL AND "keyVersion" IS NULL)
  OR ("payloadCiphertext" IS NOT NULL AND "payloadNonce" IS NOT NULL AND "payloadAuthTag" IS NOT NULL AND "keyVersion" IS NOT NULL
      AND octet_length("payloadNonce") = 12 AND octet_length("payloadAuthTag") = 16
      AND octet_length("payloadCiphertext") BETWEEN 1 AND 4096 AND "keyVersion" > 0
      AND "payloadPurgedAt" IS NULL)
);

ALTER TABLE "InvitationDelivery" ADD CONSTRAINT "InvitationDelivery_lease_check" CHECK (
  ("leaseToken" IS NULL) = ("leaseExpiresAt" IS NULL)
);

ALTER TABLE "InvitationDelivery" ADD CONSTRAINT "InvitationDelivery_submission_check" CHECK (
  ("submittedAt" IS NULL) = ("providerMessageId" IS NULL)
  AND ("providerMessageId" IS NULL OR length(btrim("providerMessageId")) > 0)
);

-- Status consistency and retention: only PENDING (and UNKNOWN until reconciliation/deadline)
-- may keep a ciphertext. SUBMITTED/FAILED/EXPIRED must be purged in the same update.
ALTER TABLE "InvitationDelivery" ADD CONSTRAINT "InvitationDelivery_status_check" CHECK (
  ("status" = 'PENDING' AND "payloadCiphertext" IS NOT NULL AND "submittedAt" IS NULL AND "processedAt" IS NULL)
  OR ("status" = 'SUBMITTED' AND "payloadCiphertext" IS NULL AND "submittedAt" IS NOT NULL AND "processedAt" IS NOT NULL)
  OR ("status" IN ('FAILED', 'EXPIRED') AND "payloadCiphertext" IS NULL AND "processedAt" IS NOT NULL)
  OR ("status" = 'UNKNOWN' AND "submittedAt" IS NULL AND "processedAt" IS NOT NULL)
);
