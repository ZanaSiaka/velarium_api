-- FINANCE F04.2 — financial cancellation foundation (counter-entries / contre-passation).
-- Additive only: new enum, new enum value, new table, two nullable columns, indexes, foreign keys and
-- CHECK constraints. No existing row is updated or deleted; every historical movement keeps NULL in
-- the new columns, which satisfies every constraint below.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "CibleAnnulation" AS ENUM ('MOUVEMENT');

-- AlterEnum
ALTER TYPE "SourceMouvementFinance" ADD VALUE 'CONTRE_PASSATION';

-- AlterTable
ALTER TABLE "MouvementFinance" ADD COLUMN     "annulationId" TEXT,
ADD COLUMN     "contrePasseMouvementId" TEXT;

-- CreateTable
CREATE TABLE "AnnulationFinanciere" (
    "id" TEXT NOT NULL,
    "cible" "CibleAnnulation" NOT NULL,
    "cibleId" TEXT NOT NULL,
    "motif" VARCHAR(500) NOT NULL,
    "auteurId" TEXT NOT NULL,
    "dateEffet" TIMESTAMP(3) NOT NULL,
    "mouvementOrigineId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnnulationFinanciere_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AnnulationFinanciere_mouvementOrigineId_key" ON "AnnulationFinanciere"("mouvementOrigineId");

-- CreateIndex
CREATE INDEX "AnnulationFinanciere_auteurId_createdAt_idx" ON "AnnulationFinanciere"("auteurId", "createdAt");

-- CreateIndex
CREATE INDEX "AnnulationFinanciere_createdAt_idx" ON "AnnulationFinanciere"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AnnulationFinanciere_cible_cibleId_key" ON "AnnulationFinanciere"("cible", "cibleId");

-- CreateIndex
CREATE UNIQUE INDEX "MouvementFinance_contrePasseMouvementId_key" ON "MouvementFinance"("contrePasseMouvementId");

-- CreateIndex
CREATE INDEX "MouvementFinance_annulationId_idx" ON "MouvementFinance"("annulationId");

-- AddForeignKey
ALTER TABLE "MouvementFinance" ADD CONSTRAINT "MouvementFinance_contrePasseMouvementId_fkey" FOREIGN KEY ("contrePasseMouvementId") REFERENCES "MouvementFinance"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MouvementFinance" ADD CONSTRAINT "MouvementFinance_annulationId_fkey" FOREIGN KEY ("annulationId") REFERENCES "AnnulationFinanciere"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnnulationFinanciere" ADD CONSTRAINT "AnnulationFinanciere_auteurId_fkey" FOREIGN KEY ("auteurId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnnulationFinanciere" ADD CONSTRAINT "AnnulationFinanciere_mouvementOrigineId_fkey" FOREIGN KEY ("mouvementOrigineId") REFERENCES "MouvementFinance"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------
-- Manual constraints (not expressible in the Prisma schema; invisible to `prisma migrate diff`).
-- The enum value is compared as text so this script never uses the value added above in the same
-- transaction.
-- ---------------------------------------------------------------------------------------------

-- Reason: mandatory, 10 to 500 characters once trimmed.
ALTER TABLE "AnnulationFinanciere" ADD CONSTRAINT "AnnulationFinanciere_motif_check"
  CHECK (char_length(btrim("motif")) BETWEEN 10 AND 500);

-- A MOUVEMENT cancellation targets exactly its original movement.
ALTER TABLE "AnnulationFinanciere" ADD CONSTRAINT "AnnulationFinanciere_mouvement_target_check"
  CHECK ("cible"::text <> 'MOUVEMENT' OR ("mouvementOrigineId" IS NOT NULL AND "mouvementOrigineId" = "cibleId"));

-- A movement never reverses itself.
ALTER TABLE "MouvementFinance" ADD CONSTRAINT "MouvementFinance_contre_passation_not_self_check"
  CHECK ("contrePasseMouvementId" IS NULL OR "contrePasseMouvementId" <> "id");

-- Counter-entries are exactly the rows with source CONTRE_PASSATION, and they always belong to a cancellation.
ALTER TABLE "MouvementFinance" ADD CONSTRAINT "MouvementFinance_contre_passation_coherence_check"
  CHECK (
    ("contrePasseMouvementId" IS NULL) = ("annulationId" IS NULL)
    AND ("source"::text = 'CONTRE_PASSATION') = ("contrePasseMouvementId" IS NOT NULL)
  );

RESET lock_timeout;
