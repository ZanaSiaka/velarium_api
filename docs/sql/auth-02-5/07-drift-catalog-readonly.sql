-- =================================================================================================
-- AUTH-02.6 / phase 2B — INVENTAIRE DU CATALOGUE (dérive).   LECTURE SEULE — AUTORISATION REQUISE
-- Liste les objets que Prisma ne représente pas, ou ne compare pas : contraintes CHECK, index
-- partiels ou d'expression, triggers, fonctions, vues, extensions, et index hors convention.
-- Aucune donnée métier affichée : noms d'objets et définitions uniquement. READ ONLY + ROLLBACK.
-- =================================================================================================
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- 1. Contraintes CHECK du schéma public (Prisma ne les génère pas : toute ligne = SQL manuel).
SELECT conrelid::regclass AS table_name, conname, convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE contype = 'c' AND connamespace = 'public'::regnamespace
ORDER BY 1, 2;

-- 2. Index partiels (WHERE) ou d'expression (Prisma ne génère ni l'un ni l'autre).
SELECT c.relname AS index_name, t.relname AS table_name, i.indisunique AS is_unique,
       i.indpred IS NOT NULL AS is_partial, i.indexprs IS NOT NULL AS is_expression, pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_class t ON t.oid = i.indrelid
WHERE t.relnamespace = 'public'::regnamespace AND (i.indpred IS NOT NULL OR i.indexprs IS NOT NULL)
ORDER BY 2, 1;

-- 3. Index dont le nom ne suit pas la convention Prisma (<Table>_pkey, _key, _idx, _fkey).
SELECT c.relname AS index_name, t.relname AS table_name, pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_class t ON t.oid = i.indrelid
WHERE t.relnamespace = 'public'::regnamespace AND t.relname <> '_prisma_migrations'
  AND c.relname !~ '(_pkey|_key|_idx)$'
ORDER BY 2, 1;

-- 4. Triggers utilisateur.
SELECT c.relname AS table_name, t.tgname AS trigger_name, pg_get_triggerdef(t.oid) AS definition
FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace
ORDER BY 1, 2;

-- 5. Fonctions et procédures du schéma public (hors extensions).
SELECT p.proname AS routine, pg_get_function_identity_arguments(p.oid) AS arguments, p.prokind AS kind
FROM pg_proc p
WHERE p.pronamespace = 'public'::regnamespace
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
ORDER BY 1;

-- 6. Vues et vues matérialisées.
SELECT schemaname, viewname AS name, 'view' AS kind FROM pg_views WHERE schemaname = 'public'
UNION ALL
SELECT schemaname, matviewname, 'materialized view' FROM pg_matviews WHERE schemaname = 'public'
ORDER BY 1, 2;

-- 7. Extensions installées (pgcrypto, etc.).
SELECT extname, extversion FROM pg_extension ORDER BY 1;

-- 8. Tables du schéma public : nombre et liste (comparaison avec le schéma Prisma).
SELECT count(*) AS public_tables FROM pg_tables WHERE schemaname = 'public';
SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1;

-- 9. Autres schémas non système (objets hors « public »).
SELECT nspname AS schema_name FROM pg_namespace
WHERE nspname NOT IN ('public', 'information_schema') AND nspname NOT LIKE 'pg\_%'
ORDER BY 1;

ROLLBACK;
