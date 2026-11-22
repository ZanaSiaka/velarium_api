# AUTH-02.3.3 — Lien d'activation en fragment et préparation de la recette

Date : 19 novembre 2026. **Lien d'activation passé en `#token=`, audit des routes Users et plan de recette.** Modules d'invitation et worker toujours inactifs. Aucune migration, aucune lecture ou écriture Neon, aucun email, aucun contact avec Brevo, aucune route Users modifiée, aucun frontend, aucune dépendance, aucun test Jest, aucun commit ni push.

## 1. Audit initial

Relus : rapports AUTH-02.1, 02.2, 02.3.1, 02.3.2 ; `src/modules/auth/invitations/` ; DTO d'activation ; `UsersController`, `UsersService` et leurs DTO ; `AppModule` (guards globaux) ; `RolesGuard`, `JwtStrategy` ; tous les points d'écriture sur `User` (`src/`, `prisma/*.ts`).

Lien d'activation, avant cette phase :

| Emplacement | Rôle | Format |
| --- | --- | --- |
| `invitation-delivery.processor.ts` (`prepare`) | **Seule construction** | `new URL('/auth/activate', origin)` + `searchParams.set('token', …)` → `?token=` |
| `brevo-invitation.transport.ts` (`sendInvitation`) | **Seule validation** | origine, chemin, unique paramètre de query `token` |
| `invitation-contracts.ts` | Contrat `InvitationEmailPayload.activationUrl` | non spécifié |
| `invitation-email.template.ts` | Insertion échappée (HTML et texte) | indépendant du format |
| `docs/auth-02-3-2-implementation.md` | Documentation | `?token=` |
| `ValidateInvitationActivationDto` / `ActivateInvitationDto` | Réception côté API | token dans le **corps JSON**, `^[a-f0-9]{64}$` : déjà conforme |

Aucun autre code ne lit un token depuis une URL. `InvitationsService` (empreinte, comparaison) et la génération `randomBytes(32).toString('hex')` ne dépendent pas du format du lien.

## 2. Fichiers modifiés

| Fichier | Changement |
| --- | --- |
| `src/modules/auth/invitations/invitation-activation-link.ts` (**créé**) | Source unique : `buildActivationLink(origin, token)` et `parseActivationLink(link, origin)` |
| `src/modules/auth/invitations/invitation-delivery.processor.ts` | Construit le lien via `buildActivationLink` (plus de `searchParams`) |
| `src/modules/auth/invitations/brevo-invitation.transport.ts` | Valide via `parseActivationLink` : refuse toute query string |
| `src/modules/auth/invitations/invitation-contracts.ts` | Commentaire de contrat sur `activationUrl` |
| `docs/auth-02-3-2-implementation.md` | Quatre passages mis à jour vers `#token=` |
| `docs/auth-02-3-3-implementation.md` (**créé**) | Ce rapport |

Non modifiés : modèles d'email (l'URL est déjà échappée et insérée telle quelle ; le `#` est valide en HTML et en texte), DTO, `InvitationsService`, crypto, schéma, migrations, routes Users, AUTH-01, Finance, Dossiers, Documents, KYC, Sanctions, Google Calendar, frontend, `.env*`, `package.json`.

## 3. Nouveau contrat d'activation

Format unique : **`<origine WEB_URL>/auth/activate#token=<64 hex minuscules>`**.

- `buildActivationLink` refuse un token hors format et n'écrit que le fragment.
- `parseActivationLink` exige :
  - l'origine exacte, sans identifiants ;
  - le chemin exact `/auth/activate` ;
  - **aucune query string** ;
  - un fragment exactement égal à `#token=<64 hex>` (pas d'autre paramètre, pas de majuscules).
- Le transport refuse un lien non conforme **avant tout réseau** (`NOT_SUBMITTED`, `CONFIGURATION_UNAVAILABLE`).
- Un ancien lien `?token=` n'est plus produit et serait refusé.

Le fragment n'est jamais envoyé par le navigateur dans une requête HTTP, ni dans l'en-tête `Referer`, ni dans les journaux d'accès du serveur frontend ou des proxys.

Parcours frontend à réaliser (AUTH-02.4, **non commencé**) :

1. Le navigateur ouvre `/auth/activate#token=…`. La page est servie sans le token ; seul le navigateur le connaît.
2. Le frontend lit `location.hash` **une seule fois** au chargement.
3. Il valide la structure `^#token=[a-f0-9]{64}$`. Sinon : message générique, aucun appel API.
4. Il retire **immédiatement** le fragment : `history.replaceState(null, '', '/auth/activate')`, avant tout rendu, télémétrie ou chargement de ressource secondaire.
5. Le token est conservé **en mémoire uniquement** (état du composant), jamais dans `localStorage`, `sessionStorage`, un cookie, IndexedDB, l'état du routeur sérialisé, une analytique, un log console, un rapport d'erreur, ni dans une URL ou un paramètre de requête.
6. Le formulaire demande : email professionnel, mot de passe provisoire, puis nom, nouveau mot de passe et confirmation.
7. Envoi en `POST` HTTPS, corps JSON :
   - `POST /api/invitations/activation/validate` `{token, email, provisionalPassword}` ;
   - puis `POST /api/invitations/activation/complete` `{token, email, provisionalPassword, name, newPassword, confirmPassword}`.
8. Le backend applique inchangés les contrôles AUTH-02.2 :
   - empreinte SHA-256 du token ;
   - bcrypt du mot de passe provisoire ;
   - email canonique ;
   - deux dates d'expiration ;
   - plafond de tentatives persistant ;
   - consommation unique (anti-rejeu) ;
   - revérification de l'autorité ;
   - `sessionIssued: false`.
9. Le collaborateur définit son mot de passe permanent ; le token est effacé de la mémoire et l'utilisateur est redirigé vers la connexion normale. Aucune session n'est délivrée par l'activation.

Exigences pour la page d'activation :

- `Referrer-Policy: no-referrer` (en-tête HTTP ou `<meta name="referrer">`).
- Aucun script tiers non indispensable : ni analytique, ni chat, ni tag manager, ni police distante sur cette route.
- CSP restrictive (`script-src 'self'`, `connect-src` limité à l'API).
- `Cache-Control: no-store`.
- Aucun lien sortant avant la fin de l'activation.
- Aucun rapporteur d'erreurs (Sentry ou équivalent) capturant l'URL complète ou l'état du formulaire.

Les réponses API d'activation portent déjà `Cache-Control: private, no-store` (AUTH-02.2).

## 4. Contrôles de sécurité

| Menace | Contrôle |
| --- | --- |
| Token dans les logs serveur, proxys, Referer | Fragment non transmis ; corps JSON en HTTPS pour l'API ; aucun paramètre de query accepté par les DTO |
| Token dans l'historique du navigateur | `replaceState` immédiat (frontend, à vérifier en recette) |
| Lien forgé vers une autre origine | Origine `WEB_URL` validée (HTTPS, ou HTTP loopback) puis revérifiée à l'identique par le transport |
| Rejeu, force brute | Inchangé : consommation conditionnelle, plafond de tentatives persistant, deux expirations, limitation par IP et identité (AUTH-01/02.2) |
| Injection HTML | Échappement systématique (02.3.2) ; format du token strictement hexadécimal |
| Suivi des clics Brevo | **Non couvert par le fragment** : un redirecteur de suivi encode l'URL complète, fragment compris, et la transmet à Brevo. La désactivation reste obligatoire (§7) |

## 5. Audit des routes Users

Protection actuelle : `JwtAuthGuard` et `RolesGuard` globaux (`APP_GUARD`). `JwtStrategy` relit `role` et `active` en base à chaque requête, donc un changement de rôle prend effet immédiatement. Les deux routes exigent seulement `@Roles(Role.AVOCAT)`.

**`POST /api/users`** (`UsersService.create`), accessible à **tout AVOCAT actif** :

- crée directement un `User` actif, avec **n'importe quel rôle, y compris AVOCAT** ;
- le mot de passe est **choisi et connu de l'auteur** (`@MinLength(8)` seulement, sans la limite bcrypt de 72 octets) ;
- unicité vérifiée sur l'email **exact**, pas canonique : `Jean@X` et `jean@x` peuvent coexister, alors que les invitations raisonnent en `lower(btrim)` ;
- aucun verrou d'autorité ni d'identité : création possible en course avec une activation d'invitation ;
- aucun événement de sécurité, aucune vérification de l'adresse, aucune consultation de `InvitationAuthority` ou `InvitationDelegation` ;
- crée éventuellement un `ContratUtilisateur`.

**`PATCH /api/users/:id`** (`UsersService.update`), accessible à **tout AVOCAT actif** :

- modifie `name`, `role` et `active` de **n'importe quel utilisateur**, y compris lui-même, un autre AVOCAT, le responsable principal ou un délégué ;
- aucune restriction de rôle cible : promotion vers AVOCAT ou COMPTABLE possible ;
- aucune trace, aucun verrou, aucune revalidation d'autorité ;
- aucune révocation des délégations ni des invitations PENDING de l'utilisateur modifié.

Autres écritures sur `User` : `AuthService` (changement ou réinitialisation de mot de passe et 2FA du compte courant : pas d'élévation) ; `InvitationsService.activation` (chemin cible) ; **`prisma/seed.ts` et `prisma/seed-user.ts`** (voir §6) ; `POST /auth/register` déjà fermé (403, AUTH-01).

## 6. Risques de contournement

| # | Contournement | Effet |
| --- | --- | --- |
| C1 | Un AVOCAT non habilité crée un compte via `POST /users` | Contourne entièrement l'autorité, la délégation, l'invitation, l'expiration et la vérification de l'adresse ; l'auteur connaît le mot de passe |
| C2 | Un AVOCAT crée un **AVOCAT** via `POST /users` | Multiplication incontrôlée des comptes ayant tous les droits AVOCAT historiques (dont Finance) ; aucune trace |
| C3 | Un AVOCAT promeut un utilisateur via `PATCH` (ex. JURISTE → COMPTABLE ou AVOCAT) | Élévation de privilèges métier (Finance F1–F5, données confidentielles D2) sans passer par la matrice de rôles d'invitation |
| C4 | Un AVOCAT désactive ou rétrograde le **responsable principal** via `PATCH` | Le service d'autorisation refuse alors toute gestion : déni de service du système d'invitation, sans procédure de transfert |
| C5 | Rétrogradation puis repromotion d'un délégué via `PATCH` | La délégation reste `revokedAt = null` et **redevient effective** à la repromotion ; ses invitations PENDING ne sont pas révoquées |
| C6 | Création via `POST /users` d'une variante de casse d'une adresse invitée | Collision d'identité (non vue par l'unicité exacte), blocage ou ambiguïté d'activation |
| C7 | `POST /users` concurrent d'une activation | Pas de verrou d'identité commun : la garantie « un compte par identité » ne tient pas |
| C8 | **Scripts de seed** (`prisma/seed.ts`, `prisma/seed-user.ts`, script `npm run seed:user`) | Créent un AVOCAT avec un **mot de passe codé en dur, présent dans l'historique Git** ; `seed-user.ts` fait un `upsert` qui **réactive** un compte existant (`active: true`). Contournement complet s'il est exécuté contre la production. **Nouveau constat, non relevé par les rapports précédents** |
| C9 | Auto-modification par `PATCH` (son propre `active` ou `role`) | Pas d'élévation pour un AVOCAT (déjà au maximum), mais auto-désactivation possible ; le futur découpage doit interdire toute auto-modification sensible |

Plan de correction (**non appliqué**, à autoriser) :

1. **Fermer `POST /users`** à la création d'accès : retour 403 explicite (« création de compte uniquement par invitation »), puis retrait de la route et du formulaire frontend `UserCreateDialog`. Le seul writer de création devient `InvitationsService.activate`. La création éventuelle du `ContratUtilisateur` est déplacée vers une route de dossier RH distincte, pour un utilisateur déjà existant.
2. **Scinder `PATCH /users/:id`** :
   - `PATCH /users/:id/profile` : `name` uniquement. Cible et droits à définir ; jamais `role` ni `active`.
   - `POST /users/:id/role` et `POST /users/:id/deactivate` / `reactivate`, réservés au **responsable principal**, via `InvitationPrincipalGuard` **et** une revalidation dans une transaction Serializable : `lockInvitationAuthority`, verrou `FOR UPDATE` de l'utilisateur cible, relecture de l'acteur.
   - Interdire toute action sensible **sur soi-même** et **sur le responsable principal** (transfert protégé uniquement, procédure AUTH-02.1 §5).
   - Promotion vers AVOCAT : principal uniquement. Les délégués n'ont **aucun** droit de modification de rôle ou d'activation dans cette version.
   - Aucun droit déduit du seul rôle AVOCAT, aucun droit d'inviter accordé automatiquement.
3. **Effets transactionnels obligatoires** d'une rétrogradation ou d'une désactivation :
   - révoquer la délégation active de la cible ;
   - révoquer ses invitations PENDING et invalider leurs livraisons (`invalidateInvitationDeliveries`) ;
   - journaliser un événement de sécurité dédié.

   Cela demande de nouvelles valeurs `InvitationSecurityAction` (par exemple `USER_ROLE_CHANGED`, `USER_DEACTIVATED`, `USER_REACTIVATED`), donc une **migration additive distincte**. `JwtStrategy` rend l'effet immédiat ; envisager aussi l'invalidation du `credentialTag` à la désactivation.
4. **Scripts de seed** :
   - supprimer les mots de passe codés en dur ;
   - exiger des variables d'environnement explicites ;
   - refuser l'exécution hors base locale (par exemple garde sur l'hôte ou sur `NODE_ENV`) ;
   - remplacer `upsert` par `create` (jamais de réactivation) ;
   - **faire changer immédiatement** le mot de passe des comptes concernés s'ils existent en production, car ces mots de passe figurent dans l'historique Git.
5. **Bascule coordonnée** : appliquer les points 1 à 3 **avant** d'importer `InvitationFoundationModule`, sinon l'exclusivité de l'invitation est fictive.
6. **Recette d'autorisation** sur environnement restaurable : AVOCAT non habilité, délégué, principal, cible principal, auto-modification, repromotion d'un délégué, courses création/activation.

## 7. Configuration Brevo restant à effectuer

À faire par l'exploitation, **avant** activation. Rien n'a été configuré ni contacté.

| Contrôle | Attendu | Vérification |
| --- | --- | --- |
| Domaine expéditeur | Domaine du cabinet authentifié dans Brevo ; `BREVO_SENDER_EMAIL` sur ce domaine, expéditeur vérifié | Console Brevo : domaine « authenticated » |
| SPF | Enregistrement TXT incluant Brevo, sans dépasser 10 résolutions DNS | `dig TXT <domaine>` ; en-têtes `Received-SPF: pass` en recette |
| DKIM | Clé publiée selon la console Brevo | En-tête `DKIM-Signature` valide, `dkim=pass` |
| DMARC | `_dmarc` publié (`p=quarantine` ou `reject` à terme), avec rapports | `dmarc=pass` aligné |
| Suivi des clics | **Désactivé** pour les emails transactionnels d'invitation | Le lien reçu pointe directement vers `WEB_URL/auth/activate#token=…`, sans domaine Brevo intermédiaire |
| Suivi des ouvertures | Désactivé si l'option existe (pas de pixel) | Absence d'image de suivi dans le HTML reçu |
| Clé API | Clé **dédiée au worker**, une par environnement, jamais fournie au serveur HTTP ; restriction d'IP si le compte le permet | Inventaire des secrets |
| Clés de chiffrement | `INVITATION_DELIVERY_KEYRING` distinct par environnement, différent de la clé Google, jamais en base ni dans le dépôt | Revue des secrets par environnement |
| Timeout et bail | `BREVO_HTTP_TIMEOUT_MS` + marge < `INVITATION_DELIVERY_LEASE_SECONDS` (vérifié au démarrage du worker) | Démarrage en `--once` en recette |
| Surveillance | Alerte sur toute livraison `UNKNOWN`, et sur `FAILED` au-delà d'un seuil ; revue quotidienne tant que la réconciliation est manuelle | Requête de comptage par statut (lecture seule) |

## 8. Checklist de recette

**Hors Neon.** Base de recette restaurable, compte Brevo de recette, adresses de test contrôlées. Aucun de ces tests n'a été exécuté.

| # | Scénario | Résultat attendu |
| --- | --- | --- |
| R1 | Création d'invitation par le principal, puis par un délégué (rôle autorisé / non autorisé / AVOCAT) | 201 avec `delivery.status = PENDING`, `emailSubmitted: false` ; refus 403 hors habilitation ; aucun secret dans la réponse |
| R2 | Worker `--once` | Livraison SUBMITTED, `providerMessageId` et `submittedAt` renseignés, chiffré purgé |
| R3 | Réception de l'email | Un seul email ; lien `…/auth/activate#token=…` **direct** (sans redirecteur), mot de passe provisoire, rôle, dates, consigne ; rendu correct sur mobile et dans les principaux webmails ; SPF, DKIM et DMARC à `pass` |
| R4 | Activation avec token valide | Validation `{valid: true}`, puis activation `{activated: true, sessionIssued: false}` ; User créé avec le rôle de l'invitation ; invitation ACCEPTED |
| R5 | Token expiré (lien ou mot de passe provisoire) | Refus générique ; invitation EXPIRED ; livraison invalidée |
| R6 | Token réutilisé après activation | Refus générique ; aucun second compte |
| R7 | Mot de passe provisoire incorrect, N fois | Compteur persistant ; EXPIRED au plafond ; le plafond n'est pas annulé par le rejet |
| R8 | Invitation révoquée avant envoi, puis pendant l'envoi | Livraison EXPIRED, chiffré purgé ; si l'email part malgré tout, le lien est refusé |
| R9 | Renvoi | Ancienne invitation révoquée, ancien lien refusé, nouveaux secrets, nouvelle livraison ; délai minimal et quota respectés |
| R10 | Livraison UNKNOWN (timeout simulé, 5xx simulé, arrêt du worker pendant le bail) | UNKNOWN, aucun renvoi automatique ; chiffré conservé au plus jusqu'à `deadlineAt` ; procédure manuelle 02.3.2 §10 appliquée |
| R11 | Deux workers simultanés | Une seule réclamation par livraison ; aucun double envoi ; bail respecté |
| R12 | Logs (API, worker, proxy, frontend, Brevo) | Aucun token, mot de passe provisoire, clé API, corps Brevo ou payload ; uniquement compteurs et codes |
| R13 | URL des requêtes HTTP (journaux d'accès frontend et API, onglet réseau) | Aucune occurrence du token dans une URL ou un `Referer` ; token présent **uniquement** dans le corps JSON des deux POST d'activation |
| R14 | Suivi des clics | Le `href` reçu est exactement `WEB_URL/auth/activate#token=…` ; aucun domaine de suivi |
| R15 | Historique et stockage navigateur après activation | Fragment absent de l'historique (`replaceState`) ; rien dans `localStorage`, `sessionStorage` ni les cookies |
| R16 | Lien altéré (`?token=`, autre origine, token tronqué) | Message générique, aucun appel d'activation avec une valeur non conforme |
| R17 | Routes Users après correction (§6) | C1 à C9 refusés |

## 9. Vérifications réalisées

| Contrôle | Résultat |
| --- | --- |
| `tsc -p tsconfig.build.json --noEmit --incremental false` | Code 0 |
| `git diff --check` | Aucun problème |
| Recherche de `?token`, `searchParams` dans `src/modules/auth/invitations/` | Plus aucun usage ; seule occurrence : le commentaire qui l'interdit |
| Contrôles statiques des contrats | Construction et validation uniquement via `invitation-activation-link.ts` ; DTO d'activation inchangés (token dans le corps) |
| Vérification locale du format (script hors dépôt, `fetch` factice, sans réseau ni base) | **14/14** : format exact, absence de query, aller-retour, origine locale, refus d'un token invalide ; refus de `?token=`, query + fragment, origine étrangère, autre chemin, identifiants, fragment enrichi, majuscules ou token court ; transport : `?token=` refusé avant réseau, `#token=` accepté |
| Non-régression des contrôles AUTH-02.3.2 (adaptés au fragment) | **37/37** |
| Imports actifs | Inchangés : aucun module d'invitation ou worker importé hors du répertoire |
| Jest, Neon, email, worker, migration | **Non exécutés** |

## 10. Risques résiduels

1. **Routes Users et seeds** (C1 à C9) : **bloquants** pour l'activation ; non corrigés dans cette phase, conformément au périmètre.
2. **Mots de passe de seed dans l'historique Git** : si ces comptes existent en production, leurs mots de passe sont à considérer comme exposés jusqu'à leur changement.
3. Le fragment ne protège ni contre le **suivi des clics** du fournisseur, ni contre un script tiers présent sur la page, ni contre une extension de navigateur : la désactivation du suivi et une page sans tiers sont indispensables.
4. **Historique du navigateur** : le fragment y reste si le frontend ne fait pas `replaceState` avant tout autre traitement.
5. Certains clients mail en texte brut peuvent mal reconnaître une URL avec fragment comme lien cliquable : à vérifier en recette (R3).
6. Inchangés : lien et mot de passe dans le même email, UNKNOWN sans réconciliation automatique, idempotence Brevo partielle, collisions d'identité non auditées, index unique PENDING non activé, responsable non désigné, migrations non appliquées.

## 11. Prérequis de la prochaine phase

1. Valider ce rapport, le contrat `#token=` et le parcours frontend du §3.
2. Autoriser et réaliser la correction des routes Users (§6, points 1 à 3), avec la migration additive des nouvelles actions de sécurité.
3. Corriger les scripts de seed et faire changer les mots de passe des comptes concernés s'ils existent hors local.
4. Autoriser l'audit des collisions d'identité (lecture seule), la vérification de restauration, puis l'application des migrations sur un environnement de recette uniquement.
5. Désigner le responsable principal selon la procédure administrative AUTH-02.1.
6. Configurer Brevo (§7) sur un compte de recette.
7. Autoriser le frontend d'activation (AUTH-02.4) selon le §3.
8. Exécuter la checklist §8 sur l'environnement de recette, puis décider de l'activation.

**Aucun module activé, aucun worker démarré, aucune migration appliquée, aucune donnée Neon modifiée, aucun frontend commencé. Travail arrêté après AUTH-02.3.3 ; j'attends votre validation.**
