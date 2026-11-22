-- AUTH-02.3.4 — identity collision audit. PREPARED, NOT EXECUTED.
-- Run ONLY after explicit authorization, on a restorable copy first, by an authorized operator.
-- Strictly READ ONLY: the transaction is declared READ ONLY and ends with ROLLBACK.
-- Output contains COUNTS and opaque ids only: no email address, name or hash is selected.
-- Canonical rule (single rule, shared with invitations and seeds): lower(btrim(email)).

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- 1. Summary.
SELECT count(*)                                            AS users_total,
       count(DISTINCT lower(btrim("email")))               AS canonical_identities,
       count(*) FILTER (WHERE "email" <> btrim("email"))   AS emails_with_surrounding_spaces,
       count(*) FILTER (WHERE "email" <> lower("email"))   AS emails_with_uppercase
FROM "User";

-- 2. Colliding groups (same canonical identity): ids and flags only, for manual qualification.
SELECT md5(lower(btrim("email")))                 AS identity_fingerprint,
       count(*)                                    AS accounts,
       array_agg("id" ORDER BY "createdAt")        AS user_ids,
       array_agg("active" ORDER BY "createdAt")    AS active_flags,
       array_agg("role" ORDER BY "createdAt")      AS roles
FROM "User"
GROUP BY lower(btrim("email"))
HAVING count(*) > 1
ORDER BY accounts DESC;

ROLLBACK;

-- ---------------------------------------------------------------------------------------------
-- PROPOSALS — NOT a migration, NOT executed. To turn into reviewed migrations only if query 2
-- returns ZERO rows (or after each collision has been resolved by an authorized decision).
-- No existing email is rewritten by these proposals.
--
-- a) One account per canonical identity (protects against case/space duplicates and races between
--    any remaining writer and invitation activation). CONCURRENTLY cannot run inside a transaction:
--    apply as a dedicated, manually supervised step, not inside a transactional Prisma migration.
-- CREATE UNIQUE INDEX CONCURRENTLY "User_email_canonical_key" ON "User" (lower(btrim("email")));
--
-- b) One PENDING invitation per canonical identity (already proposed in AUTH-02.1).
-- CREATE UNIQUE INDEX "UserInvitation_one_pending_per_email"
--   ON "UserInvitation" ("emailCanonical") WHERE "status" = 'PENDING';
