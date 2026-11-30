# DEV-01.4 — Routes d'authentification, limitations et sessions révocables

Date : 30 novembre 2026. Cabinet Bah-Leroux — Velarium.

**Statut : parcours en deux étapes, sessions révocables et limitations implémentés et testés sur les vraies routes HTTP, derrière l'interrupteur transitoire `AUTH_2FA_REQUIRED`, inactif par défaut. La 2FA n'est PAS opérationnelle dans l'environnement actuel** :

- l'interrupteur n'est positionné nulle part ;
- la migration n'est pas appliquée sur Neon ;
- le frontend n'envoie encore ni l'étape OTP ni l'attestation d'IP (DEV-01.5) ;
- aucun envoi réel Brevo n'a été effectué.

Références : rapports DEV-01.1, DEV-01.2 et DEV-01.3 dans `docs/`.

---

## 1. État Git initial et final

| | API (`velarium_api`) | Front (`velarium_front`) |
| --- | --- | --- |
| Branche / HEAD (inchangés) | `BahLeroux5` / `8945e4d` | `BahLeroux6` / `d2954e3` |
| Initial | `finance.service.ts` (UI-02.2.1) + fichiers DEV-01.1 à 01.3 non commités | 24 entrées UI-02.2.1 |
| Final | Initial + fichiers DEV-01.4 (§16) | **Identique, 24 entrées, aucun fichier touché** |

Aucun commit, stash, push, restauration ni changement de branche. `finance.service.ts` est inchangé par ce lot. Les copies temporaires de fichiers HEAD créées pour comparer ESLint ont été supprimées (vérifié : 0 fichier résiduel).

---

## 2. Décisions résolues et restantes

Décisions soumises et **validées avant implémentation** :

| Décision | Choix validé |
| --- | --- |
| Persistance des limites D-03 / D-08 | Nouvelle table **`AuthRateLimitHit`** (ajoutée à la migration non appliquée) : étiquettes HMAC, fenêtres glissantes, atomicité par verrou consultatif, purge |
| Portée des échecs de mot de passe (anti-DoS) | **5 échecs / 15 min par couple (identité, IP attestée)** + **plafond de 30 / 15 min par identité** toutes IP confondues |
| Attestation d'IP absente ou invalide en mode 2FA | **Exigée** : refus explicite, aucun repli sur l'IP TCP |

État des décisions DEV-01.1 :

| ID | Statut |
| --- | --- |
| D-01, D-02, D-05 (retrait progressif), D-06, D-09, D-14 | Résolues (lots précédents) |
| D-03 | **Résolue** : seuils donnés + portée validée ci-dessus |
| D-08 | **Résolue côté backend** : attestation exigée ; la configuration de l'en-tête d'infrastructure reste à fournir (§17, §19) |
| D-11 | Provisoire : 7 jours (inchangé) |
| D-07 | Ouverte : retrait du jeton de la session Auth.js (lot front DEV-01.5) |
| D-10 | Ouverte : rétention du journal (aucune purge du journal ; la table de limitation, elle, est purgée) |
| D-12, D-13 | Ouvertes : en-têtes de la page OTP (`proxy.ts`), rotation d'`AUTH_SECRET` (DEV-01.5) |
| D-15 | Ouverte : commits de sauvegarde (autorisation requise) |
| D-04 | Ouverte : récupération administrative (lot distinct, non implémentée) |

---

## 3. Architecture d'authentification implémentée

```text
AuthModule
 ├─ AuthController ── /auth/login (mode-aware), /auth/login/{verify,resend,abandon,status}, /auth/logout
 ├─ AuthService ───── login historique (LEGACY), verifyCredentials, issueSessionToken, crochets de révocation, TOTP fermé (REQUIRED)
 ├─ TwoFactorLoginService (two-factor/) ── orchestration : limites → identifiants → challenge/e-mail → JWT après commit
 ├─ JwtStrategy ───── LEGACY : inchangée │ REQUIRED : claims OTP + session serveur (1 lecture)
 ├─ ClientIpAttestationGuard, Auth2faRequiredGuard, Auth2faStartupCheck, AuthHttpExceptionFilter
 └─ LoginSecurityModule (login-security/)
      AUTH_2FA_MODE · AuthRateLimiter · LoginChallengeService · AuthSessionService · LoginOtpDeliveryService · Brevo (DEV-01.3)
UsersModule ── importe LoginSecurityModule : la désactivation révoque sessions et challenges (REQUIRED)
```

Garde globale `JwtAuthGuard` → `JwtStrategy`, puis `RolesGuard` : **inchangés dans leur principe**. Les autorisations métier (rôles, finance, dossiers) ne sont pas modifiées : elles lisent toujours `request.user` et la base.

---

## 4. Contrat API exact

Préfixe `/api`. Corps JSON. Toutes les réponses d'authentification : `Cache-Control: private, no-store`. Les cinq routes `/auth/login*` exigent, **en mode REQUIRED**, l'attestation d'IP (§11). En mode LEGACY, les quatre sous-routes répondent **404**.

| Route | Garde(s) | DTO | Succès | Erreurs métier (statut) |
| --- | --- | --- | --- | --- |
| `POST /auth/login` | Public, attestation (REQUIRED), limiteur mémoire historique (LEGACY uniquement) | `LoginDto { email, password }` | **LEGACY** : 200 `{ accessToken, user }` (inchangé). **REQUIRED** : 200 `OTP_REQUIRED` (§5) | `INVALID_CREDENTIALS` (401), `ACCOUNT_RATE_LIMITED` / `IP_RATE_LIMITED` (429 + Retry-After), `OTP_DELIVERY_FAILED` (503), `OTP_DELIVERY_UNAVAILABLE` (503), `CLIENT_IP_ATTESTATION_INVALID` (403), `AUTH_2FA_MISCONFIGURED` / `AUTH_UNAVAILABLE` (503) |
| `POST /auth/login/verify` | Public, mode REQUIRED, attestation | `VerifyLoginOtpDto { challenge: base64url 43, code: 6 chiffres }` | 200 `{ accessToken, expiresAt, user }` | `OTP_INVALID` (400, `attemptsRemaining`), `OTP_EXPIRED` (400), `OTP_ATTEMPTS_EXHAUSTED` (410), `CHALLENGE_INVALID` / `CHALLENGE_EXPIRED` / `CHALLENGE_REVOKED` / `CHALLENGE_CONSUMED` (410), `CHALLENGE_REJECTED` (401), limites (429) |
| `POST /auth/login/resend` | idem | `LoginChallengeDto { challenge }` | 200 `{ delivery, notice?, codeExpiresAt, expiresAt, resendAvailableAt, resendsRemaining, attemptsRemaining }` | `OTP_RESEND_TOO_EARLY` (429 + Retry-After), `OTP_RESEND_LIMIT` (409), `OTP_DELIVERY_FAILED` (503, `previousCodeInvalidated: true`, `retryAfterSeconds`, `resendsRemaining`), `CHALLENGE_*` (410), limites (429) |
| `POST /auth/login/abandon` | idem | `LoginChallengeDto` | **204** toujours (idempotent, réponse générique) | limites (429), attestation (403) |
| `POST /auth/login/status` | idem | `LoginChallengeDto` | 200 `{ status: "PENDING", maskedEmail, codeExpiresAt, codeExpired, expiresAt, resendAvailableAt, canResend, resendsRemaining, attemptsRemaining }` | `CHALLENGE_*` (410), `OTP_ATTEMPTS_EXHAUSTED` (410), limites (429) |
| `POST /auth/logout` | Public, vérification du bearer dans la route | — (en-tête `Authorization: Bearer`) | **204** (révocation de la session courante, idempotent) | `SESSION_INVALID` (401) si le jeton est absent, mal signé ou expiré (REQUIRED). LEGACY : 204 sans effet |
| Toute route protégée | `JwtAuthGuard` + `RolesGuard` | — | inchangé | REQUIRED : `OTP_AUTHENTICATION_REQUIRED`, `SESSION_REVOKED`, `SESSION_EXPIRED`, `SESSION_INVALID` (401) |
| `POST /auth/2fa/{setup,enable,disable}` | JWT | inchangés | LEGACY : inchangé | REQUIRED : `TOTP_RETIRED` (403) |

Format d'erreur (convention Nest, lu par `ApiError` côté front : `message`, `code`, autres champs en `details`) : `{ statusCode, code, message, ...détails }`. Les erreurs de validation du `ValidationPipe` gardent le format Nest habituel (400, `message` tableau).

---

## 5. Exemples (sans secret)

```http
POST /api/auth/login
x-velarium-client-ip: 198.51.100.24
x-velarium-client-ip-ts: 1764500000000
x-velarium-client-ip-sig: <HMAC base64url>
{ "email": "prenom.nom@exemple.ci", "password": "••••••••" }

200 { "status": "OTP_REQUIRED", "challenge": "<référence opaque 43 car.>", "maskedEmail": "p•••••••••@e••••••.ci",
      "delivery": "ACCEPTED", "codeExpiresAt": "2026-11-30T10:05:00.000Z", "expiresAt": "2026-11-30T10:15:00.000Z",
      "resendAvailableAt": "2026-11-30T10:01:00.000Z", "resendsRemaining": 3, "attemptsRemaining": 5 }
```

```http
POST /api/auth/login/verify   { "challenge": "<référence>", "code": "<6 chiffres>" }
200 { "accessToken": "<JWT>", "expiresAt": "2026-12-07T10:00:30.000Z",
      "user": { "id": "…", "name": "…", "email": "…", "role": "AVOCAT", "image": null, "twoFactorEnabled": false } }
400 { "statusCode": 400, "code": "OTP_INVALID", "message": "Code incorrect.", "attemptsRemaining": 4 }
```

```http
POST /api/auth/login/resend   { "challenge": "<référence>" }
429 Retry-After: 42   { "statusCode": 429, "code": "OTP_RESEND_TOO_EARLY", "message": "Veuillez patienter…", "retryAfterSeconds": 42 }
503 { "statusCode": 503, "code": "OTP_DELIVERY_FAILED", "message": "Le nouveau code n’a pas pu être envoyé. Le code précédent n’est plus valable.",
      "challengeRevoked": false, "previousCodeInvalidated": true, "retryAfterSeconds": 60, "resendsRemaining": 2 }
```

```http
GET /api/dossiers   Authorization: Bearer <JWT émis avant la bascule>
401 { "statusCode": 401, "code": "OTP_AUTHENTICATION_REQUIRED", "message": "Vérification par e-mail requise. Reconnectez-vous." }
```

---

## 6. Mécanisme transitoire de déploiement

`AUTH_2FA_REQUIRED` (`login-security/auth-2fa-mode.ts`), lu **une fois au démarrage** :

| Valeur | Mode | Effet |
| --- | --- | --- |
| absente, `""`, `"false"` | **LEGACY** | Connexion historique inchangée ; sous-routes OTP en 404 ; aucune configuration nouvelle exigée ; **aucune lecture des nouvelles tables** (prouvé par instrumentation SQL) ; `logout` sans effet |
| `"true"` | **REQUIRED** | OTP imposé à tous les comptes humains ; aucun JWT après le seul mot de passe (`AuthService.login` refuse même un appel direct) ; JWT sans preuve OTP refusés ; session serveur exigée |
| toute autre valeur | — | **Démarrage refusé** (`Auth2faConfigurationError`) |

En mode REQUIRED, `Auth2faStartupCheck` **refuse le démarrage** si `JWT_SECRET`, le trousseau OTP, la configuration Brevo, le secret d'attestation ou une surcharge de seuil sont absents ou invalides. Le message ne contient que le nom de l'élément fautif.

Il n'existe **aucun retour automatique** au mot de passe seul. Une indisponibilité de Brevo ou de PostgreSQL produit `OTP_DELIVERY_*` ou `AUTH_UNAVAILABLE` (503). L'interrupteur s'applique à tout le processus : ce n'est **pas** une option par utilisateur ou par rôle.

**Retrait prévu (DEV-01.6)** : supprimer `AUTH_2FA_REQUIRED` et le chemin LEGACY, rendre REQUIRED inconditionnel, retirer le limiteur mémoire de `/auth/login` et les routes TOTP. D'ici là, ne positionner `AUTH_2FA_REQUIRED=true` que sur un environnement de recette, après la livraison de DEV-01.5.

---

## 7. Délivrance des JWT

- Bibliothèque et conventions inchangées (`@nestjs/jwt`, HS256, `JWT_SECRET`). Claims conservés : `sub`, `email`, `role`, `credentialTag`. Claims ajoutés **par le serveur uniquement** : `sid` (identifiant de session), `amr: ["pwd","otp"]`, `typ: "access"`. `iat` et `exp` sont posés par la bibliothèque.
- Émission **uniquement** par `AuthService.issueSessionToken`, appelée par `/login/verify` **après** le commit de la transaction (challenge `CONSUMED` + session créée).
- `exp` = durée **restante** de la session serveur, plafonnée à 7 jours : le JWT n'expire jamais après sa session.
- Aucune preuve OTP fournie par le client n'est acceptée. Un jeton contenant `amr` et `sid` mais signé avec un autre secret est refusé, de même qu'un jeton valide référençant une session inexistante (testé).
- Aucun refresh token.
- **Réponse HTTP perdue après une vérification réussie** : la session existe mais personne ne détient son jeton. Elle est inutilisable (le jeton est signé et n'est jamais rejoué) et expire seule. L'utilisateur se reconnecte (nouveau challenge, nouveau code). Le challenge consommé ne peut produire aucune seconde session (unicité SQL + trigger). Aucune route de rejeu n'existe.

---

## 8. Validation des sessions

`JwtStrategy.validate` en mode REQUIRED :

1. `typ === "access"`, `amr` contient `"otp"`, `sid` présent, sinon `OTP_AUTHENTICATION_REQUIRED` (couvre tous les jetons antérieurs à la bascule) ;
2. `AuthSessionService.inspect(sid, sub)` : **une seule lecture indexée** (session par clé primaire, utilisateur joint) qui **remplace** la lecture utilisateur historique. Aucune requête supplémentaire, aucun cache ;
3. session inconnue ou d'un autre utilisateur → `SESSION_INVALID` ; révoquée → `SESSION_REVOKED` ; expirée → `SESSION_EXPIRED` ; compte inactif → `SESSION_INVALID` ;
4. `credentialTag` revérifié (changement de mot de passe) ;
5. `request.user = { id, email, role, sessionId }`. `RolesGuard`, `FinancialDataGuard` et les services métier fonctionnent sans modification.

Routes alternatives revues (inventaire DEV-01.1) : activation d'invitation (n'émet aucune session), callback Google (n'émet aucune session), worker d'invitations (sans JWT), routes API du front (relaient le bearer). Aucune ne permet d'obtenir une session sans OTP.

---

## 9. Révocation des sessions

| Opération | Effet en REQUIRED (même transaction, verrous `User` → `LoginChallenge` → `AuthSession`) |
| --- | --- |
| `POST /auth/logout` | Session courante révoquée (`LOGOUT`), événements `SESSION_REVOKED` + `LOGOUT` ; autres sessions conservées ; idempotent |
| `POST /auth/change-password` | Toutes les sessions (`PASSWORD_CHANGED`, y compris la courante) et les challenges en attente (`CREDENTIALS_CHANGED`) |
| `POST /auth/reset-password` | Idem ; la réinitialisation n'ouvre **aucune** session |
| Désactivation (`UserAdministrationService.deactivate`) | Sessions `ACCOUNT_DEACTIVATED`, challenges `ACCOUNT_INACTIVE` ; une réactivation ne restaure **rien** |
| Changement d'e-mail | Aucune route n'existe (aucune créée) ; la liaison cryptographique des challenges et le `credentialTag` couvrent le cas à venir |

En LEGACY, ces crochets ne s'exécutent pas : aucune lecture des nouvelles tables.

---

## 10. Limitation par compte (D-03)

Table `AuthRateLimitHit` (scope, `keyTag` HMAC, `occurredAt`), clé HKDF dédiée `rate-limit-key/v1` du trousseau OTP. **Aucun e-mail ni aucune IP en clair** (vérifié par test).

| Portée | Seuil | Clé | Nature |
| --- | --- | --- | --- |
| `PASSWORD_FAILURE_ACCOUNT_IP` | 5 / 15 min | (identité canonique, IP attestée) | Échecs (réservation remboursée si le mot de passe est bon) |
| `PASSWORD_FAILURE_ACCOUNT` | 30 / 15 min | identité canonique | idem |
| `CHALLENGE_CREATION_ACCOUNT` | 3 / 15 min | utilisateur | Consommée à la création (remboursée si rien n'est créé) |
| `OTP_SEND_ACCOUNT` | 6 / 1 h | utilisateur | Envois et renvois (remboursée si aucun envoi n'est tenté) |
| `OTP_FAILURE_ACCOUNT` | 10 / 15 min | utilisateur | Codes faux réellement comptés |
| Par challenge | 5 tentatives, 3 renvois, 60 s | — | Inchangé (DEV-01.2) |

- **Atomicité** : comptage et insertion dans une transaction courte, sous `pg_advisory_xact_lock` par clé, pris dans un ordre stable. Prouvé : 10 échecs concurrents donnent exactement 5 × 401 et 5 × 429.
- **Réservation** : le « coup » est pris **avant** l'action puis rendu si elle ne compte pas. Aucun verrou n'est tenu pendant bcrypt ni pendant l'appel à Brevo. Un arrêt brutal entre la réservation et le remboursement compte comme un échec (choix prudent).
- **Expiration automatique** : fenêtre glissante, `Retry-After` jusqu'à la sortie du plus ancien coup. Aucun verrouillage permanent ; purge des coups expirés par clé à chaque appel, plus `purgeExpired()` globale.
- **Anti-énumération** : identités connues et inconnues ont exactement les mêmes limites et les mêmes réponses (testé). Les limites suivant la validation du mot de passe ne sont observables qu'avec le mot de passe.
- **Anti-DoS** : connaître seulement l'adresse e-mail ne bloque la victime que depuis l'IP de l'attaquant ; le plafond de 30 exige au moins 6 IP. Le mot de passe seul n'ouvre de toute façon aucune session.

---

## 11. Limitation par IP (D-08)

| Portée | Seuil par IP attestée |
| --- | --- |
| `LOGIN_ATTEMPT_IP` | 100 / 5 min |
| `CHALLENGE_CREATION_IP` | 60 / 15 min |
| `OTP_VERIFY_IP` | 150 / 15 min (inclut `status` et `abandon`) |
| `OTP_RESEND_IP` | 60 / 15 min |

**Seuils ajustables** sans modification de code : `AUTH_RATE_LIMIT_<SCOPE>=<limite>/<secondes>` (1–10 000 ; 60–86 400 s). Une valeur invalide refuse le démarrage en mode REQUIRED ; ces variables sont ignorées en LEGACY.

**Source d'IP** : uniquement l'attestation signée existante (`attestedClientIp`, AUTH-02.4.1) :

- HMAC-SHA256 de (version, méthode, chemin API, IP, horodatage), comparé en temps constant ;
- fraîcheur de ±30 s ;
- `X-Forwarded-For` et `X-Real-IP` ne sont **jamais** lus (testé : ignorés).

Comportement en REQUIRED (décision validée) :

- secret API absent → démarrage refusé, ou `CLIENT_IP_ATTESTATION_UNAVAILABLE` (503) ;
- en-têtes absents, signature fausse, horodatage périmé, autre chemin ou méthode, IP substituée après signature → `CLIENT_IP_ATTESTATION_INVALID` (403), **sans aucun envoi** ;
- **aucun repli** sur le pair TCP.

Rejeu : une attestation capturée ne sert que pour la même méthode, le même chemin et la même IP pendant 30 s. Elle n'authentifie personne, elle attribue seulement une requête à une IP pour le comptage.

Le limiteur **en mémoire** historique reste actif sur `forgot-password`, `reset-password`, `change-password` et les invitations. Sur `/auth/login`, il ne s'applique plus qu'en LEGACY (`legacyOnly`), puisque ses seuils (30/IP) contrediraient D-08.

---

## 12. Garanties de concurrence

| Scénario | Garantie (tests PostgreSQL réels) |
| --- | --- |
| Deux vérifications simultanées du même code | Une seule `200`, l'autre `410 CHALLENGE_CONSUMED` ; une seule session |
| Échecs de mot de passe concurrents | Comptage exact sous verrou consultatif |
| Tentatives OTP concurrentes, renvois concurrents, révocation pendant une vérification | Garanties DEV-01.2 et DEV-01.3 inchangées (31 + 17 tests rejoués) |
| Désactivation, changement ou réinitialisation de mot de passe pendant la connexion | Révocation dans la transaction existante ; vérification ultérieure refusée (`CHALLENGE_REJECTED`) ; sessions refusées dès la requête suivante |
| Limites multi-clés | Verrous pris dans un ordre stable (pas d'interblocage) ; tout ou rien |

Aucun `Promise.all` sur une même transaction : les appels concurrents des tests ouvrent des transactions distinctes.

---

## 13. Gestion des erreurs

- Codes stables : `two-factor/auth-http-errors.ts` (`AUTH_ERROR`), traduits par `toAuthHttpError`. Le filtre `AuthHttpExceptionFilter` (contrôleur d'authentification uniquement) ajoute `Retry-After` et `no-store`.
- Statuts : 400 (code faux, expiré ou mal formé), 401 (identifiants, challenge rejeté, sessions), 403 (attestation, TOTP retiré), 404 (sous-routes OTP en LEGACY), 409 (limite de renvois), 410 (challenge clos, expiré, consommé, révoqué, bloqué), 429 (+ `Retry-After` : limites, renvoi prématuré), 503 (envoi en échec ou indisponible, configuration, indisponibilité).
- **Aucune erreur interne exposée** : une erreur Prisma ou réseau devient `AUTH_UNAVAILABLE`. Seul le **nom** de l'erreur est journalisé côté serveur (`2FA route failed (PrismaClientKnownRequestError)`), jamais son message.
- Le résultat d'envoi incertain n'est pas une erreur : `200` avec `delivery: "UNCERTAIN"` et `notice: "OTP_DELIVERY_UNCERTAIN"`.
- Aucune information sur l'existence d'un compte avant validation du mot de passe : corps de réponse identique, octet pour octet, pour un mot de passe faux, une identité inconnue et un compte désactivé (testé). Le journal interne distingue les motifs (`UNKNOWN_IDENTITY`, `INVALID_PASSWORD`, `ACCOUNT_INACTIVE`).

---

## 14. Résultats des tests

| Suite | Résultat |
| --- | --- |
| **HTTP réel, PostgreSQL jetable** — `test/auth-dev01-4-http.pg.ts` (Nest sur 127.0.0.1, transport Brevo simulé, horloge contrôlée) | **22/22** |
| Politique, interrupteur, contrat d'erreurs — `test/auth-dev01-4-policy.test.ts` | **4/4** |
| DEV-01.2 unitaires / PostgreSQL | 14/14 / **31/31** |
| DEV-01.3 Brevo et template / invitations / orchestration PostgreSQL | 18/18 / 4/4 / **17/17** |
| Baseline backend (5 suites) | **65/65** |
| PostgreSQL finance F03 | **7/7** |

Toutes les exécutions PostgreSQL : cluster PostgreSQL 18 jetable (`127.0.0.1:54329`), garde de cible au chargement, migrations rejouées, « No difference detected », cluster supprimé.

Couverture de la suite HTTP :

- **Compatibilité** : parcours LEGACY inchangé avec 0 requête SQL sur les nouvelles tables ; sous-routes OTP en 404 ; `AppModule` complet démarré en LEGACY (DI de tous les modules) avec route d'activation d'invitation joignable et ressource protégée exigeant un JWT ; démarrage refusé pour une valeur invalide de l'interrupteur, un trousseau, un secret d'attestation ou une configuration Brevo absents, ou un seuil invalide.
- **Connexion** : identifiants valides sans jeton ; 401 identique pour mot de passe faux, identité inconnue et compte désactivé (un compte « non activé » n'existe pas en `User`, donc équivaut à une identité inconnue) ; échec Brevo certain (503) ; résultat incertain (200 et avertissement).
- **Vérification** : code correct (claims, `exp` ≤ session, accès protégé) ; code faux, expiré, consommé, révoqué, inconnu ; format invalide ; challenge expiré ; ancien code après renvoi ; renvoi prématuré et limite ; `status` sans prolongation ; vérifications concurrentes ; mot de passe modifié et désactivation pendant le challenge.
- **Sessions** : ancien JWT sans preuve OTP ; session inexistante ; incohérence utilisateur / session ; jeton signé par un tiers ; expiration serveur ; déconnexion effective, répétée et sélective ; révocation globale par changement de mot de passe, réinitialisation et désactivation ; réactivation sans restauration ; rôles inchangés ; TOTP fermé.
- **Limitations** : (identité, IP) ; autre IP non bloquée ; identité inconnue identique ; plafond de 30 ; concurrence ; 3 créations puis expiration automatique ; 6 envois par heure ; 10 échecs OTP ; limite par IP ajustable et **persistante après redémarrage simulé** (nouvelle instance) ; attestation absente, falsifiée, périmée, détournée, IP substituée ; `X-Forwarded-For` ignoré.

**Infrastructure de test** : Nest exige les métadonnées de décorateurs, que `tsx` (esbuild) ne produit pas. Le runner existant charge donc les fichiers `test/auth-*-http.pg.ts` avec `ts-node` en transpilation seule (`ts-node` est déjà installé : aucune installation). Les autres suites restent sous `tsx`.

---

## 15. TypeScript, ESLint et build

| Contrôle | Résultat |
| --- | --- |
| `tsc --project tsconfig.build.json --noEmit` | **Réussi** |
| `tsc --noEmit` global | Seule l'erreur **préexistante** `sanctions-storage.spec.ts(33,54)`. Une erreur **introduite** par la nouvelle signature de `AuthController.login` dans le spec Jest `auth.controller.spec.ts` a été corrigée (appel et fournisseur factice ; spec non exécuté) |
| `nest build` | **Réussi** (sortie `dist/`, ignorée par Git) |
| `prisma validate` / `generate` | Valide / client régénéré |
| ESLint ciblé (fichiers nouveaux et modifiés, sans `--fix`) | **0 erreur de fond nouvelle** après correction de 6 signalements (2 assertions inutiles, 1 `throw` mal typé, 3 `any` implicites). Les erreurs de fond restantes de `auth-rate-limit.guard.ts` (12 `no-unsafe-*`) et `auth.service.ts` (`require-await`, `no-unused-vars` ×2 chacune) sont **identiques à HEAD** (comparaison sur copies temporaires). Prettier : style compact non conforme, comme le code existant ; pas de reformatage massif |

Non exécutés : specs Jest (interdits). `auth.service.spec.ts` n'est pas adapté aux nouvelles dépendances du constructeur : sa compilation passe, son exécution sous Jest n'a pas été vérifiée. Tests et build frontend non exécutés (front non modifié). Autres suites PostgreSQL finance non rejouées.

---

## 16. Fichiers modifiés

**Créés** :

- `src/modules/auth/two-factor/` : `auth-http-errors.ts`, `two-factor-guards.ts`, `auth-2fa-startup.check.ts`, `two-factor-login.service.ts`
- `src/modules/auth/login-security/` : `auth-2fa-mode.ts`, `auth-rate-limit-policy.ts`, `auth-rate-limit.tokens.ts`, `auth-rate-limiter.service.ts`
- `src/modules/auth/dto/login-otp.dto.ts`
- `test/auth-dev01-4-http.pg.ts`, `test/auth-dev01-4-policy.test.ts`, `test/helpers/auth-e2e-env.ts`
- `docs/dev-01-4-routes-authentification-sessions.md`

**Modifiés** :

- `src/modules/auth/auth.controller.ts` : routes OTP, logout, gardes, filtre
- `src/modules/auth/auth.service.ts` : mode, `verifyCredentials`, `issueSessionToken`, crochets de révocation, TOTP fermé ; login historique identique en LEGACY
- `src/modules/auth/auth.module.ts` : import de `LoginSecurityModule` et des fournisseurs 2FA
- `src/modules/auth/jwt.strategy.ts` : branche REQUIRED (LEGACY inchangée)
- `src/modules/auth/auth-rate-limit.guard.ts` : option `legacyOnly` et mode optionnel (invitations inchangées)
- `src/modules/auth/auth.controller.spec.ts` : alignement de type (non exécuté)
- `src/modules/auth/login-security/` : `login-security.module.ts` (mode, limites, limiteur ; plus dormant), `login-challenge.service.ts` (`ownerOf`, `describe`, détails d'erreur), `auth-session.service.ts` (`inspect`, `logout`), `login-otp-crypto.ts` (sous-clé de limitation), `login-security-errors.ts`
- `src/modules/users/user-administration.service.ts`, `users.module.ts` : révocation à la désactivation
- `prisma/schema.prisma` et `prisma/migrations/20261130000000_add_login_otp_foundations/migration.sql` : `AuthRateLimitScope` et `AuthRateLimitHit` (migration non appliquée)
- `test/finance-f03-integration.run.cjs` : chargeur `ts-node` pour les suites `-http`

**Non modifiés** : frontend, `proxy.ts`, `.env`, finance, permissions métier, modules d'invitation (hors limiteur partagé), `AppModule`.

---

## 17. Configurations nécessaires

**API**, uniquement pour activer `AUTH_2FA_REQUIRED=true`, sinon rien n'est requis :

| Variable | Rôle |
| --- | --- |
| `AUTH_2FA_REQUIRED` | `true` pour activer (transitoire) |
| `JWT_SECRET` | Existant |
| `AUTH_OTP_KEYRING`, `AUTH_OTP_ACTIVE_KEY_VERSION` | Trousseau OTP (DEV-01.2) ; sert aussi aux étiquettes de limitation |
| `BREVO_API_KEY`, `BREVO_SENDER_EMAIL` (vérifié), `BREVO_SENDER_NAME`, `BREVO_HTTP_TIMEOUT_MS`, `INVITATION_EMAIL_TIMEZONE` | Envoi (DEV-01.3) |
| `TRUSTED_CLIENT_IP_ATTESTATION_SECRET` | ≥ 32 octets aléatoires (base64/base64url/hex), **identique** côté Next.js, distinct de tout autre secret |
| `AUTH_RATE_LIMIT_<SCOPE>` | Facultatif : surcharge des seuils |

**Front**, en DEV-01.5 :

- `TRUSTED_CLIENT_IP_ATTESTATION_SECRET` (même valeur) ;
- `TRUSTED_CLIENT_IP_HEADER` : nom de l'en-tête que **l'infrastructure d'hébergement** écrit et qu'un client ne peut pas forger ;
- `AUTH_SECRET` (rotation, D-13).

**Base** : migration `20261130000000_add_login_otp_foundations` appliquée par `prisma migrate deploy`, après autorisation, sauvegarde et vérification de la cible.

**Développement local** : sans proxy, aucune IP fiable n'est écrite par une infrastructure. DEV-01.5 devra définir explicitement la source locale, par exemple l'attestation de l'adresse de bouclage réservée au mode développement. Ce point est à valider (§19).

---

## 18. Risques résiduels

| Priorité | Risque |
| --- | --- |
| **P0** | Connexion encore au mot de passe seul tant que l'interrupteur n'est pas activé avec le front DEV-01.5 |
| **P0 (déploiement)** | Activer `AUTH_2FA_REQUIRED=true` **avant** DEV-01.5 rend la connexion impossible : le front actuel n'envoie ni l'attestation ni l'étape OTP. C'est le comportement voulu (échec fermé), mais à ne pas faire en production |
| P1 | Bearer toujours exposé au navigateur via la session Auth.js (D-07, DEV-01.5) |
| P1 | Disponibilité : une panne de Brevo ou de PostgreSQL bloque les connexions (aucun contournement, choix assumé) |
| P1 | Source d'IP de production à configurer côté hébergeur ; sans elle, aucune connexion possible en REQUIRED |
| P2 | Une rotation de la clé OTP active remet à zéro les fenêtres de limitation (étiquettes recalculées) |
| P2 | Sessions orphelines (réponse de vérification perdue) : inutilisables, elles expirent seules |
| P2 | `LOGIN_REJECTED` est journalisé à chaque échec de mot de passe : le volume est borné par les limites, mais il n'y a pas de purge du journal (D-10) |
| P2 | `auth.service.spec.ts` (Jest) n'est pas adapté aux nouvelles dépendances |
| P3 | Le chemin LEGACY, les routes TOTP et le limiteur mémoire du login subsistent jusqu'à DEV-01.6 |
| P3 | Style Prettier non respecté, comme le code existant |

---

## 19. Blocages éventuels

Aucun blocage technique pour ce lot. Points à fournir ou valider avant l'activation réelle :

1. **Source d'IP fiable** : en production, l'en-tête d'infrastructure de l'hébergeur du front ; en local, une règle explicite à décider en DEV-01.5.
2. Autorisation d'appliquer la migration sur Neon, avec sauvegarde ou branche préalable.
3. Expéditeur Brevo vérifié et envoi de test autorisé (DEV-01.3 §16).
4. Commits de sauvegarde séparés (D-15).

---

## 20. Contrat d'intégration frontend (DEV-01.5)

1. **Connexion** : Server Action (jamais un appel du navigateur vers l'API) `POST /api/auth/login`, avec les en-têtes d'attestation calculés par `clientIpAttestationHeaders('POST', apiPathname('/auth/login'))` (déjà présent dans `src/lib/client-ip-attestation.ts`). Réponse `OTP_REQUIRED` : stocker `challenge` **uniquement** dans un cookie HttpOnly, `SameSite=Strict`, `Secure` en production, d'une durée ≤ 15 min (jusqu'à `expiresAt`), jamais dans une URL ni dans un stockage du navigateur. Rediriger vers la page OTP avec seulement les métadonnées d'affichage.
2. **Page OTP** : au chargement, `POST /auth/login/status` (Server Action ; référence lue dans le cookie) ; afficher `maskedEmail`, le compte à rebours (`resendAvailableAt`, `codeExpiresAt`), `attemptsRemaining` et `resendsRemaining`. Sur `410`, supprimer le cookie et revenir à la connexion.
3. **Vérification** : provider Auth.js (par exemple `otp`) dont `authorize` appelle `POST /auth/login/verify` avec la référence du cookie et le code saisi, puis renvoie `user` et `accessToken`. La session Auth.js n'est créée **qu'à ce moment**. Supprimer le cookie de challenge. **Retirer le provider mot de passe actuel.**
4. **Renvoi** : `POST /auth/login/resend` ; afficher `notice: OTP_DELIVERY_UNCERTAIN` (« si vous ne recevez rien… ») et, pour `OTP_DELIVERY_FAILED` avec `previousCodeInvalidated`, le message explicite et le délai `retryAfterSeconds`.
5. **Abandon** : `POST /auth/login/abandon`, puis suppression du cookie.
6. **Déconnexion** : `POST /auth/logout` avec le bearer de la session (côté serveur), **puis** `signOut`. Le 204 est idempotent.
7. **401 sur les routes protégées** : `OTP_AUTHENTICATION_REQUIRED`, `SESSION_REVOKED`, `SESSION_EXPIRED`, `SESSION_INVALID` → `/api/session-expired` (mécanisme existant).
8. **Codes à traduire** : liste du §4 ; respecter `Retry-After` et `retryAfterSeconds`.
9. **Sécurité du compte** : retirer `TwoFactorSetup` ; afficher « Vérification par e-mail obligatoire » sans bouton.
10. Décisions DEV-01.5 : D-07 (bearer hors session client), D-12 (en-têtes de la page OTP, `proxy.ts`), D-13 (rotation d'`AUTH_SECRET`), source d'IP locale.

---

**Fin du lot DEV-01.4. La 2FA n'est pas opérationnelle dans l'environnement actuel (interrupteur inactif, migration non appliquée, front non branché). DEV-01.5 non commencé ; en attente de validation.**
