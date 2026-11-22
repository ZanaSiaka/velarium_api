-- =================================================================================================
-- AUTH-02.5 — PRÉVOL EN LECTURE SEULE.                     NON EXÉCUTÉ — AUTORISATION EXPLICITE REQUISE
-- Cible : d'abord une BRANCHE Neon de répétition (copie), jamais directement la production.
-- Effet : aucun. Transaction READ ONLY terminée par ROLLBACK. Aucune donnée personnelle affichée
-- (pas d'email, de nom ni de hash) : uniquement des noms d'objets, des compteurs et des statuts.
-- Usage : psql "<URL de la branche>" -f 01-preflight-readonly.sql
-- =================================================================================================
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- 1. Serveur : PostgreSQL >= 13 attendu (ALTER TYPE ... ADD VALUE en transaction : >= 12 ;
--    gen_random_uuid() natif : >= 13, utilisé par les procédures 04/05).
SELECT current_setting('server_version') AS server_version,
       current_setting('server_version_num')::int >= 130000 AS version_ok,
       current_database() AS database,
       current_user AS role;

-- 2. Historique Prisma : toutes les migrations antérieures à AUTH-02 doivent être appliquées,
--    aucune ne doit être en échec, et les trois migrations AUTH-02 doivent être ABSENTES.
SELECT migration_name, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back, applied_steps_count
FROM "_prisma_migrations" ORDER BY started_at;

SELECT migration_name AS failed_or_unfinished
FROM "_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL;

SELECT migration_name AS auth02_already_recorded
FROM "_prisma_migrations"
WHERE migration_name IN ('20261117000000_add_invitation_foundations',
                         '20261119000000_add_invitation_delivery_outbox',
                         '20261119010000_add_user_administration_events');

-- 3. Aucun objet AUTH-02 ne doit déjà exister (sinon : conflit de noms, ARRÊT).
SELECT table_name AS conflicting_table FROM information_schema.tables
WHERE table_schema = current_schema()
  AND table_name IN ('InvitationAuthority', 'InvitationDelegation', 'UserInvitation', 'InvitationSecurityEvent', 'InvitationDelivery');

SELECT typname AS conflicting_type FROM pg_type
WHERE typname IN ('UserInvitationStatus', 'InvitationSecurityAction', 'InvitationDeliveryStatus');

SELECT c.relname AS conflicting_index FROM pg_class c
WHERE c.relkind = 'i' AND c.relname IN ('User_email_canonical_key', 'UserInvitation_one_pending_per_email');

-- 4. Prérequis : enum "Role" existant avec exactement les 7 valeurs attendues par le code.
SELECT array_agg(e ORDER BY e) AS role_values FROM unnest(enum_range(NULL::"Role")) AS e;

-- 5. Table "User" : volume (durée des verrous), index existants, index invalides éventuels.
SELECT count(*) AS users_total, count(*) FILTER (WHERE active) AS users_active,
       count(*) FILTER (WHERE active AND role = 'AVOCAT') AS active_avocats
FROM "User";
SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'User';
SELECT c.relname AS invalid_index FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE NOT i.indisvalid;

-- 6. Transactions longues susceptibles de bloquer les verrous des migrations (à relancer juste avant).
SELECT count(*) AS long_transactions
FROM pg_stat_activity
WHERE state <> 'idle' AND xact_start < now() - interval '1 minute' AND pid <> pg_backend_pid();

ROLLBACK;
