-- FINANCE F04.4 — new cancellation target: invoice payment.
-- Step 1/2, alone in its own migration (own transaction): PostgreSQL does not allow a value added
-- by ALTER TYPE ... ADD VALUE to be used in the transaction that adds it. Step 2 uses it.
-- Additive only: no existing row is read, updated or deleted.
ALTER TYPE "CibleAnnulation" ADD VALUE 'PAIEMENT';
