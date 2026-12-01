-- DEV-04.4 — Optional DISPLAY currency of an invoice (EUR/USD), purely indicative.
-- Additive and backward compatible: every existing invoice keeps NULL values (XOF only). No accounting
-- amount is converted or stored in another currency; XOF stays the only accounting currency.
-- Rate = number of XOF for 1 foreign unit, Decimal(18,6), strictly positive.

-- CreateEnum
CREATE TYPE "DeviseAffichage" AS ENUM ('EUR', 'USD');

-- AlterTable
ALTER TABLE "Facture" ADD COLUMN     "deviseAffichage" "DeviseAffichage",
ADD COLUMN     "tauxAffichage" DECIMAL(18,6),
ADD COLUMN     "tauxAffichageAt" TIMESTAMP(3),
ADD COLUMN     "tauxAffichageParId" TEXT;

-- CreateTable
CREATE TABLE "FactureCorrectionTauxAffichage" (
    "id" TEXT NOT NULL,
    "factureId" TEXT NOT NULL,
    "ancienneDevise" "DeviseAffichage",
    "ancienTaux" DECIMAL(18,6),
    "nouvelleDevise" "DeviseAffichage",
    "nouveauTaux" DECIMAL(18,6),
    "motif" VARCHAR(500) NOT NULL,
    "auteurId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FactureCorrectionTauxAffichage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FactureCorrectionTauxAffichage_factureId_createdAt_idx" ON "FactureCorrectionTauxAffichage"("factureId", "createdAt");

-- CreateIndex
CREATE INDEX "FactureCorrectionTauxAffichage_nouvelleDevise_createdAt_idx" ON "FactureCorrectionTauxAffichage"("nouvelleDevise", "createdAt");

-- CreateIndex
CREATE INDEX "FactureCorrectionTauxAffichage_auteurId_idx" ON "FactureCorrectionTauxAffichage"("auteurId");

-- CreateIndex
CREATE INDEX "Facture_deviseAffichage_tauxAffichageAt_idx" ON "Facture"("deviseAffichage", "tauxAffichageAt");

-- AddForeignKey
ALTER TABLE "Facture" ADD CONSTRAINT "Facture_tauxAffichageParId_fkey" FOREIGN KEY ("tauxAffichageParId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FactureCorrectionTauxAffichage" ADD CONSTRAINT "FactureCorrectionTauxAffichage_factureId_fkey" FOREIGN KEY ("factureId") REFERENCES "Facture"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FactureCorrectionTauxAffichage" ADD CONSTRAINT "FactureCorrectionTauxAffichage_auteurId_fkey" FOREIGN KEY ("auteurId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Coherence of the invoice display fields: all NULL (XOF only) or all set, with a strictly positive rate.
ALTER TABLE "Facture" ADD CONSTRAINT "facture_affichage_coherence_check" CHECK (
  ("deviseAffichage" IS NULL AND "tauxAffichage" IS NULL AND "tauxAffichageAt" IS NULL AND "tauxAffichageParId" IS NULL)
  OR ("deviseAffichage" IS NOT NULL AND "tauxAffichage" IS NOT NULL AND "tauxAffichage" > 0
      AND "tauxAffichageAt" IS NOT NULL AND "tauxAffichageParId" IS NOT NULL)
);

-- Correction history: coherent old/new pairs, positive rates, non-empty reason, never a no-op.
ALTER TABLE "FactureCorrectionTauxAffichage" ADD CONSTRAINT "facture_correction_taux_coherence_check" CHECK (
  (("ancienneDevise" IS NULL) = ("ancienTaux" IS NULL))
  AND (("nouvelleDevise" IS NULL) = ("nouveauTaux" IS NULL))
  AND ("ancienTaux" IS NULL OR "ancienTaux" > 0)
  AND ("nouveauTaux" IS NULL OR "nouveauTaux" > 0)
  AND char_length(btrim("motif")) >= 5
  AND ("ancienneDevise" IS DISTINCT FROM "nouvelleDevise" OR "ancienTaux" IS DISTINCT FROM "nouveauTaux")
);

-- The correction history is append-only (traceability): no UPDATE, no DELETE, no TRUNCATE (row triggers do not
-- fire on TRUNCATE: a statement trigger refuses it, also when reached through TRUNCATE … CASCADE of "Facture" or "User").
CREATE FUNCTION "facture_correction_taux_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'DEV-04.4: the display-rate correction history is append-only (% refused).', TG_OP
    USING ERRCODE = 'check_violation';
END $$;

CREATE TRIGGER "FactureCorrectionTauxAffichage_append_only"
  BEFORE UPDATE OR DELETE ON "FactureCorrectionTauxAffichage"
  FOR EACH ROW EXECUTE FUNCTION "facture_correction_taux_append_only"();

CREATE TRIGGER "FactureCorrectionTauxAffichage_no_truncate"
  BEFORE TRUNCATE ON "FactureCorrectionTauxAffichage"
  FOR EACH STATEMENT EXECUTE FUNCTION "facture_correction_taux_append_only"();
