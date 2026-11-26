-- FINANCE F04.4 — integrity of payment cancellations (step 2/2, after the enum value is committed).
-- Manual SQL, invisible to `prisma migrate diff`. Additive only: no existing row is modified; every
-- existing AnnulationFinanciere row has cible = 'MOUVEMENT' and satisfies both rules.
SET lock_timeout = '5s';

-- A payment cancellation always targets the payment's original cash movement.
ALTER TABLE "AnnulationFinanciere" ADD CONSTRAINT "AnnulationFinanciere_paiement_mouvement_check"
  CHECK ("cible" <> 'PAIEMENT' OR "mouvementOrigineId" IS NOT NULL);

-- The movement must really belong to the targeted payment (cross-table rule: trigger).
CREATE FUNCTION "annulation_financiere_paiement_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."cible" = 'PAIEMENT' AND NOT EXISTS (
    SELECT 1 FROM "Paiement" p
     WHERE p."id" = NEW."cibleId" AND p."mouvementFinanceId" IS NOT NULL AND p."mouvementFinanceId" = NEW."mouvementOrigineId"
  ) THEN
    RAISE EXCEPTION 'AnnulationFinanciere: mouvementOrigineId % is not the cash movement of payment %', NEW."mouvementOrigineId", NEW."cibleId"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "AnnulationFinanciere_paiement_check"
  BEFORE INSERT OR UPDATE OF "cible", "cibleId", "mouvementOrigineId" ON "AnnulationFinanciere"
  FOR EACH ROW EXECUTE FUNCTION "annulation_financiere_paiement_check"();

RESET lock_timeout;
