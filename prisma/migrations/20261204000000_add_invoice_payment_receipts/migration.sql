-- DEV-05 — Receipts for invoice settlements (partial or full).
-- Additive and backward compatible: one enum value, no column, no table rewrite, NO backfill: payments recorded
-- before this migration keep having no receipt. A receipt is issued by the payment transaction itself; the
-- existing unique index on "RecuEncaissement"."mouvementFinanceId" (one movement = one receipt) together with the
-- deterministic payment / movement id makes "one payment = one receipt" structural.
ALTER TYPE "TypeRecuEncaissement" ADD VALUE 'PAIEMENT_FACTURE';
