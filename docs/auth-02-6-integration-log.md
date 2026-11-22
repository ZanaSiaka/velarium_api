# AUTH-02.6 — Journal d'intégration locale (base Neon de développement et de test)

Décision du propriétaire (19 novembre 2026) : la base Neon actuelle est une base de **développement et de test** ; une base de production distincte sera créée plus tard. Aucun déploiement n'est préparé dans cette phase. Ce journal est complété à chaque étape ; aucune valeur secrète n'y figure.

## Phase 1 — Prévol (sans connexion à la base)

Date : 19 novembre 2026. **Aucune connexion à Neon, aucune écriture, aucun email.**

### 1.1 Configuration constatée (valeurs masquées)

| Élément | Constat |
| --- | --- |
| Prisma | 7.8.0 ; `prisma.config.ts` lit `DATABASE_URL` via `dotenv` ; schéma valide |
| `DATABASE_URL` (API `.env`) | Neon, hôte `ep-ro****-pooler.c-9.us-east-1.aws.neon.tech`, base `neondb`, `sslmode` et `channel_binding` présents. **Point de terminaison poolé (PgBouncer)** |
| Connexion pour les migrations | Prisma Migrate exige une connexion **directe**. Le lanceur dérive l'hôte direct (`ep-ro****.c-9.us-east-1.aws.neon.tech`) en mémoire, sans modifier `.env` |
| `WEB_URL` | `http://localhost:3000/` (origine locale, acceptée par `activationOrigin()`) |
| Frontend `.env.local` | `API_URL=http://localhost:2026/api` (accepté par la validation AUTH-02.4.1) ; `AUTH_URL=http://localhost:3000/` ; `AUTH_SECRET` défini ; `AUTH_INVITATIONS_ENABLED` absent (désactivé) |
| Variables invitation et Brevo (API) | **Absentes** : `INVITATION_DELIVERY_KEYRING`, `INVITATION_DELIVERY_ACTIVE_KEY_VERSION`, `INVITATION_DELIVERY_WORKER_ENABLED`, `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME` (attendu à ce stade) |
| Outils | `psql` 18.2 présent (`C:\Program Files\PostgreSQL\18\bin\psql.exe`, hors PATH) ; module `pg` 8.22.0 ; Node 20.20.2 ; aucune installation nécessaire |
| Code | `InvitationFoundationModule` toujours non importé ; TypeScript à 0 ; `prisma validate` valide |
| Observation hors périmètre | Les noms Google du `.env` local (`GOOGLE_CALLBACK_URL`, …) diffèrent de ceux lus par le code (`GOOGLE_REDIRECT_URI`, `GOOGLE_TOKEN_ENCRYPTION_KEY`) : sans lien avec AUTH-02, signalé seulement |

### 1.2 Migrations à appliquer

`20261117000000_add_invitation_foundations` → `20261119000000_add_invitation_delivery_outbox` → `20261119010000_add_user_administration_events`. Purement additives (audit AUTH-02.5 §2). L'état réel de `_prisma_migrations` reste à lire.

**Risque à lever en premier :** si la base a été construite par `db push` ou si des migrations antérieures sont absentes de l'historique, `migrate deploy` tenterait de rejouer d'anciennes migrations et échouerait. `prisma migrate status` le révélera. **Arrêt** dans ce cas.

### 1.3 Outillage préparé (hors dépôt, dans le dossier temporaire de session)

Lanceur `neon-runner.cjs` :
- lit `DATABASE_URL` en mémoire et n'affiche qu'une cible masquée ;
- filtre toute chaîne de connexion des sorties ;
- est en **simulation par défaut** (`--execute` obligatoire) ;
- refuse un hôte qui n'est pas Neon, ainsi que `migrate reset`, `migrate dev` et `db push` ;
- impose la connexion directe pour Prisma.

Testé en simulation uniquement : cible masquée correcte, garde-fous actifs, aucune URL affichée.

### 1.4 Demandes d'autorisation (phase 2)

1. **Lecture seule** : `prisma migrate status` (connexion directe), `01-preflight-readonly.sql`, `auth-02-3-4-identity-collision-audit.sql`, `02-identity-audit-extended.sql` (sections A et B).
2. **Point de restauration** : à confirmer par le propriétaire dans la console Neon (branche instantanée ou fenêtre de restauration).
3. **Écriture** (autorisation distincte, après 1 et 2) : `prisma migrate deploy` des trois migrations, puis `06-post-migration-verification.sql`.

## AUTH-02.6 — Phase 2A : Résultats des vérifications Neon

Date : 19 novembre 2026. Autorisation : lectures seules (1) `prisma migrate status`, (2) `01-preflight-readonly.sql`, (3) `auth-02-3-4-identity-collision-audit.sql`, (4) `02-identity-audit-extended.sql` sections A et B. **Aucune écriture, aucune migration appliquée, aucun email, aucune configuration Brevo, aucun changement de responsable.**

### Contrôles avant connexion

- Lanceur relu puis durci :
  - liste blanche Prisma limitée à `migrate status` ;
  - sessions `psql` forcées en lecture seule (`default_transaction_read_only=on`) en plus des `BEGIN … READ ONLY` ;
  - identifiants transmis par variables `PG*` et non par la ligne de commande ;
  - masquage des sorties étendu à l'hôte et à l'utilisateur ;
  - fichiers temporaires dans le dossier de session.
- Cible vérifiée : hôte `*.neon.tech`, base `neondb`, endpoints poolé (`ep-ro****-pooler…`) et direct (`ep-ro****…`) du **même** endpoint et de la même région. Toutes les connexions passent par l'**endpoint direct**.
- Tentatives refusées en simulation : `migrate deploy`, `db push`.

### Déroulement

| # | Opération | Résultat |
| --- | --- | --- |
| 1 | `prisma migrate status` (1ʳᵉ tentative) | **P1001** : serveur injoignable. Cause : compute Neon en veille, réveil plus long que le délai de connexion de Prisma (5 s). Sans effet sur la base. L'hôte complet (non secret) est apparu dans cette seule sortie ; masquage ajouté ensuite |
| 2 | `01-preflight-readonly.sql` | Réussi (réveil de la compute), `ROLLBACK` |
| 3 | `prisma migrate status` (2ᵉ tentative) | Réussi ; code 1 = migrations en attente (comportement normal de Prisma) |
| 4 | Audit d'identité AUTH-02.3.4 | Réussi, `ROLLBACK` |
| 5 | Audit complémentaire 02 §A et §B | Réussi, `ROLLBACK` |

### 1–4. État de `_prisma_migrations`

| Élément | Résultat |
| --- | --- |
| Serveur | PostgreSQL **18.7** (≥ 13 : conforme) |
| Migrations appliquées | **19**, toutes `finished`, aucune `rolled_back`, de `20260713021625_init` à `20261113000000_add_dossier_expense_categories`. Noms et ordre **identiques** aux 19 premiers dossiers locaux |
| Migrations en attente | **3** : `20261117000000_add_invitation_foundations`, `20261119000000_add_invitation_delivery_outbox`, `20261119010000_add_user_administration_events` (22 dossiers locaux au total) |
| Migrations échouées ou inachevées | **0** |
| Migration en base sans fichier local | **0** |

### 5. Écarts entre schéma et historique

- Objets AUTH-02 déjà présents (tables, types, index) : **aucun**, donc aucun conflit de noms.
- Enum `Role` : les **7 valeurs** attendues par le code.
- Index de `User` : `User_pkey`, `User_email_key` ; aucun index invalide dans la base.
- **Non vérifié :** comparaison complète entre la structure réelle de la base et le schéma Prisma du dernier commit. `prisma migrate status` ne détecte pas les modifications manuelles. Contrôle possible en lecture seule (`prisma migrate diff --from-config-datasource --to-schema <schéma HEAD> --script`, qui ne fait qu'introspecter), mais **non autorisé** dans cette phase.

### 6–7. Identités

| Indicateur | Résultat |
| --- | --- |
| Comptes | **9**, tous actifs ; **1 seul AVOCAT actif** |
| Identités canoniques distinctes (`lower(btrim(email))`) | **9** → **0 collision** |
| Emails avec espaces autour, majuscules, espaces internes, caractères de contrôle, caractères non ASCII | **0** pour chaque indicateur |
| Comptes actifs non canoniques | **0** : l'écart de connexion D-08 n'affecte aucun compte existant |

Les préconditions de l'index d'unicité canonique (D-04) sont donc remplies **sur cette base**, sous réserve d'un nouvel audit juste avant sa création.

### 8. Risques et points à traiter avant d'appliquer les migrations

| # | Point | Gravité | Proposition |
| --- | --- | --- | --- |
| R1 | **Point de restauration non confirmé** (branche Neon de sauvegarde, ou fenêtre de restauration) | **Bloquant pour l'écriture** | Le propriétaire crée une branche depuis la console Neon (par exemple `pre-auth02-20261119`) et le confirme |
| R2 | Réveil de la compute plus long que le délai de connexion de Prisma | Faible | Réveiller la compute par une lecture `psql` juste avant, et/ou ajouter `connect_timeout=30` à l'URL **en mémoire** pour la commande de migration |
| R3 | Comparaison complète base / schéma non faite | Moyenne | Autoriser `prisma migrate diff` en lecture seule avant d'appliquer |
| R4 | **Un seul AVOCAT actif** : il est le seul candidat possible au rôle de responsable de test, et il n'existe aucun second AVOCAT pour tester un délégué | Information (phases 4 et 6) | Le principal pourra inviter un second AVOCAT de test par le parcours lui-même, puis lui accorder une délégation |
| R5 | Des comptes de seed (mots de passe présents dans l'historique Git) peuvent figurer parmi les 9 comptes | Acceptable en base de test ; à exclure en production | Ne pas désigner un compte de seed comme principal sans votre accord explicite |
| R6 | Code AUTH-02 non commité | Information | Les migrations appliquées correspondront aux fichiers locaux actuels ; ne plus les modifier une fois appliqués |

**Aucune anomalie bloquante dans l'historique ni dans les identités.** Les migrations AUTH-02 sont applicables sur cette base sous réserve de R1 (et, de préférence, de R3). **Aucune migration n'a été appliquée.**

## AUTH-02.6 — Phase 2B : Contrôle de dérive et préparation des migrations

Date : 19 novembre 2026. Opérations **en lecture seule** uniquement : `prisma migrate diff` (documenté par Prisma comme ne modifiant pas la base) et `07-drift-catalog-readonly.sql` (session `READ ONLY`, `ROLLBACK`). **Aucune migration appliquée, aucune donnée modifiée, aucune branche créée.**

### Étape 1 — Point de restauration

**Non confirmé à ce jour.** Aucune branche Neon n'a été créée par Claude (consigne). Aucune écriture n'aura lieu sans votre confirmation du **nom** de la branche de sauvegarde ; le lanceur refuse l'application sans ce nom.

### Étape 2 — Contrôle de dérive (cible : Neon `neondb`, endpoint direct `ep-ro****`, identifiants masqués)

| Comparaison | Résultat | Interprétation |
| --- | --- | --- |
| Base réelle → schéma Prisma du **dernier commit** (`ef91a7c`, état après les 19 migrations) | **« This is an empty migration »** | **Aucune dérive historique** : la base correspond exactement à l'historique appliqué, pour tout ce que Prisma représente |
| Base réelle → schéma Prisma **actuel** (avec AUTH-02) | 151 lignes SQL : 3 `CREATE TYPE`, 5 `CREATE TABLE`, 19 index (dont 4 uniques), 12 `ALTER TABLE … ADD CONSTRAINT …_fkey`. **Aucun `DROP`**, aucun `ALTER` sur une table existante | Différences **attendues** liées à AUTH-02 |
| Ce diff réel comparé au diff calculé hors base (AUTH-02.5) | **Identiques** (47 objets) | Aucun écart entre la base et les hypothèses de l'audit |
| Ce diff réel comparé aux trois fichiers de migration | **Tous les objets présents** dans les migrations | Les migrations couvrent exactement l'écart |

**Objets SQL manuels présents dans la base** (invisibles pour Prisma), tous **versionnés** dans `20261028000000_add_sanctions` :
- 11 contraintes CHECK (`PersonneSuivie`, `DossierPersonne`, `SignalementSanction`, `SanctionPiece`) ;
- 2 triggers d'immuabilité sur `SanctionHistorique` ;
- 1 fonction `velarium_sanction_history_immutable`.

Aucun index partiel ou d'expression, aucun index hors convention Prisma, aucune vue, aucune extension autre que `plpgsql`, aucun schéma supplémentaire. 33 tables `public` (32 métier et `_prisma_migrations`).

**Index ou contraintes inattendus :** aucun. **Écarts historiques réels :** aucun.

### Étape 3 — Préparation

| Point | Vérification |
| --- | --- |
| Ordre | `20261117000000_add_invitation_foundations` → `20261119000000_add_invitation_delivery_outbox` → `20261119010000_add_user_administration_events` (ordre des noms, ordre de dépendance respecté) |
| Dépendances | Enum `Role` et table `User` présents et conformes (prévol 01) |
| Contraintes et index | 11 CHECK et 1 index partiel manuels **en plus** du diff Prisma (AUTH-02.5 §3), sur les nouvelles tables uniquement |
| Verrouillage | 9 clés étrangères vers `"User"` : verrou `SHARE ROW EXCLUSIVE` bref sur `User` (9 lignes, aucune transaction longue au prévol). Autres verrous sur des tables neuves |
| Destructif | Aucun `DROP`, `DELETE`, `UPDATE`, `TRUNCATE` ; aucune modification de table existante |
| Connexion | Endpoint **direct** obligatoire, réveil préalable de la compute, `connect_timeout=30` en mémoire |
| Conditions d'arrêt | Absence de branche de sauvegarde ; `migrate status` ne listant pas exactement les 3 migrations ; toute erreur de `deploy` (P3009 : **ne pas relancer**, appliquer AUTH-02.5 runbook §7.3) ; tout écart à la vérification 06 |

**Commande préparée (NON exécutée)**, depuis `velarium_api` :

```text
node <scratchpad>/neon-runner.cjs deploy --backup-branch <NOM-DE-LA-BRANCHE-CONFIRMÉE> --execute
```

Elle exécute, dans l'ordre :
1. réveil de la compute (`SELECT 1` en session lecture seule) ;
2. `prisma migrate status`, qui doit lister **exactement** les 3 migrations AUTH-02 (sinon arrêt) ;
3. `prisma migrate deploy` sur l'endpoint direct ;
4. `prisma migrate status` final.

Garde-fous vérifiés en simulation : refus sans nom de branche ; refus de `prisma migrate deploy` par toute autre voie ; analyse de la liste des migrations testée hors connexion.

**Vérifications post-migration prévues** (lecture seule, autorisation incluse dans celle du déploiement si vous l'accordez) :
1. `06-post-migration-verification.sql` : 3 migrations terminées, 0 échec, 5 tables **vides**, enums (4, 13 et 5 valeurs), **11** CHECK validés, clés étrangères `RESTRICT`, index uniques et partiel valides, nombre de comptes inchangé (9), aucun trigger sur les nouvelles tables ;
2. `07-drift-catalog-readonly.sql` : apparition des 11 nouveaux CHECK et de l'index partiel ;
3. `prisma migrate diff --from-config-datasource --to-schema=prisma/schema.prisma --script` : doit devenir une migration vide ;
4. `02-identity-audit-extended.sql` section C : tables d'invitation vides, aucune collision.

### Étape 4 — Verdict

**GO technique, conditionné :**
- dérive nulle ;
- historique cohérent ;
- migrations additives et couvrant exactement l'écart ;
- aucune collision ;
- cible confirmée (base de développement et de test).

**NO-GO tant que** la branche Neon de sauvegarde n'est pas confirmée par son nom. Anomalie : aucune.

## AUTH-02.6 — Phase 2C : Application des migrations (base Neon de développement)

Date : 19 novembre 2026. Autorisation explicite du propriétaire pour les trois migrations AUTH-02 sur la base de développement et de test `neondb`. **Aucun seed, aucun compte modifié, aucune désignation, module d'invitation non activé, aucun envoi Brevo, aucun commit ni déploiement.**

### Étape 1 — Dernière vérification

| Contrôle | Résultat |
| --- | --- |
| Cible | Neon, base `neondb`, endpoint **direct** `ep-ro****.c-9.us-east-1.aws.neon.tech` (même endpoint que le pooler), identifiants jamais affichés |
| Fichiers inchangés depuis le contrôle de dérive | Aucun fichier de `prisma/schema.prisma` ni de `prisma/migrations` modifié après la sortie de référence (phase 2B, 17:10:57) |
| Empreintes SHA-256 | `schema.prisma` `668861fc…1fb08f` ; `20261117000000…` `a2c9e246…6c822c` ; `20261119000000…` `86b3f26e…c9f9a2` ; `20261119010000…` `0b3f213d…96d8` |
| Historique | 19 migrations appliquées et terminées ; 0 échec ; aucun objet AUTH-02 présent ; 9 comptes, tous actifs |
| En attente | Exactement les 3 migrations AUTH-02 (revérifié aussi par le lanceur juste avant l'application) |
| Branche de sauvegarde | `backup-before-auth02`, **déclarée par le propriétaire**. Non vérifiable par Claude (pas d'accès à la console Neon), ni créée ni modifiée |

### Étape 2 — Application

Commande exécutée **une seule fois**, depuis `velarium_api` :

```text
node <scratchpad>/neon-runner.cjs deploy --backup-branch backup-before-auth02 --execute
```

Elle a enchaîné le réveil de la compute (`SELECT 1`, lecture seule), le contrôle des 3 migrations en attente, `prisma migrate deploy` (endpoint direct, `connect_timeout=30` en mémoire), puis `prisma migrate status`.

Sortie (extrait, aucun secret) :

```text
Applying migration `20261117000000_add_invitation_foundations`
Applying migration `20261119000000_add_invitation_delivery_outbox`
Applying migration `20261119010000_add_user_administration_events`
All migrations have been successfully applied.
22 migrations found in prisma/migrations
Database schema is up to date!
```

Code de sortie 0. Aucune relance, aucune erreur.

### Étape 3 — Vérifications après migration (lecture seule)

| # | Vérification | Résultat |
| --- | --- | --- |
| 1 | `prisma migrate status` | **22 migrations, « Database schema is up to date! »** |
| 2 | `06-post-migration-verification.sql` | 3 migrations AUTH-02 terminées, 0 échec ; **5 tables vides** (autorité, délégations, invitations, événements, livraisons) ; enums 4, 13 et 5 valeurs ; **11 CHECK validés** ; **12 clés étrangères, toutes RESTRICT** (9 vers `User`, 2 vers `UserInvitation`, 1 vers `InvitationDelegation`) ; 5 index uniques valides, dont l'index partiel ; 0 index invalide ; **9 comptes, 9 actifs** ; 0 trigger sur les nouvelles tables |
| 3 | `07-drift-catalog-readonly.sql` | 22 CHECK (11 des Sanctions et 11 d'AUTH-02) ; 1 index partiel (`InvitationDelegation_one_current_per_delegate`, attendu) ; triggers et fonction des Sanctions inchangés ; 38 tables (33 et 5) ; extension `plpgsql` seule ; aucun autre schéma |
| 4 | `prisma migrate diff --from-config-datasource --to-schema=prisma/schema.prisma --script` | **« This is an empty migration »** : aucune dérive ; les objets SQL manuels ne produisent pas de faux écart |
| 5 | Audit d'identité, section C | 0 invitation PENDING en double ; 0 collision invitation / compte ; 0 invitation échue (tables vides) |
| 6 | Comptes existants | **9 conservés, 9 actifs** (identique au prévol) |
| 7 | Nouvelles tables, contraintes, index, clés étrangères | Conformes (lignes 2 et 3) |

### Anomalies

1. **Défaut dans un script de vérification, corrigé** : la première exécution de `06-post-migration-verification.sql` s'est arrêtée sur `UNION could not convert type "InvitationSecurityAction"[] to "UserInvitationStatus"[]`. Le `UNION` des trois enums combinait des tableaux de types différents. Correction : conversion en `text[]` (`array_agg(e::text …)`) dans le script. La session était en lecture seule ; **aucun effet sur la base**. Relance réussie.
2. **Branche de sauvegarde non vérifiée par Claude** : elle a été déclarée par le propriétaire (voir l'étape 1).
3. Aucune autre anomalie.

### État après la phase 2C

- Les tables AUTH-02 existent et sont vides. Aucune autorité : `capabilities` et l'administration des comptes répondent **503 contrôlé** tant que le responsable n'est pas désigné.
- `InvitationFoundationModule` n'est **pas** importé, le worker n'est pas démarré et `AUTH_INVITATIONS_ENABLED` n'est pas défini.
- Le mode `deploy` du lanceur est désormais inopérant : il exige exactement 3 migrations en attente et en trouve 0.
- **Index canoniques (D-04)** : non créés. Leur migration dédiée reste à préparer et à valider séparément, comme prévu.

### Verdict

**GO** : migrations AUTH-02 appliquées avec succès et vérifiées. Base conforme au schéma Prisma, comptes conservés, aucune donnée modifiée.

## AUTH-02.6.1 — Index canoniques des emails (D-04) : préparation

Date : 19 novembre 2026. **Migration préparée, NON appliquée.** Lectures seules uniquement sur Neon. Aucun compte modifié, aucun worker, aucun email, aucune désignation, aucun commit, aucun test Jest.

### 1. Audit en lecture seule (`08-canonical-index-preflight-readonly.sql`, nouveau)

| Contrôle | Résultat |
| --- | --- |
| Index de `User` | `User_pkey`, `User_email_key` (unicité **exacte**), valides : **conservés** |
| Index de `UserInvitation` | `_pkey`, `_tokenHash_key`, `_emailCanonical_status_idx`, `_createdById_createdAt_idx`, `_revokedById_idx`, `_activatedUserId_idx`, `_status_expiresAt_idx` : valides, conservés |
| Contraintes | `User` : PK et NOT NULL ; `UserInvitation` : PK, 3 clés étrangères, 2 CHECK, NOT NULL |
| Comptes et identités canoniques | 9 et 9 → **0 collision** |
| Invitations | **0** (aucun statut) ; 0 doublon PENDING ; 0 `emailCanonical` non conforme ; 0 PENDING visant un compte existant |
| Index à créer déjà présents | Aucun |
| Transactions longues | 0 |
| `prisma migrate status` | 23 migrations locales ; **1 seule en attente** : `20261119020000_add_canonical_identity_indexes` |

**Aucun motif d'arrêt.**

### 2. Migration préparée — `prisma/migrations/20261119020000_add_canonical_identity_indexes/migration.sql`

```sql
SET lock_timeout = '5s';
CREATE UNIQUE INDEX "User_email_canonical_key" ON "User" (lower(btrim("email")));
CREATE UNIQUE INDEX "UserInvitation_one_pending_per_email" ON "UserInvitation" ("emailCanonical") WHERE "status" = 'PENDING';
RESET lock_timeout;
```

- **Compatibilité.** PostgreSQL 18 : `lower` et `btrim` sont immuables, utilisables dans un index d'expression avec la collation par défaut ; index partiel sur une valeur d'enum déjà validée. Prisma 7 : SQL libre dans le fichier de migration ; création **non concurrente**, donc compatible avec la transaction de migration et versionnée (pas de `CONCURRENTLY`).
- **Effets.** Deux index uniques, rien d'autre. Aucun `INSERT`, `UPDATE`, `DELETE` ni `DROP`, aucun compte modifié, `User_email_key` conservé.
- **Verrou.** `SHARE` bref sur `User` (9 lignes) et `UserInvitation` (0 ligne) ; `lock_timeout` de 5 s.

### 3. Modifications de code locales

| Fichier | Changement |
| --- | --- |
| `src/modules/auth/auth.service.ts` | **D-08, connexion AUTH-01** : `findLoginUser()`. Correspondance **exacte d'abord** (comportement inchangé), puis identité canonique `lower(btrim(email))` (même règle que `canonicalInvitationEmail`), acceptée **seulement si elle désigne exactement un compte**. Message générique, bcrypt factice et contrôle `active` inchangés |
| `src/modules/auth/auth.service.spec.ts` | Simulation `$queryRaw` ajoutée et cas « identité ambiguë → 401 ». **Non exécuté** (Jest interdit) |
| `prisma/schema.prisma` | Commentaires documentant les deux index manuels ; diff Prisma **strictement identique** (même empreinte) |
| `docs/sql/auth-02-5/08-canonical-index-preflight-readonly.sql` | Nouvel audit en lecture seule |
| `docs/sql/auth-02-5/06-post-migration-verification.sql` | Correctif `array_agg(e::text …)` (phase 2C) |

Comportement des invitations quand l'adresse a déjà un compte (code inchangé, vérifié) :
- **création ou renvoi** : `existingCanonicalUser()` → **409** « Cette identité possède déjà un compte… » ;
- **activation** : refus générique, tentative comptée ;
- **course résiduelle** : l'index unique fait échouer l'insertion (P2002), transformé en **409** par `invitationTransaction`. Aucun second compte n'est possible.

### 4. Vérifications locales

| Contrôle | Résultat |
| --- | --- |
| `tsc -p tsconfig.build.json --noEmit` | Code 0 |
| `prisma validate` | Valide |
| Connexion selon la casse (en mémoire, faux client Prisma, secret JWT **éphémère**) | **9/9** : casse exacte (une requête, inchangé) ; majuscules ; espaces ; compte historique non canonique (exact et autre casse) ; mauvais mot de passe → 401 ; compte inactif → 401 ; adresse inconnue → 401 ; identité ambiguë → 401 sans choisir de compte |
| Non-régression (capacités, administration, garde de seed) | 32/32, 32/32, 11/11 |
| `git diff --check` | Aucun problème |
| Lanceur | Mode `deploy` rendu paramétrable par `--expect` (liste explicite obligatoire). **Défaut corrigé** : Prisma écrit « Following migration have not yet been applied » au **singulier** pour une seule migration ; l'ancien analyseur aurait refusé le déploiement (échec sans danger). Analyseur testé hors connexion (singulier, pluriel, à jour) |

### 5. Risques

1. **Dérive Prisma liée à l'index d'expression** : Prisma ne représente pas ces index. L'index partiel existant n'a produit aucune dérive (phase 2C), mais le comportement pour un index d'**expression** doit être **confirmé** par `migrate diff` juste après l'application.
2. **Unicode** : `canonicalInvitationEmail` (JavaScript `toLowerCase`) et `lower()` de PostgreSQL peuvent diverger hors ASCII (0 adresse non ASCII aujourd'hui). Une collision manquée par `existingCanonicalUser` est alors bloquée par l'index (P2002 → 409) : échec sûr, jamais de doublon.
3. **Modification d'AUTH-01** (connexion) : la correspondance exacte reste prioritaire. La recherche canonique ajoute une requête uniquement pour les adresses non trouvées en exact.
4. Spec Jest adaptée mais **non exécutée**.

### 6. Commande d'application proposée (NON exécutée)

```text
node <scratchpad>/neon-runner.cjs deploy --backup-branch backup-before-auth02 --expect 20261119020000_add_canonical_identity_indexes --execute
```

Elle exécute :
1. réveil de la compute ;
2. contrôle : **exactement** cette migration en attente (sinon arrêt) ;
3. `prisma migrate deploy` (endpoint direct) ;
4. `migrate status`.

Juste avant : relancer `08-canonical-index-preflight-readonly.sql` (arrêt si une collision est apparue).

Vérifications après application (lecture seule) :
1. `migrate status` : 23 migrations, à jour ;
2. requête de vérification de `03-canonical-unique-indexes.sql` : 2 index uniques et valides ;
3. `08` section 1 : index existants intacts ;
4. `migrate diff --from-config-datasource --to-schema=prisma/schema.prisma --script` : migration vide attendue (risque 1) ;
5. 9 comptes conservés.

### 7. Tests de connexion à réaliser après application (manuels, API locale)

Avec un compte de test existant `x@domaine` (identifiant lu dans l'application, sans exposer de mot de passe) :
1. connexion avec la casse exacte ;
2. avec `X@DOMAINE` ;
3. avec des espaces autour ;
4. avec un mauvais mot de passe → 401 ;
5. avec une adresse inconnue → 401.

Puis, après l'activation du module (phase 5) : le compte créé par invitation se connecte quelle que soit la casse saisie.

## Vérification de la branche cible (avant `20261119020000`)

Date : 19 novembre 2026. Lectures seules (`pg_settings` `neon.*` et `_prisma_migrations`, transaction `READ ONLY`). **Aucune migration exécutée, aucune branche touchée.**

| Élément | Constat |
| --- | --- |
| Endpoint de `DATABASE_URL` (direct) | `ep-rough-tree-****` (région `us-east-1`), base `neondb` ; poolé et direct = **même** endpoint |
| Branche Neon de cet endpoint (lue sur le serveur : `neon.branch_id`) | `br-frosty-sun-****`, projet `late-glade-****` |
| Nom de la branche | **Non exposé par PostgreSQL** : la correspondance entre `br-frosty-sun-…` et « production » ne peut être établie que dans la console Neon |
| Indice : `.env` | Dernière modification le 12 octobre 2026, donc l'endpoint est configuré **bien avant** la création de `backup-before-auth02` (aujourd'hui) : il ne peut pas s'agir de l'endpoint de cette sauvegarde |
| Migrations sur la cible | **22 appliquées**, 0 échec ; les 3 AUTH-02 terminées aujourd'hui entre 17:53:00 et 17:53:05 UTC |
| `--backup-branch` | Uniquement **validé** (format) et **affiché**. La destination de `prisma migrate deploy` est construite **exclusivement** depuis `DATABASE_URL` (endpoint direct). Le lanceur ne se connecte jamais à la sauvegarde |

**Statut : identité probable mais non prouvée par nom. Arrêt avant la migration** jusqu'à confirmation dans la console Neon :
1. dans « Branches », la branche « production » a l'identifiant `br-frosty-sun-…` et son compute l'endpoint `ep-rough-tree-…` ;
2. `backup-before-auth02` a un autre identifiant et un autre endpoint ;
3. facultatif, pour attester que la sauvegarde est intacte : dans l'éditeur SQL de la console, **sur `backup-before-auth02`**, `SELECT count(*) FROM "_prisma_migrations";` → **19** attendu (état d'avant AUTH-02).

## AUTH-02.6 — Migration canonique appliquée et configuration Brevo (développement)

Date : 19 novembre 2026. Cible : branche Neon **`production`** du projet actuel (environnement de **développement et de test**), identifiant `br-frosty-sun-…` confirmé par le propriétaire et **revérifié sur le serveur** (`neon.branch_id`) juste avant l'écriture. `backup-before-auth02` n'a **jamais été contactée**. Aucun seed, aucun changement de rôle ou de statut, aucune désignation, aucun email, worker non démarré, aucun commit.

### A. Confirmation de la cible

- Lanceur : le mode `deploy` exige désormais `--expect-branch` (préfixe de `neon.branch_id`), refuse une valeur égale à la branche de sauvegarde, et lit `neon.branch_id` **sur la connexion cible** avant `prisma migrate deploy`.
- `--backup-branch` reste purement déclaratif (validé et affiché, jamais utilisé comme destination).

### B. Migration `20261119020000_add_canonical_identity_indexes`

| Contrôle préalable | Résultat |
| --- | --- |
| Migrations appliquées / en attente | 22 / **1 seule** (`20261119020000…`) |
| Fichier de migration inchangé | Instructions **identiques** au contenu audité (`sha256 15e57b69…`) |
| `08-canonical-index-preflight-readonly.sql` | 9 comptes, 9 identités, **0 collision**, 0 invitation, index absents, 0 transaction longue |

Commande exécutée **une seule fois** :

```text
node <scratchpad>/neon-runner.cjs deploy --backup-branch backup-before-auth02 --expect 20261119020000_add_canonical_identity_indexes --expect-branch br-frosty-sun --execute
```

Résultat : `Branche cible vérifiée sur le serveur : br-frosty-sun…` → `Applying migration 20261119020000_add_canonical_identity_indexes` → `All migrations have been successfully applied.` → `Database schema is up to date!` (code 0).

### C. Contrôles post-migration (lecture seule)

| Contrôle | Résultat |
| --- | --- |
| Migrations | **23 appliquées**, 0 échec |
| Nouveaux index | `User_email_canonical_key` (`lower(btrim(email))`) et `UserInvitation_one_pending_per_email` (`WHERE status = 'PENDING'`) : uniques, **valides, prêts** |
| Index existants | `User_pkey`, `User_email_key` et les 7 index de `UserInvitation` : **conservés et valides** |
| Comptes | **9, tous actifs** ; 9 identités canoniques → **0 collision** |
| Résolution canonique (sans email affiché) | Chaque compte est retrouvé **exactement une fois** depuis son adresse en MAJUSCULES (9/9) et entourée d'espaces (9/9) |
| Plan de requête | La recherche canonique de connexion utilise **`Index Scan using "User_email_canonical_key"`** |
| Écart Prisma | `migrate diff` → **« This is an empty migration »** : l'index d'expression ne crée aucun écart (risque levé) |
| Connexion selon la casse | Logique prouvée (9/9 en mémoire, phase 2.6.1, et résolution SQL ci-dessus). **Test réel par l'API non réalisé** : il nécessite le mot de passe d'un compte, que Claude ne détient pas. Procédure : AUTH-02.6.1 §7 |

### D. Configuration Brevo

**Audit du code.** Variables réellement lues, et format imposé par les validateurs :

| Variable | Lue par | Format exigé | État `.env` local |
| --- | --- | --- | --- |
| `BREVO_API_KEY` | `BrevoSettings` (worker) | 20 à 512 caractères ASCII imprimables, sans espace | **Vide : à fournir** |
| `BREVO_SENDER_EMAIL` | idem | adresse simple, au plus 254 caractères, expéditeur **actif** chez Brevo | **Vide : à fournir** |
| `BREVO_SENDER_NAME` | idem | 1 à 70 caractères, sans caractère de contrôle | `Velarium` |
| `BREVO_HTTP_TIMEOUT_MS` | idem | 1000 à 30000 | `10000` |
| `INVITATION_EMAIL_TIMEZONE` | idem | zone IANA | `Africa/Abidjan` |
| `INVITATION_DELIVERY_KEYRING` | API (chiffrement) et worker (déchiffrement) | `version:64 hexadécimaux`, versions distinctes, clés distinctes, non nulle, ≠ clé Google | **Générée localement** (version 1, 256 bits, jamais affichée) |
| `INVITATION_DELIVERY_ACTIVE_KEY_VERSION` | idem | entier ≥ 1 présent dans le trousseau | `1` |
| `INVITATION_DELIVERY_WORKER_ENABLED` | `invitation-delivery-worker.main.ts` | doit valoir exactement `true` pour démarrer | `false` (worker refusé) |
| `WEB_URL` | `InvitationSettings.activationOrigin()` | HTTPS, ou HTTP en local | Déjà présent → origine `http://localhost:3000` |

Ajouts au `.env` : **uniquement les variables absentes**, fins de ligne CRLF conservées, `.env` ignoré par Git, aucune valeur affichée. En développement local, le trousseau est partagé par l'API et le worker (un seul `.env`) ; en production, il faudra une clé distincte, réservée au serveur et au worker.

**Vérifications en mémoire** (vrais services, sans réseau ni base, token et mot de passe **factices**) : **11/11**.
- Trousseau valide ; chiffrement aller-retour avec la clé locale (version 1).
- Politiques valides (bail de 60 s, 3 tentatives) ; origine `http://localhost:3000`.
- Lien `http://localhost:3000/auth/activate#token=<64 hex>`.
- Email : lien **direct** dans le HTML, sans redirecteur généré par Velarium ; texte brut avec le lien et le rôle.
- **Brevo non configuré → `BrevoConfigurationError`** (attendu) ; `assertConfiguration()` du worker refuse (attendu) ; worker désactivé.

**Documentation Brevo vérifiée** (developers.brevo.com) :
- `GET /v3/account` et `GET /v3/senders` (en-tête `api-key`) : lectures ; le champ `active` d'un expéditeur signifie « true=activated ».
- **Suivi des clics :** aucun paramètre d'API documenté pour le désactiver par email. `removeTrackingPixel` et `contactPixelTrackingConsent` concernent le pixel d'ouverture (`removeTrackingPixel` : offre Enterprise seulement ; « Click tracking is unchanged »). Le chemin du réglage dans l'interface Brevo n'est **pas confirmé** par la documentation lue.
- **Mode bac à sable documenté :** `X-Sib-Sandbox: drop` → réponse 201 avec `messageId`, aucun envoi, aucun journal. Non pris en charge par le transport actuel (voir les anomalies).

**Authentification et statut de l'expéditeur : NON VÉRIFIÉS**, faute de clé. Script prêt, en lecture seule, qui n'affiche jamais la clé et masque les adresses :

```text
node <scratchpad>/brevo-readonly-check.cjs --execute
```

Il appelle `GET /v3/account` puis `GET /v3/senders`, et confirme que `BREVO_SENDER_EMAIL` est déclaré et **actif**. Testé sans clé : arrêt sans aucun appel.

### E. Variables manquantes, anomalies et conditions du premier test

**Manquantes :** `BREVO_API_KEY`, `BREVO_SENDER_EMAIL` (API) ; `AUTH_INVITATIONS_ENABLED=true` (frontend `.env.local`, phase 5).

**Anomalies et points d'attention :**
1. Le **nom** de branche Neon n'est pas exposé par PostgreSQL : correspondance établie par l'identifiant confirmé par le propriétaire et revérifiée sur le serveur.
2. Le suivi des clics ne peut pas être désactivé par l'API (non documenté) : à **vérifier dans le compte Brevo** et à **contrôler sur l'email reçu** (le `href` doit être exactement `http://localhost:3000/auth/activate#token=…`, sans domaine Brevo). Sinon, le token transiterait par Brevo.
3. Le mode bac à sable `X-Sib-Sandbox: drop` permettrait de valider la requête Brevo sans envoi réel. Il exigerait une petite évolution du transport (en-tête activé par une variable explicite, par exemple `BREVO_SANDBOX=true`). Proposé, **non implémenté**.
4. Si l'API locale tourne déjà, elle doit être **redémarrée** pour lire les nouvelles variables.

**Conditions du premier test d'invitation :**
1. Renseigner `BREVO_API_KEY` (clé dédiée au développement) et `BREVO_SENDER_EMAIL` (expéditeur actif) ; lancer `brevo-readonly-check.cjs --execute` (autorisation).
2. Désactiver le suivi des clics pour les emails transactionnels dans le compte Brevo (réglage à confirmer dans l'interface).
3. Fournir **l'adresse de test autorisée** du destinataire.
4. Phase 4 : désigner le responsable principal (autorisation spécifique). **Un seul AVOCAT actif** existe : c'est l'unique candidat.
5. Phase 5 : importer `InvitationFoundationModule` (modification de code), `AUTH_INVITATIONS_ENABLED=true` dans le frontend local, redémarrage des deux applications.
6. Phase 6 : invitation → contrôle de l'outbox → worker `--once` avec `INVITATION_DELIVERY_WORKER_ENABLED=true` **pour ce seul processus** (pas dans `.env`) → email reçu → activation → connexion (avec différentes casses).

## AUTH-02.6 — Vérification Brevo et préparation du responsable principal

Date : 19 novembre 2026. Lectures seules sur Neon (branche `production` `br-frosty-sun-…`). **Aucun email, aucune désignation, aucun compte modifié, module et worker inactifs, aucune migration, aucun commit.**

### Phase 1 — Brevo : BLOQUÉE (configuration mal placée)

| Contrôle | Résultat |
| --- | --- |
| `BREVO_API_KEY` dans `.env` (ligne 51) | **Vide** |
| `BREVO_SENDER_EMAIL` dans `.env` (ligne 52) | **Vide** |
| `.env.example` (lignes 14 à 16) | **Contient** une valeur de 91 caractères pour `BREVO_API_KEY` (format d'une vraie clé), un expéditeur (17 caractères) et un nom (18 caractères). Valeurs **non affichées** |
| Statut Git de `.env.example` | **Suivi** et modifié (`M`), **non commité** : la clé n'est pas exposée à ce jour, mais un commit la publierait |
| Script `brevo-readonly-check.cjs` | **Non exécuté**. L'application lit `.env`, pas `.env.example` ; aucun appel à Brevo |
| Suivi des clics | Non vérifiable par l'API (non documenté) : **vérification manuelle** dans le compte Brevo, puis contrôle du `href` de l'email reçu |
| Chiffrement de l'outbox | **OK** : trousseau valide, aller-retour réussi (version 1), politiques valides, origine `http://localhost:3000` |
| Worker | **Désactivé** (`INVITATION_DELIVERY_WORKER_ENABLED=false`) |

### Phase 2 — Responsable principal (lecture seule)

| Contrôle | Résultat |
| --- | --- |
| Autorité, délégations, événements, invitations | **0 / 0 / 0 / 0** : aucun responsable désigné |
| Comptes actifs par rôle | AVOCAT 1, COLLABORATEUR_ASSOCIE 5, SECRETARIAT 2, COMPTABLE 1 (9 au total, aucun inactif) |
| Compte AVOCAT éligible (**unique**) | `cmrimauuc0000b4whso2ybpb1`, « Me Awa Kouassi », `awakouassi@gmail.com`, créé le 2026-07-13, TOTP historique non configuré |
| Adresse de seed connue | **Non** ; aucun compte ne porte une adresse de seed historique |

Observation : l'adresse du candidat est une adresse personnelle (Gmail). Acceptable pour la base de test ; à éviter pour la future production (le responsable devrait utiliser une adresse professionnelle du cabinet).

Script `04-designate-principal.psql` relu : verrou de table, verrou `FOR SHARE` du candidat, contrôles avec arrêt (aucune autorité existante, candidat actif et AVOCAT, référence valide, aucune délégation ni invitation), insertion `version = 1` et événement `PRINCIPAL_DESIGNATED`, confirmation `\prompt` avant `COMMIT`. Il exige une session **en écriture** et une entrée interactive.

Lanceur : nouveau mode `designate`, **préparé et testé en simulation uniquement** :
- paramètres obligatoires `--candidate`, `--decision-ref`, `--expect-branch` (revérifié sur le serveur) et `--confirm` ;
- `--confirm ANNULER` = **répétition réelle terminée par `ROLLBACK`** (rien n'est conservé) ;
- `--confirm VALIDER` = `COMMIT`.

### Procédure proposée

1. **Corriger la configuration (autorisation requise) :** déplacer les trois valeurs Brevo de `.env.example` (lignes 14 à 16) vers `.env` (lignes 51 à 53), puis remettre `.env.example` à des valeurs vides. Aucune valeur n'est affichée ; aucun commit tant que ce n'est pas fait.
2. Lancer `brevo-readonly-check.cjs --execute` : authentification et expéditeur actif (lecture seule, aucun envoi).
3. Désactiver manuellement le suivi des clics dans le compte Brevo.
4. Désignation (autorisation spécifique, avec une référence de décision sans secret, par exemple `DEV-20261119-principal-test`) :
   - **répétition** : `node <scratchpad>/neon-runner.cjs designate --candidate cmrimauuc0000b4whso2ybpb1 --decision-ref <réf> --expect-branch br-frosty-sun --confirm ANNULER --execute` ;
   - puis, sur votre accord, la même commande avec `--confirm VALIDER` ;
   - vérifications : une ligne d'autorité (version 1), un événement `PRINCIPAL_DESIGNATED`, aucun compte modifié.

### Points bloquants

1. **Secrets Brevo dans `.env.example`**, fichier suivi par Git : ne rien commiter tant que ce n'est pas corrigé.
2. Authentification et expéditeur Brevo non vérifiés (dépend du point 1).
3. Suivi des clics : vérification manuelle obligatoire.

## AUTH-02.6 — Sécurisation des secrets Brevo, vérification Brevo et répétition de la désignation

Date : 19 novembre 2026. Autorisations : transfert local des valeurs Brevo, nettoyage de `.env.example`, vérification Brevo en lecture seule, répétition de la désignation avec `ROLLBACK`. **Aucun email, aucune désignation définitive, worker non démarré, aucune migration, aucun commit.**

### Phase 1 — Sécurisation des secrets

| Contrôle | Résultat |
| --- | --- |
| Transfert `.env.example` → `.env` | `BREVO_API_KEY` (89 caractères, structure `xkeysib-<64 hex>-<16 alnum>` valide), `BREVO_SENDER_EMAIL` (17), `BREVO_SENDER_NAME` (18, écrit entre guillemets si nécessaire). Autres variables conservées, CRLF conservé. **Aucune valeur affichée** |
| Particularité | La clé était saisie sous la forme `= "…"` (espace et guillemets). Première simulation arrêtée par le contrôle de format, sans rien écrire ; le script de transfert a été corrigé (même normalisation que `dotenv`) |
| `.env.example` | Remis à des valeurs d'exemple : `BREVO_API_KEY=` (vide), `BREVO_SENDER_EMAIL=no-reply@example.com`, `BREVO_SENDER_NAME=Velarium` |
| `.env` ignoré par Git | **Oui** |
| Historique Git (tous les refs, deux dépôts) | **0 commit** contenant la clé (y compris le dernier commit poussé `ef91a7c`) |
| Index, fichiers suivis, fichiers non suivis non ignorés, stash (deux dépôts) | **Aucune occurrence** |
| Rotation de la clé | **Non nécessaire du point de vue Git** : la clé n'a jamais été commitée, préparée ni poussée. Réserve : l'historique local de l'éditeur (VS Code, Local History) peut conserver une copie de `.env.example` contenant la clé ; elle ne quitte pas le poste, mais peut être purgée par prudence |

### Phase 2 — Brevo (lecture seule, aucun envoi)

| Contrôle | Résultat |
| --- | --- |
| Authentification `GET /v3/account` | **OK** : compte `ac***@gmail.com`, offre **free** (limite d'envoi), relais transactionnel activé |
| Expéditeurs déclarés `GET /v3/senders` | 3, **tous actifs** : `co***@sifia-africa.net`, `in***@a-credi.com`, `as***@nuum-ci.com` |
| `BREVO_SENDER_EMAIL` configuré | `gr***@nuum-ci.com` : **ABSENT de la liste des expéditeurs** → **non vérifié**. Un envoi risque d'être refusé ou dégradé |
| Configuration acceptée par le code | `BrevoSettings.read()` OK ; `assertConfiguration()` du worker OK (bail de 60 s > délai de 10 s + marge de 15 s) |
| Worker | **Désactivé** (`INVITATION_DELIVERY_WORKER_ENABLED="false"`) |
| Suivi des clics | Non vérifiable par l'API : **vérification manuelle** requise |

### Phase 3 — Répétition de la désignation (`--confirm ANNULER`)

Commande : `neon-runner.cjs designate --candidate cmrimauuc0000b4whso2ybpb1 --decision-ref DEV-20261119-principal-test --expect-branch br-frosty-sun --confirm ANNULER --execute`

| Étape | Résultat |
| --- | --- |
| Branche cible | Revérifiée sur le serveur : `br-frosty-sun…` |
| Verrous | `LOCK TABLE` et `FOR SHARE` sur le candidat : OK |
| Contrôles d'arrêt | Tous franchis : aucune autorité existante, candidat actif et AVOCAT, référence valide, aucune délégation ni invitation |
| Insertions (dans la transaction) | Autorité `cabinet` → `cmrimauuc0000b4whso2ybpb1`, version 1, référence `DEV-20261119-principal-test` ; événement `PRINCIPAL_DESIGNATED` (sujet = candidat, version 1). **Acceptées par toutes les contraintes** (CHECK singleton, CHECK acteur et référence, clés étrangères) |
| Confirmation | `ANNULER` → **`ROLLBACK`** (« Annulé. Aucune modification. ») |
| Persistance (relecture) | **0** autorité, **0** événement, **0** délégation, **0** invitation ; comptes et rôles inchangés |

**Aucune désignation définitive n'a été effectuée** (`--confirm VALIDER` non exécuté).

### Points bloquants pour le premier envoi

1. **Expéditeur non déclaré** : ajouter et valider `gr***@nuum-ci.com` comme expéditeur dans Brevo, **ou** remplacer `BREVO_SENDER_EMAIL` par un expéditeur déjà actif (par exemple celui du même domaine `nuum-ci.com`). Puis relancer `brevo-readonly-check.cjs --execute` (le code de sortie doit valoir 0).
2. **Suivi des clics** à désactiver et à vérifier manuellement.
3. Désignation définitive : autorisation spécifique (`--confirm VALIDER`).
4. Adresse de test du destinataire à fournir.

## AUTH-02.6.4 — Désignation définitive du responsable principal et validation Brevo

Date : 20 novembre 2026. Seule écriture métier : la désignation du responsable principal et son événement d'audit (autorisation explicite du propriétaire). Aucun compte créé ou modifié, aucun email, worker non démarré, module d'invitation non activé, aucune migration, aucun commit.

### Phase A — Contrôles avant écriture

| Contrôle | Résultat |
| --- | --- |
| Branche | `neon.branch_id` = **`br-frosty-sun-atlvrzr1`** (correspondance **exacte**, imposée par `--expect-branch` complet). Le journal ne contenait que le préfixe masqué ; l'identifiant complet avait été lu sur le serveur lors de la vérification de branche |
| Migrations | 23 appliquées, 0 échec |
| Autorité, délégations, invitations, événements | 0 / 0 / 0 / 0 |
| Référence `DEV-20261119-principal-test` | Jamais utilisée (0 événement, 0 autorité) |
| Candidat `cmrimauuc0000b4whso2ybpb1` | « Me Awa Kouassi », AVOCAT, actif |
| Intégrité des outils | `04-designate-principal.psql` (`sha256 7183b2f6…`, modifié le 2026-11-19 à 15:42:47) et `neon-runner.cjs` (`sha256 31a79f83…`, 20:12:12) **inchangés depuis la répétition validée** (20:16:50) ; les 7 contrôles du script sont présents |
| Empreinte de référence des comptes | 9 comptes ; `md5(id:role:active:md5(passwordHash):updatedAt)` = `3307cc95…` |

### Phase B — Désignation

1. **Répétition** (`--confirm ANNULER`) : contrôles franchis, insertions acceptées, puis `ROLLBACK`. Relecture : 0 autorité, 0 événement, empreinte inchangée.
2. **Désignation définitive** (`--confirm VALIDER`), exécutée **une seule fois** :

```text
node <scratchpad>/neon-runner.cjs designate --candidate cmrimauuc0000b4whso2ybpb1 --decision-ref DEV-20261119-principal-test --expect-branch br-frosty-sun-atlvrzr1 --confirm VALIDER --execute
```

Résultat : `Branche cible vérifiée sur le serveur : br-frosty-sun-atlvrzr1…` → `INSERT 0 1` (autorité) → `INSERT 0 1` (événement) → `COMMIT` → « Désignation validée ». Code 0.

### Phase C — Vérifications après désignation (lecture seule)

| # | Vérification | Résultat |
| --- | --- | --- |
| 1 | Autorité unique | **1 ligne** (`id = cabinet`) |
| 2 | Principal | `cmrimauuc0000b4whso2ybpb1`, « Me Awa Kouassi », AVOCAT, actif ; **version 1** |
| 3 | Référence | `DEV-20261119-principal-test` ; désignée le 2026-11-20 à 07:39:07 UTC |
| 4 | Événement d'audit | 1 `PRINCIPAL_DESIGNATED` : identifiant `adm_…`, sans acteur applicatif, sujet = principal, référence administrative, version 1 |
| 5 | Délégations, invitations, livraisons | 0 / 0 / 0 (1 seul événement au total) |
| 6 | Comptes | **9, tous actifs** |
| 7 | Rôles, statuts, mots de passe | **Empreinte identique** (`3307cc95…`) : aucune modification |

### Phase D — Brevo (lecture seule)

| Contrôle | Résultat |
| --- | --- |
| Authentification | **OK** (offre free, relais transactionnel activé) |
| Expéditeur `gr***@nuum-ci.com` | **ABSENT** des expéditeurs déclarés (3 actifs : `co***@sifia-africa.net`, `in***@a-credi.com`, `as***@nuum-ci.com`). **BLOQUANT** pour l'envoi. Valeur **non modifiée** |
| Configuration acceptée par le code | `BrevoSettings.read()` OK ; `assertConfiguration()` du worker OK |
| Chiffrement | Trousseau valide, aller-retour réussi (version 1) |
| Worker | **Désactivé** (`"false"`) |

### Phase E — État et préparation de l'activation (lecture seule)

| Élément | Constat |
| --- | --- |
| `InvitationFoundationModule` | **Non importé** dans `AppModule` (0 référence) : routes d'invitation inexistantes (404) |
| Frontend | `AUTH_INVITATIONS_ENABLED` **absent** de `.env.local` ; lu côté serveur (`invitations-server.ts`, valeur exacte `"true"`) |
| Création | `POST /api/invitations` (principal ou délégué, limitation, trousseau requis) → `delivery.status = PENDING`, `emailSubmitted: false` |
| Activation | `POST /api/invitations/activation/validate` puis `/complete` (publiques, limitées). Conditions : invitation PENDING, les deux dates non échues (48 h par défaut), moins de 5 tentatives, version d'autorité courante, émetteur toujours habilité, email canonique identique, aucun compte existant, nouveau mot de passe de 8 caractères à 72 octets, différent du provisoire et confirmé |
| Outbox | 1 `InvitationDelivery` PENDING chiffrée par invitation, dans la même transaction ; worker : réclamation, préparation, envoi, enregistrement |
| Build | `nest build` produit `dist/src/…` (car `prisma/*.ts` est inclus). Worker compilé : `dist/src/modules/auth/invitations/invitation-delivery-worker.main.js`. À exécuter **compilé** (l'injection de dépendances Nest exige les métadonnées de décorateurs, que `tsx` ne génère pas) |
| Observation hors périmètre | `start:prod` (`node dist/main`) pointe vers un chemin inexistant (la sortie réelle est `dist/src/main.js`) |

### Éléments restant à configurer

1. **Expéditeur Brevo** `gr***@nuum-ci.com` à ajouter et valider dans Brevo (Senders), puis relancer `brevo-readonly-check.cjs --execute` (code de sortie 0 attendu).
2. **Suivi des clics** à désactiver dans le compte Brevo (vérification sur l'email reçu).
3. **Adresse du destinataire de test** explicitement autorisée.
4. Autorisations distinctes : import du module (modification de code), drapeau frontend, démarrage du worker `--once`.

### Procédure exacte du premier test d'invitation (à exécuter sur autorisation)

1. **Préalables :** expéditeur actif (contrôle Brevo, code 0), suivi des clics désactivé, adresse de test confirmée.
2. **Activation backend :** ajouter `InvitationFoundationModule` aux `imports` de `AppModule` (une ligne) ; `tsc` à 0.
3. **Activation frontend :** `AUTH_INVITATIONS_ENABLED=true` dans `velarium_front/.env.local`.
4. **Démarrage :** API `npm run start:dev` (port 2026), frontend `npm run dev` (port 3000) ; relancer si ces applications tournaient déjà.
5. **Responsable :** connexion de Me Awa Kouassi → Rôles & sécurité. Onglet Invitations visible, onglet Délégations visible, contrôles d'administration présents (capacités `PRINCIPAL`, 7 rôles).
6. **Invitation :** inviter l'adresse de test (par exemple rôle JURISTE). Message « Invitation enregistrée. L'envoi de l'email est en attente de traitement. »
7. **Outbox (SQL en lecture seule) :** 1 `UserInvitation` PENDING, 1 `InvitationDelivery` PENDING avec chiffré, 1 événement `INVITATION_CREATED`.
8. **Worker, un seul cycle :**
   - `npm run build` (local, sans base) ;
   - Git Bash : `INVITATION_DELIVERY_WORKER_ENABLED=true node dist/src/modules/auth/invitations/invitation-delivery-worker.main.js --once` ;
   - PowerShell : `$env:INVITATION_DELIVERY_WORKER_ENABLED='true'; node dist/src/modules/auth/invitations/invitation-delivery-worker.main.js --once; Remove-Item Env:INVITATION_DELIVERY_WORKER_ENABLED`.

   Le drapeau ne vaut que pour ce processus ; `.env` reste à `false`. Résultat attendu (SQL) : livraison `SUBMITTED`, `providerMessageId` renseigné, chiffré purgé.
9. **Réception :** un seul email ; `href` exactement `http://localhost:3000/auth/activate#token=…` (aucun domaine Brevo) ; mot de passe provisoire, rôle, dates, consigne.
10. **Activation :** ouvrir le lien (fenêtre privée) → fragment retiré de l'URL → étape 1 (email et mot de passe provisoire) → étape 2 (nom, mot de passe personnel et confirmation) → « Votre compte est activé ».
11. **Vérification (SQL en lecture seule) :** invitation `ACCEPTED`, nouveau `User` (rôle de l'invitation, actif, email canonique), événement `INVITATION_ACCEPTED`, 10 comptes.
12. **Connexion :** le nouvel utilisateur se connecte (casse exacte, puis majuscules) ; réutilisation du lien refusée ; mot de passe provisoire refusé à la connexion.
13. **Permissions :** le compte JURISTE n'a pas accès à Rôles & sécurité ; ses capacités valent `NONE`.

## AUTH-02.6.5 — Activation locale contrôlée du module d'invitation

Date : 20 novembre 2026. Autorisation : import de `InvitationFoundationModule`, `AUTH_INVITATIONS_ENABLED=true` (frontend local), compilations, tests de consultation et de permissions **sans création d'invitation**. **Aucune invitation, aucun email, worker non démarré, aucun compte modifié, aucune migration, aucun commit.**

### Phase A — Audit avant activation

| Contrôle | Résultat |
| --- | --- |
| Branche | `neon.branch_id` = `br-frosty-sun-atlvrzr1` (exact) |
| Migrations | 23 appliquées, 0 échec |
| Autorité | 1 seule : Me Awa Kouassi (`cmrimauuc0000b4whso2ybpb1`), AVOCAT, active, version 1 |
| Invitations, livraisons, délégations | 0 / 0 / 0 ; 1 événement (`PRINCIPAL_DESIGNATED`) |
| Comptes | 9, tous actifs ; empreinte `3307cc95…` |
| Effets automatiques du module | **Aucun** : ni hook de cycle de vie, ni minuterie, ni planificateur, ni appel réseau. Le module ne fournit ni le worker, ni le transport Brevo, ni le déchiffrement. Ses constructeurs ne font qu'injecter des dépendances |
| Frontend | Le drapeau n'est lu qu'à un endroit, côté serveur (`invitations-server.ts`) |
| Processus existants | Aucun en écoute sur les ports 2026 et 3000 |

### Phases B et C — Activation

| Fichier | Modification |
| --- | --- |
| `velarium_api/src/app.module.ts` | Import de `InvitationFoundationModule` et ajout à `imports` (après `AuthModule`), avec un commentaire. **Seule modification de code** |
| `velarium_front/.env.local` (ignoré par Git) | `AUTH_INVITATIONS_ENABLED=true` (CRLF conservé). Aucune variable `NEXT_PUBLIC_` dans le fichier : rien n'est exposé au navigateur |
| `velarium_api/.env` | Inchangé : `INVITATION_DELIVERY_WORKER_ENABLED=false` |

### Phase D — Compilation et démarrage

| Étape | Résultat |
| --- | --- |
| TypeScript backend (`tsc -p tsconfig.build.json`) | Code 0 |
| `npm run build` | **Échec : mémoire V8 insuffisante** (préexistant, comme ESLint). Effet de bord : `nest build` (`deleteOutDir`) avait vidé `dist`, ignoré par Git |
| `node --max-old-space-size=4096 …/nest.js build` (même allocation que le script `start` du dépôt) | **Réussi** ; `dist/src/app.module.js` contient le module ; worker compilé présent |
| TypeScript frontend | Code 0 |
| `next build` | **Non exécuté** : `next/font/google` nécessite le réseau. Compilation vérifiée par le serveur de développement |
| API (`node --max-old-space-size=4096 dist/src/main.js`) | Démarrée, port 2026. Dépendances résolues. **11 routes mappées** : `POST/GET /api/invitations`, `GET /api/invitations/capabilities` (déclarée avant `/:id`), `GET /api/invitations/:id`, `POST …/:id/revoke`, `POST …/:id/resend`, `POST …/activation/validate`, `POST …/activation/complete`, `GET/POST /api/invitation-delegations`, `POST …/:id/revoke` |
| Frontend (`npm run dev`) | Prêt en 6,1 s, port 3000. Avertissement Turbopack préexistant (plusieurs fichiers de verrouillage) |

Anomalies hors périmètre, signalées seulement : `npm run build` sans `--max-old-space-size` ; `start:prod` (`node dist/main`) vers un chemin inexistant (sortie réelle : `dist/src/main.js`) ; avertissement `pg` sur la sémantique future de `sslmode`.

### Phase E — Tests sans écriture

**Protections HTTP (API, sans session) :**

| Requête | Résultat |
| --- | --- |
| `GET /invitations/capabilities`, `GET /invitations`, `POST /invitations`, `GET /invitation-delegations`, `POST /users/:id/role` (sans session) | **401** pour toutes, refusées avant tout traitement |
| `GET /invitations/capabilities` (jeton invalide) | **401** |
| `POST /invitations/activation/validate` (corps invalide) | **400** (validation) |
| `POST /invitations/activation/validate` (jeton bien formé mais inconnu) | **400 générique** « Informations d'activation invalides ou indisponibles », sans révéler l'existence d'une invitation ; aucune écriture |

**Frontend :**

| Contrôle | Résultat |
| --- | --- |
| `/roles-securite` sans session | **307 → `/auth/login?callbackUrl=…`** |
| `/auth/activate` | 200 ; CSP avec **nonce renouvelé à chaque requête** ; `referrer-policy: no-referrer` ; `no-store` ; `X-Frame-Options: DENY` ; `nosniff` ; `Permissions-Policy`. En développement : `'unsafe-eval'` et `ws:` (React Refresh, absents en production). Aucun formulaire avant l'hydratation |

**Permissions (niveau service, vraie base, lecture seule).** Aucun mot de passe disponible et **aucun jeton fabriqué** : ce serait une session non autorisée. Le calcul exact de l'endpoint `/capabilities` (`describeCapabilities`) a donc été exécuté directement :

| Compte | Résultat |
| --- | --- |
| Me Awa Kouassi (principal) | `PRINCIPAL`, 7 rôles attribuables, `canAdministerUsers: true`, version 1 |
| COLLABORATEUR_ASSOCIE, COMPTABLE, SECRETARIAT (un compte de chaque) | `NONE`, aucun rôle, `canAdministerUsers: false` : **aucune élévation** |
| Identifiant inexistant ou absent | 401 |

**Non exécuté (identifiants requis) :** parcours HTTP et interface connectée en tant que Me Awa Kouassi ou en tant qu'un autre rôle. À réaliser par le propriétaire depuis l'interface (connexion normale).

### Phase F — Contrôles après activation (lecture seule)

| Contrôle | Résultat |
| --- | --- |
| Migrations | 23, 0 échec |
| Autorité | 1 seule, Me Awa Kouassi, version 1 |
| Comptes | 9, tous actifs ; **empreinte identique** (`3307cc95…`) : aucun changement de rôle, de statut ni de mot de passe |
| Invitations, livraisons, délégations | **0 / 0 / 0** |
| Événements | 1 seul (`PRINCIPAL_DESIGNATED`) : aucun événement inattendu |
| Secrets dans les journaux de l'API et du frontend | Aucune occurrence (clé Brevo, trousseau, `JWT_SECRET`, mot de passe de la base, chaîne de connexion) |
| Worker | Aucun processus ; `INVITATION_DELIVERY_WORKER_ENABLED="false"` |
| Brevo | Expéditeur `gr***@nuum-ci.com` **toujours non déclaré** dans Brevo (dernière vérification) : bloquant pour l'envoi |

### État des processus

API (port 2026) et frontend (port 3000) **laissés en marche en local** pour vos tests d'interface. Ils peuvent être arrêtés à tout moment.

### Prérequis du premier test d'invitation (AUTH-02.6.6, nouvelle autorisation requise)

1. Expéditeur `gr***@nuum-ci.com` ajouté et validé dans Brevo ; contrôle en lecture seule `brevo-readonly-check.cjs --execute` (code 0).
2. Suivi des clics désactivé dans Brevo.
3. Adresse du destinataire de test autorisée.
4. Connexion de Me Awa Kouassi dans l'interface et constat visuel de Rôles & sécurité (onglets Invitations et Délégations, contrôles d'administration).
5. Autorisation de créer **une** invitation, puis de lancer le worker `--once` (procédure AUTH-02.6.4, étapes 6 à 13).

## AUTH-02.6.6 — Préparation du premier test d'invitation (sans envoi)

Date : 20 novembre 2026. Opérations **en lecture seule** uniquement : contrôles Brevo (`GET`), lecture du code, requête SQL en transaction terminée par `ROLLBACK`. **Aucune invitation, aucun email, worker non démarré, aucun compte créé ou modifié, autorité inchangée, aucune migration, aucune écriture en base, aucun commit, aucun Jest.**

### Phase A — Brevo (lecture seule)

| Contrôle | Résultat |
| --- | --- |
| Authentification (`GET /v3/account`) | **OK** (une erreur 502 passagère au premier appel, réussite au second). Compte `ac***@gmail.com`, offre **free**, **299 crédits restants**, relais transactionnel activé |
| Expéditeurs déclarés (`GET /v3/senders`) | 3 actifs : `co***@sifia-africa.net`, `in***@a-credi.com`, `as***@nuum-ci.com` |
| `BREVO_SENDER_EMAIL` (`gr***@nuum-ci.com`) | **ABSENT** de la liste. **Bloquant pour l'envoi.** Valeur **non remplacée** |
| Suivi des clics | Non vérifiable par l'API : contrôle manuel dans Brevo |

### Phase B — Audit frontend et cohérence des routes

Aucune session fabriquée, aucun formulaire soumis : audit du code et des routes enregistrées par l'API en cours d'exécution.

| Appel du frontend | Route NestJS | Garde | Cohérence |
| --- | --- | --- | --- |
| `GET /invitations/capabilities` | `GET /api/invitations/capabilities` (déclarée avant `/:id`) | JWT | Oui |
| `GET /invitations?page&limit&status` | `GET /api/invitations` | JWT + gestionnaire | Oui |
| `POST /invitations` | `POST /api/invitations` | JWT + gestionnaire + limitation | Oui |
| `POST /invitations/:id/revoke`, `…/resend` | idem | JWT + gestionnaire + limitation | Oui |
| `POST /invitations/activation/validate`, `…/complete` | idem (`@Public`) | limitation | Oui |
| `GET`/`POST /invitation-delegations`, `POST …/:id/revoke` | idem | JWT (+ principal dans le service) | Oui |
| `/users/admin`, `/users/:id/role`, `deactivate`, `reactivate`, `PATCH /users/:id/profile` | idem (AUTH-02.3.4) | JWT + rôles | Oui |

Contrats de réponse : `POST /invitations` renvoie `{ invitation, delivery: { status, emailSubmitted: false } }` (`invitations.service.ts`), conforme à `InvitationCreated` (`invitations-contract.ts`). Les capacités sont validées strictement côté frontend (`PRINCIPAL` ⇒ administration ; `DELEGATE` ⇒ rôles délégables uniquement ; `NONE` ⇒ aucun rôle) ; toute réponse incohérente est rejetée.

Parcours `/roles-securite` : le drapeau `AUTH_INVITATIONS_ENABLED` est lu côté serveur ; la page interroge `/capabilities`, puis les listes. Les rôles proposés dans la fenêtre d'invitation proviennent exclusivement de `assignableRoles` ; les délégations et l'administration ne s'affichent que pour `PRINCIPAL`. Après création, message attendu : « Invitation enregistrée. L'envoi de l'email est en attente de traitement. » Sans session : `307 → /auth/login`.

**Résultat : aucune incohérence de route ni de contrat.**

### Phase C — État courant (lecture seule, `ROLLBACK`)

| Contrôle | Résultat |
| --- | --- |
| Branche | `br-frosty-sun-atlvrzr1` (exacte) |
| Migrations | 23, 0 échec |
| Autorité | 1 : Me Awa Kouassi (`cmrimauuc0000b4whso2ybpb1`), AVOCAT, actif, version 1, `DEV-20261119-principal-test` |
| Autorités / délégations / invitations / livraisons / événements | 1 / 0 / 0 / 0 / 1 (`PRINCIPAL_DESIGNATED`) |
| Comptes | 9, tous actifs ; empreinte **inchangée** `3307cc95…` |
| Worker | Aucun processus ; `.env` : `INVITATION_DELIVERY_WORKER_ENABLED=false` ; binaire compilé `dist/src/modules/auth/invitations/invitation-delivery-worker.main.js` à jour (compilé après l'activation du module) |
| Serveurs locaux | API (port 2026) et frontend (port 3000) en marche |

### Prérequis restants (côté propriétaire)

1. **Ajouter et valider l'expéditeur `gr***@nuum-ci.com` dans Brevo** (ou décider explicitement d'un autre expéditeur déjà validé ; aucun remplacement automatique). Contrôle : `brevo-readonly-check.cjs --execute` → code 0.
2. **Désactiver le suivi des clics** dans Brevo.
3. **Communiquer l'adresse du destinataire de test autorisée** (non encore enregistrée comme compte : sinon l'invitation est refusée).
4. **Se connecter en tant que Me Awa Kouassi** et constater Rôles & sécurité (onglets Invitations et Délégations, administration).
5. **Nouvelle autorisation** : créer **une** invitation JURISTE, puis lancer le worker `--once`.

### Procédure exacte du premier test (à exécuter seulement sur autorisation)

1. **Contrôles préalables** : Brevo (code 0) ; SQL en lecture seule (0 invitation, 0 livraison, 9 comptes, empreinte `3307cc95…`).
2. **Création (par le propriétaire, dans l'interface)** : Rôles & sécurité → Inviter → adresse de test autorisée, rôle **JURISTE** → message « en attente de traitement ».
3. **Outbox (SQL en lecture seule)** : 1 `UserInvitation` PENDING (rôle JURISTE, `emailCanonical` attendu, expiration ≈ 48 h), 1 `InvitationDelivery` PENDING avec chiffré présent, 1 événement `INVITATION_CREATED` ; 9 comptes.
4. **Worker, un seul cycle** (drapeau limité au processus ; `.env` reste à `false`) :
   - Git Bash : `INVITATION_DELIVERY_WORKER_ENABLED=true node dist/src/modules/auth/invitations/invitation-delivery-worker.main.js --once`
   - PowerShell : `$env:INVITATION_DELIVERY_WORKER_ENABLED='true'; node dist/src/modules/auth/invitations/invitation-delivery-worker.main.js --once; Remove-Item Env:INVITATION_DELIVERY_WORKER_ENABLED`
5. **Après le worker (SQL en lecture seule)** : livraison `SUBMITTED`, `providerMessageId` renseigné, chiffré **purgé**. Si Brevo répond 5xx ou expire : statut `UNKNOWN`, **jamais renvoyé automatiquement** ; arrêt et diagnostic avant tout renvoi.
6. **Réception** : un seul email ; lien exactement `http://localhost:3000/auth/activate#token=<64 hex>` (aucun domaine de suivi Brevo) ; mot de passe provisoire, rôle, dates, consigne.
7. **Activation** (fenêtre privée) : fragment retiré de l'URL → email + mot de passe provisoire → nom + mot de passe personnel confirmé → « Votre compte est activé ».
8. **Vérification (SQL en lecture seule)** : invitation `ACCEPTED`, 1 nouveau `User` JURISTE actif, événement `INVITATION_ACCEPTED`, **10 comptes**, empreinte des 9 comptes existants inchangée.
9. **Connexion** du nouvel utilisateur (casse exacte, puis majuscules) ; mot de passe provisoire refusé.
10. **Réutilisation du lien** : refusée (message générique).
11. **Permissions** : le compte JURISTE n'accède pas à Rôles & sécurité ; capacités `NONE`.

### Anomalies

| Anomalie | Gravité |
| --- | --- |
| Expéditeur `gr***@nuum-ci.com` absent de Brevo | **Bloquante** pour l'envoi |
| Erreur 502 passagère de `GET /v3/account` | Non bloquante (le worker classerait un 5xx à l'envoi en `UNKNOWN`) |
| Offre free : 299 crédits | Non bloquante pour un test unitaire |
| `start:prod` vers `dist/main`, `npm run build` sans `--max-old-space-size`, avertissement `pg` `sslmode` | Hors périmètre, préexistantes |
