-- FINANCE F04.5d.1 — integrity of the logical withdrawal of provision imputations (step 2/2, manual SQL,
-- invisible to `prisma migrate diff`). Existing rows already satisfy every rule (they are active,
-- with positive amounts and never above their provision; checked read-only on the dev database
-- before writing this migration). The F04.5a migration 20261125010000 is NOT edited: the objects it
-- created are replaced or dropped here.
--
-- Guarantees (whatever the client: application, manual SQL, any isolation level):
--   * only two states: ACTIVE (active = true, no withdrawal data) or WITHDRAWN (active = NULL, all
--     withdrawal data, normalised reason of 10–500 characters); active = false is refused;
--   * an imputation is created ACTIVE, never with a withdrawal history;
--   * a withdrawn imputation never changes again (no reactivation); the original data (id,
--     provision, invoice, amount, author, dates) never change; the only transition is active → withdrawn;
--   * no physical deletion (DELETE, cascades — the foreign keys are RESTRICT since step 1 — or TRUNCATE);
--   * sum of the ACTIVE imputations of a provision <= provision amount (insert, and change of the
--     provision amount);
--   * a provision with an ACTIVE imputation cannot be cancelled; a cancelled provision cannot be imputed.
-- Every write that changes the active imputations of a provision passes through the F04.5a
-- serialisation point (no-op UPDATE of the provision row): a concurrent REPEATABLE READ /
-- SERIALIZABLE writer fails with 40001 and is retried on fresh data; a READ COMMITTED writer waits
-- and its next statement sees the committed rows.
SET lock_timeout = '5s';

-- 1. States of an imputation. Every operand is NULL-safe (IS TRUE / IS NULL / COALESCE): the CHECK
--    can never evaluate to NULL, so the three-valued logic cannot let an incoherent row through.
ALTER TABLE "ImputationProvision" ADD CONSTRAINT "ImputationProvision_active_not_false_check"
  CHECK ("active" IS NOT FALSE);

ALTER TABLE "ImputationProvision" ADD CONSTRAINT "ImputationProvision_retrait_state_check"
  CHECK (COALESCE(
    ("active" IS TRUE
      AND "dateRetrait" IS NULL AND "retraitParId" IS NULL AND "motifRetrait" IS NULL AND "retraitId" IS NULL)
    OR
    ("active" IS NULL
      AND "dateRetrait" IS NOT NULL AND "retraitParId" IS NOT NULL AND "motifRetrait" IS NOT NULL AND "retraitId" IS NOT NULL
      AND COALESCE(char_length("motifRetrait") BETWEEN 10 AND 500
                   AND "motifRetrait" !~ '^[[:space:]]' AND "motifRetrait" !~ '[[:space:]]$', false)),
    false));

-- An imputation always allocates a positive amount (otherwise a negative row could "make room"
-- under the over-imputation guarantee below).
ALTER TABLE "ImputationProvision" ADD CONSTRAINT "ImputationProvision_montant_positive_check"
  CHECK ("montant" > 0);

-- 2. Cancellation of a provision: only ACTIVE imputations block it (replaces the F04.5a body; the
--    other rules are unchanged).
CREATE OR REPLACE FUNCTION "annulation_financiere_provision_check"() RETURNS trigger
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
    IF EXISTS (SELECT 1 FROM "ImputationProvision" i WHERE i."provisionId" = NEW."cibleId" AND i."active" IS TRUE) THEN
      RAISE EXCEPTION 'AnnulationFinanciere: provision % still has imputations', NEW."cibleId"
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- 3. A new imputation is always active: no withdrawal history can be fabricated by an INSERT.
--    (Trigger names order the BEFORE triggers: insertion_active → provision_annulee (F04.5a,
--    unchanged) → surimputation.)
CREATE FUNCTION "imputation_provision_insertion_active_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."active" IS NOT TRUE OR NEW."dateRetrait" IS NOT NULL OR NEW."retraitParId" IS NOT NULL
     OR NEW."motifRetrait" IS NOT NULL OR NEW."retraitId" IS NOT NULL THEN
    RAISE EXCEPTION 'ImputationProvision: a new imputation must be active (no withdrawal history can be inserted)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ImputationProvision_insertion_active_check"
  BEFORE INSERT ON "ImputationProvision"
  FOR EACH ROW EXECUTE FUNCTION "imputation_provision_insertion_active_check"();

-- 4. Over-imputation: the ACTIVE imputations of a provision never exceed its amount. Evaluated after
--    the serialisation point, so two concurrent inserts (even on different invoices) are decided one
--    after the other on committed data.
CREATE FUNCTION "imputation_provision_surimputation_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  initial numeric;
  total numeric;
BEGIN
  IF NOT "provision_serialisation_point"(NEW."provisionId") THEN
    RETURN NEW; -- unknown provision: the foreign key reports it
  END IF;
  SELECT p."montant" INTO initial FROM "Provision" p WHERE p."id" = NEW."provisionId";
  SELECT COALESCE(sum(i."montant"), 0) INTO total
    FROM "ImputationProvision" i WHERE i."provisionId" = NEW."provisionId" AND i."active" IS TRUE;
  IF total + NEW."montant" > initial THEN
    RAISE EXCEPTION 'ImputationProvision: active imputations of provision % would exceed its amount (% + % > %)', NEW."provisionId", total, NEW."montant", initial
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ImputationProvision_surimputation_check"
  BEFORE INSERT ON "ImputationProvision"
  FOR EACH ROW EXECUTE FUNCTION "imputation_provision_surimputation_check"();

-- 5. Immutability. A withdrawn imputation never changes (no reactivation); the original data never
--    change; the only allowed transition is active → withdrawn (its metadata are enforced by the
--    CHECK of section 1), and it passes through the serialisation point of the provision (a
--    cancellation or an imputation waiting for it decides on fresh data).
CREATE FUNCTION "imputation_provision_retrait_immuable"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."active" IS NULL THEN
    RAISE EXCEPTION 'ImputationProvision: withdrawn imputation % is immutable (no reactivation, no change)', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."provisionId" IS DISTINCT FROM OLD."provisionId"
     OR NEW."factureId" IS DISTINCT FROM OLD."factureId" OR NEW."montant" IS DISTINCT FROM OLD."montant"
     OR NEW."dateImputation" IS DISTINCT FROM OLD."dateImputation" OR NEW."createdById" IS DISTINCT FROM OLD."createdById"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'ImputationProvision: original data of imputation % cannot be changed', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."active" IS NULL THEN
    PERFORM "provision_serialisation_point"(OLD."provisionId");
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ImputationProvision_retrait_immuable"
  BEFORE UPDATE ON "ImputationProvision"
  FOR EACH ROW EXECUTE FUNCTION "imputation_provision_retrait_immuable"();

-- 6. No physical deletion, active or withdrawn (replaces the F04.5a serialisation-on-DELETE trigger,
--    which only made sense while a withdrawal was a DELETE). TRUNCATE (also reached through
--    TRUNCATE … CASCADE of a referencing table) is refused too.
DROP TRIGGER "ImputationProvision_retrait_serialise" ON "ImputationProvision";
DROP FUNCTION "imputation_provision_retrait_serialise"();

CREATE FUNCTION "imputation_provision_suppression_interdite"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'ImputationProvision: TRUNCATE is forbidden (imputations are withdrawn logically, never deleted)'
      USING ERRCODE = 'check_violation';
  END IF;
  RAISE EXCEPTION 'ImputationProvision: imputation % cannot be deleted (withdraw it logically)', OLD."id"
    USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER "ImputationProvision_suppression_interdite"
  BEFORE DELETE ON "ImputationProvision"
  FOR EACH ROW EXECUTE FUNCTION "imputation_provision_suppression_interdite"();

CREATE TRIGGER "ImputationProvision_truncate_interdit"
  BEFORE TRUNCATE ON "ImputationProvision"
  FOR EACH STATEMENT EXECUTE FUNCTION "imputation_provision_suppression_interdite"();

-- 7. The amount of a provision can never fall below its ACTIVE imputations. The BEFORE UPDATE
--    trigger runs once the provision row is locked; under READ COMMITTED its query sees the
--    imputations committed meanwhile.
CREATE FUNCTION "provision_montant_imputations_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  total numeric;
BEGIN
  SELECT COALESCE(sum(i."montant"), 0) INTO total
    FROM "ImputationProvision" i WHERE i."provisionId" = NEW."id" AND i."active" IS TRUE;
  IF NEW."montant" IS NULL OR total > NEW."montant" THEN
    RAISE EXCEPTION 'Provision: amount of provision % cannot be lower than its active imputations (%)', NEW."id", total
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Provision_montant_imputations_check"
  BEFORE UPDATE OF "montant" ON "Provision"
  FOR EACH ROW EXECUTE FUNCTION "provision_montant_imputations_check"();

RESET lock_timeout;
