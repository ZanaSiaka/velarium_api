# DEV-01.6d.3a — Préparation du retrait définitif des colonnes TOTP

| | |
|---|---|
| Date | 1er décembre 2026 |
| Backend | `velarium_api`, branche `BahLeroux5`, HEAD `d7cd038ea5a60c1f9cd95d309eecfcd7910bbd1c` (aucun commit dans ce lot) |
| Frontend | `velarium_front`, branche `BahLeroux6`, HEAD `25bb41c3a79d1286179d22e625b6c013cf4ce080` (**aucune modification**) |
| Neon | Lecture seule exclusivement ; **aucune migration appliquée** |
| Portée | Schéma, migration, client isolé, tests. **Pas** d'application sur Neon (DEV-01.6d.3b, puis lot dédié) |

---

## 1. État Git initial

| | Backend | Frontend |
|---|---|---|
| Branche / HEAD | `BahLeroux5` / `d7cd038` (conforme) | `BahLeroux6` / `25bb41c` (conforme) |
| Arbre de travail | propre | propre, hormis `docs/ui-02-1-recette-auth-navigation-dashboard.md` (non suivi, 33 529 octets, inchangé depuis le 27 novembre 2026, **intact**) |

**Processus actifs** :

| Rôle | Processus | Port / mémoire |
|---|---|---|
| Backend | `npm run start` → `nest start --watch` (PID 25856) → application `dist/src/main` (PID 26300) | 2026 |
| Front | `next dev` (PID 26224) | 3000 |
| Second superviseur Nest (11 h 42, sans application active) | — | environ 2,6 Go |

- Le second superviseur était **déjà arrêté** quand l'arrêt a été autorisé : je n'ai donc rien arrêté.
- **Client Prisma utilisé par le backend actif** : `generated/prisma` (daté du 30 novembre 2026, ancien client, avec les champs TOTP), compilé dans `dist/generated` puis chargé en mémoire. Il n'a **pas** été modifié par ce lot.
- **Autres consommateurs connus de la base** : le worker d'invitations (`invitation-delivery-worker.main.ts`, processus séparé qui utilise le même client), les scripts `scripts/finance-*.ts` et `prisma/seed-user.ts`. Au moment de l'audit, aucune autre connexion n'était ouverte sur la base Neon (`pg_stat_activity`).
- **Configuration Prisma** : générateur `prisma-client`, sortie `../generated/prisma` (ignorée par Git : `/generated/prisma`) ; `prisma.config.ts` charge `.env`. Scripts : `postinstall: prisma generate`, `build: prisma generate && nest build`.

## 2. Audit des références historiques

Termes recherchés : `twoFactorEnabled`, `twoFactorSecret`, `enable2FA`, `disable2FA`, `Enable2fa`, `enableTwoFactor`, `disableTwoFactor`, `TOTP`, `otplib`, `qrcode`, `QRCode`.

| Nature | Backend | Frontend |
|---|---|---|
| Code de production | **Aucun usage**. Il ne reste que des commentaires (`auth.controller.ts`, `auth.service.ts`, `users.service.ts`) et la liste des champs interdits `FORBIDDEN_USER_RESPONSE_FIELDS` (`user-response.contract.ts`, défensive, conservée) | **Aucun usage** : commentaires (`compte/securite`) ; `startOtpLogin` est un faux positif (« tOtp ») |
| Tests et fixtures | `test/auth-dev01-2-integration.pg.ts` (liste des colonnes de `User`), `test/auth-dev01-4-http.pg.ts` (lecture des deux colonnes), `test/auth-dev01-6d2-http.pg.ts` (marqueur TOTP écrit en base locale). **Adaptés** (§8) | Libellés et assertions d'absence (`dev-01-5-2fa.cjs`, `ui-01-9.cjs`…) : inchangés, toujours valides |
| Scripts | Aucun | — |
| Client Prisma généré | `generated/prisma` du dépôt : 4 fichiers (ancien client, artefact non suivi). Le nouveau client isolé : 0 | — |
| Schéma | `prisma/schema.prisma` (2 champs, **retirés**) ; `prisma/schema.prisma.backup` (copie historique suivie depuis `31c9af8`, **non modifiée**) | — |
| Migrations historiques | `20260713021625_init` (création des colonnes) ; `20261130000000_add_login_otp_foundations` (commentaire). **Non modifiées** | — |
| Documentation historique | `docs/auth-*`, `docs/dev-01-*` : **non modifiée** | `docs/dev-01-5-…`, `docs/ui-02-0-…` : **non modifiée** |
| Dépendances | `otplib` et `qrcode` absents du lockfile (retirés en DEV-01.6d.2) | Aucune |

**Aucune dépendance bloquante côté front.** Aucun fichier front n'a été modifié.

## 3. Audit Neon (lecture seule)

Requêtes exécutées dans une transaction `BEGIN READ ONLY` (`transaction_read_only = on`) puis `ROLLBACK`. Aucune valeur de secret, adresse ou identifiant n'a été affiché.

| Mesure | Valeur |
|---|---|
| Migrations | 31 appliquées, 0 inachevée, 0 annulée ; dernière `20261130000000_add_login_otp_foundations` |
| Table | `public."User"` |
| `twoFactorEnabled` | attnum 7, `boolean`, **NOT NULL**, défaut `false` |
| `twoFactorSecret` | attnum 8, `text`, nullable, sans défaut |
| Colonnes de `User` | `id, name, email, passwordHash, role, image, twoFactorEnabled, twoFactorSecret, createdAt, updatedAt, active` |
| Utilisateurs | 10 (9 actifs) |
| `twoFactorEnabled = true` | **0** (0 actif) |
| `twoFactorSecret` non nul | **1** (sur un compte où `twoFactorEnabled` vaut `false` : configuration jamais activée ; valeur non affichée) |
| Sessions OTP | 11 au total, **2 actives**, 9 révoquées, 0 expirée ; expiration la plus tardive le 8 décembre 2026 à 11:47 UTC |
| `LoginChallenge` | 12 (11 consommés, 1 révoqué) |
| `AuthSession` / `AuthSecurityEvent` / `AuthRateLimitHit` | 11 / 83 / 27 |
| Connexions ouvertes par d'autres clients | 0 |

**Aucun compte n'utilise réellement le TOTP. Aucun blocage.**

## 4. Dépendances SQL identifiées

| Objet | Résultat |
|---|---|
| `pg_depend` sur les deux colonnes | 2 dépendances **automatiques** (`deptype = 'a'`) : le défaut de `twoFactorEnabled` (`pg_attrdef`) et la contrainte `User_twoFactorEnabled_not_null` (`pg_constraint`, type `n`). Elles sont supprimées avec la colonne, **sans `CASCADE`** |
| Index | Aucun |
| Autres contraintes (unique, clé étrangère, check) | Aucune |
| Vues, vues matérialisées, règles | Aucune |
| Fonctions | Aucune (recherche dans `prosrc`) |
| Triggers sur `User` | Aucun |
| Politiques RLS, statistiques étendues, publications | Aucune |

**Aucune dépendance SQL inattendue.**

## 5. Matrice de compatibilité Prisma

Prisma génère toujours des listes de colonnes **explicites**, jamais `SELECT *`. Une lecture de `User` sans `select` liste donc **toutes** les colonnes connues du client.

| Cas | Client | Schéma PostgreSQL | Compatible | Analyse |
|---|---|---|---|---|
| **A** | ancien | ancien | **Oui** | État actuel en production locale |
| **B** | nouveau | ancien | **Oui** | Le nouveau client ne lit ni n'écrit jamais les deux colonnes. À l'insertion (`user.create` lors de l'activation d'invitation, seed), `twoFactorEnabled` prend son défaut `false` et `twoFactorSecret` vaut `NULL`. Les SQL bruts sur `User` (`SELECT "id" …`) n'y touchent pas |
| **C** | nouveau | nouveau | **Oui** | Cible |
| **D** | ancien | nouveau | **NON** | Toute lecture ou écriture de `User` sans `select` explicite liste `"twoFactorEnabled"` et `"twoFactorSecret"` : PostgreSQL répond **42703 (colonne inexistante)**. Sont concernés la connexion (`findLoginUser`, `verifyCredentials`), `me`, le changement de mot de passe, `two-factor-login.service` (`findUniqueOrThrow`), les contrôles des modules Dossiers et Tâches, `users.service.updateProfile` (ancien code), le worker d'invitations et les scripts. L'échec reste **fermé** (erreur 503/500, aucune session, aucun contournement), mais le service est **indisponible** |

**Conséquences pour le plan de migration** :
1. Avant d'appliquer la migration, **tous** les processus qui interrogent la base doivent tourner avec le **nouveau** client (cas B) : API, worker d'invitations, scripts, ainsi que tout processus `nest --watch` ou `next` qui embarque l'API.
2. Régénérer le client **ne met pas à jour un processus Node déjà démarré** : le client est chargé en mémoire au démarrage. Il faut un **redémarrage complet** de chaque processus, puis vérifier qu'aucun ancien processus ne reste connecté (`pg_stat_activity` et liste des processus).
3. Ordre imposé : nouveau client partout (B) → vérification → migration (C). Jamais l'inverse (D).

## 6. Modifications du schéma

`prisma/schema.prisma`, modèle `User` : retrait **exclusif** de deux champs (4 lignes : 2 champs et 2 lignes vides).

```diff
   image String?
-
-  twoFactorEnabled Boolean @default(false)
-
-  twoFactorSecret String?

   createdAt DateTime @default(now())
```

Aucun autre champ, modèle, enum, index, relation ou contrainte n'est modifié. `prisma validate` : **valide**. Fins de ligne CRLF préservées.

## 7. Contenu exact de la migration SQL

`prisma/migrations/20261201000000_remove_legacy_totp_fields/migration.sql`. Le nom suit la convention `AAAAMMJJhhmmss_nom` et se place après `20261130000000_…`. Fichier en **LF**, 671 octets, sans BOM, SHA-256 `5c0e1381b7aae457f90110f4978ac657a19e2b6281aa6f6288361a4bfd1db49c`.

```sql
-- DEV-01.6d.3a — Removal of the historical TOTP columns of "User" (DEV-01.6d.2 removed every use).
-- Exclusively these two columns: no other table, column, index, constraint or data is touched.
-- No CASCADE and no IF EXISTS: an unexpected schema divergence must fail loudly, never be masked.
-- Dependent objects verified on Neon (read-only audit): only the column default and the NOT NULL
-- constraint "User_twoFactorEnabled_not_null" (automatic dependencies, dropped with their column).
-- IRREVERSIBLE for the values: re-creating the columns would NOT restore the former values.

ALTER TABLE "User" DROP COLUMN "twoFactorEnabled",
DROP COLUMN "twoFactorSecret";
```

**Méthode retenue : rédaction manuelle**, sur le modèle du SQL que Prisma produit pour un retrait de colonnes (`ALTER TABLE … DROP COLUMN …, DROP COLUMN …;`). Les noms SQL réels ont été vérifiés sur Neon (`public."User"`, `"twoFactorEnabled"`, `"twoFactorSecret"`).

- La génération par `prisma migrate diff --from-schema … --to-schema …` a été tentée dans un répertoire isolé sans datasource. Prisma 7.8 n'y produit **aucune sortie**, y compris sur un cas témoin (`--from-empty`) : la méthode n'est donc pas fiable ici (anomalie A-3).
- **La conformité sera prouvée en DEV-01.6d.3b** : sur un cluster jetable, `migrate deploy` (32 migrations) puis `migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` doit répondre « No difference detected ». C'est le contrôle de dérive déjà intégré au runner du projet.
- Pourquoi LF : l'index Git stocke les migrations en LF. Écrire le fichier en LF dès maintenant évite l'écart de somme de contrôle déjà observé sur deux anciennes migrations appliquées depuis un arbre CRLF (recommandation `.gitattributes`, A-4).

## 8. Fichiers modifiés et créés

| Fichier | Nature |
|---|---|
| `prisma/schema.prisma` | Modifié : 2 champs retirés |
| `prisma/migrations/20261201000000_remove_legacy_totp_fields/migration.sql` | **Créé** |
| `test/auth-dev01-2-integration.pg.ts` | Liste attendue des colonnes de `User` sans les colonnes TOTP |
| `test/auth-dev01-4-http.pg.ts` | « Aucune écriture TOTP » remplacé par : aucun champ TOTP dans le client (`Prisma.UserScalarFieldEnum`), aucune colonne TOTP en base (`information_schema`) |
| `test/auth-dev01-6d2-http.pg.ts` | Le marqueur TOTP stocké en base est retiré du test de contrat (colonne inexistante) ; le hash du mot de passe reste le marqueur sensible |
| `docs/dev-01-6d-3a-preparation-retrait-colonnes-totp.md` | Ce rapport |

Aucune modification : code de production, frontend, `proxy.ts`, fichiers `.env`, Finance, migrations historiques, documentation historique.

## 9. Résultats de génération Prisma

- **Espace isolé** `%TEMP%\velarium-6d3a\ws` : copie de `src`, `test`, `prisma`, `scripts` et des fichiers de configuration, **sans `.env*`, `dist`, `generated`** ; `node_modules` relié par jonction.
- `prisma generate` : « Generated Prisma Client (7.8.0) to ./generated/prisma », dans l'espace isolé. Le `generated/` du dépôt, utilisé par le backend actif, est **inchangé**.

| Vérification | Résultat |
|---|---|
| Champs TOTP dans le nouveau client | **0** (contre 4 fichiers dans l'ancien) |
| `UserScalarFieldEnum` | `id, name, email, passwordHash, role, image, createdAt, updatedAt, active` |
| Modèles | **42/42 identiques** en nombre ; seul `User.ts` diffère, et uniquement par les lignes `twoFactor*` et la liste `UserOmit` |
| `enums.ts` | identique |
| Modèles de sécurité OTP (`LoginChallenge`, `AuthSession`, `AuthSecurityEvent`, `AuthRateLimitHit`) | présents |
| Relations et types métier (`UserInvitation`, `Dossier`, `Facture`…) | présents, sans autre différence |
| Autres différences dans `internal/` | Uniquement les blocs encodés du schéma embarqué (`inlineSchema`, `runtimeDataModel`, `graph`) |
| Liste blanche des réponses utilisateur | Incluse dans les champs du nouveau client |

## 10. Résultats des contrôles statiques

Tous les contrôles ont été exécutés séquentiellement, avec le **nouveau** client, dans l'espace isolé.

| Contrôle | Résultat |
|---|---|
| `prisma validate` | Valide |
| TypeScript (`tsc --noEmit`, `src` + `test`) | **1 seule erreur, historique** : `sanctions-storage.spec.ts(33,54)` (fichier Jest, déjà présente sur HEAD). **Aucune erreur liée aux champs retirés** |
| Build isolé (`tsc -p tsconfig.build.json`, sortie dans l'espace isolé) | **OK**. Plus aucune référence aux champs ; les seules occurrences de « twoFactor » sont la propriété `this.twoFactor` (service OTP) et la liste des champs interdits |
| Tests unitaires (`auth-dev01-2-otp`, `auth-dev01-3-brevo-otp`, `auth-dev01-3-invitation-transport`, `auth-dev01-4-policy`, `finance-*.test.ts`) | **155/155**. Un premier passage a échoué (2 tests Finance) parce que `scripts/`, que ces tests parcourent, manquait dans l'espace isolé ; une fois le dossier copié, tout passe |
| Contrats de réponse utilisateur | Le test « liste blanche explicite » passe ; la liste blanche est incluse dans les champs du nouveau client |
| Références résiduelles | Conformes au §2 |
| ESLint ciblé (lignes modifiées) | 7 écarts de style dans les tests (Prettier, `no-unsafe-*`, `no-floating-promises`), identiques au style des suites existantes ; aucun dans `src` |
| `git diff --check` | Propre |

**Non exécuté dans ce lot, conformément aux consignes** : la recette PostgreSQL complète, réservée à DEV-01.6d.3b. TECH-04 et l'erreur historique du fichier Jest restent documentés et non corrigés.

## 11. Protocole de validation PostgreSQL isolée (DEV-01.6d.3b)

Exclusivement sur des clusters PostgreSQL 18 locaux jetables (runner du projet), avec Brevo simulé et des secrets aléatoires. Jamais Neon.

1. **Avant migration** : `migrate deploy` des **31** migrations historiques sur un cluster jetable (copie du répertoire `migrations` sans la 32e).
2. **Jeu de données représentatif**, créé avec l'**ancien** client (code `d7cd038` avec le client du 30 novembre) :
   - au moins 10 utilisateurs (rôles variés, un inactif), **dont un avec une valeur TOTP fictive résiduelle** (`twoFactorEnabled = true`, `twoFactorSecret = 'FICTIF-…'`) ;
   - des sessions OTP actives et révoquées, des challenges, des événements de sécurité, des limitations de débit ;
   - des invitations, ainsi que des dossiers et des données Finance (provisions, factures, imputations).
3. **Empreinte avant** : sauvegarde du nombre de lignes par table et d'un hachage par ligne de `User`, calculé sur toutes les colonnes **hors** TOTP. Idem pour `AuthSession`, `LoginChallenge`, `AuthSecurityEvent` et les tables métier.
4. **Cas B** : le **nouveau** client sur l'**ancien** schéma. Connexion OTP, renvoi, expiration, révocation, invitations et réponses utilisateur doivent fonctionner ; la création d'un utilisateur doit donner `twoFactorEnabled = false` et `twoFactorSecret = NULL`.
5. **Application de la 32e migration** (`migrate deploy`), puis `migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` : « No difference detected ».
6. **Empreinte après** :
   - colonnes TOTP absentes ;
   - **hachages par ligne de `User` identiques** (la valeur fictive a disparu, rien d'autre n'a changé) ;
   - nombres de lignes identiques partout ;
   - contraintes et index de `User` inchangés (en dehors de la contrainte NOT NULL de la colonne supprimée).
7. **Cas C** : les sessions OTP créées **avant** la migration restent valides (`/auth/me` en 200) ; les révoquées restent refusées ; un ancien JWT sans `sid` reçoit 401 `OTP_AUTHENTICATION_REQUIRED`.
8. **Suites** :
   - `auth-dev01-2-integration`, `auth-dev01-3-delivery`, `auth-dev01-4-http` (connexion, renvoi et ancien code, expiration, rejeu, limitations, attestation, révocations, désactivation, changement et réinitialisation du mot de passe) ;
   - `auth-dev01-5-bff-http` (LIVE front) et `auth-dev01-6d2-http` (contrats, invitation et activation sans session, Google Calendar, TOTP absent, compatibilité HEAD) ;
   - les 17 suites Finance PostgreSQL (TECH-04 attendu, préexistant) et les tests front (Dossiers, Finance).
9. **Cas D (démonstration)** : l'**ancien** client sur le **nouveau** schéma doit échouer en erreur explicite (42703), sans session ni contournement. Cela justifie l'ordre de déploiement du §12.
10. Nettoyage : clusters supprimés (contrôlé par le runner).

## 12. Plan prévisionnel de migration Neon (lot ultérieur, autorisation explicite requise)

1. **Sauvegarde** : nouvelle branche de sauvegarde Neon depuis `main`, juste avant l'opération. Nom et heure consignés, branche conservée.
2. Audit en lecture seule identique au §3 : 31 migrations, 0 compte TOTP actif, aucune dépendance nouvelle. **S'arrêter** à la moindre divergence.
3. Commit du lot validé : schéma, migration et tests.
4. **Nouveau client partout** (cas B) : `prisma generate`, puis **redémarrage complet** de l'API, du worker d'invitations et de tout autre processus ou script. Vérifier que plus aucun ancien processus ne tourne et que `pg_stat_activity` ne montre que des connexions attendues.
5. Contrôle fonctionnel en cas B : connexion OTP réelle par l'utilisateur.
6. Application de la migration avec `prisma migrate deploy`, sur la connexion **directe** (non poolée, URL construite en mémoire, jamais affichée), comme en DEV-01.6b.2. Jamais `migrate dev`, `db push` ni de réinitialisation.
7. Contrôles après migration :
   - 32 migrations, « Database schema is up to date! », « No difference detected » ;
   - colonnes absentes, 10 utilisateurs conservés ;
   - sessions, challenges et événements inchangés en nombre ;
   - connexion OTP et sessions actives toujours valides.
8. Vérification : avec `.gitattributes` (A-4) ou un fichier en LF, la somme de contrôle enregistrée correspond au fichier suivi.

## 13. Stratégie de retour arrière

Aucun retour arrière ne réactive l'authentification par mot de passe seul : le code `d7cd038` n'en contient plus. Si l'on revenait à un code antérieur à `d7cd038`, il faudrait **garder `AUTH_2FA_REQUIRED=true`** des deux côtés, comme le prévoit le rapport DEV-01.6d.2.

| Situation | Procédure | Effet sur les données |
|---|---|---|
| **Avant application de la migration** | Revenir au schéma précédent et retirer le dossier de migration (Git), régénérer l'ancien client, redémarrer. Ce lot n'ayant rien appliqué, il suffit de ne pas committer ou d'annuler les fichiers | Aucun |
| **Après application de la migration** | Retour **en avant** : nouvelle migration `ALTER TABLE "User" ADD COLUMN "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "twoFactorSecret" TEXT;`, remise des champs dans le schéma, régénération, redémarrage. **Ne jamais** modifier ni supprimer de ligne de `_prisma_migrations`, ni éditer la migration appliquée | Les colonnes reviennent **vides** (`false` / `NULL`) : **recréer les colonnes ne restaure pas les anciennes valeurs supprimées**. Le seul secret existant (jamais activé) est définitivement perdu, ce qui est voulu |
| **Restauration de la sauvegarde Neon** | Dernier recours : restauration depuis la branche de sauvegarde | **Toutes** les données écrites après la sauvegarde seraient perdues ou divergentes : dossiers, Finance, sessions, événements. À arbitrer avec le cabinet ; à éviter si un retour en avant suffit |

## 14. Risques et anomalies

| Réf. | Élément | Classement |
|---|---|---|
| R-1 | Cas **D** (ancien client et nouveau schéma) : indisponibilité de la connexion et des modules si un ancien processus survit à la migration | **Majeur**, maîtrisé par l'ordre du §12 (étapes 4 et 5) |
| R-2 | Après ce lot, le **schéma du dépôt** (nouveau) diffère du **client généré du dépôt** (ancien, non suivi). Un futur `npm run build` ou `npm install` régénérera le client (cas B), ce qui est **compatible** avec Neon avant migration. Un `nest --watch` actif recompilera et redémarrera alors avec le nouveau client, sans risque | Information |
| R-3 | Perte définitive de l'unique ancien secret TOTP (jamais activé) | Voulu ; à acter |
| A-1 | **TECH-04** : test Finance dépendant d'une échéance fixe (préexistant, reproduit sur HEAD) | Préexistant, non corrigé |
| A-2 | Erreur TypeScript historique de `sanctions-storage.spec.ts` (Jest) | Préexistante, non corrigée |
| A-3 | `prisma migrate diff --from-schema/--to-schema` (Prisma 7.8) ne produit aucune sortie dans un répertoire isolé ; contrôle de dérive reporté au runner en DEV-01.6d.3b | Outil ; contourné |
| A-4 | Les fins de ligne des migrations sont mélangées dans l'arbre de travail (27 LF, 5 CRLF ; index entièrement en LF). Recommandation : `.gitattributes` avec `*.sql text eol=lf` | Recommandation (hors périmètre) |
| A-5 | `prisma/schema.prisma.backup` (suivi) contient encore les champs | Historique, conservé |
| A-6 | Pression mémoire du poste (superviseurs Nest multiples, Oracle) | Environnement |
| A-7 | Espace isolé conservé : `%TEMP%\velarium-6d3a` (`ws`, schémas avant et après, configuration de diff sans datasource) | Hors dépôt, supprimable |

## 15. Conclusion

**GO pour DEV-01.6d.3b** (validation PostgreSQL isolée).

- Aucun compte n'utilise le TOTP, aucune dépendance SQL n'est inattendue, et la migration est minimale, sans `CASCADE` ni `IF EXISTS`.
- Le nouveau client se génère, compile, se construit et passe les tests unitaires.
- Neon, le frontend, le code de production, les fichiers d'environnement et Finance sont inchangés.
- La migration **ne doit pas** être appliquée sur Neon avant la validation de DEV-01.6d.3b, puis une autorisation explicite selon le plan du §12.

Aucun commit, aucun push. DEV-01.6d.3b n'est pas commencé.
