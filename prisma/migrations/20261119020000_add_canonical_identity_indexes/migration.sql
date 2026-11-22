-- AUTH-02.6.1 (décision D-04) — unicité canonique des identités email. PRÉPARÉE, NON APPLIQUÉE.
--
-- Préconditions OBLIGATOIRES, juste avant l'application :
--   docs/sql/auth-02-5/08-canonical-index-preflight-readonly.sql sans aucune ligne d'arrêt
--   (0 collision lower(btrim(email)) entre comptes, 0 doublon PENDING, index absents).
--
-- Effets : deux index uniques, rien d'autre. Aucun INSERT/UPDATE/DELETE/DROP, aucun compte modifié,
-- aucun index existant touché ("User_email_key" reste en place : unicité exacte conservée).
--
-- Verrous : CREATE UNIQUE INDEX (non concurrent) prend un verrou SHARE sur la table : écritures
-- bloquées le temps de la construction (9 comptes, 0 invitation au prévol : quelques millisecondes).
-- lock_timeout : échec rapide plutôt qu'une attente derrière une transaction longue.
-- CONCURRENTLY n'est pas utilisé : interdit dans une transaction, et l'index doit rester versionné.
--
-- Prisma ne représente ni les index d'expression ni les index partiels : ces objets sont manuels.
-- Ne jamais utiliser `prisma db push` ; relire tout diff qui proposerait de les supprimer.

SET lock_timeout = '5s';

-- Une seule identité de compte par adresse canonique (même règle que canonicalInvitationEmail :
-- trim + minuscules). Protège contre les doublons de casse ou d'espaces et contre les courses entre
-- écrivains (activation d'invitation, seeds, SQL manuel). Utilisable par existingCanonicalUser()
-- et par la recherche de connexion canonique (même expression).
CREATE UNIQUE INDEX "User_email_canonical_key" ON "User" (lower(btrim("email")));

-- Une seule invitation PENDING par identité canonique. Création, renvoi et activation font passer
-- l'ancienne invitation à EXPIRED/REVOKED AVANT d'insérer la nouvelle dans la même transaction :
-- l'index (non différé) n'est pas violé par le flux normal ; une course résiduelle → P2002 → 409.
CREATE UNIQUE INDEX "UserInvitation_one_pending_per_email" ON "UserInvitation" ("emailCanonical") WHERE "status" = 'PENDING';

RESET lock_timeout;
