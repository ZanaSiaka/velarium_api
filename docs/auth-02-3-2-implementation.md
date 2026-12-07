# AUTH-02.3.2 — Intégration Brevo et traitement des invitations

Date : 19 novembre 2026. **Intégration préparée et raccordée au worker, totalement inactive.** Aucune migration exécutée, aucune lecture ou écriture Neon, aucun email envoyé, aucun appel réseau vers Brevo, aucun worker démarré, aucun webhook exposé, aucune dépendance installée, aucun module importé par AppModule ou AuthModule, aucun test Jest, aucun commit ni push. AUTH-02.3.3 n'est pas commencé.

## 1. Résultat de l'audit initial

Relus : rapports AUTH-02.1, AUTH-02.2, propositions AUTH-02.2, AUTH-02.3.1, `prisma/schema.prisma`, tout `src/modules/auth/invitations/`, `src/main.ts`, `src/config/cabinet.config.ts`, `.env.example`, `package.json`.

| Constat | Conséquence |
| --- | --- |
| Aucun mécanisme d'envoi d'email dans le dépôt (pas de nodemailer, SMTP, SDK) | Aucun service à réutiliser ; transport créé une seule fois, derrière le contrat existant |
| Aucune bibliothèque HTTP (ni axios ni `@nestjs/axios`) ; Node 20.20 | `fetch` natif + `AbortSignal.timeout` : **aucune dépendance ajoutée** |
| Pas de `@nestjs/config` : `process.env` lu directement (`GOOGLE_*`, `WEB_URL`, `INVITATION_*`) | Noms `BREVO_*` retenus, cohérents avec cette convention |
| `InvitationEmailTransport` (02.3.1) : résultat classé SUBMITTED / NOT_SUBMITTED / AMBIGUOUS, `idempotencyKey` | Implémenté tel quel par l'adaptateur Brevo |
| `InvitationEmailPayload` sans rôle, alors que l'email doit l'afficher | `role` ajouté au contrat ; `prepare` le lit depuis l'invitation |
| `InvitationDeliveryProcessor` : `claimNext`, `prepare`, `recordOutcome`, maintenance ; `releaseUnsent` privé | Réutilisé tel quel ; seul ajout : `abortBeforeSend` public (délègue à `releaseUnsent`) |
| `InvitationDeliveryWorkerModule` : seul fournisseur de l'ouvreur | Le transport et le runner y sont ajoutés ; module toujours non importé |
| `InvitationSettings.activationOrigin()` = `WEB_URL` validé ; route-contrat `/auth/activate` (AUTH-02.2 ; token en fragment `#token=` depuis AUTH-02.3.3) | Réutilisés ; le transport revérifie l'origine. **La page frontend n'existe pas** |
| `CABINET_INFO.nom` existe | Nom du cabinet repris dans l'email, sans nouvelle variable |

Aucun composant actif modifié. `InvitationsService` n'est pas touché dans cette phase.

## 2. Documentation officielle Brevo consultée

Lue le 19 novembre 2026 :

- https://developers.brevo.com/reference/sendtransacemail
- https://developers.brevo.com/docs/send-a-transactional-email
- https://developers.brevo.com/docs/how-it-works et https://developers.brevo.com/docs/api-key-authentication
- https://developers.brevo.com/docs/api-limits et https://developers.brevo.com/docs/limit-headers
- https://developers.brevo.com/reference/get-email-event-report
- https://developers.brevo.com/docs/transactional-webhooks, https://developers.brevo.com/reference/create-webhook, https://developers.brevo.com/docs/secured-webhooks, https://developers.brevo.com/docs/retry-mechanism
- https://developers.brevo.com/docs/heterogenous-versions-batch-emails (« Idempotency for batch emails »)

| Point | Constat documenté |
| --- | --- |
| Endpoint | `POST https://api.brevo.com/v3/smtp/email` |
| Authentification | En-tête `api-key` ; `content-type: application/json` |
| Requête | `sender {name ≤ 70, email}`, `to [{email, name}]`, `subject`, `htmlContent`, `textContent`, `tags`, `replyTo`, `headers` (en-têtes personnalisés, « Title-Case » converti automatiquement, en-têtes standard non supportés) |
| Succès | **201** `{ "messageId": "<…@…>" }` (champ optionnel dans le schéma) ; 202 pour un envoi programmé |
| Erreurs | 400 avec `{code, message}` (`invalid_parameter`, `missing_parameter`, `duplicate_parameter`, `duplicate_request`, `not_enough_credits`, …) ; 401, 402, 403, 404, 405, 406, 429 dans la table générale |
| Débit | `/v3/smtp/email` : 1 000 req/s et 3 600 000 req/h (offre General) ; dépassement → **429** ; en-têtes `x-sib-ratelimit-limit/remaining/reset` |
| Consultation | `GET /v3/smtp/statistics/events?messageId=…` (ou `email`, `tags`, dates ≤ 90 jours, 30 jours par défaut) |
| Webhooks | Création via `POST /v3/webhooks` ; événements `request`, `delivered`, `hardBounce`, `softBounce`, `blocked`, `spam`, `invalid`, `deferred`, … ; charge utile avec `message-id`, `X-Mailin-custom`, `tags` ; authentification Basic (URL), Bearer ou en-têtes, liste d'IP ; 4 nouvelles tentatives (10 min à 8 h) |
| Idempotence | **Documentée** : `"headers": {"idempotencyKey": "<uuid>"}`, UUID obligatoire, **TTL 30 minutes**, réutilisation → erreur `duplicate_parameter`, « does not process the request » |
| Corrélation | `headers["X-Mailin-custom"]` renvoyé dans les webhooks ; `tags` renvoyés dans webhooks et événements |

Limites et non-confirmés :

- La casse de la clé d'idempotence est incohérente : `idempotencyKey` sur la page dédiée, `IdempotencyKey` dans l'exemple de la référence ; la conversion « Title-Case » peut s'y appliquer. La page est cadrée « batch », même si son exemple vise l'endpoint simple.
- **Non documenté :** le comportement en cas de 5xx ou de timeout (l'email peut-il partir ?), la présence de `Retry-After`, la durée de rétention des logs, une signature HMAC des webhooks, la désactivation du suivi des clics par l'API.
- Deux pages de référence (`get-transac-emails-list`, `get-transac-email-content`) n'ont pas été lues ; leur contenu n'est pas pris en compte.

## 3. Fichiers créés et modifiés

Créés (dans `src/modules/auth/invitations/`) :

| Fichier | Rôle |
| --- | --- |
| `brevo-settings.ts` | Validation de la configuration Brevo ; endpoint figé |
| `brevo-invitation.transport.ts` | Adaptateur `InvitationEmailTransport` ; classement pur des réponses et erreurs réseau |
| `invitation-email.template.ts` | Email HTML + texte, libellés des rôles, échappement |
| `invitation-delivery.worker.ts` | Orchestration `claimNext → prepare → transport → recordOutcome`, maintenance, boucle arrêtable |
| `invitation-delivery-worker.main.ts` | Point d'entrée séparé, verrouillé par un drapeau |
| `docs/auth-02-3-2-implementation.md` | Ce rapport |

Modifiés :

| Fichier | Changement |
| --- | --- |
| `invitation-contracts.ts` | `role` dans le payload ; codes `PROVIDER_AUTH_REJECTED`, `PROVIDER_ACCOUNT_BLOCKED`, `DUPLICATE_SUBMISSION`, `LEASE_TOO_SHORT` |
| `invitation-delivery.processor.ts` | `prepare` sélectionne le rôle ; méthode `abortBeforeSend` |
| `invitation-settings.ts` | Méthode `worker()` (attente entre cycles, taille de lot, marge d'enregistrement) |
| `invitation-delivery-worker.module.ts` | Fournit `BrevoSettings`, le transport lié à `INVITATION_EMAIL_TRANSPORT` et le runner |
| `.env.example` | Noms des variables, **sans aucune valeur sensible** (fichier suivi par Git, sans secret) |

Non touchés : `schema.prisma` et migrations (aucun changement de modèle), `InvitationsService`, crypto AUTH-02.3.1, AppModule, AuthModule, AUTH-01, routes Users, Finance F1–F5, Dossiers, Documents, KYC, Sanctions, Google Calendar (et sa clé), frontend, `package.json`, `.env`.

## 4. Architecture du transport Brevo

`BrevoInvitationTransport.sendInvitation(payload, { idempotencyKey })` :

1. **Phase locale**, avant tout réseau. Une erreur à ce stade donne `NOT_SUBMITTED` retentable avec le code `CONFIGURATION_UNAVAILABLE`. Étapes :
   - lecture et validation de la configuration ;
   - revérification que l'URL d'activation a exactement l'origine de confiance, le chemin `/auth/activate`, aucune query string et le fragment `#token=<64 hex>` (format modifié par AUTH-02.3.3) ;
   - validation du destinataire et de la clé d'idempotence (UUID) ;
   - rendu de l'email.
2. `fetch(BREVO_SEND_ENDPOINT)`, appelé uniquement par le worker, après commit et hors de toute transaction Prisma, avec :
   - `method: POST`, en-têtes `api-key`, `content-type`, `accept` ;
   - `redirect: 'error'` : la clé n'est jamais renvoyée vers une autre origine ;
   - `signal: AbortSignal.timeout(BREVO_HTTP_TIMEOUT_MS)`, qui couvre aussi la lecture du corps.
3. Classement par `classifyBrevoResponse` et `classifyBrevoNetworkError` (fonctions pures). Du corps de réponse, seuls `messageId` (sur 201) et `code` (sur 400) sont lus, et le corps est limité à 16 Ko ; le corps brut n'est jamais stocké, journalisé ni renvoyé.

Le transport ne lève pas d'exception pour les échecs attendus. Si une exception survient malgré tout, le worker la traite comme AMBIGUOUS.

Corps envoyé : `sender`, `to: [{email}]`, `subject`, `htmlContent`, `textContent`, `tags: ["velarium-invitation"]`, `headers: { idempotencyKey: deliveryKey, "X-Mailin-custom": "velarium-delivery:<deliveryKey>" }`. Ni `templateId`, ni `scheduledAt`, ni pièce jointe, ni champ non vérifié.

L'endpoint est une constante, pas une variable : une URL de base configurable permettrait d'exfiltrer la clé API.

## 5. Variables de configuration

Aucune valeur réelle renseignée. Noms ajoutés vides à `.env.example`, sauf les valeurs par défaut non sensibles :

| Variable | Validation | Défaut |
| --- | --- | --- |
| `BREVO_API_KEY` | 20–512 caractères ASCII imprimables, sans espace ni CR/LF | aucun (requis) |
| `BREVO_SENDER_EMAIL` | adresse simple ≤ 254 caractères (expéditeur vérifié chez Brevo) | aucun (requis) |
| `BREVO_SENDER_NAME` | 1–70 caractères, sans caractère de contrôle | aucun (requis) |
| `BREVO_HTTP_TIMEOUT_MS` | 1000–30000 | 10000 |
| `INVITATION_EMAIL_TIMEZONE` | zone IANA acceptée par `Intl` | `Africa/Abidjan` (adresse du cabinet) |
| `INVITATION_DELIVERY_WORKER_ENABLED` | doit valoir exactement `true` pour démarrer | `false` |
| `INVITATION_DELIVERY_WORKER_POLL_SECONDS` | 5–3600 | 30 |
| `INVITATION_DELIVERY_WORKER_BATCH_SIZE` | 1–100 | 10 |
| `INVITATION_DELIVERY_RECORD_MARGIN_SECONDS` | 5–120 | 15 |

S'y ajoutent celles d'AUTH-02.3.1 : `INVITATION_DELIVERY_KEYRING`, `INVITATION_DELIVERY_ACTIVE_KEY_VERSION`, `INVITATION_DELIVERY_MAX_ATTEMPTS`, `INVITATION_DELIVERY_LEASE_SECONDS`, `INVITATION_DELIVERY_RETRY_BASE_SECONDS`, `INVITATION_DELIVERY_MIN_REMAINING_SECONDS`, ainsi que `WEB_URL` et `DATABASE_URL`.

Contrainte imposée au démarrage **et** avant chaque envoi : `BREVO_HTTP_TIMEOUT_MS + marge < bail`. Avec les valeurs par défaut : 10 s + 15 s < 60 s.

Une erreur de configuration produit une exception générique (`BrevoConfigurationError`), sans aucune valeur reprise dans le message.

## 6. Modèles HTML et texte

`renderInvitationEmail` produit un seul email contenant **le lien et le mot de passe provisoire**, conformément à la décision AUTH-02.1.

- **Objet :** « Invitation à rejoindre l'espace de travail Velarium — <nom du cabinet> », sur une seule ligne (caractères de contrôle retirés).
- **Contenu, identique en HTML et en texte brut :**
  - le nom Velarium ;
  - le cabinet qui invite (`CABINET_INFO.nom`) à rejoindre son espace de travail ;
  - l'adresse email professionnelle, présentée comme **identifiant permanent** ;
  - le rôle attribué en français, avec une table exhaustive typée `Record<Role, string>` : un rôle futur sans libellé ne compile pas ;
  - le bouton et le lien textuel d'activation ;
  - le mot de passe provisoire ;
  - les dates d'expiration du lien et du mot de passe, en français, avec le fuseau horaire ;
  - le rappel que seuls le lien et le mot de passe sont provisoires, et que le mot de passe provisoire ne permet pas de se connecter ;
  - la consigne de sécurité si le destinataire n'est pas à l'origine de la demande ;
  - la mention « envoyé automatiquement ».
- **HTML :** tableaux de mise en page, styles en ligne, `viewport`, largeur maximale de 560 px avec largeur fluide (responsive). Ni image, ni logo distant, ni script, ni ressource externe. Toutes les valeurs dynamiques passent par `escapeHtml` (`& < > " '`) et les attributs sont entre guillemets doubles.
- **Absents :** mot de passe permanent, JWT de session, identifiant interne d'invitation.

**Mis à jour par AUTH-02.3.3 :** le token figure désormais dans le fragment (`/auth/activate#token=…`), jamais dans la query string. Voir `docs/auth-02-3-3-implementation.md`. La page frontend n'existe toujours pas.

## 7. Raccordement au worker

`InvitationDeliveryWorker.processOne()` réutilise le processeur sans second mécanisme de livraison :

1. `claimNext` : réclamation exclusive (`FOR UPDATE SKIP LOCKED`), invitation verrouillée `FOR SHARE`, tentative comptée avant tout réseau.
2. `prepare` : bail valide, invitation exploitable, déchiffrement avec AAD, empreinte du token, URL construite depuis `WEB_URL`.
3. Si le bail restant est inférieur au timeout plus la marge : `abortBeforeSend('LEASE_TOO_SHORT')`, sans envoi.
4. `transport.sendInvitation`, hors transaction ; une exception est convertie en `outcomeFromThrown()`, c'est-à-dire AMBIGUOUS.
5. `recordOutcome` : écriture conditionnée au jeton de bail ; purge du chiffré selon la politique AUTH-02.3.1.
   - Seule l'écriture **en base** est retentée (3 fois, tant que le bail court). Elle est conditionnelle et ne renvoie jamais l'email.
   - Si elle échoue définitivement, le bail expire et la récupération classe la livraison en UNKNOWN.

`maintenance()` exécute `recoverExpiredLeases`, `expireOverdue` et `purgeRetainedPayloads` à chaque cycle.

`run(signal, {once})` :
- vérifie la configuration (bail, timeout, origine) **avant** tout accès à la base, puis boucle par lots ;
- SIGINT ou SIGTERM interrompt la boucle entre deux livraisons, **sans jamais abandonner un envoi en cours**, car l'interrompre le rendrait ambigu ;
- se termine par la déconnexion Prisma et la fermeture du contexte Nest.

Point d'entrée séparé du serveur HTTP : `invitation-delivery-worker.main.ts`.
- `NestFactory.createApplicationContext(InvitationDeliveryWorkerModule)` : aucun serveur HTTP, aucun contrôleur.
- Refus de démarrer (code 2) si `INVITATION_DELIVERY_WORKER_ENABLED` ne vaut pas `true`.
- Exécution protégée par `require.main === module`.
- Commandes (INV-02) : `npm run worker:invitations` et `npm run worker:invitations:once`, soit `node dist/src/modules/auth/invitations/invitation-delivery-worker.main.js [--once]`. Voir [deploy/invitation-worker.md](deploy/invitation-worker.md).

Le processus du worker peut recevoir ses propres secrets (trousseau, `BREVO_API_KEY`, `DATABASE_URL` dédiée) sans que le serveur HTTP en dispose : le serveur n'a besoin que du trousseau pour chiffrer, jamais de la clé Brevo.

## 8. Gestion des résultats HTTP

| Réponse Brevo | Résultat | Statut de livraison |
| --- | --- | --- |
| 201 + `messageId` valide | SUBMITTED | SUBMITTED, `providerMessageId` et `submittedAt` enregistrés, chiffré supprimé |
| 201 sans `messageId` ou mal formé | AMBIGUOUS `AMBIGUOUS_RESPONSE` | UNKNOWN |
| 202 (programmé, jamais demandé) | AMBIGUOUS | UNKNOWN |
| 400 `duplicate_*` / `Request already processed` | AMBIGUOUS `DUPLICATE_SUBMISSION` | UNKNOWN |
| 400 crédits | NOT_SUBMITTED définitif `PROVIDER_ACCOUNT_BLOCKED` | FAILED, chiffré supprimé |
| 400 authentification | NOT_SUBMITTED définitif `PROVIDER_AUTH_REJECTED` | FAILED |
| 400 autre (`invalid_parameter`, …) | NOT_SUBMITTED définitif `PROVIDER_REJECTED` | FAILED |
| 401 / 403 | `PROVIDER_AUTH_REJECTED` définitif | FAILED |
| 402 | `PROVIDER_ACCOUNT_BLOCKED` définitif | FAILED |
| 404 / 405 / 406 | `PROVIDER_REJECTED` définitif | FAILED |
| 429 | NOT_SUBMITTED **retentable** `PROVIDER_RATE_LIMITED` | PENDING avec backoff, puis FAILED à l'épuisement des tentatives ou à la date limite |
| 5xx | AMBIGUOUS `PROVIDER_UNAVAILABLE` | UNKNOWN |
| Autre statut, redirection | AMBIGUOUS | UNKNOWN |

SUBMITTED signifie « accepté par Brevo », **pas** « remis en boîte ». Les échecs définitifs ne conservent pas le chiffré, ce qu'impose le CHECK SQL d'AUTH-02.3.1. Un PENDING retentable reste borné par le nombre de tentatives, le backoff exponentiel, `deadlineAt` et donc l'expiration du mot de passe provisoire.

Hypothèse assumée : un 429 vaut refus certain. Brevo documente le 429 comme dépassement de limite ; la non-prise en charge de la requête est une interprétation raisonnable mais non citée explicitement. Si le 429 consommait la clé d'idempotence, la tentative suivante obtiendrait `duplicate_parameter` et passerait en UNKNOWN, sans double envoi.

## 9. Gestion des erreurs ambiguës

| Situation | Classement |
| --- | --- |
| Timeout local (`TimeoutError` / `AbortError`), y compris pendant la lecture du corps | AMBIGUOUS `TIMEOUT` |
| `ECONNRESET`, socket fermé, toute erreur réseau non listée | AMBIGUOUS |
| Échec **avant connexion** : `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `ENETUNREACH`, `EHOSTUNREACH`, `UND_ERR_CONNECT_TIMEOUT`, erreurs de certificat TLS | NOT_SUBMITTED retentable `NETWORK_BEFORE_SEND` |
| Exception du transport | AMBIGUOUS (worker) |
| Bail expiré sans résultat | UNKNOWN `LEASE_EXPIRED` (récupération) |

Une livraison UNKNOWN n'est **jamais** renvoyée automatiquement et n'est jamais convertie en FAILED. Son chiffré est conservé au plus jusqu'à `deadlineAt`, comme dans AUTH-02.3.1. Une preuve SUBMITTED arrivant ensuite pour le même bail la régularise.

## 10. Idempotence et réconciliation

- `deliveryKey` (UUID, stable) est transmis dans `headers.idempotencyKey`, sous la forme exacte de la page Brevo dédiée. C'est une **défense en profondeur** : la casse est incohérente dans la documentation, le TTL n'est que de 30 minutes, et un doublon renvoie une erreur sans le `messageId` d'origine. Aucune garantie n'en dépend et **aucune livraison exactement une fois n'est annoncée**.
- `deliveryKey` est aussi transmis dans `X-Mailin-custom` (`velarium-delivery:<uuid>`), une valeur non secrète que Brevo renvoie dans ses webhooks. C'est l'identifiant de corrélation interne.
- **Réconciliation automatique non implémentée.** `GET /v3/smtp/statistics/events` permet de filtrer par `messageId`, mais une ligne UNKNOWN n'a justement pas de `messageId`. Le filtrage par `email` + `tags` + date est possible, mais ambigu si la même adresse reçoit plusieurs invitations. Aucune correspondance sûre n'est donc automatisée.
- **Aucun webhook exposé.** Contrat proposé pour une phase validée :
  - route dédiée, authentifiée (Bearer ou Basic, plus liste d'IP Brevo), idempotente ;
  - corrélation par `X-Mailin-custom` ;
  - mise à jour UNKNOWN → SUBMITTED uniquement sur un événement `request` ou `delivered` portant le bon `deliveryKey` ;
  - historique des événements sans adresse email en clair.

Procédure manuelle pour une livraison UNKNOWN, en attendant :

1. Retrouver `deliveryKey` et la date dans `InvitationDelivery`.
2. Dans la console Brevo (logs transactionnels), rechercher l'en-tête `X-Mailin-custom`, ou l'adresse et le tag `velarium-invitation` autour de la date.
3. Si l'email apparaît comme accepté : ne rien renvoyer, informer l'émetteur.
4. Sinon, ou en cas de doute à l'approche de l'expiration : utiliser le **renvoi autorisé** existant (`POST /invitations/:id/resend`), qui révoque l'ancienne invitation et génère de nouveaux secrets ; l'ancien email, s'il arrive, contient un lien inutilisable.

## 11. Sécurité et gestion des secrets

| Contrôle | Mise en œuvre |
| --- | --- |
| Clé API | Uniquement dans l'en-tête `api-key` ; jamais dans le corps, les logs, les exceptions ou la base ; `redirect: 'error'` ; endpoint non configurable |
| Logs | Runner : uniquement des compteurs et des noms d'erreur (`error.name`), jamais l'adresse, l'URL, le payload, le `messageId`, ni le message d'une erreur Prisma ou du pilote |
| Réponses API | Inchangées : projection sûre, aucun secret (AUTH-02.3.1) |
| Erreurs | Codes contrôlés dans `lastErrorCode` ; corps Brevo jamais conservé |
| Origine d'activation | `WEB_URL` validé, puis revérifié par le transport (origine, chemin, paramètre unique) |
| Injection HTML / en-têtes | Échappement systématique ; objet et nom d'expéditeur sans caractère de contrôle ; destinataire validé |
| Envois multiples | Bail exclusif ; UNKNOWN jamais renvoyé ; retry seulement après refus certain ; clé d'idempotence en défense en profondeur |
| Rétention | Politique AUTH-02.3.1 inchangée, imposée par CHECK SQL |
| Invitations révoquées | Invalidation transactionnelle (02.3.1), plus revérification dans `claimNext` et `prepare` |
| Déchiffrement isolé | Ouvreur et transport fournis seulement par le module worker, chargé seulement par le point d'entrée séparé |
| Séparation des clés | Une clé de trousseau distincte par environnement à générer hors dépôt ; refus de la clé Google (02.3.1). Le code ne peut pas détecter la réutilisation d'une même clé entre recette et production : c'est une règle d'exploitation |

Google Calendar et `GOOGLE_TOKEN_ENCRYPTION_KEY` : non modifiés, non réutilisés. Aucune clé réelle créée.

## 12. Vérifications réalisées

| Contrôle | Résultat |
| --- | --- |
| `tsc -p tsconfig.build.json --noEmit --incremental false` | Code 0 |
| Prisma validate / generate | Non relancés : schéma inchangé dans cette phase (validés en 02.3.1) |
| `git diff --check` + espaces finaux des fichiers non suivis | Aucun problème |
| Secrets (clés Brevo `xkeysib-…`, hex 64, clés privées) dans `src/` et `.env.example` | Aucune occurrence ; `.env` non modifié |
| Imports actifs | Aucune référence aux modules d'invitation, au transport ou au worker hors de `src/modules/auth/invitations/` ; `main.ts` inchangé |
| Logs | Seul `InvitationDeliveryWorker` journalise, avec compteurs et noms d'erreur ; aucun `console` |
| Dépendances | `package.json` inchangé |
| Contrôles locaux hors Jest et hors réseau (script dans le scratchpad, `fetch` remplacé par un faux qui **échoue sur tout appel réel**, processeur factice, aucune base) | **37/37** : rendu (7 rôles, objet sur une ligne, échappement du mot de passe et du nom de cabinet, lien, email, rôle, dates fr/fuseau, mentions permanent/provisoire, consigne, absence d'image et de script, responsive) ; classement (201, 201 sans id, 202, 400 doublon/invalide/crédits, 401, 429, 5xx, 302, timeout, ECONNREFUSED, ECONNRESET) ; transport (endpoint, `api-key`, `redirect: error`, signal de timeout, corps, idempotence et corrélation, clé absente du corps, origine étrangère et clé manquante refusées sans réseau, timeout ambigu) ; worker (séquence complète, exception → UNKNOWN, bail court → pas d'envoi, bail ≤ timeout + marge refusé) |
| ESLint | Non relancé : il s'arrêtait par épuisement mémoire V8 en 02.3.1 |
| Jest, Neon, envoi réel, worker réel | **Non exécutés**, conformément aux interdictions |

## 13. Éléments non activés

- `InvitationFoundationModule` et `InvitationDeliveryWorkerModule` ne sont importés par aucun module actif.
- Le point d'entrée du worker n'est appelé par rien : pas de script npm, pas de cron, pas de hook ; il exige en plus `INVITATION_DELIVERY_WORKER_ENABLED=true`.
- Aucun webhook ni route nouvelle.
- Aucune variable réelle, aucune clé, aucun expéditeur Brevo configuré.
- Migrations `20261117000000` et `20261119000000` non appliquées ; aucune requête Neon.
- 2FA email, session d'activation, désignation du responsable, déploiement : non commencés.

## 14. Risques résiduels

1. **Suivi des clics Brevo** : s'il est actif sur le compte, les liens peuvent être réécrits vers un domaine de suivi Brevo, et le token transiterait par ce redirecteur. La désactivation par l'API n'est pas documentée sur les pages lues. À **désactiver dans le compte** et à vérifier en recette avant toute activation.
2. **Token dans l'URL** : traité par AUTH-02.3.3 (fragment `#token=`, non transmis au serveur ni dans le Referer) ; reste exposé dans l'historique du navigateur tant que le frontend ne retire pas le fragment.
3. **Lien et mot de passe dans le même email** (décision métier) : une boîte compromise expose les deux.
4. **UNKNOWN sans réconciliation automatique** : traitement manuel requis ; un email peut avoir été reçu.
5. **Idempotence Brevo partielle** : casse incertaine, TTL 30 min ; non utilisée comme garantie.
6. **Hypothèses de classement** : 429 et erreurs avant connexion traités comme refus certains ; 5xx traités comme ambigus faute de documentation.
7. **Liste d'erreurs réseau** dépendante d'undici/Node : une erreur non listée devient AMBIGUOUS (dans le sens prudent).
8. **Format de `messageId`** validé de façon permissive (ASCII imprimable, chevrons optionnels) : à confirmer avec une réponse réelle de recette.
9. **Délivrabilité** : SPF, DKIM et DMARC du domaine expéditeur non configurés ni vérifiés.
10. **Isolation** : la séparation du déchiffrement repose sur un processus distinct, à condition que l'exploitation ne fournisse pas le trousseau complet ni la clé Brevo au serveur HTTP.
11. Les risques bloquants antérieurs demeurent : routes `/users` historiques (POST et PATCH), collisions d'identité, index unique PENDING non activé, responsable non désigné, frontend `/auth/activate` absent, aucune recette.

## 15. Prérequis pour AUTH-02.3.3

1. Valider ce rapport, le classement des réponses (notamment 429 et 5xx), l'usage de `idempotencyKey` et la procédure manuelle des UNKNOWN.
2. Côté Brevo : domaine expéditeur authentifié (SPF/DKIM/DMARC), expéditeur vérifié, **suivi des clics et des ouvertures désactivé** pour ces emails, clé API dédiée au worker avec restriction d'IP si disponible, compte de recette distinct.
3. Générer hors dépôt une clé de trousseau et une clé API **par environnement**, stockées dans le gestionnaire de secrets, avec accès réservé au processus worker.
4. Décider la route frontend d'activation (query ou fragment) et la développer (AUTH-02.4).
5. Corriger les routes Users historiques (bloquant), faire l'audit de collisions, vérifier la restauration, puis appliquer de façon autorisée les migrations sur un environnement de recette.
6. Définir l'hébergement et la supervision du processus worker (redémarrage, signaux d'arrêt, alerte sur les UNKNOWN et FAILED).
7. Si souhaité, concevoir et valider le webhook de réconciliation (authentification, IP, idempotence, corrélation `X-Mailin-custom`).
8. Recette autorisée vers des adresses de test : 201 réel et format du `messageId`, refus 400/401, 429, coupure réseau, timeout, double worker, révocation pendant l'envoi, purge, absence de secret dans les logs, rendu dans les principaux clients mail.

**Aucune migration exécutée, aucun email envoyé, aucun module ni worker activé. AUTH-02.3.3 attend votre validation.**
