# DEV-01.6d.3b — Validation isolée du retrait définitif des colonnes TOTP

| | |
|---|---|
| Date | 1er décembre 2026 |
| Backend | `velarium_api`, branche `BahLeroux5`, HEAD `d7cd038ea5a60c1f9cd95d309eecfcd7910bbd1c` |
| Frontend | `velarium_front`, branche `BahLeroux6`, HEAD `25bb41c3a79d1286179d22e625b6c013cf4ce080` |
| Migration validée | `20261201000000_remove_legacy_totp_fields` (SHA-256 `5c0e1381b7aae457f90110f4978ac657a19e2b6281aa6f6288361a4bfd1db49c`) |
| Neon | **Aucune connexion, aucune lecture, aucune écriture** dans ce lot |

---

## 1. État Git initial

| | Backend | Frontend |
|---|---|---|
| Branche / HEAD | `BahLeroux5` / `d7cd038` (conforme) | `BahLeroux6` / `25bb41c` (conforme) |
| Arbre de travail | Modifications de DEV-01.6d.3a non commitées : `prisma/schema.prisma`, 3 tests, migration et rapport 6d.3a | Propre ; `docs/ui-02-1-recette-auth-navigation-dashboard.md` non suivi et intact |

Ce lot ne modifie **aucun** fichier du dépôt ; il ne crée que le présent rapport (§12).

## 2. Environnement isolé

| Élément | Description |
|---|---|
| PostgreSQL | Cluster **jetable** PostgreSQL 18.2 créé avec `initdb` dans un dossier temporaire, écoute **uniquement** sur `127.0.0.1:54361` (orchestration) et `127.0.0.1:54329` (runner du projet), authentification `trust` locale, **supprimé** à la fin de chaque exécution (`cluster removed: true`). Les ports 2026 et 3000 de vos services ne sont jamais utilisés |
| Garde de cible | Chaque script refuse toute URL autre que `postgresql://postgres@127.0.0.1:543xx/velarium_6d3b_*` ou `…/velarium_f03_test`, ainsi que tout environnement contenant une référence « neon » |
| Variables d'environnement | Aucun `.env` n'est chargé : l'orchestrateur refuse de démarrer si un `.env*` existe dans un espace de travail, et chaque processus enfant reçoit un environnement **minimal explicite** |
| Secrets | **Fictifs**, aléatoires à chaque exécution (`JWT_SECRET` de 48 octets, trousseau OTP, secret d'attestation, clé Brevo factice `xkeysib-local-test-…`), jamais affichés |
| Brevo | **Simulé** (fournisseur `LOGIN_OTP_EMAIL_TRANSPORT` remplacé) : aucun appel réseau, aucun e-mail |
| Espace « old » | `%TEMP%\velarium-6d3b\old` : code **HEAD `d7cd038`** extrait par `git archive`, **ancien client Prisma** généré sur place (avec les champs TOTP), 31 migrations |
| Espace « new » | `%TEMP%\velarium-6d3a\ws` : arbre de travail actuel (schéma, tests, 32 migrations), **nouveau client** généré sur place (sans champs TOTP) |
| Client du dépôt | `generated/prisma` du dépôt **intact** (daté du 30 novembre 2026, 12:48), toujours utilisé par votre backend actif |
| Services actifs | Non arrêtés (backend sur 2026, `next dev` sur 3000) |
| Banc de validation | Scripts dans le dossier temporaire de session : `orchestrate.cjs`, `seed.cjs`, `pending.cjs`, `probe.cjs`, `snapshot.cjs`, `compare.cjs`, `run-suites-ws.cjs` |

## 3. État PostgreSQL avant migration

- **31 migrations** appliquées par l'ancien arbre (`migrate deploy`, configuration chargée).
- **Jeu de données synthétique**, créé par le **code HEAD réel** et l'**ancien client** :
  - flux HTTP OTP réels ;
  - activation d'invitation par la route publique ;
  - services métier réels : `FacturesService`, `ProvisionsService` (créations, paiements, imputations, retrait d'imputation).

| Domaine | Contenu |
|---|---|
| Utilisateurs (10) | Rôles AVOCAT, COMPTABLE, JURISTE, COLLABORATEUR_ASSOCIE et SECRETARIAT ; 1 inactif ; **1 utilisateur avec une valeur TOTP fictive résiduelle** (`twoFactorEnabled = true`, secret fictif jamais affiché) ; 1 compte créé par activation d'invitation |
| Sessions OTP (5) | 3 actives, 1 révoquée (déconnexion), 1 expirée (créée avec l'horloge serveur reculée de 8 jours) |
| Challenges (8) | 5 consommés, 1 abandonné (`REVOKED`), 1 en attente **expiré**, 1 en attente **valide**, créé juste avant la migration |
| Sécurité | 40 événements de sécurité ; 46 lignes de limitation de débit (dont un code faux, un mot de passe faux, un compte inactif) |
| Invitations | 2 (une en attente, une activée sans session) ; autorité principale ; 1 événement d'invitation |
| Métier | 2 clients, 2 dossiers, 1 collaborateur de dossier, 2 tâches, 3 factures (lignes, numéros), 2 paiements, 1 provision, 2 imputations (une active, une retirée), 1 compte financier, 3 mouvements, 1 reçu, 9 journaux d'activité |

**État de référence** (`snapshot.cjs`, catalogues et données PostgreSQL uniquement, transaction en lecture seule) :
- migrations et sommes de contrôle ;
- colonnes (type, nullabilité, défaut) ; contraintes, dont les clés étrangères (relations) ; index ; triggers ; fonctions ; enums ;
- pour **chacune des 42 tables** : nombre de lignes, empreinte MD5 de toutes les lignes (JSON trié) et empreinte des identifiants ;
- utilisateurs (identifiant, empreinte du hash de mot de passe, rôle, statut) ;
- états des sessions et challenges ;
- soldes des comptes, factures, provisions, imputations et paiements.

Les empreintes excluent **uniquement** `User.twoFactorEnabled` et `User.twoFactorSecret`.

## 4. Matrice de compatibilité Prisma (mesurée)

Chaque scénario a été exécuté dans un processus séparé, sur un **clone** de la base (`CREATE DATABASE … TEMPLATE`). La base de référence n'a donc reçu aucune écriture avant les empreintes.

| Opération | A — ancien client + 31 | B — nouveau client + 31 | C — nouveau client + 32 | D — ancien client + 32 |
|---|---|---|---|---|
| `user.findFirst` sans `select` | OK (11 champs) | OK (9 champs) | OK (9) | **P2022** |
| `user.findFirst` `select` explicite | OK | OK | OK | **OK** |
| `user.findMany` sans `select` | OK | OK | OK | **P2022** |
| `user.create` sans `select` | OK | OK (défauts SQL appliqués) | OK | **P2022** |
| `user.create` `select` explicite | OK | OK | OK | **P2022** (l'ancien client insère la colonne `twoFactorEnabled`) |
| `user.update` sans `select` | OK | OK | OK | **P2022** |
| `user.update` `select` explicite | OK | OK | OK | **OK** |
| `user` → `authSessions` (`include`) | OK | OK | OK | **P2022** |
| `authSession` → `user` (`include` complet) | OK | OK | OK | **P2022** |
| `authSession` → `user` (`select` explicite, comme la validation de session) | OK | OK | OK | **OK** |
| `dossier` → `avocatResponsable` (`include` complet) | OK | OK | OK | **P2022** |
| `dossier` → client + avocat (`select` explicite) | OK | OK | OK | **OK** |
| Factures, provisions, imputations, comptes | OK | OK | OK | **OK** |
| HTTP `GET /auth/me`, session créée avant | 200 | 200 | 200 | **500** (session validée, puis `AuthService.me` sans `select` → P2022) |
| HTTP `GET /users/admin` | 200 | 200 | 200 | 200 (liste blanche explicite depuis DEV-01.6d.2) |
| HTTP `GET /dossiers`, `GET /factures` | 200 | 200 | 200 | 200 |
| HTTP `POST /auth/login` | 200, **sans jeton** | 200, sans jeton | 200, sans jeton | **503 `AUTH_UNAVAILABLE`, sans jeton** |
| HTTP `POST /auth/login/verify` | 200, jeton | 200, jeton | 200, jeton | non atteignable |

Message d'erreur observé en D : « The column `User.twoFactorEnabled` does not exist in the current database » (ou « `twoFactorEnabled of relation User` » pour l'insertion), code **P2022**.

**Conclusions** :
- A, B et C sont **compatibles**. B prouve que le nouveau client peut être déployé **avant** la migration.
- D est **partiellement incompatible** : seules les projections explicites, et les requêtes qui n'atteignent pas ces colonnes, fonctionnent encore. Sont cassés : la connexion, `/auth/me`, la création d'utilisateur (activation d'invitation), les `include` complets de `User` et les mises à jour sans `select`.
- **Aucun contournement de l'authentification** en D : aucun jeton n'est émis, la connexion échoue en 503 et `/auth/me` en 500, et aucune réponse ne contient `accessToken`.

## 5. Application de la migration (locale)

- `migrate status` avant : migration détectée en attente (code 1).
- `migrate deploy` (arbre « new ») : « 32 migrations found » → « Applying migration `20261201000000_remove_legacy_totp_fields` » → « All migrations have been successfully applied. » (code 0).
- `migrate status` après : « Database schema is up to date! », 32 migrations.
- `_prisma_migrations` : 32 lignes, **0** échouée ou annulée ; les 31 lignes historiques sont **strictement identiques** avant et après (nom, somme de contrôle, état).
- La somme de contrôle enregistrée pour la nouvelle migration est **égale** au SHA-256 du fichier : `5c0e1381b7aae457…`, fichier en LF.
- Les quatre tables de sécurité OTP sont conservées, avec des contenus identiques.

## 6. Vérification de la dérive du schéma

Commande du runner du projet, avec la configuration réellement chargée (« Loaded Prisma config from prisma.config.ts. », qui pointe la datasource locale) ; sorties standard et d'erreur et code de retour relevés :

| Cible | Commande | Code | Sortie standard | Sortie d'erreur |
|---|---|---|---|---|
| Base migrée | `migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` | **0** | « No difference detected. » | « Loaded Prisma config from prisma.config.ts. » |
| Base migrée | idem avec `--script` | 0 | « -- This is an empty migration. » | idem |
| **Témoin divergent** (clone + `ADD COLUMN "deriveTemoin"` + `DROP INDEX "AuthSession_expiresAt_idx"`) | `--exit-code` | **2** | « Changed the `AuthSession` table — Added index on columns (expiresAt) » ; « Changed the `User` table — Removed column `deriveTemoin` » | idem |
| Témoin divergent | `--script` | 0 | `ALTER TABLE "User" DROP COLUMN "deriveTemoin";` + `CREATE INDEX "AuthSession_expiresAt_idx" …` | idem |

Le **contrôle positif** prouve que l'outil détecte une colonne en trop et un index manquant : l'absence de différence sur la base migrée a donc une valeur probante.

**Point ouvert de DEV-01.6d.3a résolu.** Avec une configuration qui **contient une datasource**, `migrate diff --from-schema <schéma 31> --to-schema <schéma 32> --script` produit :

```sql
-- AlterTable
ALTER TABLE "User" DROP COLUMN "twoFactorEnabled",
DROP COLUMN "twoFactorSecret";
```

C'est **exactement** l'instruction de la migration manuelle. Le silence observé en 6d.3a venait d'une configuration sans datasource : Prisma 7.8 ne signale alors rien.

**Contrôle complémentaire indépendant de Prisma** (catalogues PostgreSQL, §7) : la seule différence de schéma est le retrait des deux colonnes et de la contrainte NOT NULL de `twoFactorEnabled`. *Limite* : ce contrôle compare l'avant et l'après sur la même base, sans confronter au modèle Prisma ; c'est le diff Prisma ci-dessus qui assure cette confrontation.

Enfin, chacune des **22** suites PostgreSQL de non-régression (§10) réapplique les 32 migrations sur un cluster neuf, puis vérifie la dérive : « No difference detected » à chaque fois.

## 7. Comparaison des empreintes avant/après

| Élément du catalogue | Retiré | Ajouté |
|---|---|---|
| Colonnes | `User.twoFactorEnabled boolean NOT NULL DEFAULT false`, `User.twoFactorSecret text` | — |
| Contraintes (dont les clés étrangères) | `User.User_twoFactorEnabled_not_null` | — |
| Index, triggers, fonctions, enums | — | — |

| Données | Résultat |
|---|---|
| Tables | 42 ; **42/42 empreintes identiques** (lignes, contenu, identifiants), dont 21 tables non vides ; aucune table manquante |
| `User` | Empreinte identique **hors colonnes TOTP** : seule la valeur TOTP fictive a disparu ; colonnes TOTP absentes après |

## 8. Intégrité des données

| Contrôle | Résultat |
|---|---|
| Utilisateurs | 10 avant, 10 après ; identifiants, hash de mot de passe, rôles, statuts, e-mails et noms **identiques** |
| Sessions OTP | 5 identiques (3 actives, 1 révoquée, 1 expirée) : aucune supprimée ni révoquée par la migration |
| Challenges | 8 identiques (statut, expiration, tentatives) |
| Événements de sécurité / limitations | 40 / 46, empreintes identiques |
| Invitations, autorité, événements d'invitation | Identiques |
| Clients, dossiers, collaborateurs, tâches, journaux d'activité | Identiques |
| Finance | Compte : solde initial 1 000 000,00, **solde 1 436 000,00** identique. Factures FACT-2026-001 (118 000,00, PARTIELLEMENT_PAYEE), -002 (59 000,00, PAYEE), -003 (236 000,00, PAYEE) identiques. Paiements 50 000,00 et 236 000,00, provision, imputations (59 000,00 active ; 10 000,00 retirée), mouvements et reçu identiques |

Les empreintes ont été comparées **avant** tout test fonctionnel susceptible d'écrire. Ces tests ont ensuite été exécutés sur des clones ou sur la base principale déjà comparée.

## 9. Tests de sécurité après migration

**Continuité sur la base migrée** (nouveau code et nouveau client) :

| Contrôle | Résultat |
|---|---|
| Challenge **en attente créé avant la migration**, vérifié après avec son code | **200, jeton émis**, puis `/auth/me` 200 |
| Sessions actives créées avant (principal, collaborateur, **utilisateur au TOTP fictif**) | 200 |
| Session révoquée créée avant | 401 `SESSION_REVOKED` |
| Session expirée créée avant | 401 `SESSION_EXPIRED` |
| Ancien JWT sans preuve OTP | 401 `OTP_AUTHENTICATION_REQUIRED` |
| Connexion par mot de passe | 200, **aucun jeton** ; vérification OTP : 200, jeton |
| `GET /users/admin` | Clés exposées : `active, createdAt, email, id, image, name, role, updatedAt` ; aucune trace de `twoFactor` ni de la valeur fictive |

**Suites rejouées avec 32 migrations** (§10). Elles couvrent :
- connexion sans JWT, challenge, code valide, code incorrect, expiration, renvoi avec invalidation de l'ancien code, refus de réutilisation, concurrence ;
- limitations D-03/D-08, abandon, déconnexion et révocation, anciens JWT ;
- sessions révoquées, comptes désactivés (et désactivation qui révoque), changement et réinitialisation du mot de passe ;
- invitation et activation **sans** connexion automatique, routes TOTP inexistantes (404), contrats de réponse utilisateur, Google Calendar sans session ;
- sessions créées par un code antérieur (compatibilité HEAD).

Brevo est exclusivement simulé.

## 10. Tests de non-régression

| Suite (nouveau code, nouveau client, 32 migrations) | Résultat |
|---|---|
| `auth-dev01-2-integration.pg.ts` (**adaptée en 6d.3a** : colonnes `User`) | 31/31 |
| `auth-dev01-3-delivery.pg.ts` | 17/17 |
| `auth-dev01-4-http.pg.ts` (DEV-01.4, **adaptée en 6d.3a**) | 23/23 |
| `auth-dev01-5-bff-http.pg.ts` (intégration front–back isolée, live) | 3/3 + 1/1 |
| `auth-dev01-6d2-http.pg.ts` (DEV-01.6d.2, **adaptée en 6d.3a**) | 6/6 |
| 17 suites Finance PostgreSQL (dont flux Dossiers et Clients via `DossiersService` / `ClientsService`) | **16/17** ; `finance-f04-5d-2-integration` 8/9 = **TECH-04** (même assertion : `statutAvant` `EN_RETARD` au lieu de `PARTIELLEMENT_PAYEE`, préexistant, reproduit sur HEAD), **non modifié** |
| Tests unitaires backend (auth, contrats utilisateur, Finance) | 155/155 |
| Tests frontend (Dossiers, Clients, Finance, UI, 2FA) | 543/543 |

Les 22 suites PostgreSQL ont chacune nettoyé leur cluster. Aucun Jest.

Pour la suite DEV-01.6d.2, l'arborescence HEAD 11a6e02 (`%TEMP%\velarium-head-11a6e02`) utilise désormais, par jonction, le **nouveau** client (`ws/generated`) : avec l'ancien, elle relèverait du cas D. La vraie preuve « ancien code et ancien client avant, nouveau code et nouveau client après » est la continuité du §9.

## 11. Builds et contrôles statiques

Exécutés séquentiellement dans l'espace « new ».

| Contrôle | Résultat |
|---|---|
| `prisma validate` | Valide |
| Génération Prisma isolée | OK ; 0 référence TOTP ; client du dépôt intact |
| TypeScript (`src` + `test`) | Seule l'erreur historique `sanctions-storage.spec.ts(33,54)` (Jest, préexistante) |
| Build backend isolé | OK (`main.js` produit) |
| Tests unitaires | 155/155 |
| Tests PostgreSQL | §10 |
| Tests frontend | 543/543 |
| ESLint ciblé (lignes modifiées depuis HEAD) | 7 écarts de style dans les tests (Prettier, `no-unsafe-*`, `no-floating-promises`), identiques au style existant ; aucun dans `src` |
| `git diff --check` | Propre |

## 12. Fichiers modifiés

**Dans ce lot** : uniquement la création de `docs/dev-01-6d-3b-validation-isolee-retrait-colonnes-totp.md`. Aucun fichier source, de test, de schéma, de migration ou d'environnement n'a été modifié.

**État cumulé du dépôt backend (non commité)**, hérité de DEV-01.6d.3a et validé ici :
- `prisma/schema.prisma` ;
- `prisma/migrations/20261201000000_remove_legacy_totp_fields/migration.sql` ;
- `test/auth-dev01-2-integration.pg.ts`, `test/auth-dev01-4-http.pg.ts`, `test/auth-dev01-6d2-http.pg.ts` ;
- `docs/dev-01-6d-3a-preparation-retrait-colonnes-totp.md` et le présent rapport.

**Frontend** : aucune modification.

**Hors dépôts** : espaces temporaires et banc de validation ; jonction `generated` de l'arborescence HEAD 11a6e02 redirigée vers `ws/generated`.

## 13. Plan détaillé de migration Neon (DEV-01.6d.3c, autorisation explicite requise)

**Conditions préalables**
1. Validation de DEV-01.6d.3b, puis **commit** du lot (schéma, migration, tests, rapports) sur `BahLeroux5`, sans push sauf décision contraire.
2. **Fins de ligne** : la migration doit rester **en LF**, sinon sa somme de contrôle change (§15, A-1). Avant l'opération, vérifier que le SHA-256 du fichier vaut `5c0e1381…` ; idéalement, ajouter au préalable `.gitattributes` (`*.sql text eol=lf`), dans un lot autorisé.
3. Audit Neon en lecture seule identique à 6d.3a : 31 migrations, colonnes présentes, **0** compte avec TOTP activé, aucune dépendance SQL nouvelle, liste des rôles et des connexions. **Arrêt** au moindre écart.

**Sauvegarde**

4. Création d'une **branche de sauvegarde Neon** depuis `main`, juste avant l'opération. Nom, horodatage et LSN consignés ; branche conservée tant que la clôture n'est pas validée.

**Nouveau client et processus**

5. Génération du **nouveau** client dans le dépôt (`npx prisma generate`), puis compilation (`npm run build`, qui régénère et compile).
6. **Inventaire de tous les processus Prisma** sur le poste et ailleurs :
   - API (`nest start --watch` ou `dist/src/main`), worker d'invitations (`invitation-delivery-worker.main.ts`) ;
   - scripts `scripts/finance-*.ts` et `prisma/seed-user.ts` ;
   - toute instance déployée et tout autre poste ou environnement partageant la base.

   Rappel : **l'absence de connexion à un instant donné ne prouve pas qu'un ancien processus ne se reconnectera pas** : il faut arrêter les processus eux-mêmes, pas seulement leurs connexions.
7. **Arrêt contrôlé** de tous les anciens processus (PID vérifiés), puis redémarrage **uniquement** avec le nouveau client (cas B validé).
8. **Validation avant migration** (cas B, sur Neon) :
   - connexion OTP réelle par l'utilisateur ;
   - `/auth/me` ; `/users/admin` sans champ TOTP ;
   - dossiers et factures.

**Fenêtre de maintenance**

9. Courte fenêtre annoncée : suspension contrôlée des écritures, avec le front arrêté ou une page de maintenance, et aucun utilisateur connecté. Contrôle de `pg_stat_activity` : seules les connexions attendues.

**Application**

10. Connexion **directe** (non poolée), avec l'URL construite en mémoire et jamais affichée, comme en DEV-01.6b.2, depuis le dépôt `velarium_api` :
    `node node_modules/prisma/build/index.js migrate deploy --config prisma.config.ts`
    avec `DATABASE_URL` = URL directe injectée **dans le seul processus**, sans modifier `.env`. Jamais `migrate dev`, `db push`, `migrate reset` ni `migrate resolve`.

**Contrôles après migration**

11. Contrôles techniques :
    - `migrate status` : « 32 migrations found », « Database schema is up to date! » ;
    - `migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` : code 0, « No difference detected » (sur la connexion directe) ;
    - catalogue : colonnes TOTP absentes, aucune autre différence ;
    - nombres de lignes identiques à l'audit (utilisateurs, sessions, challenges, événements, Finance) ;
    - somme de contrôle de la 32e = `5c0e1381…`.
12. Contrôles fonctionnels : connexion OTP réelle, sessions actives toujours valides, `/users/admin`, dossiers et Finance ; levée de la maintenance.

**Conditions d'arrêt immédiat (avant l'étape 10)**
- divergence dans l'audit ;
- compte avec TOTP activé ;
- dépendance SQL inattendue ;
- sauvegarde non confirmée ;
- un processus ancien client non identifié ou non arrêté ;
- échec de la validation en cas B ;
- somme de contrôle du fichier différente de `5c0e1381…`.

**Après l'étape 10** : toute erreur de `migrate deploy` (la transaction est annulée, la migration est notée en échec) → **pas** de nouvelle tentative ni de `resolve` sans analyse, et passage au §14.

## 14. Stratégie de retour arrière

Aucun retour arrière ne réactive l'authentification par mot de passe seul : le code `d7cd038` et suivants n'en contiennent pas. En cas de retour à un code antérieur, `AUTH_2FA_REQUIRED=true` doit être conservé des deux côtés.

| Situation | Procédure | Données |
|---|---|---|
| Avant application | Revenir au schéma précédent (Git), régénérer l'ancien client, redémarrer. Le nouveau client étant compatible avec l'ancien schéma (cas B), rien n'impose de revenir en arrière | Aucun effet |
| Après application | Retour **en avant** : nouvelle migration `ALTER TABLE "User" ADD COLUMN "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "twoFactorSecret" TEXT;`, remise des champs au schéma, régénération, redémarrage. **Ne jamais** modifier `_prisma_migrations` ni la migration appliquée | **Recréer les colonnes ne restaure pas les anciennes valeurs** (`false` / `NULL`) ; l'unique ancien secret, jamais activé, reste perdu, ce qui est voulu |
| Échec pendant `migrate deploy` | La migration est atomique (une seule instruction `ALTER TABLE`) : la base reste dans l'état « 31 », avec la ligne de la migration en échec. Analyse, puis décision de `migrate resolve --rolled-back` **uniquement** après vérification du catalogue | Aucun effet sur les données |
| Restauration de la sauvegarde Neon | Dernier recours | **Toutes** les données métier, sessions et événements écrits **après** la sauvegarde seraient perdus ou divergents ; à arbitrer avec le cabinet |

## 15. Anomalies et risques résiduels

| Réf. | Élément | Classement |
|---|---|---|
| **A-1** | **Fins de ligne et sommes de contrôle.** Démontré : les 31 migrations appliquées depuis une arborescence en CRLF (`git archive` avec `autocrlf`) ont des sommes de contrôle **différentes** de celles des mêmes fichiers dans l'arbre de travail (26 sur 31). `migrate deploy` et `status` le tolèrent, mais le risque de divergence est réel. Après un commit puis une extraction sous Windows (`autocrlf=true`), la nouvelle migration deviendrait CRLF et sa somme changerait (déjà observé sur Neon pour deux anciennes migrations) | **À traiter avant 6d.3c** : `.gitattributes` (`*.sql text eol=lf`) ou vérification du SHA-256 avant le déploiement |
| R-1 | Cas D : indisponibilité (connexion 503, `/auth/me` 500, activation d'invitation impossible) si un ancien processus survit à la migration | **Majeur**, maîtrisé par le §13 (étapes 6 à 9) |
| R-2 | Perte définitive de l'ancien secret TOTP | Voulu |
| A-2 | **TECH-04** (test Finance dépendant d'une échéance fixe) | Préexistant, non corrigé |
| A-3 | Erreur TypeScript historique de `sanctions-storage.spec.ts` (Jest) | Préexistante |
| A-4 | Le client `generated/` du dépôt reste l'ancien tant que `npm run build` ou `prisma generate` n'est pas lancé ; c'est compatible avec Neon avant migration | Information |
| A-5 | Espaces temporaires conservés : `%TEMP%\velarium-6d3b\old`, `%TEMP%\velarium-6d3a\ws` (et `dist-build`), `%TEMP%\velarium-head-11a6e02` (jonction `generated` → `ws/generated`), `%TEMP%\velarium-head-11a6e02-deps`, jonction `%TEMP%\velarium-6d3a\velarium_front` | Hors dépôts, supprimables |
| A-6 | Pression mémoire du poste (services actifs, Oracle) | Environnement |

## 16. Conclusion

**GO pour DEV-01.6d.3c**, sous réserve du traitement préalable de **A-1** (fins de ligne de la migration) et du strict respect de l'ordre du §13.

- La migration supprime **exclusivement** les deux colonnes et leur contrainte NOT NULL implicite.
- **42/42** tables ont des empreintes identiques ; utilisateurs, sessions, challenges, événements et Finance sont préservés.
- Le schéma obtenu est **conforme** au schéma Prisma : diff à 0, contrôle positif à 2, diff « schéma vers schéma » identique au SQL de la migration.
- Les sessions et challenges créés avant la migration restent utilisables ; aucune règle d'authentification n'est modifiée.
- Aucune régression : seul échec, TECH-04, préexistant.
- La matrice mesurée confirme que le **nouveau client doit être déployé partout avant la migration**.

Aucune opération sur Neon, aucun commit, aucun push. J'attends votre autorisation explicite avant toute opération Neon.
