# AUTH-02.3.4 — Sécurisation des routes Users, des habilitations et des seeds

Date : 19 novembre 2026. Aucune migration exécutée, aucune lecture ou écriture Neon, aucun compte supprimé ou modifié, aucun seed exécuté, aucun email, aucun worker, aucun module d'invitation activé, aucun frontend modifié, aucune dépendance, aucun test Jest, aucun commit ni push.

Légende : **IMPLÉMENTÉ** = code actif dans l'application dès son prochain déploiement · **PRÉPARÉ MAIS INACTIF** = code présent qui refuse (503) ou n'est pas raccordé tant qu'une migration ou une désignation manque · **NON IMPLÉMENTÉ** · **À VALIDER** = décision requise.

> **Impact opérationnel immédiat, à valider avant déploiement.**
> - La **création de comptes** est fermée.
> - Le **changement de rôle** et la **désactivation ou réactivation** de comptes sont réservés au responsable principal. Ils répondront 503 tant que les migrations AUTH-02.1, AUTH-02.3.1 et AUTH-02.3.4 ne sont pas appliquées et le responsable désigné.
>
> Concrètement, après déploiement de ce code, **plus personne ne peut changer un rôle ni désactiver un compte depuis l'application**, y compris pour retirer l'accès d'un collaborateur qui quitte le cabinet. Voir §14, risque 1.

## 1. Audit préalable des routes et de leurs consommateurs

Relus : rapports AUTH-01 à AUTH-02.3.3 ; `UsersController`, `UsersService`, DTO Users ; `JwtAuthGuard` et `RolesGuard` (globaux via `APP_GUARD`) ; `JwtStrategy` (relit `role` et `active` en base à chaque requête) ; `InvitationAuthorizationService` ; transactions et verrous d'invitation ; modèle `User` ; `prisma/seed.ts`, `prisma/seed-user.ts`, `package.json`, `scripts/`.

Consommateurs, recherchés dans `velarium_front` en **lecture seule** :

| Route | Consommateur frontend | Usage réel |
| --- | --- | --- |
| `GET /users` | `tasks/actions.ts`, `dossiers/actions.ts` | Listes de sélection : **inchangé** |
| `GET /users/admin`, `GET /users/:id`, routes `pieces` | `roles-securite/actions.ts`, `UserPieceUploadDialog` | **Inchangées** |
| `POST /users` | `UserCreateDialog` (bouton de la page `/roles-securite`) | Création directe avec mot de passe choisi : **fermée** |
| `PATCH /users/:id` | `UsersTable` : `handleRoleChange` envoie `{role}` seul ; `handleActiveChange` envoie `{active}` seul | Les deux usages réels sont des opérations sensibles : **refusées (403)**. Le frontend n'envoie jamais `name` par cette route |

**Point de compatibilité :** `UsersTable` **ignore la valeur de retour** de `updateUser`. Le refus du backend ne s'affichera pas : le sélecteur de rôle ou l'interrupteur reviendra à sa valeur après rafraîchissement, sans message. Ce n'est pas une acceptation silencieuse côté serveur (403 explicite), mais l'adaptation frontend du §11 est nécessaire pour que l'utilisateur le comprenne.

Autres écritures sur `User` : `AuthService` (mot de passe et 2FA du compte courant, pas d'élévation) ; `InvitationsService.activation` (chemin cible, module inactif) ; les deux seeds (§10). `POST /auth/register` est fermé depuis AUTH-01. `scripts/` ne crée ni ne modifie d'utilisateur.

## 2. Matrice des habilitations

| Opération | Responsable principal | AVOCAT délégué | AVOCAT non délégué | Autres rôles |
| --- | --- | --- | --- | --- |
| Inviter un collaborateur | Oui, 7 rôles (AUTH-02.1) — *module inactif* | Rôles de sa délégation, jamais AVOCAT — *inactif* | Non | Non |
| Créer directement un compte actif | **Non** | **Non** | **Non** | **Non** |
| Modifier le profil (`name`) | Oui | Oui | Oui | Non |
| Modifier un rôle | Oui, sous restrictions (§5) — *503 tant que non migré ou non désigné* | Non | Non | Non |
| Désactiver ou réactiver un compte | Oui, sous restrictions (§6) — *503 idem* | Non | Non | Non |
| Modifier le responsable principal | Procédure de transfert dédiée (AUTH-02.1 §5, non implémentée) | Non | Non | Non |

La qualité de responsable est lue en base (`InvitationAuthority.principalUserId`, compte actif et AVOCAT) dans la transaction, jamais déduite du rôle AVOCAT ni du JWT. `@Roles(AVOCAT)` n'est qu'un premier filtre. Pour le profil, la politique existante (AVOCAT) est conservée telle quelle : **À VALIDER** si elle doit être restreinte.

## 3. Fichiers créés et modifiés

Créés :

| Fichier | Rôle |
| --- | --- |
| `src/modules/users/user-administration.service.ts` | Changement de rôle, désactivation, réactivation (principal uniquement) |
| `src/modules/users/dto/update-user-profile.dto.ts` | `name` seul |
| `src/modules/users/dto/change-user-role.dto.ts` | `role` seul |
| `src/modules/auth/invitations/invitation-authority-core.module.ts` | Module **sans contrôleur** exposant `InvitationAuthorizationService` |
| `src/modules/auth/invitations/invitation-revocation.ts` | Révocation partagée (délégations, invitations PENDING, livraisons) |
| `prisma/seed-guard.ts` | Garde obligatoire des seeds |
| `prisma/migrations/20261119010000_add_user_administration_events/migration.sql` | Migration additive **NON EXÉCUTÉE** |
| `docs/sql/auth-02-3-4-identity-collision-audit.sql` | Audit de collisions **lecture seule, NON EXÉCUTÉ**, et propositions d'index |
| `docs/auth-02-3-4-implementation.md` | Ce rapport |

Modifiés :

| Fichier | Changement |
| --- | --- |
| `src/modules/users/users.controller.ts` | `POST /users` → 403 ; `PATCH /:id` déprécié ; nouvelles routes `PATCH /:id/profile`, `POST /:id/role`, `/:id/deactivate`, `/:id/reactivate` |
| `src/modules/users/users.service.ts` | Suppression de `create()` ; `update()` refuse `role`/`active` ; `updateProfile()` |
| `src/modules/users/dto/update-user.dto.ts` | Commentaire de dépréciation (champs conservés pour un refus explicite) |
| `src/modules/users/users.module.ts` | Importe `InvitationAuthorityCoreModule` ; fournit `UserAdministrationService` |
| `src/modules/auth/invitations/invitation-transactions.ts` | Lecture correcte du SQLSTATE Prisma 7 ; échec contrôlé (503) si le schéma n'est pas migré ; `lockUsersForUpdate` |
| `src/modules/auth/invitations/invitation-delegations.service.ts` | Utilise le helper partagé (comportement inchangé) |
| `src/modules/auth/invitations/invitation-foundation.module.ts` | Réutilise le module cœur (toujours non importé) |
| `prisma/schema.prisma` | 3 valeurs `InvitationSecurityAction`, `previousRole`/`newRole` sur `InvitationSecurityEvent` |
| `prisma/seed.ts`, `prisma/seed-user.ts` | Plus de mot de passe codé en dur, garde locale, plus d'`upsert` ni de réactivation sur `User` |

Supprimé : `src/modules/users/dto/create-user.dto.ts` (plus aucun usage ; suivi par Git, donc récupérable).

Non touchés : AppModule, AuthModule, AUTH-01, Finance F1–F5, Dossiers, Documents, KYC, Sanctions, Google Calendar, frontend, données.

## 4. Fermeture de la création directe — IMPLÉMENTÉ

- `POST /api/users` (route conservée, `@Roles(AVOCAT)`) lève toujours **403** : « La création directe de compte est fermée. Les nouveaux comptes sont créés uniquement par invitation. »
- Le corps n'est **ni lu ni validé** : aucun mot de passe choisi, aucun rôle (AVOCAT compris), aucun compte inactif créé en contournement.
- `UsersService.create` et `CreateUserDto` sont supprimés.
- La route est marquée `deprecated` dans Swagger, et conservée pour qu'un client existant échoue visiblement plutôt que par une 404 ambiguë.

**Conséquence assumée :** le module d'invitation étant inactif, **aucun nouveau compte ne peut être créé** depuis l'application tant qu'AUTH-02 n'est pas activé.

`ContratUtilisateur` : l'ancienne création pouvait créer un contrat initial. Le modèle et les contrats existants sont **intacts** ; aucune fonctionnalité RH n'est ajoutée (**NON IMPLÉMENTÉ**). Proposition **À VALIDER** :
- route `POST /users/:id/contrats` pour un utilisateur **déjà existant**, avec les champs de l'ancien DTO (`type`, `dateDebut`, `dateFin`, `poste`) ;
- aucun champ d'identité, de rôle, de statut ou de mot de passe ;
- même audience que les pièces administratives actuelles (AVOCAT), ou restriction au principal selon votre décision ;
- après création d'un compte par invitation, l'interface proposerait cette étape séparée.

## 5. Sécurisation des changements de rôles — PRÉPARÉ MAIS INACTIF (refus contrôlé)

`POST /api/users/:id/role` avec le corps `{role}`. Le code est actif mais répond **503 tant que les tables d'AUTH-02.1 et la migration §12 ne sont pas appliquées et qu'aucun responsable n'est désigné**. Aucune écriture n'est faite dans ce cas.

Transaction Serializable unique (`invitationTransaction`, sans retry automatique) :

1. Verrou `FOR UPDATE` sur `InvitationAuthority`.
2. Vérification en base que l'acteur est le responsable principal, actif et AVOCAT. Elle a lieu **avant** toute réponse propre à la cible, pour qu'un tiers ne puisse pas découvrir qui est le responsable.
3. Refus de l'auto-modification ; refus si la cible est le responsable (transfert dédié uniquement).
4. Verrous d'identité (advisory) des invitations PENDING de la cible, puis verrou `FOR UPDATE` de l'acteur et de la cible, triés par identifiant. L'ordre est le même que dans tout le module : autorité → identités → utilisateurs.
5. **Revérification** du responsable après verrouillage ; lecture de la cible.
6. Contrôles :
   - rôle appartenant à la matrice explicite (`PRINCIPAL_ASSIGNABLE_ROLES` : une valeur future de l'enum n'est jamais attribuable implicitement) ;
   - cible active ;
   - rôle différent de l'actuel.
7. Mise à jour du rôle **seul**, puis événement `USER_ROLE_CHANGED`.
8. Si la cible perd AVOCAT : révocation de ses capacités d'invitation (§7).

Aucune permission Finance, Dossiers, Documents ou KYC n'est modifiée : ces modules continuent de lire le rôle comme avant. L'effet est immédiat, car `JwtStrategy` relit le rôle à chaque requête.

## 6. Désactivation et réactivation — PRÉPARÉ MAIS INACTIF (refus contrôlé)

`POST /api/users/:id/deactivate` et `POST /api/users/:id/reactivate` : même transaction et mêmes refus (acteur non principal, soi-même, responsable principal, compte inexistant). L'état déjà atteint donne 409.

- **Désactivation :** seul `active` passe à `false`. Dossiers, documents, écritures financières, événements, contrats et pièces sont **conservés**. Le compte est refusé à la requête suivante par `JwtStrategy`. Événement `USER_DEACTIVATED` ; capacités d'invitation révoquées (§7).
- **Réactivation :** `active` passe à `true`, événement `USER_REACTIVATED`. **Aucune délégation ni invitation n'est restaurée.**

La connexion Google Calendar d'un compte désactivé n'est ni supprimée ni modifiée (hors périmètre).

**Ancienne route `PATCH /api/users/:id` — IMPLÉMENTÉ :**
- `role` ou `active` présent, même accompagné de `name` → **403 explicite**, sans application partielle ;
- `name` seul → appliqué (trim, 1 à 255 caractères) ;
- corps vide → 400 ; propriété inconnue → 400 (`ValidationPipe` globale, `forbidNonWhitelisted`).

Elle est marquée dépréciée au profit de `PATCH /api/users/:id/profile`, qui n'accepte que `name`. Retrait de l'ancienne route : après migration du frontend (**À VALIDER**).

## 7. Gestion transactionnelle des délégations

Helper partagé `invitation-revocation.ts`. Il est extrait du retrait de délégation existant, qui l'utilise désormais, pour éviter toute duplication :
- `findPendingInvitationsOf` ;
- `lockPendingIdentities` ;
- `revokePendingInvitations` : REVOKED + événement + `invalidateInvitationDeliveries` ;
- `revokeInvitationCapabilitiesOf` : délégations actives révoquées + événement `DELEGATION_REVOKED`, puis invitations PENDING.

Dans la **même transaction** que le changement de rôle (perte d'AVOCAT) ou la désactivation :
1. le changement de rôle ou de statut ;
2. la révocation de la délégation active (`revokedAt`, `revokedById` = principal) ;
3. la révocation définitive des invitations PENDING émises par la cible ;
4. l'invalidation des livraisons associées (AUTH-02.3.1) ;
5. les événements de sécurité.

**Cas critique traité :** une délégation révoquée n'est jamais rouverte. Une rétrogradation puis une repromotion, ou une désactivation puis une réactivation, laissent la délégation révoquée ; un **nouvel octroi explicite** du principal est nécessaire. Ce comportement est vérifié en mémoire (§13). Les invitations déjà **acceptées** et les comptes qu'elles ont créés ne sont jamais touchés.

État : **IMPLÉMENTÉ dans le code**, mais **non opérationnel** tant que les tables n'existent pas (503).

## 8. Journalisation des événements de sécurité — PRÉPARÉ MAIS INACTIF

Le modèle existant `InvitationSecurityEvent` est réutilisé (pas de nouveau journal générique ni de champ JSON libre) :

| Action | Acteur | Sujet | Données |
| --- | --- | --- | --- |
| `USER_ROLE_CHANGED` | principal | cible | `previousRole`, `newRole` (colonnes typées `Role`), `authorityVersion`, `createdAt` |
| `USER_DEACTIVATED` / `USER_REACTIVATED` | principal | cible | `authorityVersion`, `createdAt` |
| `DELEGATION_REVOKED`, `INVITATION_REVOKED` | principal | délégué / invitation | inchangés |

Aucun mot de passe, token, clé, hash ni email n'est journalisé. Un CHECK SQL impose un acteur et un sujet distincts, et un couple avant/après réel uniquement pour `USER_ROLE_CHANGED` (§12). L'écriture de ces événements exige la migration : **sans elle, l'opération entière est annulée** (503).

## 9. Normalisation des identités

| Écriture | Avant | Après |
| --- | --- | --- |
| `POST /users` | email brut, unicité exacte | **fermé** |
| Activation d'invitation (AUTH-02.2) | `lower(btrim)` + verrou d'identité | inchangé (inactif) |
| Seeds | email fixe, `upsert` exact | `lower(btrim)` via **la même fonction** (`canonicalInvitationEmail`) + contrôle de doublon canonique avant création |

Une seule règle : `lower(btrim(email))`. Aucun email existant n'est modifié, aucun nettoyage exécuté. `PATCH` ne modifie jamais l'email.

Protection en base **non appliquée** : l'audit `docs/sql/auth-02-3-4-identity-collision-audit.sql` (transaction `READ ONLY`, `ROLLBACK`, uniquement des comptes et des identifiants opaques) doit être exécuté **après autorisation**. Ensuite seulement, si aucune collision n'est trouvée ou après résolution autorisée de chacune, on pourra créer :
- l'index unique `User (lower(btrim(email)))`, en `CONCURRENTLY` hors transaction Prisma ;
- l'index unique partiel PENDING d'AUTH-02.1.

Ces deux index restent des **propositions commentées**, pas des migrations, pour qu'un `migrate deploy` ne puisse pas échouer sur des données existantes.

## 10. Sécurisation des scripts de seed — IMPLÉMENTÉ

`prisma/seed-guard.ts` (obligatoire, sans valeur par défaut) :
- `SEED_ENVIRONMENT=local` **et** hôte `DATABASE_URL` en boucle locale (`localhost`, `127.0.0.1`, `::1`), Neon explicitement exclu, **et** `SEED_TARGET_DATABASE` égal au nom exact de la base ciblée. `NODE_ENV=production` est refusé en plus, mais n'est pas la seule protection.
- Secrets lus uniquement dans l'environnement (`SEED_USER_PASSWORD`, de 12 caractères à 72 octets) ; aucune valeur fixe.
- Messages sans URL ni secret.

Scripts :
- `seed-user.ts` : création **uniquement** si l'identité canonique est libre ; sinon arrêt **sans mise à jour ni réactivation**. N'affiche que l'identifiant créé.
- `seed.ts` : compte de développement configuré par `SEED_USER_*`. Un compte existant est réutilisé **en lecture seule** ; un compte désactivé ou une collision arrête le script. Le mot de passe n'est plus affiché. Les `upsert` restants ne concernent que les clients et dossiers de démonstration (`update: {}`).
- `npm run seed:user` est conservé et soumis à la garde. Aucun script n'a été exécuté.

**Identifiants historiques (À VALIDER, action humaine) :** deux mots de passe AVOCAT figurent dans l'historique Git. Ils sont à considérer comme exposés ; leurs valeurs ne sont pas reproduites ici. Procédure proposée, à exécuter uniquement sur autorisation :

1. Vérifier, en lecture seule sur chaque environnement réel, si les deux adresses de seed existent, sans afficher les hashes.
2. Pour chaque compte existant et utilisé : le titulaire change son mot de passe par le parcours authentifié AUTH-01, ce qui invalide les JWT existants via le `credentialTag`. S'il est inutilisé, le principal le désactive dès que §6 est opérationnel.
3. Vérifier les connexions récentes ou anomalies si des journaux existent.
4. Ne pas réécrire l'historique Git sans décision explicite : la rotation suffit à neutraliser les valeurs exposées.

Aucun mot de passe utilisateur n'a été modifié.

## 11. Compatibilité avec les fonctionnalités existantes

| Élément | Effet |
| --- | --- |
| Login AUTH-01, JWT, 2FA, reset | Inchangés |
| Comptes, rôles, statuts, données | Inchangés (aucune écriture) |
| Finance F1–F5, Dossiers, Documents, KYC, Sanctions, Google Calendar | Inchangés ; aucune autorisation métier modifiée |
| `GET /users`, `/users/admin`, `/users/:id`, pièces | Inchangés |
| `POST /users` | **403** (régression volontaire, documentée) |
| `PATCH /users/:id` | `name` toujours possible ; `role`/`active` **403** |
| Changer un rôle, désactiver ou réactiver | Uniquement via les nouvelles routes, **503** tant que non migré et non désigné |
| Routes d'invitation | Toujours **non exposées** : `InvitationFoundationModule` n'est importé nulle part ; seul le module sans contrôleur `InvitationAuthorityCoreModule` est importé par `UsersModule` |

Désactivation : refus de session immédiat ; l'utilisateur reste visible dans les listes (`GET /users` ne filtre pas `active`, inchangé) et reste responsable de ses dossiers. Une réaffectation éventuelle est une décision métier hors périmètre.

Adaptations frontend nécessaires (**NON IMPLÉMENTÉ**, phase frontend autorisée) :
1. Retirer `UserCreateDialog` et le remplacer par l'interface d'invitation (AUTH-02.4).
2. Dans `UsersTable` : sélecteur de rôle vers `POST /users/:id/role {role}`, interrupteur vers `POST /users/:id/deactivate` ou `/reactivate`. **Afficher les erreurs** (403, 409, 503), aujourd'hui ignorées. Masquer ces contrôles pour qui n'est pas le responsable.
3. Toute future édition du nom passe par `PATCH /users/:id/profile`.

## 12. Migrations préparées mais non exécutées

| Migration | Contenu | État |
| --- | --- | --- |
| `20261117000000_add_invitation_foundations` | AUTH-02.1 | non appliquée, **inchangée** |
| `20261119000000_add_invitation_delivery_outbox` | AUTH-02.3.1 | non appliquée, **inchangée** |
| `20261119010000_add_user_administration_events` (**nouvelle**) | `ADD VALUE` ×3 sur `InvitationSecurityAction` ; colonnes `previousRole`/`newRole` (`Role`, nullables) ; CHECK `InvitationSecurityEvent_user_admin_check` | **préparée, NON EXÉCUTÉE** |

Le SQL de base est généré hors base par `prisma migrate diff --from-schema/--to-schema`. Aucun ALTER de `User`, aucune donnée modifiée. Elle dépend de `20261117…`. PostgreSQL 12 ou plus est requis ; le CHECK compare `"action"::text`, car une valeur d'enum ajoutée ne peut pas servir de littéral dans la même transaction. Ordre d'application : 1117 → 1119 → 1119010000, après restauration vérifiée et autorisation.

## 13. Vérifications locales réalisées

| Contrôle | Résultat |
| --- | --- |
| `prisma validate` / `prisma generate` (locaux, sans connexion) | Valide ; client régénéré (ignoré par Git) |
| `tsc -p tsconfig.build.json --noEmit --incremental false` (inclut `prisma/*.ts`) | Code 0 |
| Compilation dédiée de `seed.ts`, `seed-user.ts`, `seed-guard.ts` | Code 0 |
| `git diff --check` | Aucun problème |
| Chemins de création directe (`user.create/upsert/createMany`) | Uniquement l'activation d'invitation et les deux seeds gardés ; plus aucun `user.upsert` |
| Écritures de `role`/`active` sur `User` | Uniquement `UserAdministrationService` (et l'activation d'invitation à la création) |
| Secrets codés en dur dans `prisma/` et `scripts/` | Aucune occurrence |
| Imports actifs | `InvitationFoundationModule` et `InvitationDeliveryWorkerModule` importés nulle part ; `InvitationAuthorityCoreModule` (sans contrôleur) importé par `UsersModule` uniquement |
| Contrôles en mémoire, administration (faux client Prisma, sans base ni réseau) | **32/32** : 503 si tables absentes ou responsable non désigné ; 403 pour un AVOCAT non habilité, un délégué, un ciblage du principal par un tiers, l'auto-modification ; 404, 409 (même rôle, inactif, double désactivation), 400 hors matrice ; rétrogradation d'un délégué avec rôle, délégation, invitation PENDING, livraisons et événements dans la même transaction ; ordre des verrous ; verrous `FOR UPDATE` triés ; aucun secret dans les événements ; **repromotion sans restauration** (capacité refusée) ; désactivation et réactivation sans restauration ; principal non désactivable ; `PATCH` legacy (`{role}`, `{active}`, `{name, role}` → 403 ; `{name}` appliqué sans secret) ; profil vide → 400 ; `POST /users` → 403 sans lecture du corps ; `create()` supprimé |
| Contrôles en mémoire, garde de seed | **11/11** : refus sans `SEED_ENVIRONMENT`, hôte Neon, hôte distant, base non confirmée, `NODE_ENV=production`, URL invalide ; messages sans secret ; cible locale acceptée ; mot de passe absent ou court refusé ; email canonique |
| Non-régression AUTH-02.3.2 / 02.3.3 | 37/37 et 14/14 |
| Jest, migrations, seeds, Neon, email, worker | **Non exécutés** |

Les contrôles en mémoire valident la logique et l'ordre des appels, **pas** le comportement réel de PostgreSQL (verrous, sérialisation, CHECK). Une recette sur une base restaurable reste indispensable.

## 14. Risques résiduels

1. **Plus aucune administration des comptes jusqu'à l'activation** : impossible de désactiver un collaborateur qui quitte le cabinet, de changer un rôle ou de créer un compte depuis l'application. **À VALIDER :**
   - soit accepter cette fenêtre et prioriser l'application des migrations et la désignation du responsable ;
   - soit définir une procédure administrative d'urgence (désactivation SQL ciblée, autorisée, tracée hors application).

   Aucun compte de secours ni contournement n'a été ajouté.
2. **Frontend** : `UsersTable` masque les refus ; `UserCreateDialog` reste visible et échoue (403 affiché).
3. **Identifiants de seed historiques** exposés dans Git tant que la rotation du §10 n'est pas faite.
4. **Unicité canonique non garantie en base** (index non créé) ; la création directe étant fermée, le risque se limite aux seeds gardés et aux écritures SQL manuelles.
5. **Profil** modifiable par tout AVOCAT pour tout compte, comme avant (le nom n'est pas une donnée d'autorisation). **À VALIDER** si une restriction est souhaitée.
6. **Responsable inactif ou absent** : toute administration sensible est bloquée. La procédure de transfert et de reprise d'AUTH-02.1 reste à implémenter.
7. **Réactivation** d'un ancien AVOCAT : il retrouve les droits métier historiques de son rôle (sans délégation). Changer d'abord son rôle si nécessaire.
8. Correctif inclus : `invitationTransaction` lit désormais le SQLSTATE au format Prisma 7 (`meta.driverAdapterError`). Auparavant, un conflit de sérialisation sur une requête brute aurait produit une erreur 500 au lieu de 409.

## 15. Prérequis pour AUTH-02.4

1. Valider ce rapport, notamment l'impact opérationnel (§14.1), la politique de profil et la proposition `ContratUtilisateur`.
2. Faire la rotation des identifiants de seed exposés (§10).
3. Autoriser l'audit de collisions (lecture seule), vérifier la restauration, puis appliquer les trois migrations dans l'ordre sur un environnement de recette, avant la production.
4. Désigner le responsable principal (procédure AUTH-02.1) ; implémenter la procédure de transfert et de reprise.
5. Recette de ces routes sur base restaurable : concurrence, CHECK, 503 avant migration, 403/409, absence de restauration des délégations.
6. Autoriser le frontend : interface d'invitation, d'activation (`#token=`, AUTH-02.3.3) et d'administration des comptes (§11), avec affichage des erreurs.
7. Puis activation coordonnée : import du module d'invitation, configuration Brevo et worker, checklist AUTH-02.3.3 §8.

**Aucun compte supprimé ou modifié, aucune migration exécutée, aucun module d'invitation activé, aucun email, aucun worker. Travail arrêté après AUTH-02.3.4 ; j'attends votre validation avant AUTH-02.4.**
