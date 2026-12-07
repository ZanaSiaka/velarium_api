BEGIN;

-- PERM-03.2 — Fondations des permissions juridiques et opérationnelles.
-- Additif et non destructif : trois colonnes nullables, une table, des index. Aucune colonne ni donnée supprimée,
-- aucune migration historique modifiée. Les retro-remplissages ne font qu'ÉCRIRE des colonnes nouvelles.

-- Client : auteur de la création ou de l'import.
ALTER TABLE "Client" ADD COLUMN "createdById" TEXT;
CREATE INDEX "Client_createdById_idx" ON "Client"("createdById");
ALTER TABLE "Client" ADD CONSTRAINT "Client_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Retro-remplissage depuis le journal d'activité (création unitaire) : le plus ancien auteur connu.
UPDATE "Client" c SET "createdById" = a."userId"
FROM (SELECT DISTINCT ON ("entityId") "entityId", "userId" FROM "ActivityLog" WHERE "action" = 'CLIENT_CREE' ORDER BY "entityId", "createdAt" ASC) a
WHERE a."entityId" = c."id" AND c."createdById" IS NULL;

-- Document : suppression logique (corbeille).
ALTER TABLE "Document" ADD COLUMN "deletedAt" TIMESTAMP(3);
ALTER TABLE "Document" ADD COLUMN "deletedById" TEXT;
CREATE INDEX "Document_dossierId_deletedAt_idx" ON "Document"("dossierId", "deletedAt");
ALTER TABLE "Document" ADD CONSTRAINT "Document_deletedById_fkey" FOREIGN KEY ("deletedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Evenement : participants.
CREATE TABLE "EvenementParticipant" (
    "id" TEXT NOT NULL,
    "evenementId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EvenementParticipant_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EvenementParticipant_evenementId_userId_key" ON "EvenementParticipant"("evenementId", "userId");
CREATE INDEX "EvenementParticipant_userId_idx" ON "EvenementParticipant"("userId");
ALTER TABLE "EvenementParticipant" ADD CONSTRAINT "EvenementParticipant_evenementId_fkey" FOREIGN KEY ("evenementId") REFERENCES "Evenement"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EvenementParticipant" ADD CONSTRAINT "EvenementParticipant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Les événements généraux existants restent visibles de leur créateur : il en devient participant.
INSERT INTO "EvenementParticipant" ("id", "evenementId", "userId")
SELECT 'ep_' || e."id", e."id", e."createdById" FROM "Evenement" e WHERE e."dossierId" IS NULL;

COMMIT;
