-- FINANCE F04.5 — integrity of provision cancellations (step 2/2, after the enum value is committed).
-- Manual SQL, invisible to `prisma migrate diff`. Additive only: no existing row is modified (the
-- serialisation helper below only runs inside the new triggers); every existing AnnulationFinanciere
-- row has cible MOUVEMENT or PAIEMENT and satisfies the new rules. F04.2 / F04.4 objects unchanged.
SET lock_timeout = '5s';

-- 1. A provision cancellation always targets the provision's original cash movement.
ALTER TABLE "AnnulationFinanciere" ADD CONSTRAINT "AnnulationFinanciere_provision_mouvement_check"
  CHECK ("cible" <> 'PROVISION' OR "mouvementOrigineId" IS NOT NULL);

-- 2. Serialisation point shared by every write that changes whether a provision is cancelled or
--    imputed: a no-op UPDATE of the provision row. A plain SELECT ... FOR UPDATE is NOT enough: a
--    REPEATABLE READ / SERIALIZABLE transaction waiting on a row that was only LOCKED by a concurrent
--    transaction continues on its stale snapshot. A row that was UPDATED makes it fail with SQLSTATE
--    40001 (retried by the application, then refused on fresh data); a READ COMMITTED transaction
--    waits and its next statements see the committed rows. The invariants below therefore hold
--    whatever the isolation level of the writers (application or manual SQL).
CREATE FUNCTION "provision_serialisation_point"(provision_id text) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "Provision" SET "note" = "note" WHERE "id" = provision_id;
  RETURN FOUND;
END;
$$;

-- 3. Cancellation of a provision: real cash movement of that provision, and no imputation left.
CREATE FUNCTION "annulation_financiere_provision_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  linked text;
BEGIN
  IF NEW."cible" = 'PROVISION' THEN
    IF NOT "provision_serialisation_point"(NEW."cibleId") THEN
      RAISE EXCEPTION 'AnnulationFinanciere: provision % not found', NEW."cibleId"
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT p."mouvementFinanceId" INTO linked FROM "Provision" p WHERE p."id" = NEW."cibleId";
    IF linked IS NULL OR linked IS DISTINCT FROM NEW."mouvementOrigineId" THEN
      RAISE EXCEPTION 'AnnulationFinanciere: mouvementOrigineId % is not the cash movement of provision %', NEW."mouvementOrigineId", NEW."cibleId"
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "ImputationProvision" i WHERE i."provisionId" = NEW."cibleId") THEN
      RAISE EXCEPTION 'AnnulationFinanciere: provision % still has imputations', NEW."cibleId"
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "AnnulationFinanciere_provision_check"
  BEFORE INSERT OR UPDATE OF "cible", "cibleId", "mouvementOrigineId" ON "AnnulationFinanciere"
  FOR EACH ROW EXECUTE FUNCTION "annulation_financiere_provision_check"();

-- 4. A cancelled provision never receives an imputation (insert, or an existing imputation moved
--    onto it). "Cancelled" = a PROVISION cancellation exists, or its cash movement has a counter-entry.
CREATE FUNCTION "imputation_provision_annulee_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT "provision_serialisation_point"(NEW."provisionId") THEN
    RETURN NEW; -- unknown provision: the foreign key reports it
  END IF;
  IF EXISTS (SELECT 1 FROM "AnnulationFinanciere" a WHERE a."cible" = 'PROVISION' AND a."cibleId" = NEW."provisionId")
     OR EXISTS (SELECT 1 FROM "Provision" p JOIN "MouvementFinance" r ON r."contrePasseMouvementId" = p."mouvementFinanceId"
                 WHERE p."id" = NEW."provisionId") THEN
    RAISE EXCEPTION 'ImputationProvision: provision % is cancelled and cannot be imputed', NEW."provisionId"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ImputationProvision_provision_annulee_check"
  BEFORE INSERT OR UPDATE OF "provisionId" ON "ImputationProvision"
  FOR EACH ROW EXECUTE FUNCTION "imputation_provision_annulee_check"();

-- 5. Withdrawing an imputation also passes through the serialisation point, so a cancellation that
--    waited for it is retried on fresh data instead of deciding on its stale snapshot.
CREATE FUNCTION "imputation_provision_retrait_serialise"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "provision_serialisation_point"(OLD."provisionId");
  RETURN OLD;
END;
$$;

CREATE TRIGGER "ImputationProvision_retrait_serialise"
  BEFORE DELETE ON "ImputationProvision"
  FOR EACH ROW EXECUTE FUNCTION "imputation_provision_retrait_serialise"();

-- 6. The links of a cancelled provision are frozen: re-pointing its cash movement or adding a
--    historical invoice allocation would detach or contradict the cancellation.
CREATE FUNCTION "provision_annulee_relations_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."mouvementFinanceId" IS DISTINCT FROM OLD."mouvementFinanceId" OR NEW."factureId" IS DISTINCT FROM OLD."factureId")
     AND (EXISTS (SELECT 1 FROM "AnnulationFinanciere" a WHERE a."cible" = 'PROVISION' AND a."cibleId" = OLD."id")
          OR EXISTS (SELECT 1 FROM "MouvementFinance" r WHERE OLD."mouvementFinanceId" IS NOT NULL AND r."contrePasseMouvementId" = OLD."mouvementFinanceId")) THEN
    RAISE EXCEPTION 'Provision: links of cancelled provision % cannot be changed', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Provision_annulee_relations_check"
  BEFORE UPDATE OF "mouvementFinanceId", "factureId" ON "Provision"
  FOR EACH ROW EXECUTE FUNCTION "provision_annulee_relations_check"();

RESET lock_timeout;
