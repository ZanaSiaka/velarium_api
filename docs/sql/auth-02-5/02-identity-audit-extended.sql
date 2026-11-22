-- =================================================================================================
-- AUTH-02.5 — AUDIT D'IDENTITÉ COMPLÉMENTAIRE.             NON EXÉCUTÉ — AUTORISATION EXPLICITE REQUISE
-- Complète docs/sql/auth-02-3-4-identity-collision-audit.sql (à exécuter AVANT celui-ci).
-- Strictement en lecture seule (READ ONLY + ROLLBACK). Aucun email, nom ni hash affiché :
-- compteurs, identifiants opaques et empreintes md5 de l'identité canonique uniquement.
-- Note : une empreinte md5 d'email reste réversible par dictionnaire pour une adresse connue ;
-- les résultats sont confidentiels et ne doivent pas quitter l'opération autorisée.
-- =================================================================================================
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- A. AVANT migrations — formes d'email que la règle lower(btrim(email)) traite mal ou différemment
--    de la canonicalisation JavaScript (trim().toLowerCase()) : revue manuelle si > 0.
SELECT
  count(*) FILTER (WHERE octet_length("email") <> char_length("email"))          AS non_ascii_emails,
  count(*) FILTER (WHERE btrim("email") ~ '[[:space:]]')                         AS internal_whitespace,
  count(*) FILTER (WHERE "email" ~ '[[:cntrl:]]')                                AS control_characters,
  count(*) FILTER (WHERE "email" <> btrim("email"))                              AS surrounding_spaces,
  count(*) FILTER (WHERE "email" <> lower("email"))                              AS not_lowercase,
  count(*) FILTER (WHERE "email" <> lower(btrim("email")) AND active)            AS active_non_canonical
FROM "User";

-- B. AVANT migrations — comptes non canoniques actifs : identifiants seulement. La connexion AUTH-01
--    compare l'email EXACT : ces comptes ne sont pas affectés tant que la connexion reste inchangée,
--    mais ils le seront si la connexion passe à lower(btrim) (voir décision D-08).
SELECT "id", "role", "active" FROM "User" WHERE "email" <> lower(btrim("email")) ORDER BY "id";

ROLLBACK;

-- -------------------------------------------------------------------------------------------------
-- C. APRÈS migrations (tables AUTH-02 présentes) et avant chaque activation : invitations.
--    À exécuter séparément ; échoue proprement (table absente) si lancé avant les migrations.
-- -------------------------------------------------------------------------------------------------
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- C1. Plusieurs invitations PENDING pour une même identité (doit être 0 avant l'index unique partiel).
SELECT md5("emailCanonical") AS identity_fingerprint, count(*) AS pending, array_agg("id" ORDER BY "createdAt") AS invitation_ids
FROM "UserInvitation" WHERE "status" = 'PENDING'
GROUP BY "emailCanonical" HAVING count(*) > 1;

-- C2. Invitation PENDING alors qu'un compte existe déjà pour l'identité (l'activation la refusera).
SELECT i."id" AS invitation_id, i."createdAt", array_agg(u."id") AS existing_user_ids
FROM "UserInvitation" i JOIN "User" u ON lower(btrim(u."email")) = i."emailCanonical"
WHERE i."status" = 'PENDING'
GROUP BY i."id", i."createdAt";

-- C3. Invitations PENDING dont l'une des dates est dépassée (matérialisées EXPIRED par l'application).
SELECT count(*) AS pending_past_deadline FROM "UserInvitation"
WHERE "status" = 'PENDING' AND ("expiresAt" <= now() OR "provisionalExpiresAt" <= now());

ROLLBACK;
