-- DEV-04.3 — XOF is the only accounting currency of the firm (displayed « FCFA »).
-- Normalises the historical label "FCFA" to the ISO code "XOF" on financial accounts, WITHOUT any
-- conversion: XOF and FCFA designate the same currency; no amount, balance, movement, identifier, date
-- or log is modified. Then forbids any other currency. Works on a fresh and on a historical database.
-- Prisma Migrate runs this file in one transaction: any failure leaves the database unchanged.
-- The expected number of normalised accounts is checked by the deployment protocol, not hard-coded here.

DO $$
DECLARE
  unexpected text;
  crossed integer;
BEGIN
  -- 1. Only XOF and the historical label FCFA are accepted (exact values: no silent trimming).
  SELECT string_agg(DISTINCT quote_literal("devise"), ', ') INTO unexpected
    FROM "Caisse" WHERE "devise" NOT IN ('XOF', 'FCFA');
  IF unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'DEV-04.3: unexpected account currency value(s): %. Normalisation refused.', unexpected;
  END IF;
  -- 2. No transfer between accounts of different currency values.
  SELECT count(*) INTO crossed
    FROM "MouvementFinance" m
    JOIN "Caisse" s ON s."id" = m."caisseId"
    JOIN "Caisse" d ON d."id" = m."caisseDestinationId"
   WHERE s."devise" <> d."devise";
  IF crossed > 0 THEN
    RAISE EXCEPTION 'DEV-04.3: % transfer(s) between accounts of different currencies. Normalisation refused.', crossed;
  END IF;
END $$;

-- 3. Label normalisation only ("updatedAt" is managed by Prisma, not by SQL: it is left unchanged).
UPDATE "Caisse" SET "devise" = 'XOF' WHERE "devise" = 'FCFA';

-- 4. XOF only, enforced by the database (the default value stays 'XOF').
ALTER TABLE "Caisse" ADD CONSTRAINT "caisse_devise_xof_check" CHECK ("devise" = 'XOF');
