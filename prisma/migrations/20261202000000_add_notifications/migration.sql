-- DEV-02 — Persistent in-app notifications + e-mail outbox (task assignment; reusable by DEV-03).
-- Additive and backward compatible: one new table, two new enums, one new column with a constant default
-- on "Tache" ("assignationVersion", 0 for every existing task: no rewrite, no backfill, no notification
-- is ever created for the past). No existing row, constraint or index is modified.

-- CreateEnum
CREATE TYPE "TypeNotification" AS ENUM ('TACHE_ASSIGNEE');

-- CreateEnum
CREATE TYPE "EmailNotificationStatut" AS ENUM ('AUCUN', 'EN_ATTENTE', 'ENVOYE', 'ECHEC');

-- AlterTable
ALTER TABLE "Tache" ADD COLUMN     "assignationVersion" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "Notification" (
    "id" TEXT NOT NULL,
    "destinataireId" TEXT NOT NULL,
    "auteurId" TEXT,
    "type" "TypeNotification" NOT NULL,
    "titre" VARCHAR(200) NOT NULL,
    "message" VARCHAR(500) NOT NULL,
    "lien" VARCHAR(300),
    "entiteType" VARCHAR(50),
    "entiteId" VARCHAR(100),
    "dedupeKey" VARCHAR(200) NOT NULL,
    "luLe" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "emailStatut" "EmailNotificationStatut" NOT NULL DEFAULT 'AUCUN',
    "emailVariables" JSONB,
    "emailTentatives" INTEGER NOT NULL DEFAULT 0,
    "emailProchaineTentativeLe" TIMESTAMP(3),
    "emailVerrouJusqu" TIMESTAMP(3),
    "emailEnvoyeLe" TIMESTAMP(3),
    "emailMessageId" VARCHAR(300),
    "emailDernierCode" VARCHAR(60),

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Notification_dedupeKey_key" ON "Notification"("dedupeKey");

-- CreateIndex
CREATE INDEX "Notification_destinataireId_luLe_createdAt_idx" ON "Notification"("destinataireId", "luLe", "createdAt");

-- CreateIndex
CREATE INDEX "Notification_destinataireId_createdAt_idx" ON "Notification"("destinataireId", "createdAt");

-- CreateIndex
CREATE INDEX "Notification_emailStatut_emailProchaineTentativeLe_idx" ON "Notification"("emailStatut", "emailProchaineTentativeLe");

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_destinataireId_fkey" FOREIGN KEY ("destinataireId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_auteurId_fkey" FOREIGN KEY ("auteurId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Content rules: a relative application path only (never an absolute URL), non-empty texts.
ALTER TABLE "Notification" ADD CONSTRAINT "notification_contenu_check" CHECK (
  char_length(btrim("titre")) > 0 AND char_length(btrim("message")) > 0
  AND ("lien" IS NULL OR ("lien" LIKE '/%' AND "lien" NOT LIKE '//%'))
);

-- E-mail outbox coherence: no e-mail data without an e-mail; ENVOYE exactly when a sending date exists;
-- EN_ATTENTE always has its next attempt date.
ALTER TABLE "Notification" ADD CONSTRAINT "notification_email_coherence_check" CHECK (
  ("emailStatut" = 'AUCUN') = ("emailVariables" IS NULL)
  AND "emailTentatives" >= 0
  AND (("emailStatut" = 'ENVOYE') = ("emailEnvoyeLe" IS NOT NULL))
  AND ("emailStatut" <> 'EN_ATTENTE' OR "emailProchaineTentativeLe" IS NOT NULL)
);

-- Integrity: the content of a notification never changes after its creation, and a read notification
-- never becomes unread again. Only "luLe" (once) and the e-mail tracking columns are updatable.
-- ("auteurId" may become NULL: the ON DELETE SET NULL of the foreign key.)
CREATE FUNCTION "notification_integrite"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."destinataireId" IS DISTINCT FROM OLD."destinataireId"
    OR NEW."type" IS DISTINCT FROM OLD."type"
    OR NEW."titre" IS DISTINCT FROM OLD."titre"
    OR NEW."message" IS DISTINCT FROM OLD."message"
    OR NEW."lien" IS DISTINCT FROM OLD."lien"
    OR NEW."entiteType" IS DISTINCT FROM OLD."entiteType"
    OR NEW."entiteId" IS DISTINCT FROM OLD."entiteId"
    OR NEW."dedupeKey" IS DISTINCT FROM OLD."dedupeKey"
    OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
    OR NEW."emailVariables" IS DISTINCT FROM OLD."emailVariables"
    OR (NEW."auteurId" IS DISTINCT FROM OLD."auteurId" AND NEW."auteurId" IS NOT NULL) THEN
    RAISE EXCEPTION 'DEV-02: the content of a notification is immutable (UPDATE refused).'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."luLe" IS NOT NULL AND NEW."luLe" IS DISTINCT FROM OLD."luLe" THEN
    RAISE EXCEPTION 'DEV-02: a read notification cannot be changed back to unread (UPDATE refused).'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "Notification_integrite"
  BEFORE UPDATE ON "Notification"
  FOR EACH ROW EXECUTE FUNCTION "notification_integrite"();
