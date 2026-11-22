# AUTH-02.3.1 — Outbox chiffrée des invitations

Date : 19 novembre 2026. **Préparée, non activée.** Aucune migration exécutée, aucune lecture ou écriture Neon, aucun email envoyé, aucun SDK Brevo installé, aucune clé générée ou enregistrée dans le dépôt, aucune variable d'environnement modifiée, aucun module raccordé à l'application. Aucun commit ni push. AUTH-02.3.2 n'est pas commencé.

## 0. Audit préalable et décisions

Lus : `docs/auth-02-1-implementation.md`, `docs/auth-02-2-implementation.md`, `docs/auth-02-2-delivery-and-session-proposals.md`, `prisma/schema.prisma`, migration `20261117000000_add_invitation_foundations`, tous les fichiers de `src/modules/auth/invitations/`.

Fonctionnement constaté avant AUTH-02.3.1 :

- `InvitationsService.create` : contrôle d'habilitation → `requireTransport()` (503 sans transport lié) → génération des secrets et bcrypt hors transaction → transaction Serializable (verrous autorité / identité / acteurs, revérification, expiration des PENDING dépassées, contrôle de disponibilité) → `insertAndSubmit` qui crée l'invitation et l'événement puis **appelait `transport.sendInvitation` avant le commit**.
- `InvitationsService.resend` : même schéma, après révocation/expiration de l'ancienne invitation et événement `INVITATION_RESENT`.
- Aucun transport n'étant enregistré, les deux chemins répondaient 503 ; c'était la limite documentée dans AUTH-02.2 (§6) et la proposition A du document de propositions.

Réutilisé sans duplication : `InvitationSettings` (étendu), `invitationTransaction` et verrous, `InvitationAuthorizationService`, `INVITATION_MANAGEMENT_SELECT` (étendu), contrat `InvitationEmailTransport` (adapté, pas doublé), `InvitationFoundationModule` (deux providers ajoutés). L'empreinte du token, jusque-là privée au service, est déplacée dans `invitation-policy.ts` pour être partagée par le service et le worker (même algorithme, même domaine `user-invitation-v1`).

Helper existant non réutilisé : `google-calendar.crypto.ts` fait de l'AES-256-GCM natif mais est lié à `GOOGLE_TOKEN_ENCRYPTION_KEY`, sans version de clé, sans données associées (AAD), avec un format concaténé en une seule chaîne. Le modifier aurait touché un module actif hors périmètre. Le nouveau service reprend les mêmes primitives Node avec un domaine de clé distinct ; il **refuse** une clé identique à la clé Google.

## 1. Fichiers modifiés

Modifiés :

| Fichier | Changement |
| --- | --- |
| `prisma/schema.prisma` | Enum `InvitationDeliveryStatus`, modèle `InvitationDelivery`, relation inverse `UserInvitation.delivery` (virtuelle, aucune colonne ajoutée à UserInvitation) |
| `src/modules/auth/invitations/invitations.service.ts` | Suppression de l'appel transport avant commit ; `insertAndEnqueue` ; contrôle de la clé et de la configuration avant génération des secrets ; invalidation des livraisons à chaque sortie de PENDING |
| `src/modules/auth/invitations/invitation-delegations.service.ts` | Invalidation des livraisons des invitations révoquées lors du retrait d'une délégation |
| `src/modules/auth/invitations/invitation-contracts.ts` | Projection `INVITATION_DELIVERY_PUBLIC_SELECT`, ajoutée à `INVITATION_MANAGEMENT_SELECT` ; contrat transport à résultat classé et clé d'idempotence ; codes d'erreur contrôlés |
| `src/modules/auth/invitations/invitation-settings.ts` | Méthode `delivery()` (politique de l'outbox) |
| `src/modules/auth/invitations/invitation-policy.ts` | `invitationTokenFingerprint` partagé |
| `src/modules/auth/invitations/invitation-transactions.ts` | Commentaire mis à jour : plus d'appel réseau dans la transaction |
| `src/modules/auth/invitations/invitation-foundation.module.ts` | Providers `InvitationDeliveryKeyring` et `InvitationDeliverySealer` (chiffrement uniquement) |

Créés :

| Fichier | Rôle |
| --- | --- |
| `prisma/migrations/20261119000000_add_invitation_delivery_outbox/migration.sql` | Migration additive, **NON EXÉCUTÉE** |
| `src/modules/auth/invitations/invitation-delivery-crypto.ts` | Trousseau de clés, scelleur (chiffrement), ouvreur (déchiffrement) |
| `src/modules/auth/invitations/invitation-delivery-outbox.ts` | Mise en file et invalidation, utilisées dans les transactions d'invitation |
| `src/modules/auth/invitations/invitation-delivery.processor.ts` | Étapes du futur worker, sans transport |
| `src/modules/auth/invitations/invitation-delivery-worker.module.ts` | Module dormant, seul fournisseur du déchiffrement |
| `docs/auth-02-3-1-implementation.md` | Ce rapport |

Non touchés : AppModule, AuthModule, login AUTH-01, UsersController/Service, Finance F1–F5, Dossiers, Documents, KYC, Sanctions, Google Calendar, frontend, `.env`/`.env.example`, `package.json`. Le client `generated/prisma` a été régénéré localement (dossier ignoré par Git).

## 2. Modèle Prisma

`InvitationDelivery` — une demande de livraison par invitation :

| Champ | Type | Rôle |
| --- | --- | --- |
| `id` | cuid | Identifiant |
| `invitationId` | String **unique**, FK `UserInvitation` RESTRICT | Invitation liée (1:1) |
| `deliveryKey` | UUID **unique** | Identifiant stable de livraison, futur clé d'idempotence fournisseur ; lié au chiffré par l'AAD |
| `status` | `InvitationDeliveryStatus` | PENDING, SUBMITTED, FAILED, UNKNOWN, EXPIRED |
| `attempts` | Int ≥ 0 | Tentatives, incrémentées **avant** tout appel réseau |
| `nextAttemptAt` | DateTime | Prochain traitement possible |
| `deadlineAt` | DateTime | Date limite d'envoi |
| `payloadCiphertext` / `payloadNonce` / `payloadAuthTag` | Bytes? | Contenu chiffré, nonce 12 octets, tag 16 octets |
| `keyVersion` | Int? | Version de la clé serveur utilisée (jamais la clé elle-même) |
| `payloadPurgedAt` | DateTime? | Date de suppression du chiffré |
| `leaseToken` / `leaseExpiresAt` | UUID? / DateTime? | Bail exclusif de traitement |
| `providerMessageId` | VarChar(255)? | Identifiant de message Brevo, si disponible |
| `lastErrorCode` | VarChar(64)? | Code contrôlé uniquement, jamais un corps de réponse |
| `createdAt` / `updatedAt` | DateTime | Dates techniques |
| `submittedAt` / `processedAt` | DateTime? | Soumission acceptée par le fournisseur / fin de traitement |

Signification des statuts :

- **PENDING** : enregistrée, en attente ou en cours (bail actif) ; chiffré obligatoire.
- **SUBMITTED** : le fournisseur a accepté la requête. **Ne prouve pas la remise en boîte.**
- **FAILED** : non soumise de façon certaine (refus définitif, tentatives épuisées, intégrité).
- **UNKNOWN** : la soumission ne peut pas être exclue (timeout, bail expiré, réponse ambiguë). Jamais retentée automatiquement.
- **EXPIRED** : abandonnée parce que l'invitation n'est plus exploitable ou que la date limite est passée.

Index : `invitationId` unique, `deliveryKey` unique, `(status, nextAttemptAt)` pour la réclamation, `(status, leaseExpiresAt)` pour la récupération des baux, `(status, deadlineAt)` pour l'expiration.

## 3. Migration préparée

Nom : **`20261119000000_add_invitation_delivery_outbox`** — **NON EXÉCUTÉE**.

SQL de base produit hors base par `prisma migrate diff --from-schema <snapshot avant> --to-schema prisma/schema.prisma --script` (sans datasource ni shadow database), complété par des CHECK sur la seule nouvelle table :

- `counters_check` : tentatives ≥ 0, `deadlineAt > createdAt`, format `^[A-Z][A-Z_]{0,63}$` pour `lastErrorCode`.
- `payload_check` : les quatre colonnes de chiffré sont toutes présentes ou toutes nulles ; nonce = 12 octets, tag = 16 octets, chiffré entre 1 et 4096 octets, version > 0 ; jamais de chiffré après `payloadPurgedAt`.
- `lease_check` : jeton et expiration de bail présents ensemble.
- `submission_check` : `submittedAt` et `providerMessageId` présents ensemble, identifiant non blanc.
- `status_check` : PENDING exige le chiffré et aucune date de soumission ou de traitement ; SUBMITTED exige soumission et traitement, **sans chiffré** ; FAILED et EXPIRED exigent le traitement, **sans chiffré** ; UNKNOWN exige le traitement, sans soumission (chiffré toléré jusqu'à la date limite).

Contenu : 1 enum, 1 table, 5 index, 1 FK RESTRICT vers `UserInvitation`, 5 CHECK. **Aucun INSERT, UPDATE, DELETE, DROP, ALTER d'une table existante ni backfill.** Elle dépend de `20261117000000_add_invitation_foundations`, elle-même non appliquée : les deux devront être appliquées dans l'ordre, après autorisation. Les CHECK ne sont pas représentés dans le schéma Prisma : ne pas les perdre par un futur `db push` ou un diff non relu.

## 4. Architecture du chiffrement

`invitation-delivery-crypto.ts`, primitives natives `crypto` uniquement :

- **AES-256-GCM**, clé de 256 bits, tag de 128 bits imposé (`authTagLength: 16`) au chiffrement et au déchiffrement.
- **Nonce aléatoire de 96 bits** (`randomBytes(12)`) à chaque chiffrement. Un nonce n'est jamais dérivé ni réutilisé.
- **AAD** = `velarium.invitation-delivery.v1 ‖ deliveryKey ‖ invitationId ‖ keyVersion`. Le chiffré est lié à sa ligne : il ne peut pas être copié vers une autre livraison ou invitation, ni réétiqueté avec une autre version de clé.
- **Contenu minimal** : `{ f: 1, t: token, p: motDePasseProvisoire }`. L'adresse email et l'URL ne sont pas chiffrées dans le payload : le worker les reconstruit depuis `UserInvitation.email` et l'origine de confiance `WEB_URL` au moment de l'envoi.
- Les tampons de clé et de clair sont remis à zéro après usage. Les chaînes JS restent soumises au ramasse-miettes : ce n'est pas un effacement mémoire garanti.

Séparation des capacités :

| Classe | Capacité | Fournie par |
| --- | --- | --- |
| `InvitationDeliveryKeyring` | Lecture et validation du trousseau (interne) | Les deux modules, jamais exportée |
| `InvitationDeliverySealer` | Chiffrement **uniquement** | `InvitationFoundationModule` (injecté dans `InvitationsService`) |
| `InvitationDeliveryOpener` | Déchiffrement | **Uniquement** `InvitationDeliveryWorkerModule`, non exporté ; utilisé seulement par `InvitationDeliveryProcessor` |

Aucun contrôleur, guard ou service HTTP ne peut obtenir l'ouvreur par injection. Il s'agit d'une séparation par conteneur DI, pas d'un cloisonnement de processus : un import TypeScript direct reste techniquement possible et doit être refusé en revue de code.

Erreurs : `InvitationDeliveryKeyUnavailableError` (503 générique) si la clé est absente ou invalide ; `InvitationDeliveryIntegrityError` si l'authentification ou la forme du payload échoue. Aucun message ne contient de clé, de clair ou de chiffré. Aucun logger ni `console` dans le module.

## 5. Gestion des clés

Configuration serveur dédiée — **noms proposés, aucune valeur créée ni ajoutée** au dépôt ou aux fichiers `.env` :

| Variable | Format | Rôle |
| --- | --- | --- |
| `INVITATION_DELIVERY_KEYRING` | `1:<64 hex>,2:<64 hex>` | Clés de 256 bits par version |
| `INVITATION_DELIVERY_ACTIVE_KEY_VERSION` | entier ≥ 1 | Version utilisée pour les nouveaux chiffrements |

Refus explicite (503) si : variable absente, entrée mal formée, clé ≠ 64 hex, version dupliquée, même clé sous deux versions, clé nulle, version active absente, clé identique à `GOOGLE_TOKEN_ENCRYPTION_KEY`. La configuration est relue à chaque opération : pas de clé conservée en mémoire au-delà de l'appel.

Rotation : ajouter la version N+1 au trousseau, basculer la version active, attendre que plus aucune ligne PENDING ou UNKNOWN avec chiffré ne référence l'ancienne version (au plus la durée maximale du mot de passe provisoire), puis retirer l'ancienne clé. Une clé retirée trop tôt rend le payload illisible : le worker remet alors la livraison en attente (`KEY_UNAVAILABLE`), puis la passe en FAILED à l'épuisement des tentatives — jamais d'envoi d'un contenu non authentifié.

Clés **jamais** en PostgreSQL : seule `keyVersion` y figure. Génération et stockage effectifs des clés (gestionnaire de secrets de l'hébergeur, clé distincte par environnement, accès restreint au processus worker) : à décider et autoriser pour AUTH-02.3.2.

## 6. Transaction invitation/outbox

`create` et `resend` suivent désormais cet ordre :

1. Habilitation préliminaire.
2. `assertDeliveryReady()` : TTL, origine `WEB_URL`, politique de livraison **et trousseau valide** ; sinon 503 **avant** toute génération de secret ou écriture.
3. Génération du token et du mot de passe provisoire, bcrypt hors transaction (inchangé).
4. Transaction Serializable existante (verrous, revérifications, expirations, disponibilité, inchangés), puis `insertAndEnqueue` :
   - l'invitation et ses empreintes ;
   - l'événement `INVITATION_CREATED` (et `INVITATION_RESENT` pour un renvoi) ;
   - la demande `InvitationDelivery` PENDING, chiffrée avec AAD.
5. Commit. **Aucun appel transport ou réseau dans la transaction ni avant le commit.**

Atomicité : les quatre écritures sont dans la même transaction Prisma ; un échec, un conflit ou un rollback ne laisse **aucune** demande de livraison. Pas de retry automatique de la transaction (inchangé).

Réponse API de création ou de renvoi :

```json
{ "invitation": { "...projection sûre...", "delivery": { "status": "PENDING", "deadlineAt": "...", "submittedAt": null } },
  "delivery": { "status": "PENDING", "emailSubmitted": false } }
```

`PENDING` + `emailSubmitted: false` = invitation enregistrée, email **non encore soumis**. Seul `status: SUBMITTED` avec `submittedAt`, visible ensuite par liste et détail via `INVITATION_MANAGEMENT_SELECT.delivery`, indique une soumission acceptée par Brevo. La projection publique n'expose ni chiffré, nonce, tag, version de clé, bail, `deliveryKey` ni `providerMessageId`. Token, mot de passe provisoire et empreintes ne sont jamais retournés.

Invalidation dans la même transaction que la sortie de PENDING de l'invitation (`invalidateInvitationDeliveries`) : expiration matérialisée, révocation, renvoi (ancienne invitation), plafond de tentatives d'activation, acceptation, retrait de délégation. Une livraison PENDING devient EXPIRED et son chiffré est supprimé ; une UNKNOWN garde son statut, pour la réconciliation, mais perd son chiffré. Un renvoi crée donc toujours **de nouveaux secrets et une nouvelle livraison** ; l'ancienne ne peut plus rien envoyer.

## 7. Préparation du worker

`InvitationDeliveryProcessor`, fourni seulement par le module dormant `InvitationDeliveryWorkerModule`. **Aucune planification, aucun hook de démarrage, aucun transport injecté, aucun email.** Séquence prévue pour AUTH-02.3.2 :

`claimNext` → `prepare` → *appel transport hors transaction (non implémenté)* → `recordOutcome`, plus `recoverExpiredLeases`, `expireOverdue` et `purgeRetainedPayloads` périodiques.

| Étape | Comportement |
| --- | --- |
| `claimNext` | `SELECT … FOR UPDATE SKIP LOCKED` sur une PENDING non louée, échue et avant sa date limite ; verrou `FOR SHARE` sur l'invitation ; invitation non exploitable → livraison EXPIRED ; tentatives épuisées → FAILED ; sinon mise à jour conditionnelle (`leaseToken IS NULL`) qui pose le bail et **incrémente `attempts` avant tout réseau**. Deux workers ne peuvent pas obtenir la même ligne. |
| `prepare` | Relit la ligne **pour le détenteur du bail encore valide** ; revérifie l'invitation (statut, deux expirations) ; déchiffre avec AAD ; vérifie que l'empreinte du token déchiffré égale `UserInvitation.tokenHash` ; construit l'URL depuis l'origine de confiance. Retourne le payload et `idempotencyKey = deliveryKey`, en mémoire seulement. |
| `recordOutcome` | Écriture conditionnée au `leaseToken` : seul le détenteur peut conclure. |
| `recoverExpiredLeases` | Bail expiré sans résultat → **UNKNOWN** (`LEASE_EXPIRED`), jamais re-réclamé. |
| `expireOverdue` | PENDING non louée après la date limite, ou dont l'invitation n'est plus PENDING → EXPIRED, chiffré supprimé. |
| `purgeRetainedPayloads` | Chiffré des UNKNOWN supprimé à la date limite ou dès que l'invitation n'est plus PENDING. |

Politique proposée (`InvitationSettings.delivery()`, bornée, valeurs par défaut sans variable ajoutée) :

| Variable | Défaut | Bornes |
| --- | ---: | --- |
| `INVITATION_DELIVERY_MAX_ATTEMPTS` | 3 | 1–10 |
| `INVITATION_DELIVERY_LEASE_SECONDS` | 60 | 15–600 |
| `INVITATION_DELIVERY_RETRY_BASE_SECONDS` | 60 | 10–3600 (backoff exponentiel) |
| `INVITATION_DELIVERY_MIN_REMAINING_SECONDS` | 3600 | 0–86400, strictement inférieur à la durée du mot de passe provisoire |

`deadlineAt = provisionalExpiresAt − MIN_REMAINING` : on n'envoie pas un email dont le mot de passe provisoire serait sur le point d'expirer.

Rétention appliquée :

| Statut | Chiffré |
| --- | --- |
| PENDING | Conservé (nécessaire à l'envoi) |
| SUBMITTED, FAILED, EXPIRED | Supprimé **dans la même mise à jour** (imposé par le CHECK) |
| UNKNOWN | Conservé au plus jusqu'à `deadlineAt` ou jusqu'à la sortie de PENDING de l'invitation, pour une décision de réconciliation ; puis supprimé |

Les lignes elles-mêmes (sans chiffré) restent comme trace technique ; FK RESTRICT, aucune suppression en cascade.

## 8. Gestion des erreurs et états incertains

Le contrat `InvitationEmailTransport` (adapté, pas dupliqué) retourne un résultat **classé** :

| Résultat transport | Effet |
| --- | --- |
| `SUBMITTED` (BREVO, messageId, date valides) | SUBMITTED, `providerMessageId`, `submittedAt`, chiffré supprimé. Reçu malformé → traité comme AMBIGUOUS. |
| `NOT_SUBMITTED`, `retryable: true` — refus **certain** avant acceptation (ex. 429, connexion refusée avant envoi) | Retour en PENDING avec backoff, si tentatives restantes et avant la date limite ; sinon FAILED (`ATTEMPTS_EXHAUSTED` / `DEADLINE_PASSED`). |
| `NOT_SUBMITTED`, `retryable: false` (ex. 4xx de validation) | FAILED, chiffré supprimé. |
| `AMBIGUOUS` (timeout, coupure après envoi, 5xx) ou **exception levée** (`outcomeFromThrown`) | **UNKNOWN**, aucun renvoi automatique. |

Pas de retry aveugle : seul un refus *certain* est retenté, borné en nombre et en temps. Une incertitude n'est jamais convertie en nouvel envoi.

Preuve tardive : un SUBMITTED reçu par le détenteur du bail après passage en UNKNOWN met la ligne en SUBMITTED (le jeton de bail est conservé à la récupération pour cela). Reçu après invalidation (révocation ou renvoi pendant l'envoi) : la ligne reste EXPIRED mais enregistre `submittedAt` et `providerMessageId` comme preuve.

Défaillances locales avant réseau : clé indisponible (`KEY_UNAVAILABLE`) ou origine invalide (`CONFIGURATION_UNAVAILABLE`) → remise en attente bornée ; chiffré non authentifié (`PAYLOAD_INTEGRITY`) ou token ne correspondant plus à l'invitation (`TOKEN_MISMATCH`) → FAILED, jamais d'envoi.

**Aucune livraison exactement une fois n'est promise.** Garantie visée : au plus une soumission par tentative réclamée, et aucune nouvelle soumission automatique après un résultat incertain. Un email peut quand même être reçu pour une ligne UNKNOWN, ou une invitation révoquée pendant l'envoi ; le lien reste alors inutilisable côté serveur.

## 9. Éléments implémentés

| Élément | État |
| --- | --- |
| Modèle `InvitationDelivery`, enum, relation | **IMPLÉMENTÉ** dans le schéma, client régénéré localement |
| Migration additive avec invariants | **PRÉPARÉE, NON EXÉCUTÉE** |
| Service AES-256-GCM versionné avec AAD, séparation chiffrement/déchiffrement | **IMPLÉMENTÉ**, non configuré |
| Transaction atomique invitation + empreintes + événement + outbox | **IMPLÉMENTÉE** dans le code, non exécutée en base |
| Suppression de l'appel transport avant commit | **IMPLÉMENTÉE** |
| Réponse API distinguant enregistrée/en attente et soumise | **IMPLÉMENTÉE** |
| Invalidation des livraisons sur révocation, renvoi, expiration, acceptation, retrait de délégation | **IMPLÉMENTÉE** |
| Réclamation, bail, récupération, classement des résultats, expiration, purge | **PRÉPARÉS**, non planifiés |

## 10. Éléments non activés

- `InvitationFoundationModule` et `InvitationDeliveryWorkerModule` : **importés par aucun module actif** (vérifié par recherche dans `src/`).
- Aucune route d'invitation exposée ; routes existantes inchangées.
- Aucun transport, SDK ou appel HTTP Brevo ; aucun email.
- Aucune boucle, tâche cron ou hook de démarrage du worker.
- Aucune variable d'environnement ou clé créée ; sans trousseau, création et renvoi répondent 503 avant toute écriture.
- Migrations `20261117…` et `20261119…` non appliquées ; aucune requête Neon.
- Sessions, preuve de première session et 2FA : non commencées.

Vérifications effectuées :

| Contrôle | Résultat |
| --- | --- |
| `prisma validate` (CLI locale 7.8.0) | Valide, sans connexion |
| `prisma migrate diff --from-schema/--to-schema` | Uniquement CREATE TYPE / TABLE / INDEX et une FK |
| `prisma generate` | Client généré localement (dossier ignoré par Git) |
| `tsc -p tsconfig.build.json --noEmit --incremental false` | Code 0 |
| `git diff --check` + recherche d'espaces finaux dans les fichiers non suivis | Aucun problème |
| Recherche de secrets (clés hex 64, clés API Brevo, clés privées) | Aucune occurrence ; `.env*` non modifiés |
| Logs | Aucun `console` ni `Logger` dans le module |
| Imports actifs / usages de l'ouvreur | Aucun import hors du module ; ouvreur limité au module worker et au processeur |
| Dépendances | `package.json` inchangé, aucun paquet Brevo |
| Contrôle crypto ponctuel hors Jest, en mémoire, clés aléatoires éphémères non écrites, script hors dépôt | 17/17 : refus clé absente, courte, dupliquée, version absente, clé Google réutilisée ; nonce et chiffré uniques ; aller-retour ; altération du chiffré, du tag, de la liaison AAD et de la version rejetée ; rotation v1→v2 ; clé retirée ≠ erreur d'intégrité ; aucune clé dans les erreurs |
| ESLint | Non concluant : le processus ESLint s'arrête par épuisement mémoire V8 sur ce dépôt (non demandé, non corrigé) |
| Jest, tests en base, concurrence réelle | **Non exécutés**, conformément au périmètre |

## 11. Risques résiduels

1. **Stockage réversible temporaire** : le mot de passe provisoire et le token existent désormais chiffrés en base jusqu'à la soumission. C'est l'exception à « empreintes uniquement » proposée dans AUTH-02.2 ; une fuite conjointe de la base **et** du trousseau exposerait les invitations PENDING ou UNKNOWN non purgées.
2. **Ligne UNKNOWN** : un email peut avoir été reçu ou non. La réconciliation (consultation Brevo par `deliveryKey` ou `messageId`, webhooks) n'existe pas encore ; en attendant, la décision revient à un renvoi explicite autorisé, qui régénère les secrets.
3. **Idempotence Brevo non vérifiée** : `deliveryKey` est transmis comme clé d'idempotence, mais la prise en charge réelle par l'API Brevo doit être vérifiée en AUTH-02.3.2. Aucune promesse n'en dépend.
4. **Fenêtre de course** révocation/envoi : une révocation postérieure à `prepare` peut laisser partir un email pour une invitation désormais inutilisable. Le verrou `FOR SHARE` à la réclamation réduit la fenêtre, sans la supprimer.
5. **Bail trop court** par rapport au timeout transport : un envoi réussi après expiration du bail produit UNKNOWN puis, si le reçu arrive, SUBMITTED. Le timeout du transport devra rester inférieur au bail.
6. **Isolation du déchiffrement par DI seulement** : même processus Node, même `DATABASE_URL`. Un processus worker séparé, avec un rôle PostgreSQL et un accès au trousseau distincts, serait plus fort.
7. **Horloge applicative** : les comparaisons de dates utilisent l'horloge du serveur Nest, pas `now()` PostgreSQL ; une dérive entre instances doit rester faible.
8. Les risques ouverts d'AUTH-02.1/02.2 demeurent : collisions d'identité non auditées, index unique PENDING non activé, routes `/users` historiques, responsable non désigné, absence de recette.

## 12. Prérequis AUTH-02.3.2

1. Valider ce rapport, le modèle, l'exception de stockage chiffré temporaire et la politique de rétention, notamment la conservation du chiffré en UNKNOWN jusqu'à la date limite.
2. Décider où vivent les clés (gestionnaire de secrets, une clé par environnement), qui peut les lire, et la procédure de rotation ; générer les clés hors dépôt.
3. Vérifier dans la documentation Brevo officielle : support réel d'une clé d'idempotence, codes de réponse et classement certain/ambigu, quotas, format de `messageId`, webhooks authentifiés. Configurer le domaine et l'expéditeur.
4. Choisir l'exécution du worker (processus séparé ou tâche planifiée), le timeout transport inférieur au bail, la fréquence de récupération, d'expiration et de purge.
5. Définir le traitement opérationnel des UNKNOWN (réconciliation, renvoi manuel autorisé) et ce que voit l'émetteur.
6. Autoriser séparément l'audit des collisions, la vérification de restauration, puis l'application ordonnée des migrations `20261117000000` et `20261119000000` sur un environnement de recette.
7. Recette sur environnement autorisé : rollback sans livraison, double worker, bail expiré, révocation et renvoi pendant l'envoi, clé retirée, payload altéré, date limite, purge, absence de secret dans réponses et logs.

**Aucune migration exécutée, aucun email envoyé, aucun module activé. AUTH-02.3.2 attend votre validation.**
