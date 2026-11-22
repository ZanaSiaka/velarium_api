# AUTH-02.5 — Audit de pré-recette (prévol)

Date : 19 novembre 2026. Audit **statique** des dépôts `velarium_api` et `velarium_front`. Aucune connexion à Neon (même en lecture), aucune migration, aucun compte modifié, aucun responsable désigné, aucun module activé, aucun email, aucun secret configuré, aucune modification du code applicatif, aucun commit ni push.

**Une analyse statique n'est pas une validation sur PostgreSQL réel.** Tout ce qui est marqué « VALIDÉ PAR AUDIT STATIQUE » doit être confirmé par une répétition sur une base de copie (runbook §3).

Statuts : **VALIDÉ PAR AUDIT STATIQUE** · **PRÉPARÉ** · **BLOQUANT** · **À VALIDER** · **NON TESTÉ EN CONDITIONS RÉELLES**.

Documents associés :
- `auth-02-5-principal-governance.md` (responsable principal) ;
- `auth-02-5-deployment-runbook.md` (mise en service) ;
- `auth-02-5-test-matrix.md` (recette AUTH-02.6) ;
- `auth-02-5-decisions.md` (décisions) ;
- scripts `docs/sql/auth-02-5/01…06` (non exécutés).

## 1. Résumé exécutif

| Question | Réponse | Statut |
| --- | --- | --- |
| 1. Migrations cohérentes, ordonnées, sans perte de données ? | Oui : purement additives, aucun DML, aucun trigger, aucune modification de table existante, ordre de dépendance respecté, objets identiques au schéma Prisma. Reste à confirmer sur une copie : état réel de `_prisma_migrations`, comportement transactionnel, verrous | VALIDÉ PAR AUDIT STATIQUE · NON TESTÉ EN CONDITIONS RÉELLES |
| 2. Collisions d'identité possibles ? | Inconnu sans lecture de la base. Script d'audit sûr, complété (Unicode, espaces internes, invitations). Un écart **connexion AUTH-01 / emails canoniques** a été trouvé (§5.4) | BLOQUANT (audit non exécuté) |
| 3. Désignation sécurisée du responsable ? | Procédure `psql` transactionnelle, idempotente, sans choix arbitraire | PRÉPARÉ |
| 4. Transfert et reprise ? | **Aucun transfert applicatif** ; procédure administrative exceptionnelle préparée ; architecture du transfert applicatif proposée | PRÉPARÉ · À VALIDER |
| 5. Activation sans rupture ? | Oui sous conditions : séquence ordonnée, module importé **après** migrations et désignation ; tous les états intermédiaires répondent 503 ou 404 contrôlés | VALIDÉ PAR AUDIT STATIQUE |
| 6. Prérequis restants ? | Sauvegarde et restauration Neon, branche de répétition, secrets par environnement, Brevo (domaine, suivi désactivé), limitation persistante, attestation d'IP, décisions D-01 à D-14 | BLOQUANT |
| 7. Protocole de recette puis de mise en service ? | Runbook en 3 phases (répétition sur branche, décision, production) avec points de contrôle et critères d'arrêt ; matrice de 99 cas, dont 78 bloquants | PRÉPARÉ |

**Verdict :** Velarium **n'est pas prêt pour une recette réelle**. Il **est prêt pour une répétition contrôlée sur une branche Neon de recette**, une fois les décisions D-01 à D-04 prises et l'audit d'identité exécuté. Aucune anomalie bloquante n'a été trouvée dans les migrations elles-mêmes.

## 2. Inventaire des migrations

Ordre d'application : `20261117000000` → `20261119000000` → `20261119010000`. Elles suivent `20261113000000_add_dossier_expense_categories`, dont l'application réelle sur Neon n'est pas vérifiée.

| Migration | Objets créés | Objets modifiés | Dépendances | Risques | Prérequis | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| `20261117000000_add_invitation_foundations` | Enums `UserInvitationStatus` (4 valeurs), `InvitationSecurityAction` (10) ; tables `InvitationAuthority`, `InvitationDelegation`, `UserInvitation`, `InvitationSecurityEvent` ; 15 index dont 4 uniques (y compris l'index partiel manuel `InvitationDelegation_one_current_per_delegate`) ; 11 clés étrangères `ON DELETE RESTRICT` ; 5 CHECK ; `SET NOT NULL` sur `assignableRoles` | **Aucune table existante.** Les 9 clés étrangères vers `"User"` posent un verrou `SHARE ROW EXCLUSIVE` bref sur `"User"` (écritures bloquées le temps de valider la contrainte sur des tables neuves et vides) | Enum `Role`, table `User` | Verrou bref sur `User` ; échec si un nom d'objet existe déjà ; écarts Prisma sur le SQL manuel (§3.3) | PostgreSQL ≥ 12 ; aucune transaction longue sur `User` ; prévol 01 sans conflit | **SÛRE** (statique) |
| `20261119000000_add_invitation_delivery_outbox` | Enum `InvitationDeliveryStatus` (5) ; table `InvitationDelivery` ; 5 index dont 2 uniques ; 1 clé étrangère RESTRICT vers `UserInvitation` ; 5 CHECK | Aucune | Migration 1117 (`UserInvitation`) | Aucune donnée existante concernée ; la clé est stockée hors base | 1117 appliquée | **SÛRE** (statique) |
| `20261119010000_add_user_administration_events` | 3 valeurs d'enum ; colonnes `previousRole`/`newRole` (`Role`, nullables) ; 1 CHECK | `InvitationSecurityAction` et `InvitationSecurityEvent`, **créés par 1117** | 1117 | `ALTER TYPE … ADD VALUE` : PostgreSQL ≥ 12 requis en transaction ; valeurs inutilisables dans la même transaction (le CHECK compare `"action"::text`, donc conforme) | 1117 appliquée ; PostgreSQL ≥ 12 (Neon : versions actuelles conformes, **à confirmer** par le prévol 01 §1) | **SÛRE** (statique) |

Vérifications statiques réalisées :
- Aucune instruction `INSERT`, `UPDATE`, `DELETE`, `DROP`, `TRUNCATE`, trigger ni fonction : les seules occurrences sont des clauses `ON DELETE RESTRICT ON UPDATE CASCADE` et des commentaires.
- Aucun `ALTER TABLE` sur une table antérieure ; aucune valeur par défaut imposée à des lignes existantes ; aucun backfill.
- Suppression : toutes les clés étrangères sont `RESTRICT`. Aucune cascade ne peut supprimer un utilisateur ou un historique. En contrepartie, un `User` lié à une invitation ou à un événement **ne pourra plus être supprimé physiquement** (aucune route de suppression n'existe ; à garder en tête).
- Retour arrière : **aucune migration descendante** (Prisma n'en génère pas). Voir runbook §7.

## 3. Risques SQL et cohérence avec Prisma

### 3.1 Cohérence schéma / migrations — VALIDÉ PAR AUDIT STATIQUE

`prisma migrate diff --from-schema <schéma du commit HEAD> --to-schema prisma/schema.prisma` (hors base) produit **47 objets** : tables, types, index, clés étrangères, colonnes typées, valeurs d'enum. Ils sont **tous présents** dans l'union des trois migrations, et aucun objet généré ne manque. Les éléments présents uniquement dans les migrations sont **volontaires** et non représentables par Prisma : 11 CHECK, l'index partiel `InvitationDelegation_one_current_per_delegate`, et `SET NOT NULL` sur `InvitationDelegation.assignableRoles`. `prisma validate` est valide.

**Non vérifié** (nécessite une base) : cohérence entre l'historique antérieur (`20260919…` à `20261113…`) et la base Neon réelle. C'est le rôle de `prisma migrate status` et du prévol 01 §2.

### 3.2 Comportement à l'application

| Risque | Analyse | Mesure |
| --- | --- | --- |
| Migration en échec partiel | Prisma enregistre chaque migration dans `_prisma_migrations` ; une migration en échec bloque les suivantes (erreur P3009) jusqu'à `prisma migrate resolve`. Le caractère transactionnel exact de l'application d'un fichier n'est pas démontré ici | Répétition sur branche ; procédure P3009 (runbook §7.3) |
| Verrous | 1117 : `SHARE ROW EXCLUSIVE` bref sur `User` (clés étrangères) ; autres verrous sur des tables neuves | Fenêtre calme, aucune transaction longue (prévol 01 §6) |
| Enum | Ajout de valeurs à un enum créé par 1117 ; aucune suppression ni renommage de valeur existante, `Role` non modifié | — |
| Conflits de noms | Tables, types ou index déjà présents → échec | Prévol 01 §3 |
| Envoi involontaire | Les migrations ne créent aucune ligne, et le worker n'a aucun déclencheur en base | Vérification 06 §2 (tables vides) |

### 3.3 Écarts volontaires avec Prisma (À VALIDER)

- Les CHECK, l'index partiel et `SET NOT NULL` ne sont pas décrits dans `schema.prisma`. Un futur `prisma migrate dev` ou `db push` pourrait signaler un écart ou proposer de les supprimer. **Règles :** ne jamais utiliser `db push` sur les bases partagées, relire tout diff généré, et conserver ces objets dans l'historique.
- Mesure précise à faire sur la branche de répétition : `prisma migrate diff --from-url <branche> --to-schema prisma/schema.prisma` après migration (**non exécuté**).

## 4. Audit des identités

### 4.1 Script `docs/sql/auth-02-3-4-identity-collision-audit.sql` — VALIDÉ PAR AUDIT STATIQUE

| Exigence | Constat |
| --- | --- |
| Lecture seule | `BEGIN … READ ONLY` puis `ROLLBACK` ; uniquement des `SELECT` |
| Aucune modification | Oui ; les index sont des propositions commentées |
| Aucun mot de passe ni hash | Oui : compteurs, `id`, `active`, `role`, empreinte md5 de l'identité canonique |
| Doublons canoniques | Oui : `GROUP BY lower(btrim(email)) HAVING count(*) > 1` |
| Comptes vs invitations | **Non** : les invitations n'existent pas avant migration. Complété par `02-identity-audit-extended.sql` §C (à exécuter après migrations) |
| Scénarios manquants | Unicode (le `lower()` de PostgreSQL et le `toLowerCase()` de JavaScript peuvent diverger hors ASCII), espaces internes, caractères de contrôle, comptes actifs non canoniques → **ajoutés** dans 02 §A et §B |

Réserve : l'empreinte md5 est pseudonyme, mais réversible par dictionnaire pour une adresse connue. Les résultats doivent rester confidentiels.

### 4.2 Procédure d'audit (après autorisation)

1. Sur une **branche Neon** créée depuis la production (copie ; décision D-01), jamais directement en production.
2. Exécuter, dans cet ordre, le prévol 01, l'audit AUTH-02.3.4, puis l'audit 02 §A et §B. Conserver les sorties dans un dossier d'intervention à accès restreint.
3. **Interprétation :**
   - `accounts > 1` pour une empreinte : collision bloquante ;
   - `non_ascii_emails > 0` : revue manuelle (risque de divergence de canonicalisation) ;
   - `internal_whitespace` ou `control_characters > 0` : donnée anormale à qualifier ;
   - `active_non_canonical > 0` : sans effet aujourd'hui, mais à traiter avant D-08.
4. **Traitement d'une collision**, par décision écrite et nominative du cabinet :
   - identifier le compte légitime (activité, dossiers liés) ;
   - le compte surnuméraire est **désactivé** par le responsable via l'application, ou son email est corrigé par une intervention SQL distincte et autorisée, une seule ligne, avec preuve avant et après.
   - **Jamais de suppression ni de fusion automatique.**
5. **Confirmation :** relancer l'audit ; résultat attendu : zéro groupe.
6. **Index :** créer `User_email_canonical_key` et `UserInvitation_one_pending_per_email` (script 03, option recommandée : migration dédiée, décision D-04).
7. **Vérification :** script 03, section vérification (`indisvalid = true`). En cas d'index invalide après une création `CONCURRENTLY` : `DROP INDEX CONCURRENTLY`, résolution de la cause, recréation. `CONCURRENTLY` est **interdit dans une transaction**.

### 4.3 Compatibilité des index proposés — VALIDÉ PAR AUDIT STATIQUE

- `existingCanonicalUser()` utilise exactement `lower(btrim("email"))`, donc l'index d'expression est utilisable.
- Création, renvoi et activation font passer l'ancienne invitation PENDING à EXPIRED ou REVOKED **avant** d'insérer la nouvelle, dans la même transaction : l'index partiel non différé n'est pas violé.
- Une violation donne P2002, transformé en 409 contrôlé.
- `UsersService.create` n'existe plus ; les seeds utilisent la même règle canonique.

### 4.4 Écart trouvé : connexion AUTH-01 et emails canoniques — À CORRIGER (phase distincte)

`AuthService.login` recherche `findUnique({ where: { email: dto.email } })` : correspondance **exacte**, sans normalisation dans `LoginDto` ni dans le formulaire frontend. Or les comptes créés par invitation reçoivent l'email **canonique** (minuscules, sans espaces). Un collaborateur qui saisit `Jean.Dupont@…` (majuscule automatique sur mobile, par exemple) ne pourra pas se connecter, alors que l'activation, elle, accepte toute casse. Correction proposée (décision D-08, **non appliquée**) : après l'audit et l'index canonique, rechercher l'utilisateur par `lower(btrim(email))` à la connexion.

## 5. Audit des modules et de l'activation

| Module | État actuel | Rôle |
| --- | --- | --- |
| `AppModule` | Inchangé ; n'importe ni `InvitationFoundationModule` ni le module worker | — |
| `AuthModule` | Inchangé (AUTH-01) ; le `AuthRateLimitGuard` contient l'attestation **inactive** sans secret | Connexion |
| `UsersModule` | **Actif** ; importe `InvitationAuthorityCoreModule` (aucun contrôleur) | Routes `role`/`deactivate`/`reactivate` : **503 contrôlé** tant que les tables manquent ; `POST /users` → 403 |
| `InvitationAuthorityCoreModule` | Actif via `UsersModule` | `InvitationAuthorizationService` uniquement |
| `InvitationFoundationModule` | **Dormant** (importé nulle part) | Contrôleurs invitations et délégations, `capabilities`, chiffrement (scelleur) |
| `InvitationDeliveryWorkerModule` | **Dormant**, chargé seulement par `invitation-delivery-worker.main.ts`, qui exige `INVITATION_DELIVERY_WORKER_ENABLED=true` | Déchiffrement, Brevo, worker |

Activation future : **une seule ligne** (import de `InvitationFoundationModule` dans `AppModule`), dans un commit autorisé distinct.

- **Dépendances circulaires :** aucune. Le module importe `PrismaModule` et `InvitationAuthorityCoreModule`.
- **Providers :** tous déclarés, y compris `AuthRateLimitGuard`, qui dépend de `Reflector` (global).
- **Garde globale :** `JwtAuthGuard` et `RolesGuard` (`APP_GUARD`) s'appliquent ; seules `activation/validate` et `activation/complete` sont `@Public()`.
- **Routes exposées trop tôt :** si le module est importé avant les migrations, toutes les routes répondent **503 contrôlé** (guards et activation corrigés en AUTH-02.4.1), jamais 500.
- **Sans trousseau de chiffrement :** création et renvoi répondent 503 **avant** toute écriture.
- **Sans responsable désigné :** `capabilities` et les guards répondent 503.
- **Worker démarré sans migrations :** chaque cycle échoue et journalise `cycle failed (<nom d'erreur>)` sans secret ni plantage. À éviter : ne le démarrer qu'en dernier (runbook).
- **AUTH-01 :** connexion, réinitialisation et JWT inchangés. Seul ajout : l'attestation, inerte sans secret.

## 6. Audit de sécurité

### 6.1 Limitation des tentatives

| Route | Seuils (fenêtre) | Clé « IP » réelle aujourd'hui |
| --- | --- | --- |
| `POST /auth/login` | IP 30, identité 10 (5 min) | **Serveur Next** (via `authorize` NextAuth) → seuil IP **global** |
| `POST /auth/forgot-password` | 10 / 3 (15 min) | Serveur Next (Server Action) |
| `POST /auth/reset-password` | 20 / 5 (15 min) | Serveur Next |
| `POST /auth/change-password` | 30 / 5 (5 min) | Serveur Next ; identité = utilisateur |
| `POST /invitations` | 30 / 10 (5 min) | Serveur Next ; identité = acteur |
| `POST /invitations/:id/resend` | 20 / 5 (5 min) | Serveur Next |
| `POST /invitations/activation/validate` / `complete` | 20 / 10 (5 min) | Serveur Next, ou **IP attestée** si l'attestation est activée |

Constats :
1. **Seuil IP global via Next** : n'importe qui peut épuiser le seuil de connexion de tout le cabinet (déni de service). **Non bloquant pour une recette** à quelques testeurs, mais **bloquant pour la production**.
2. **Compteurs en mémoire, par processus** : avec plusieurs instances, chaque instance a ses compteurs (seuils multipliés). En serverless, les compteurs disparaissent au redémarrage à froid et la protection est quasi nulle. L'hébergement de l'API n'est pas déterminé dans le code (`main.ts` écoute un port ; une URL Vercel apparaît en commentaire dans l'ancien client).
3. Protections indépendantes de l'IP, toujours efficaces : seuil par identité, plafond **persistant** de tentatives d'activation, consommation unique.

Corrections proposées (**non appliquées**) :
- étendre l'attestation à `authorize` (connexion), à `forgot-password` et à `reset-password` (D-07) ;
- compteurs partagés et persistants : table PostgreSQL à incrément atomique, sans Redis (D-06).

L'en-tête d'infrastructure n'est **jamais** supposé fiable : sa fiabilité doit être démontrée dans la documentation de l'hébergeur et par un test de falsification.

### 6.2 Brevo et worker — VALIDÉ PAR AUDIT STATIQUE · NON TESTÉ EN CONDITIONS RÉELLES

| Exigence | Constat dans le code |
| --- | --- |
| Aucun envoi sans configuration valide | `BrevoSettings.read()` et la validation du lien précèdent tout `fetch` → `NOT_SUBMITTED`, sans réseau |
| Aucun email à l'application des migrations | Aucune ligne créée ; aucun déclencheur ; worker non démarré et soumis à un drapeau explicite |
| Aucun secret dans les journaux | Le worker ne journalise que des compteurs et `error.name` ; la clé API n'est que dans l'en-tête `api-key` ; corps Brevo jamais stocké |
| Aucun renvoi automatique de `UNKNOWN` | `claimNext` ne prend que `PENDING` non loué ; un bail expiré donne `UNKNOWN`, jamais repris |
| Aucune invitation révoquée traitée | Invalidation transactionnelle à la révocation, au renvoi, à l'expiration et à l'acceptation ; revérification dans `claimNext` (FOR SHARE) et `prepare` ; fenêtre résiduelle documentée (AUTH-02.3.1) |
| Ancien token après renvoi | Ancienne invitation REVOKED ou EXPIRED, nouveau token et nouvelle empreinte ; l'activation refuse tout statut ≠ PENDING (réponse générique) |
| Expiration | `deadlineAt = provisionalExpiresAt − marge` ; `expireOverdue` ; purge du chiffré imposée par CHECK |
| Arrêt du worker | SIGINT/SIGTERM : fin de la livraison en cours, pas d'interruption d'un envoi |
| Doublons | Bail exclusif, `SKIP LOCKED`, clé d'idempotence Brevo en défense en profondeur (non garantie) |

### 6.3 Autres constats

- **Secrets codés en dur :** aucun dans le code courant des deux dépôts. Les 10 correspondances de la recherche sont des valeurs de tests `.spec` et le libellé « SECRETARIAT ». Les **anciens mots de passe de seed restent dans l'historique Git** : rotation à faire (D-03).
- **Chemins de création directe d'un compte :** uniquement l'activation d'invitation et les deux seeds gardés (base locale explicitement confirmée).
- **`.env.example` de l'API** incomplet et en partie obsolète : `FRONTEND_URL` y figure mais n'est pas lu (le code utilise `WEB_URL`), et `DATABASE_URL`, `JWT_SECRET`, `WEB_URL`, `S3_*` et `SANCTIONS_S3_BUCKET` sont absents. Correction documentaire proposée (runbook §2).
- **Hors périmètre AUTH, mais impact sur la recette :**
  - origines CORS codées en dur dans `main.ts` (sans effet pour les appels serveur à serveur) ;
  - URL de retour Google Calendar codée en dur vers le frontend de production (`google-calendar.controller.ts`) : en recette, le retour OAuth mènerait à la production.

## 7. Risques bloquants

| # | Bloquant | Pour | Levée |
| --- | --- | --- | --- |
| B-01 | Sauvegarde, restauration et branche Neon non confirmées | Toute migration | D-01, runbook §3 |
| B-02 | Audit d'identité non exécuté ; collisions inconnues | Index canonique, activation | §4.2 |
| B-03 | Identifiants de seed exposés dans Git, rotation non faite | Recette et production | D-03 |
| B-04 | Responsable principal non désigné | Toute fonctionnalité d'invitation ou d'administration | Governance §2 |
| B-05 | Secrets d'environnement (trousseau par environnement, Brevo de recette) non configurés | Création d'invitation, worker | Runbook §2 |
| B-06 | Brevo : domaine, SPF, DKIM, DMARC, **suivi des clics désactivé** non vérifiés | Envoi réel | AUTH-02.3.3 §7 |
| B-07 | Limitation : seuil global via Next, compteurs en mémoire | **Production** (pas la recette) | D-06, D-07 |
| B-08 | Connexion exacte contre email canonique | Expérience des invités (recette) | D-08 |
| B-09 | Transfert applicatif absent ; seule la procédure SQL existe | **Production** | D-05 |
| B-10 | Aucun test navigateur (CSP, fragment, nonce) ni recette réelle | Mise en service | AUTH-02.6 |

## 8. Décisions à prendre

Voir `auth-02-5-decisions.md` : D-01 à D-14. Aucune n'a été prise ni appliquée.
