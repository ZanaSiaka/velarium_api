-- PERM-05.1 — the sanctions search uses the PERSISTENT rate limiter (table "AuthRateLimitHit"), shared by every API instance,
-- instead of a process-local counter. Additive only: two enum values, never used in this migration.
ALTER TYPE "AuthRateLimitScope" ADD VALUE 'SANCTION_SEARCH_ACCOUNT';
ALTER TYPE "AuthRateLimitScope" ADD VALUE 'SANCTION_SEARCH_IP';
