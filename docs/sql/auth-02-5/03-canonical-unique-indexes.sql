-- =================================================================================================
-- AUTH-02.5 — INDEX D'UNICITÉ CANONIQUE.                   NON EXÉCUTÉ — AUTORISATION EXPLICITE REQUISE
-- Préconditions OBLIGATOIRES :
--   * les trois migrations AUTH-02 appliquées ;
--   * audit 02 (sections A, B, C1) et audit AUTH-02.3.4 sans collision, ou chaque collision résolue
--     par une décision écrite (aucune suppression ni fusion automatique de compte) ;
--   * aucune écriture User en cours (fenêtre de maintenance courte).
-- =================================================================================================

-- -------------------------------------------------------------------------------------------------
-- OPTION RECOMMANDÉE (décision D-04) : une migration Prisma dédiée, versionnée avec les autres,
-- par exemple prisma/migrations/2026MMDD000000_add_canonical_identity_indexes/migration.sql :
-- "User" contient peu de lignes (cabinet) : un index NON concurrent bloque les écritures User
-- quelques millisecondes ; lock_timeout évite d'attendre derrière une transaction longue.
-- -------------------------------------------------------------------------------------------------
-- SET lock_timeout = '5s';
-- CREATE UNIQUE INDEX "User_email_canonical_key" ON "User" (lower(btrim("email")));
-- CREATE UNIQUE INDEX "UserInvitation_one_pending_per_email" ON "UserInvitation" ("emailCanonical") WHERE "status" = 'PENDING';
--
-- Compatibilité vérifiée statiquement :
--  * existingCanonicalUser() filtre sur lower(btrim("email")) = $1 → même expression, index utilisable ;
--  * create/resend/activation : l'ancienne PENDING est passée EXPIRED/REVOKED AVANT l'insertion
--    de la nouvelle dans la même transaction → l'index partiel (non différé) n'est pas violé ;
--  * une violation résiduelle produit P2002 → 409 contrôlé (invitationTransaction) ;
--  * Prisma ne représente pas ces index : les conserver dans l'historique de migrations et ne
--    jamais lancer `prisma db push` ni accepter un diff qui les supprimerait.

-- -------------------------------------------------------------------------------------------------
-- OPTION ALTERNATIVE : création CONCURRENTE (aucun blocage d'écriture, plus lente).
-- !! CREATE INDEX CONCURRENTLY est INTERDIT dans une transaction : exécuter CHAQUE instruction
-- !! seule, en autocommit (psql sans BEGIN), JAMAIS dans une migration Prisma.
-- !! L'index n'est alors PAS dans l'historique Prisma : le documenter dans un fichier de migration
-- !! marqué appliqué (`prisma migrate resolve --applied`) uniquement après vérification.
-- -------------------------------------------------------------------------------------------------
-- CREATE UNIQUE INDEX CONCURRENTLY "User_email_canonical_key" ON "User" (lower(btrim("email")));
-- CREATE UNIQUE INDEX CONCURRENTLY "UserInvitation_one_pending_per_email" ON "UserInvitation" ("emailCanonical") WHERE "status" = 'PENDING';

-- -------------------------------------------------------------------------------------------------
-- VÉRIFICATION (lecture seule) : les deux index doivent exister, être VALIDES et PRÊTS.
-- -------------------------------------------------------------------------------------------------
SELECT c.relname AS index_name, i.indisunique AS is_unique, i.indisvalid AS is_valid, i.indisready AS is_ready,
       pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relname IN ('User_email_canonical_key', 'UserInvitation_one_pending_per_email');

-- -------------------------------------------------------------------------------------------------
-- ÉCHEC D'UNE CRÉATION CONCURRENTE : PostgreSQL laisse un index INVALIDE (indisvalid = false) qui
-- ralentit les écritures sans garantir l'unicité. Procédure (après autorisation) :
--   1. identifier la cause (collision apparue entre l'audit et la création, timeout, annulation) ;
--   2. supprimer l'index invalide SANS bloquer les écritures :
-- DROP INDEX CONCURRENTLY IF EXISTS "User_email_canonical_key";
-- DROP INDEX CONCURRENTLY IF EXISTS "UserInvitation_one_pending_per_email";
--   3. relancer l'audit 02, résoudre la cause par décision écrite, recréer, revérifier.
-- Ne jamais « réparer » un index invalide par REINDEX tant que la collision n'est pas résolue.
-- -------------------------------------------------------------------------------------------------
