-- DEV-04.6 — Indicative display currency of receipts (EUR / USD), frozen at issue.
-- Additive and backward compatible: nullable columns only, no table rewrite. Every existing receipt keeps
-- NULL display fields = FCFA only. XOF stays the only accounting currency: no amount is converted or stored
-- in EUR / USD (the equivalent is computed at read time on the receipt amount, never on an invoice TTC).
-- Source FACTURE: rate inherited from the associated invoice at issue (rule ready, no circuit yet);
-- MANUEL: manual rate of an independent receipt (provision, opening fee).

-- CreateEnum
CREATE TYPE "SourceTauxAffichage" AS ENUM ('FACTURE', 'MANUEL');

-- AlterTable
ALTER TABLE "RecuEncaissement" ADD COLUMN     "deviseAffichage" "DeviseAffichage",
ADD COLUMN     "tauxAffichage" DECIMAL(18,6),
ADD COLUMN     "tauxAffichageFactureId" TEXT,
ADD COLUMN     "tauxAffichageSource" "SourceTauxAffichage";

-- CreateIndex
CREATE INDEX "RecuEncaissement_deviseAffichage_createdAt_idx" ON "RecuEncaissement"("deviseAffichage", "createdAt");

-- CreateIndex
CREATE INDEX "RecuEncaissement_tauxAffichageFactureId_idx" ON "RecuEncaissement"("tauxAffichageFactureId");

-- AddForeignKey
ALTER TABLE "RecuEncaissement" ADD CONSTRAINT "RecuEncaissement_tauxAffichageFactureId_fkey" FOREIGN KEY ("tauxAffichageFactureId") REFERENCES "Facture"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Coherence: all NULL (FCFA only) or all set with a strictly positive rate; an invoice reference exactly when
-- the rate was inherited from an invoice.
ALTER TABLE "RecuEncaissement" ADD CONSTRAINT "recu_affichage_coherence_check" CHECK (
  ("deviseAffichage" IS NULL AND "tauxAffichage" IS NULL AND "tauxAffichageSource" IS NULL AND "tauxAffichageFactureId" IS NULL)
  OR ("deviseAffichage" IS NOT NULL AND "tauxAffichage" IS NOT NULL AND "tauxAffichage" > 0 AND "tauxAffichageSource" IS NOT NULL
      AND (("tauxAffichageSource" = 'FACTURE') = ("tauxAffichageFactureId" IS NOT NULL)))
);

-- Frozen at issue: the display fields of a receipt are set by its INSERT only and never changed afterwards
-- (a later correction of an invoice never modifies an issued receipt; an old receipt stays FCFA only).
CREATE FUNCTION "recu_affichage_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."deviseAffichage" IS DISTINCT FROM OLD."deviseAffichage"
    OR NEW."tauxAffichage" IS DISTINCT FROM OLD."tauxAffichage"
    OR NEW."tauxAffichageSource" IS DISTINCT FROM OLD."tauxAffichageSource"
    OR NEW."tauxAffichageFactureId" IS DISTINCT FROM OLD."tauxAffichageFactureId" THEN
    RAISE EXCEPTION 'DEV-04.6: the display currency and rate of a receipt are frozen at issue (UPDATE refused).'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "RecuEncaissement_affichage_immutable"
  BEFORE UPDATE ON "RecuEncaissement"
  FOR EACH ROW EXECUTE FUNCTION "recu_affichage_immutable"();
