-- =================================================================================================
-- AUTH-02.5 — VÉRIFICATION APRÈS MIGRATIONS (lecture seule).  NON EXÉCUTÉ — AUTORISATION REQUISE
-- À exécuter immédiatement après `prisma migrate deploy` sur la cible (branche de répétition d'abord).
-- Chaque requête indique le résultat attendu ; tout écart = ARRÊT et analyse (runbook §5).
-- =================================================================================================
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- 1. Historique : les 3 migrations AUTH-02 terminées, aucune en échec.            Attendu : 3 lignes finished=true
SELECT migration_name, finished_at IS NOT NULL AS finished, rolled_back_at IS NULL AS not_rolled_back
FROM "_prisma_migrations" WHERE migration_name LIKE '202611%invitation%' OR migration_name LIKE '202611%user_administration%';
SELECT count(*) AS failed_migrations FROM "_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL;  -- Attendu : 0

-- 2. Tables créées et VIDES (aucun envoi, aucune autorité n'est créé par les migrations).          Attendu : 0 partout
SELECT (SELECT count(*) FROM "InvitationAuthority")     AS authority_rows,
       (SELECT count(*) FROM "InvitationDelegation")    AS delegation_rows,
       (SELECT count(*) FROM "UserInvitation")          AS invitation_rows,
       (SELECT count(*) FROM "InvitationSecurityEvent") AS event_rows,
       (SELECT count(*) FROM "InvitationDelivery")      AS delivery_rows;

-- 3. Enums.                                                                         Attendu : 4 / 13 / 5 valeurs
SELECT 'UserInvitationStatus' AS enum, array_agg(e::text ORDER BY e) FROM unnest(enum_range(NULL::"UserInvitationStatus")) e
UNION ALL SELECT 'InvitationSecurityAction', array_agg(e::text ORDER BY e) FROM unnest(enum_range(NULL::"InvitationSecurityAction")) e
UNION ALL SELECT 'InvitationDeliveryStatus', array_agg(e::text ORDER BY e) FROM unnest(enum_range(NULL::"InvitationDeliveryStatus")) e;

-- 4. Contraintes CHECK manuelles (invisibles pour Prisma).                         Attendu : 11 lignes, toutes validées
SELECT conrelid::regclass AS table_name, conname, convalidated
FROM pg_constraint
WHERE contype = 'c' AND conname IN (
  'InvitationAuthority_singleton_check', 'InvitationDelegation_scope_check', 'UserInvitation_dates_and_secrets_check',
  'UserInvitation_status_fields_check', 'InvitationSecurityEvent_actor_check', 'InvitationDelivery_counters_check',
  'InvitationDelivery_payload_check', 'InvitationDelivery_lease_check', 'InvitationDelivery_submission_check',
  'InvitationDelivery_status_check', 'InvitationSecurityEvent_user_admin_check')
ORDER BY 1, 2;

-- 5. Clés étrangères : toutes RESTRICT à la suppression (aucune cascade).           Attendu : confdeltype = 'r' partout
SELECT conrelid::regclass AS table_name, conname, confrelid::regclass AS references, confdeltype
FROM pg_constraint
WHERE contype = 'f' AND conrelid::regclass::text IN ('"InvitationAuthority"', '"InvitationDelegation"', '"UserInvitation"', '"InvitationSecurityEvent"', '"InvitationDelivery"')
ORDER BY 1, 2;

-- 6. Index uniques et index partiel manuel, tous valides.                          Attendu : is_valid = true
SELECT c.relname AS index_name, i.indisunique, i.indisvalid AS is_valid
FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relname IN ('InvitationAuthority_principalUserId_key', 'UserInvitation_tokenHash_key',
                    'InvitationDelegation_one_current_per_delegate', 'InvitationDelivery_invitationId_key',
                    'InvitationDelivery_deliveryKey_key');
SELECT c.relname AS invalid_index FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE NOT i.indisvalid;  -- Attendu : 0

-- 7. Aucune table existante modifiée : comptes inchangés (comparer aux valeurs du prévol 01 §5).
SELECT count(*) AS users_total, count(*) FILTER (WHERE active) AS users_active FROM "User";

-- 8. Aucun trigger sur les nouvelles tables.                                       Attendu : 0
SELECT count(*) AS triggers FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
WHERE NOT t.tgisinternal AND c.relname IN ('InvitationAuthority', 'InvitationDelegation', 'UserInvitation', 'InvitationSecurityEvent', 'InvitationDelivery');

ROLLBACK;
