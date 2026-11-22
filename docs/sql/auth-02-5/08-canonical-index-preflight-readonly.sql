-- =================================================================================================
-- AUTH-02.6.1 — PRÉVOL DES INDEX CANONIQUES (D-04).          LECTURE SEULE — AUTORISATION REQUISE
-- À exécuter juste avant la migration 20261119020000_add_canonical_identity_indexes.
-- Toute ligne dans les sections 3, 4, 5 ou 7 = ARRÊT (collision ou conflit de nom).
-- Aucune donnée personnelle : compteurs, identifiants opaques, empreintes md5. READ ONLY + ROLLBACK.
-- =================================================================================================
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- 1. Index et contraintes actuels de "User" et "UserInvitation" (doivent rester intacts).
SELECT t.relname AS table_name, c.relname AS index_name, i.indisunique AS is_unique, i.indisvalid AS is_valid,
       pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid
WHERE t.relnamespace = 'public'::regnamespace AND t.relname IN ('User', 'UserInvitation')
ORDER BY 1, 2;

SELECT conrelid::regclass AS table_name, conname, contype
FROM pg_constraint
WHERE conrelid IN ('"User"'::regclass, '"UserInvitation"'::regclass)
ORDER BY 1, 2;

-- 2. Volumes.
SELECT (SELECT count(*) FROM "User") AS users_total,
       (SELECT count(DISTINCT lower(btrim("email"))) FROM "User") AS user_canonical_identities,
       (SELECT count(*) FROM "UserInvitation") AS invitations_total;

-- 3. Collisions canoniques entre comptes (ARRÊT si au moins une ligne).
SELECT md5(lower(btrim("email"))) AS identity_fingerprint, count(*) AS accounts, array_agg("id" ORDER BY "createdAt") AS user_ids
FROM "User" GROUP BY lower(btrim("email")) HAVING count(*) > 1;

-- 4. Invitations PENDING multiples pour une même identité (ARRÊT si au moins une ligne).
SELECT md5("emailCanonical") AS identity_fingerprint, count(*) AS pending
FROM "UserInvitation" WHERE "status" = 'PENDING' GROUP BY "emailCanonical" HAVING count(*) > 1;

-- 5. emailCanonical non conforme à la règle lower(btrim(email)) (ARRÊT si au moins une ligne).
SELECT "id" FROM "UserInvitation" WHERE "emailCanonical" <> lower(btrim("email"));

-- 6. Invitations par statut, et invitations PENDING visant une identité déjà dotée d'un compte.
SELECT "status", count(*) FROM "UserInvitation" GROUP BY "status" ORDER BY 1;
SELECT count(*) AS pending_with_existing_account
FROM "UserInvitation" i WHERE i."status" = 'PENDING'
  AND EXISTS (SELECT 1 FROM "User" u WHERE lower(btrim(u."email")) = i."emailCanonical");

-- 7. Les index à créer ne doivent pas déjà exister (ARRÊT si au moins une ligne).
SELECT relname AS already_existing FROM pg_class
WHERE relkind = 'i' AND relname IN ('User_email_canonical_key', 'UserInvitation_one_pending_per_email');

-- 8. Transactions longues pouvant retarder le verrou SHARE de la création d'index sur "User".
SELECT count(*) AS long_transactions FROM pg_stat_activity
WHERE state <> 'idle' AND xact_start < now() - interval '1 minute' AND pid <> pg_backend_pid();

ROLLBACK;
