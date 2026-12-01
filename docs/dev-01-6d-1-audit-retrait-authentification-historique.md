# DEV-01.6d.1 — Audit préalable au retrait du système historique d'authentification

| | |
|---|---|
| Date | 1er décembre 2026 |
| Nature | Audit en lecture seule (aucune modification de code, d'environnement, de Neon ; aucun service arrêté) |
| Backend | `velarium_api`, branche `BahLeroux5`, HEAD `11a6e025276526210b7ae6eb40a56b88d4274957`, arbre propre |
| Frontend | `velarium_front`, branche `BahLeroux6`, HEAD `2b3f37d7854206327cace5d3ac43ff8f7090935f`, seule entrée non suivie : `docs/ui-02-1-recette-auth-navigation-dashboard.md` |
| Configuration | `AUTH_2FA_REQUIRED=true` des deux côtés |
| Neon | 31 migrations appliquées, aucune inachevée, dernière : `20261130000000_add_login_otp_foundations` |

Méthode : lecture du code (grep et lecture des fichiers), et requêtes Neon dans une transaction `BEGIN READ ONLY … ROLLBACK`
qui ne renvoient que des comptages et des métadonnées. Aucune valeur de secret, aucune adresse e-mail et aucun identifiant n'a été affiché.
Une mesure de latence a aussi été faite (`SELECT 1` répété, sans accès aux tables).

---

## 1. Résumé exécutif

- **Aucun contournement de la 2FA n'a été trouvé** dans la configuration actuelle (REQUIRED). Aucune route publique ne délivre un JWT
  d'accès sans OTP. L'activation d'invitation, la réinitialisation du mot de passe et le callback Google ne créent jamais de session.
  Les anciens JWT (sans `sid`) et les anciennes sessions Auth.js (`authMethod` différent de `otp`) sont refusés.
- **Le risque résiduel principal est structurel.** Le parcours « mot de passe seul » existe toujours dans le code. Il suffit de retirer
  ou de modifier une variable (`AUTH_2FA_REQUIRED`) pour le réactiver, côté API **et** côté front. C'est précisément ce que DEV-01.6d.2 doit supprimer.
- **Le TOTP historique est mort dans les données.** 0 compte a `twoFactorEnabled = true`. **1 compte** possède un ancien `twoFactorSecret`,
  issu d'une configuration jamais activée. Ce secret reste une donnée sensible à effacer en DEV-01.6d.3.
- **Piège identifié pour DEV-01.6d.2.** `UsersService.toPublicUser` (route `GET /users/admin`) renvoie la ligne `User` **entière**, en retirant
  seulement `passwordHash` et `twoFactorSecret`. Si l'on supprime cette ligne de filtrage avant la suppression de la colonne, le secret
  TOTP restant serait exposé. Il faut passer à un `select` explicite.
- **Récupération de compte inexistante.** `forgot-password` répond 503 (aucun transport) et aucune route ne permet de changer l'adresse
  e-mail. Un utilisateur qui perd l'accès à sa boîte est bloqué, ce qui pousserait à des corrections directes en base, inacceptables.
  Le §8 propose un parcours qui ne contourne pas la 2FA.
- **Anomalies hors périmètre** : `start:prod` est cassé (bloquant pour un déploiement, pas pour DEV-01.6d.2). La latence de connexion
  (5,5 à 10,9 s) s'explique surtout par l'aller-retour Neon de 167 ms multiplié par les nombreuses requêtes séquentielles.
- **Conclusion : GO pour DEV-01.6d.2**, sous réserve des décisions D-1 à D-6 (§12).

---

## 2. Inventaire des dépendances historiques

| # | Élément | Emplacement | Nature | Sort proposé |
|---|---|---|---|---|
| H-1 | Interrupteur `AUTH_2FA_REQUIRED` (API) | `src/modules/auth/login-security/auth-2fa-mode.ts` | `readAuth2faMode`, type `Auth2faMode`, jeton `AUTH_2FA_MODE` | Supprimé (6d.2) ; voir D-1 pour la variable résiduelle |
| H-2 | Fournisseur du mode | `login-security.module.ts:23-26` | `AUTH_2FA_MODE`, `AUTH_2FA_MODE_FOR_GUARD`, limites par défaut en LEGACY | Supprimé ; `readAuthRateLimits(process.env)` inconditionnel |
| H-3 | Login mot de passe seul | `auth.service.ts:98-106` (`login`), `:242-249` (`buildAuthResponse`) | JWT sans `sid`/`amr`/`typ` | Supprimé |
| H-4 | Aiguillage du contrôleur | `auth.controller.ts:43-44` (login), `:95` (logout) | `twoFactorRequired ? … : legacy` | Appel OTP direct |
| H-5 | Branche LEGACY de la stratégie JWT | `jwt.strategy.ts:47-60` | Validation sans session serveur | Supprimée ; seule `validateTwoFactorSession` subsiste |
| H-6 | Révocations conditionnelles | `auth.service.ts:58-62` ; `user-administration.service.ts:87-90` | `if (mode !== 'REQUIRED') return` | Inconditionnelles |
| H-7 | Contrôle de démarrage conditionnel | `two-factor/auth-2fa-startup.check.ts:17` | Sans effet en LEGACY | Inconditionnel |
| H-8 | Garde `Auth2faRequiredGuard` | `two-factor/two-factor-guards.ts:13-15` | 404 en LEGACY | Supprimée |
| H-9 | Garde d'attestation conditionnelle | `two-factor-guards.ts:33-35` | Passe-droit en LEGACY | Inconditionnelle |
| H-10 | Limiteur mémoire `legacyOnly` | `auth-rate-limit.guard.ts:8-11, 54, 59` ; `auth.controller.ts:40-41` | Limite du login historique | Option `legacyOnly` et jeton supprimés ; `AuthRateLimitGuard` retiré de `POST /auth/login` (couvert par le limiteur persistant) |
| H-11 | Routes TOTP | `auth.controller.ts:137-157` : `POST /auth/2fa/setup`, `/2fa/enable`, `/2fa/disable` | 403 `TOTP_RETIRED` en REQUIRED | Supprimées (voir D-2) |
| H-12 | Services TOTP | `auth.service.ts:64-69, 177-228` | `otplib`, `qrcode`, écriture de `twoFactorSecret` | Supprimés |
| H-13 | DTO TOTP | `src/modules/auth/dto/enable-2fa.dto.ts` | | Supprimé |
| H-14 | Code d'erreur | `two-factor/auth-http-errors.ts:39` `TOTP_RETIRED` | | Supprimé avec les routes (ou conservé, selon D-2) |
| H-15 | Champ public `twoFactorEnabled` | `auth.service.ts:258` (`/auth/me`) ; `users.service.ts:14-21` (`/users/admin`, ligne entière) | Exposition de l'état TOTP | Retiré de `/auth/me` ; `select` explicite dans `users.service` |
| H-16 | Dépendances npm (API) | `otplib ^12.0.1`, `qrcode ^1.5.4`, `@types/qrcode ^1.5.5` | Utilisées **uniquement** par `auth.service.ts` | Désinstallées (6d.2) |
| H-17 | Colonnes Prisma | `prisma/schema.prisma:159` `twoFactorEnabled`, `:161` `twoFactorSecret` | | Supprimées en 6d.3 (migration dédiée) |
| H-18 | Mode du front | `velarium_front/src/lib/auth-2fa-mode.ts` (`readFrontAuth2faMode`) | | Supprimé ; `isSecureDeployment` et `FrontAuthConfigurationError` conservés (voir §4) |
| H-19 | Provider Auth.js `credentials` | `velarium_front/src/auth.ts:44-75` (+ `AuthModeMismatch`, type `LoginResponse`) | Session créée par le mot de passe seul (LEGACY) | Supprimé |
| H-20 | Branches LEGACY du front | `auth/login/actions.ts:31-43` ; `auth/verify-otp/actions.ts:22-23` ; `auth/verify-otp/page.tsx:31-33` ; `(layout-pages)/layout.tsx:66-67` ; `auth-session-callbacks.ts:42-45` ; `auth.ts:86, 124` ; `compte/securite/page.tsx:20-24` | | Supprimées ; le comportement REQUIRED devient le seul |
| H-21 | Interface TOTP | `compte/securite/TwoFactorSetup.tsx` ; `compte/securite/actions.ts:46-90` (`getTwoFactorStatus`, `setupTwoFactor`, `enableTwoFactor`, `disableTwoFactor`) ; `roles-securite/UsersTable.tsx:220, 279` ; `roles-securite/actions.ts:21, 113` | | Supprimés |
| H-22 | Tests historiques | API : `auth.controller.spec.ts:14-15`, `test/auth-dev01-4-http.pg.ts` (19 mentions LEGACY), `test/auth-dev01-4-policy.test.ts`, `test/auth-dev01-5-bff-http.pg.ts`, `test/helpers/auth-e2e-env.ts:24`. Front : `tests/dev-01-5-2fa.cjs` (24), `tests/ui-01-9.cjs`, `tests/ui-01-2.cjs`, `tests/ui-01-1.cjs`, `tests/live/dev-01-5-bff-live.cjs` | | Adaptés (§10) |

Hors 2FA, mais historiques : `POST /auth/register` (403 permanent), `forgot-password` (503 permanent), pages front
`auth/register`, `auth/verify-email`, `auth/forgot-password`. Ces routes ne contournent rien, mais leur sort relève de D-6.

---

## 3. Audit backend

### 3.1 Références à `AUTH_2FA_REQUIRED` et branches LEGACY/REQUIRED

La variable n'est lue qu'**une fois**, par la fabrique `AUTH_2FA_MODE` (`login-security.module.ts:23`), et vaut LEGACY, REQUIRED ou
une erreur de démarrage. Les huit consommateurs du jeton sont inventoriés en H-2 à H-10 :
`auth.service.ts`, `jwt.strategy.ts`, `auth-2fa-startup.check.ts`, `two-factor-guards.ts` (2 gardes), `user-administration.service.ts`,
`login-security.module.ts` (limites) et `auth-rate-limit.guard.ts` (via `AUTH_2FA_MODE_FOR_GUARD`, un jeton texte qui évite un cycle d'import).
Aucune autre lecture de `process.env.AUTH_2FA_REQUIRED` n'existe dans `src/`. Les occurrences de `'LEGACY'` dans `src/common/finance/financial-read.ts` sont un concept
financier sans rapport.

### 3.2 Génération des JWT

| Émetteur | Fichier | Claims | Statut |
|---|---|---|---|
| `AuthService.issueSessionToken` | `auth.service.ts:235-240` | `sub, email, role, credentialTag, sid, amr ["pwd","otp"], typ "access"`, `exp` ≤ fin de session (au plus 7 j) | **Seul émetteur cible**, appelé uniquement après la transaction de vérification OTP |
| `AuthService.buildAuthResponse` | `auth.service.ts:242-249` | `sub, email, role, credentialTag` (`expiresIn` 7 j du module) | Historique, atteignable seulement par `login()` en LEGACY ; à supprimer |

`JwtModule.register` (`auth.module.ts:19`) est l'unique configuration JWT. Les autres appels `sign` (`client-import.service.ts:115`, `documents.service.ts:97`)
sont des jetons HMAC internes (import, téléversement) qui ne servent pas à authentifier.

### 3.3 Passport et gardes

- Une seule stratégie, `jwt` (`jwt.strategy.ts`), appliquée globalement par `APP_GUARD JwtAuthGuard` puis `RolesGuard` (`app.module.ts:54-55`).
- Les routes `@Public()` sont listées ci-dessous ; aucune ne délivre de JWT, sauf `POST /auth/login/verify` après la preuve OTP.

| Route publique | Effet | Contournement possible ? |
|---|---|---|
| `POST /auth/register` | 403 permanent | Non |
| `POST /auth/login` | Crée un challenge OTP, la réponse ne contient aucun jeton | Non |
| `POST /auth/login/verify`, `/resend`, `/abandon`, `/status` | Étape OTP, attestation IP obligatoire | Non : jeton délivré seulement après un code valide |
| `POST /auth/logout` | Révoque la session du bearer présenté | Non |
| `POST /auth/forgot-password` | 503 permanent | Non |
| `POST /auth/reset-password` | Change le mot de passe avec un jeton à usage unique, révoque challenges et sessions, **ne connecte pas** | Non |
| `POST /invitations/activation/validate`, `/activation/complete` | Crée le compte ; la réponse vaut `sessionIssued: false` (`invitations.service.ts:206`) | Non |
| `GET /google-calendar/callback` | Lie un calendrier via `state`, redirige vers le front | Non (aucune session) |

### 3.4 Routes, services, DTO et module TOTP

- Les routes sont recensées en H-11, les services en H-12 et le DTO en H-13. Il n'existe ni module ni contrôleur TOTP séparé : tout vit dans
  `AuthService` et `AuthController`.
- En REQUIRED, ces routes exigent déjà une session OTP valide (garde globale) **et** répondent 403 `TOTP_RETIRED` avant toute écriture.
- `otplib` et `qrcode` n'ont aucun autre importateur dans `src/` ni dans `test/`.

### 3.5 Champs `twoFactorEnabled` / `twoFactorSecret`

| Référence | Usage |
|---|---|
| `auth.service.ts:191, 203, 207, 214, 224` | Écriture et lecture TOTP (H-12) |
| `auth.service.ts:258` | `twoFactorEnabled` exposé par `GET /auth/me` |
| `users.service.ts:14-21` | `toPublicUser` : tout sauf `passwordHash` et `twoFactorSecret` → `GET /users/admin` et `GET /users/:id` exposent `twoFactorEnabled` |
| Front `compte/securite/actions.ts:47-48`, `roles-securite/*` | Lecture de l'état TOTP |

**Aucun SQL brut, aucune vue, fonction ou trigger** ne référence ces colonnes (vérifié dans Neon, §5).

### 3.6 Structures de réponse historiques

- La réponse LEGACY de `POST /auth/login` est `{ accessToken, user }`. Le front la détecte encore comme une incohérence de mode
  (`otp-login-api.ts:88` → `AUTH_MODE_MISMATCH`) ; ce garde-fou peut rester.
- Les réponses cibles sont `{ status: "OTP_REQUIRED", challenge, delivery, … }` puis `{ accessToken, expiresAt, user }` après vérification.

### 3.7 Tests associés au mode historique

- `src/modules/auth/auth.controller.spec.ts:14-15` vérifie le chemin LEGACY du contrôleur. Il est exécuté par Jest, qui n'est **pas** utilisé :
  à supprimer ou à convertir en `node:test`.
- `test/auth-dev01-4-http.pg.ts` contient environ 19 mentions LEGACY : instance LEGACY (routes OTP en 404, login historique, TOTP disponible),
  instance REQUIRED démarrée en dernier (artefact Passport, une stratégie `jwt` par processus).
- `test/auth-dev01-4-policy.test.ts` (6) teste `readAuth2faMode`, et `test/auth-dev01-5-bff-http.pg.ts` (6) couvre la non-régression LEGACY.
- `test/helpers/auth-e2e-env.ts:24` fait `delete process.env.AUTH_2FA_REQUIRED`.
- **Les suites finance** (`test/finance-*.pg.ts`) n'utilisent ni login HTTP ni `JwtAuthGuard` ; leurs mentions de « legacy » sont financières. Elles ne sont pas impactées.

### 3.8 Parcours sensibles

| Parcours | Constat | Contournement de la 2FA ? |
|---|---|---|
| Invitation | Création, révocation et renvoi réservés au gestionnaire (`InvitationManagerGuard`), mot de passe provisoire jamais renvoyé | Non |
| Activation | Crée l'utilisateur actif sans session (`sessionIssued: false`) ; la première connexion passe par l'OTP | Non |
| Réinitialisation du mot de passe | Pas d'émetteur de jeton (`forgot-password` en 503) ; `reset-password` consomme le jeton et révoque challenges et sessions | Non |
| Modification du mot de passe | Session OTP requise, ancien mot de passe vérifié, transaction verrouillée, révocation de **toutes** les sessions (y compris la courante) ; le front se déconnecte (`PasswordSettings.tsx:54`) | Non |
| Désactivation | Transaction sérialisable du responsable principal, révocation des challenges et sessions (aujourd'hui conditionnée au mode, H-6) | Non |
| Réactivation | Ne restaure aucune session ; une nouvelle connexion OTP est obligatoire | Non |
| Changement de rôle | Ne révoque pas les sessions, mais le rôle est relu en base à chaque requête (`jwt.strategy.ts:79`, `state.account.role`), donc effet immédiat | Non |
| Administration (`PATCH /users/:id`, `/profile`) | Nom seulement ; rôle et statut refusés en 403 ; **aucune route ne modifie l'e-mail ni le mot de passe d'un tiers** | Non |
| Déconnexion | Révoque la session serveur ; un second appel renvoie 204 sans effet | Non |
| Révocation de sessions | Mot de passe changé ou réinitialisé, désactivation, déconnexion | Non ; il n'existe pas de « révoquer toutes mes sessions » en libre-service (amélioration, D-6) |

---

## 4. Audit frontend

### 4.1 Mode et branches LEGACY

`readFrontAuth2faMode` (`src/lib/auth-2fa-mode.ts:22-27`) est appelé à 9 endroits (H-20). Deux postures différentes en cas d'erreur de configuration :

- **en échec fermé** : le layout protégé (`(layout-pages)/layout.tsx:66` : `otpRequired = true` en cas d'erreur), la page `verify-otp`, et les actions de connexion et de vérification (`CONFIGURATION_ERROR`) ;
- **en échec ouvert pour l'affichage seulement** : `compte/securite/page.tsx:21` (`mandatory = false` en cas d'erreur) affiche alors l'ancienne interface TOTP
  et appelle `/auth/me`. Ce n'est pas un contournement, puisque le layout redirige déjà, mais l'incohérence disparaîtra avec le retrait.

### 4.2 Providers Auth.js

| Provider | Lignes | Statut |
|---|---|---|
| `credentials` (mot de passe → `/auth/login` → JWT) | `src/auth.ts:44-75` | Historique. Atteignable par `POST /api/auth/callback/credentials`, mais `authorize` renvoie `null` en REQUIRED. **À supprimer** : c'est la seule porte côté front vers une session sans OTP si la configuration régresse |
| `otp` (transfert scellé AES-GCM, 60 s, usage unique) | `src/auth.ts:81-98` | Cible |

`applyJwtCallback` dérive `authMethod` du provider côté serveur (`auth-session-callbacks.ts:23`), jamais d'une donnée du navigateur.
`selectApiAccessToken` refuse un jeton qui n'est pas `otp` en REQUIRED. Après le retrait, il le refusera **toujours**.

### 4.3 Interfaces, actions et types historiques

- **Interface TOTP** : `TwoFactorSetup.tsx` (QR code, activation et désactivation, avec `SETUP_AVAILABLE = false`) et les actions serveur `setupTwoFactor`, `enableTwoFactor`, `disableTwoFactor` et `getTwoFactorStatus`.
- **Administration** : colonne « TOTP historique (non exigé) » (`UsersTable.tsx:220, 279`) et champ `twoFactorEnabled` (`roles-securite/actions.ts:21, 113`).
- **Types** : `src/types/next-auth.d.ts:13, 28` déclare `authMethod?: "password" | "otp"`. Il est recommandé de **garder** l'union pour lire défensivement
  les anciens cookies (une valeur `password` est simplement refusée).
- **Codes à conserver** : `AUTH_MODE_MISMATCH` (`otp-login-api.ts:88`, `otp-login-messages.ts:49`), garde-fou si l'API renvoie un jeton direct, et `CONFIGURATION_ERROR`.

### 4.4 Redirection et protection des routes

- `src/proxy.ts` (**non modifié, ne doit pas l'être**) ne référence pas le mode. Il exempte `/auth/activate`, puis délègue à `auth` (Auth.js, `authorized` dans `auth.config.ts`).
- La protection 2FA effective est dans le layout serveur `(layout-pages)/layout.tsx:59-68`. Sans session, il renvoie vers `/auth/login` ; avec une session non OTP, vers `/api/session-expired`
  (`signOut` puis `/auth/login`). Le journal de recette montre bien un `GET /api/session-expired 307` pour une ancienne session.
- Les appels API serveur passent par `getApiAccessToken()`. Un 401 renvoie vers `/api/session-expired` (`src/lib/api.ts:23-24`, `client-import.ts:19`).

### 4.5 Impact du retrait sur le parcours OTP

Le parcours OTP ne dépend pas des branches LEGACY. `FrontAuthConfigurationError` et `isSecureDeployment` (cookies `__Host-` en production)
vivent dans `auth-2fa-mode.ts` et sont importés par `otp-challenge-cookie.ts`, `otp-session-handoff.ts`, `otp-login-server.ts` et `auth.ts`.
**Il faut les conserver**, en renommant le module (par exemple `src/lib/auth-config.ts`) ou en y laissant ces deux exports. Les autres modules OTP
(`otp-challenge-cookie`, `otp-session-handoff`, `auth-attestation`, `otp-login-api`, `otp-login-server`, `otp-login-messages`, `logout-action`, `mask-email`,
`verify-otp/*`) restent inchangés, à part la suppression des tests de mode.

---

## 5. Audit Prisma et Neon (lecture seule)

### 5.1 Champs TOTP

| Colonne | Type | Nullable | Défaut | Contraintes / index | Dépendances SQL |
|---|---|---|---|---|---|
| `User.twoFactorEnabled` | boolean | NON | `false` | `User_twoFactorEnabled_not_null` uniquement | Aucune vue, fonction ou trigger |
| `User.twoFactorSecret` | text | OUI | — | Aucune | Aucune |

Aucune relation, aucun index et aucune clé étrangère ne portent sur ces colonnes.

### 5.2 Comptes

| Mesure | Valeur |
|---|---|
| Utilisateurs | 10 (9 actifs) : AVOCAT 1, COLLABORATEUR_ASSOCIE 5 (4 actifs), COMPTABLE 2, SECRETARIAT 2 |
| `twoFactorEnabled = true` | **0** |
| `twoFactorSecret` non nul | **1** (avec `twoFactorEnabled = false` : configuration commencée et jamais activée) |
| Incohérences (activé sans secret) | 0 |

Le secret restant n'a jamais protégé une connexion, mais il reste exploitable par quiconque lit la base. Son effacement (6d.3) réduit la surface sensible.

### 5.3 Dépendances applicatives

Elles sont décrites au §3.5. Point critique : le client Prisma généré sélectionne **toutes** les colonnes scalaires par défaut. Il faut donc que le code déployé
ne déclare plus ces champs dans `schema.prisma` **avant** que les colonnes ne soient supprimées (contraction en deux temps, §9).

### 5.4 Tables 2FA après recette

| Table | État |
|---|---|
| `LoginChallenge` | 4 lignes, toutes `CONSUMED` ; 0 PENDING expiré |
| `AuthSession` | 4 sessions (2 utilisateurs) : 3 révoquées `LOGOUT`, **1 active** (expire le 8 décembre 2026 à 09:58 UTC) |
| `AuthSecurityEvent` | 32 événements du 30 novembre 2026 à 19:55 au 1er décembre 2026 à 09:58 : `CHALLENGE_CREATED` 4, `OTP_SEND_REQUESTED` 5, `OTP_SEND_ACCEPTED` 5, `OTP_CODE_REISSUED` 1, `OTP_VERIFICATION_FAILED` 2, `OTP_VERIFIED` 4, `SESSION_CREATED` 4, `LOGOUT` 3, `SESSION_REVOKED (LOGOUT)` 3, `LOGIN_REJECTED (UNKNOWN_IDENTITY)` 1 (contrôle automatique de DEV-01.6c.3) |
| `AuthRateLimitHit` | 21 lignes réparties sur 9 portées (`OTP_VERIFY_IP` 6, `OTP_SEND_ACCOUNT` 4, `CHALLENGE_CREATION_ACCOUNT` 3, …) |

Ces chiffres sont cohérents avec la recette : 4 connexions réussies, 1 renvoi, 2 codes erronés et 3 déconnexions.
La session active restera valide après DEV-01.6d.2 si `JWT_SECRET` et le format des claims sont conservés.

---

## 6. Analyse des risques de sécurité

| # | Risque | Gravité | État actuel | Traitement |
|---|---|---|---|---|
| R-1 | Retour au mot de passe seul par simple configuration (variable absente, vide ou `false`, des deux côtés) | **Élevée** | Possible : le code LEGACY est complet | 6d.2 : suppression des branches ; la configuration ne peut plus que *refuser* de démarrer |
| R-2 | Exposition du `twoFactorSecret` restant par `GET /users/admin` si le filtrage de `toPublicUser` est retiré trop tôt | **Élevée (régression possible)** | Protégé par la destructuration | 6d.2 : `select` explicite ; 6d.3 : suppression de la colonne |
| R-3 | Provider Auth.js `credentials` joignable directement (`/api/auth/callback/credentials`) | Moyenne | Neutralisé par `authorize` en REQUIRED | Suppression du provider |
| R-4 | Routes TOTP capables d'écrire un secret | Faible | 403 avant écriture | Suppression |
| R-5 | Configuration incohérente entre front et API (l'un en LEGACY, l'autre en REQUIRED) | Moyenne | Détectée (`AUTH_MODE_MISMATCH`, 403 d'attestation) | Disparaît : un seul mode |
| R-6 | Perte d'accès à la boîte e-mail = blocage du compte, d'où la tentation d'une modification directe en base | **Élevée (organisationnelle)** | Aucun parcours | §8, décisions D-4 et D-5 |
| R-7 | Attestation loopback de développement activée en production | Élevée si elle survenait | Refusée hors `NODE_ENV=development` et hors API locale (`auth-attestation.ts:32-35`) | Inchangé ; à couvrir par un test de démarrage en production (D-3) |
| R-8 | Anciennes sessions (JWT sans `sid`, cookies `authMethod` absent ou `password`) | Faible | Refusées (401 `OTP_AUTHENTICATION_REQUIRED`, redirection vers `session-expired`) | Inchangé, et devient inconditionnel |
| R-9 | Journal des URL d'API côté front (`api-client.ts:78`, `console.log("[Velarium API]", url)`) | Faible | URL sans jeton ni secret | Amélioration secondaire : journaliser au niveau debug seulement |
| R-10 | Pas de révocation globale en libre-service (« déconnecter mes autres appareils ») | Faible | Absente | Amélioration future (D-6) |
| R-11 | Nom de personne possiblement réel dans une donnée de test front (`tests/ui-01-9.cjs:118`) | Faible (données personnelles) | Présent | À pseudonymiser, comme décidé en DEV-01.6a (« Me Prénom Exemple ») |

---

## 7. Architecture cible

### 7.1 Principes

1. **2FA par construction.** Aucun mode ni aucun jeton `AUTH_2FA_MODE`. `AuthController.login` appelle toujours `TwoFactorLoginService.login`.
   `AuthService` n'a plus de méthode qui signe un JWT en dehors d'`issueSessionToken`.
2. **La configuration ne peut que refuser.** `Auth2faStartupCheck` devient inconditionnel : il exige `JWT_SECRET` (au moins 32 caractères), `AUTH_OTP_KEYRING`
   et la version active, la configuration Brevo, et le format de `TRUSTED_CLIENT_IP_ATTESTATION_SECRET`. Si l'un manque, l'API ne démarre pas, sans aucun repli.
3. **Aucun JWT avant l'OTP.** Le seul chemin est : transaction de vérification validée → `issueSessionToken` (`sid`, `amr`, `typ`, `exp` ≤ fin de session).
4. **Toute requête authentifiée lit la session serveur** (`AuthSessionService.inspect`, sans cache). Chaque révocation prend effet à la requête suivante.
5. **Aucun contournement administrateur.** Il n'existe ni route « se connecter en tant que », ni drapeau d'exemption par compte ou par rôle, ni jeton de service humain.
   La récupération de compte (§8) passe *par* l'OTP sur une nouvelle adresse vérifiée.
6. **Anciens JWT refusés** (`OTP_AUTHENTICATION_REQUIRED`) et **sessions OTP existantes préservées** : mêmes claims, même `JWT_SECRET`, même table.
7. **Limitation de débit** : limiteur persistant (`AuthRateLimiter`) sur l'ensemble du parcours de connexion. `AuthRateLimitGuard` (mémoire) reste en place
   pour `forgot-password`, `reset-password`, `change-password` et les invitations ; l'option `legacyOnly` disparaît.
8. **Secrets et attestation** : inchangés (HKDF, trousseau versionné, HMAC d'attestation ±30 s, loopback limité au développement).
9. **Invitations et réinitialisations** : inchangées fonctionnellement ; les révocations deviennent inconditionnelles.

### 7.2 Front

- Un seul provider (`otp`). `selectApiAccessToken` exige toujours `authMethod === "otp"`. Le layout redirige toujours une session non OTP.
- `startLoginAction` et `verifyOtpAction` ne lisent plus de mode. La page `compte/securite` affiche toujours la carte « Vérification à deux facteurs ».
- `proxy.ts` n'est **pas** modifié.

### 7.3 Implications du retrait de `AUTH_2FA_REQUIRED`

| Aspect | Analyse | Recommandation |
|---|---|---|
| Fichiers d'environnement existants (`.env`, `.env.local`, hébergeur) | Contiennent `AUTH_2FA_REQUIRED=true` | **D-1** : la variable devient obsolète. Valeurs `true` ou absente : acceptées et ignorées (avertissement de démarrage « variable obsolète »). Toute autre valeur (`false`, vide, autre) : **démarrage refusé**, pour qu'un opérateur ne croie jamais avoir désactivé la 2FA. Retrait de la ligne dans les fichiers lors d'un lot ultérieur autorisé |
| Compatibilité de version front/API | Front actuel (REQUIRED) avec nouvelle API : compatible. Nouveau front avec API actuelle en REQUIRED : compatible. Nouveau front avec API LEGACY : échec explicite (`AUTH_MODE_MISMATCH`), jamais de session sans OTP | Déployer l'API d'abord, puis le front ; ou les deux ensemble |
| Tests | Les harnais n'ont plus besoin de deux instances. L'artefact Passport (une stratégie par processus) disparaît | Simplification des suites `auth-dev01-4/5` |
| `.env.example` | Ne mentionne que `TRUSTED_CLIENT_IP_ATTESTATION_SECRET` | Documenter les variables 2FA obligatoires (noms seulement), sans `AUTH_2FA_REQUIRED` |

---

## 8. Proposition de récupération administrative (non implémentée)

### 8.1 Conséquences d'une perte d'accès à la boîte e-mail

- La connexion est impossible : le code part vers l'adresse perdue.
- `forgot-password` répond 503 ; il n'existe aucune route de changement d'e-mail, ni en libre-service ni par un administrateur.
- Aujourd'hui, seule une **modification directe en base** débloquerait la situation. C'est contraire à la politique : elle ne laisse pas de trace métier et contourne les contrôles.
- Le compte reste protégé, ce qui est sûr, mais le collaborateur ne peut plus travailler.

### 8.2 Parcours proposé : « restauration d'accès », sans désactivation de la 2FA

1. **Demande hors bande.** L'utilisateur s'adresse au cabinet. Vérification d'identité *en personne* ou par un moyen défini (D-4), consignée.
2. **Initiation par le responsable principal** (autorité déjà vérifiée en base par `InvitationAuthorizationService.assertPrincipal`, en transaction sérialisable) :
   - session OTP exigée **et récente** (renforcement : nouvel OTP de moins de 5 minutes) ;
   - motif obligatoire ;
   - le responsable ne peut pas initier une restauration pour lui-même (D-5).
3. **Effets immédiats**, en une transaction :
   - révocation de toutes les sessions et de tous les challenges de la cible ;
   - mot de passe rendu inutilisable (empreinte aléatoire) ;
   - jetons de réinitialisation expirés ;
   - événements `ACCOUNT_RECOVERY_INITIATED` (nouveaux types d'événement).
4. **Preuve de possession de la nouvelle adresse.** Un lien à usage unique, envoyé à la **nouvelle** adresse, sur le modèle de l'activation d'invitation
   (jeton haché, expiration, limitation de débit). L'adresse n'est remplacée qu'après cette preuve.
5. **Nouveau mot de passe** défini par l'utilisateur via ce lien, puis **connexion normale avec OTP** sur la nouvelle adresse. La 2FA n'est jamais suspendue : le second facteur devient la nouvelle boîte.
6. **Notifications** : à l'ancienne adresse si elle reçoit encore (alerte), au responsable principal, et dans le journal d'audit (`AuthSecurityEvent`, `InvitationSecurityEvent`).
7. **Délai de carence** éventuel (par exemple 24 h) avant que le lien ne soit actif, sauf vérification en présentiel (D-4).
8. **Interdits** : aucune session ouverte par l'administrateur au nom de l'utilisateur, aucun code OTP visible par l'administrateur, aucune exemption temporaire.

Variante plus simple si toutes les adresses sont sur le domaine du cabinet : la récupération se fait **au niveau de la messagerie** (l'administrateur du domaine restaure la boîte),
sans fonctionnalité dans Velarium. À arbitrer en D-4.

### 8.3 Décisions métier nécessaires

Qui peut initier une restauration ; qui restaure le responsable principal ; niveau de vérification d'identité ; délai de carence ;
double validation (deux personnes) ; adresses restreintes au domaine du cabinet ou non ; durée de validité du lien ; notification de l'ancienne adresse.

---

## 9. Plan de suppression progressif

### 9.1 DEV-01.6d.2 — retrait du code LEGACY et TOTP (sans toucher Neon)

**Ordre des modifications**

1. **API, garde-fous d'abord.**
   - `users.service.ts` : `toPublicUser` par `select` explicite (liste blanche) ; retrait de `twoFactorEnabled` des réponses (`/users/admin`, `/users/:id`).
   - `auth.service.ts` : retrait de `twoFactorEnabled` de `toPublicUser` (`/auth/me`).
2. **API, retrait du mode.**
   - Supprimer `auth-2fa-mode.ts` (sauf `Auth2faConfigurationError`, à déplacer) et la lecture de la variable obsolète selon D-1.
   - `login-security.module.ts` : retirer `AUTH_2FA_MODE` et `AUTH_2FA_MODE_FOR_GUARD` ; `AUTH_RATE_LIMITS` lit toujours `readAuthRateLimits(process.env)`.
   - `auth-rate-limit.guard.ts` : retirer `legacyOnly`, le jeton et l'injection optionnelle.
   - `two-factor-guards.ts` : supprimer `Auth2faRequiredGuard` ; `ClientIpAttestationGuard` devient inconditionnel.
   - `auth-2fa-startup.check.ts` : inconditionnel, avec en plus une longueur minimale de `JWT_SECRET`.
   - `jwt.strategy.ts` : supprimer la branche LEGACY (lignes 47-60), garder `validateTwoFactorSession`.
   - `auth.service.ts` : supprimer `login`, `buildAuthResponse`, `twoFactorRequired`, `assertTotpAvailable`, `setupTwoFactor`, `enableTwoFactor`, `disableTwoFactor`,
     les imports `otplib`, `qrcode` et `Enable2faDto` ; `revokeAuthenticationState` inconditionnel.
   - `user-administration.service.ts` : révocations inconditionnelles à la désactivation.
   - `auth.controller.ts` : `login` appelle directement l'OTP (sans `AuthRateLimitGuard`), `logout` inconditionnel, routes OTP sans `Auth2faRequiredGuard`, routes `2fa/*` supprimées (D-2).
   - Supprimer `dto/enable-2fa.dto.ts` et `TOTP_RETIRED` (selon D-2).
   - `npm uninstall otplib qrcode @types/qrcode` (seul changement de `package-lock.json`).
3. **API, tests** (`node:test`, jamais Jest).
   - Adapter `test/auth-dev01-4-http.pg.ts` et `test/auth-dev01-5-bff-http.pg.ts` : une seule instance.
   - Adapter `test/auth-dev01-4-policy.test.ts` : la règle de la variable obsolète (D-1).
   - Adapter `test/helpers/auth-e2e-env.ts`.
   - Supprimer ou convertir `auth.controller.spec.ts`.
4. **Front.**
   - `auth-2fa-mode.ts` → conserver `FrontAuthConfigurationError` et `isSecureDeployment` (module renommé ou allégé), supprimer `readFrontAuth2faMode`.
   - `auth.ts` : supprimer le provider `credentials`, `AuthModeMismatch` et `LoginResponse` ; `getApiAccessToken` → `selectApiAccessToken(token)`.
   - `auth-session-callbacks.ts` : `selectApiAccessToken` exige toujours `otp`.
   - `auth/login/actions.ts`, `auth/verify-otp/{actions.ts,page.tsx}`, `(layout-pages)/layout.tsx`, `compte/securite/page.tsx` : branches supprimées.
   - Supprimer `TwoFactorSetup.tsx` et les quatre actions TOTP ; retirer la colonne TOTP et le champ de `roles-securite`.
   - Garder l'union `authMethod` dans `next-auth.d.ts`.
   - **Ne pas modifier `proxy.ts`.**
5. **Front, tests** : `tests/dev-01-5-2fa.cjs` (cas LEGACY retirés, cas « toujours OTP » ajoutés), `tests/ui-01-9.cjs` (assertions TOTP retirées, données pseudonymisées selon R-11),
   `tests/ui-01-2.cjs`, `tests/ui-01-1.cjs`, `tests/live/dev-01-5-bff-live.cjs`.
6. **Vérifications** : `tsc`, `eslint`, builds API et front, toutes les suites `node:test` (dont les suites PostgreSQL sur cluster jetable), recette locale (§10).

**Risques de régression** : exposition de `twoFactorSecret` (R-2, d'où l'étape 1 en premier) ; erreur dans l'ordre des gardes de `POST /auth/login`
(l'attestation doit rester avant toute lecture de données) ; oubli d'`isSecureDeployment` (cookies `__Host-` en production) ; tests qui figent l'ancien comportement.

**Sessions existantes** : la session OTP active reste valide (mêmes claims et secret). Les sessions historiques sont déjà refusées.
Aucune révocation n'est nécessaire. Les utilisateurs ne voient aucun changement.

**Retour arrière** : le code seul change, pas le schéma. Revenir au commit précédent suffit, en restant en REQUIRED, car la variable est encore présente
dans les fichiers d'environnement : c'est un argument pour **ne pas** retirer la ligne `AUTH_2FA_REQUIRED=true` dans le même lot.

### 9.2 DEV-01.6d.3 — nettoyage du schéma et des données TOTP

Préalables : DEV-01.6d.2 déployé et validé ; **sauvegarde Neon** (branche dédiée, conservée) ; autorisation explicite.

Ordre, selon le schéma « expansion puis contraction » :

1. **Code** : retirer `twoFactorEnabled` et `twoFactorSecret` de `schema.prisma` puis régénérer le client, **sans migration**. Le client ne sélectionne plus les colonnes ;
   elles restent en base, inoffensives. Déployer et vérifier.
2. **Migration dédiée** `…_drop_legacy_totp_columns` : `ALTER TABLE "User" DROP COLUMN "twoFactorSecret"; ALTER TABLE "User" DROP COLUMN "twoFactorEnabled";`
   La contrainte `NOT NULL` disparaît avec la colonne. Fichier en LF, en prévision de la recommandation `.gitattributes`.
3. Contrôles : `migrate status` (32/32), `migrate diff` (« No difference »), 10 utilisateurs inchangés, et l'unique secret TOTP effacé.

**Risque** : déployer l'étape 2 avant l'étape 1 casserait toute lecture de `User` (erreur Prisma « colonne inexistante »).
**Retour arrière** : la suppression d'une colonne est irréversible sans sauvegarde. Les données perdues se limitent à un secret jamais activé et à des drapeaux `false` :
restauration possible depuis la branche de sauvegarde, mais **non souhaitable** (on réintroduirait un secret).

### 9.3 Décisions à valider avant DEV-01.6d.2

Les décisions D-1, D-2, D-3 et D-6 sont détaillées au §12.

---

## 10. Matrice des tests de non-régression

| # | Scénario | Attendu | Suite |
|---|---|---|---|
| T-1 | API démarrée sans `AUTH_OTP_KEYRING`, Brevo, secret d'attestation ou `JWT_SECRET` | Démarrage refusé, nom de l'élément seul | `auth-dev01-4-policy` |
| T-2 | `AUTH_2FA_REQUIRED` absent ou `true` | Démarrage normal (avertissement « obsolète » selon D-1) | idem |
| T-3 | `AUTH_2FA_REQUIRED=false`, `""` ou autre | Démarrage refusé (D-1) | idem |
| T-4 | `POST /auth/login` sans attestation | 403 `CLIENT_IP_ATTESTATION_INVALID` | `auth-dev01-4-http` |
| T-5 | Login valide | 200 `OTP_REQUIRED`, **aucun** `accessToken` | idem |
| T-6 | Login avec un e-mail inconnu, un mauvais mot de passe ou un compte inactif | Même réponse générique, événement `LOGIN_REJECTED` | idem |
| T-7 | Vérification avec le bon code | Jeton avec `sid`, `amr`, `typ` ; `/auth/me` en 200 | idem |
| T-8 | Code erroné ×5, challenge expiré, rejeu d'un challenge consommé | Refus, compteurs et limites respectés, aucune seconde session | idem |
| T-9 | Ancien JWT (sans `sid`) | 401 `OTP_AUTHENTICATION_REQUIRED` | idem |
| T-10 | Déconnexion puis réutilisation du jeton | 401 `SESSION_REVOKED` | idem |
| T-11 | Changement de mot de passe | Toutes les sessions révoquées, déconnexion côté front | idem + front |
| T-12 | Réinitialisation du mot de passe par jeton | Aucune session délivrée, sessions révoquées | idem |
| T-13 | Désactivation puis réactivation | Sessions révoquées ; aucune restaurée | idem |
| T-14 | Changement de rôle | Rôle effectif dès la requête suivante | idem |
| T-15 | Activation d'invitation | `sessionIssued: false` ; la connexion passe par l'OTP | invitations |
| T-16 | `POST /auth/2fa/setup`, `/enable`, `/disable` | 404 (ou 403 `TOTP_RETIRED` selon D-2), **aucune écriture** | `auth-dev01-4-http` |
| T-17 | `GET /users/admin`, `GET /users/:id`, `GET /auth/me` | Aucun champ `twoFactor*`, ni `passwordHash`, ni secret | API |
| T-18 | Limites persistantes (IP, compte, compte × IP, envois, échecs OTP) | Refus 429 avec `Retry-After` | `auth-dev01-4-http` |
| T-19 | `POST /api/auth/callback/credentials` (front) | Aucune session (provider inexistant) | `dev-01-5-2fa` + live |
| T-20 | Cookie Auth.js sans `authMethod: "otp"` | Redirection vers `/api/session-expired`, `getApiAccessToken()` null | `dev-01-5-2fa` |
| T-21 | `/auth/verify-otp` sans cookie de challenge | Redirection vers `/auth/login` | live |
| T-22 | `/api/auth/session` | Ne contient jamais `apiAccessToken` | `dev-01-5-2fa` |
| T-23 | Attestation loopback avec `NODE_ENV=production` ou une API distante | Refus | `dev-01-5-2fa` |
| T-24 | `compte/securite` | Carte « Vérification à deux facteurs » seule, aucune interface TOTP | `ui-01-9` |
| T-25 | Administration des utilisateurs | Pas de colonne TOTP | `ui-01-9` |
| T-26 | Recette navigateur complète (connexion, renvoi, code erroné, déconnexion) | Identique à DEV-01.6c.4 | manuel |
| T-27 | Builds `nest build` et `next build`, `tsc`, `eslint` | Sans erreur | CI locale |

---

## 11. Anomalies techniques restantes (non corrigées)

| # | Anomalie | Constat | Classement |
|---|---|---|---|
| A-1 | `start:prod` → `node dist/main` | `dist/main.js` n'existe pas : la sortie réelle est `dist/src/main.js`, parce que la compilation inclut aussi `generated/`, `prisma/`, `scripts/` et `prisma.config.ts` (tous présents dans `dist/`), ce qui remonte la racine de sortie. Référencé dans `README.md:44`, déjà signalé dans `docs/auth-02-6-integration-log.md:616, 683, 814`. Aucun Dockerfile, Procfile ou fichier de déploiement trouvé dans le dépôt | **Bloquant pour un déploiement en production** ; non bloquant pour DEV-01.6d.2. Correction d'une ligne (`node dist/src/main`) dans un lot dédié |
| A-2 | Avertissement Next « multiple lockfiles » | `C:\Users\HELLO\package.json` et `package-lock.json` (avril 2026 ; `framer-motion`, `tailwindcss`, `postcss`, `autoprefixer`) font choisir le dossier personnel comme racine de l'espace de travail Turbopack | Secondaire. Solution : `turbopack.root` dans `next.config`, ou retrait de ces fichiers hors projet (décision de l'utilisateur, ils sont hors dépôt) |
| A-3 | Indicateur Next « 1 Issue » | Cet indicateur reflète les erreurs ou avertissements **côté navigateur** du mode développement. Le journal serveur de la recette ne contient aucune erreur. Origine **non accessible** sans la console du navigateur. Avertissements serveur relevés : `MODULE_TYPELESS_PACKAGE_JSON` (`postcss.config.js`), `DEP0205` | Secondaire. À relever en ouvrant l'indicateur lors d'une prochaine recette |
| A-4 | Latence de connexion | Journal : `POST /auth/login` 5,5 s (e-mail inconnu) et 10,9 s (compte réel), `POST /auth/verify-otp` 6,1 s. Mesures : aller-retour Neon **167 ms** (région us-east-1, connexion poolée), connexion initiale 1,5 s, bcrypt coût 10 = 76 ms et coût 12 = 296 ms, envoi Brevo synchrone d'environ 1,1 s. Chaque `AuthRateLimiter.consume` est une transaction interactive (BEGIN, verrou consultatif, comptage, insertion, COMMIT), soit 5 à 7 allers-retours, et le login en enchaîne 3 ou 4 | Secondaire (fonctionnel, sécurité intacte). Pistes : regrouper les réservations dans une seule transaction ou une CTE ; rapprocher la région Neon ou le serveur ; garder l'envoi synchrone (D-09) |
| A-5 | `npm run build` sans `--max-old-space-size`, et incident mémoire de DEV-01.6c.3 | Deux superviseurs `nest --watch` de 2,6 Go chacun avaient saturé la mémoire engagée | Secondaire (poste de développement) |
| A-6 | Avertissement `pg` sur `sslmode` | Bientôt changement de sémantique de `require` | Secondaire : expliciter `sslmode=verify-full` lors d'un lot autorisé sur les variables d'environnement |
| A-7 | `console.log` des URL d'API côté front | Bruit dans les journaux | Secondaire |

---

## 12. Décisions nécessitant une validation

| ID | Décision | Recommandation |
|---|---|---|
| **D-1** | Sort de `AUTH_2FA_REQUIRED` après le retrait | Obsolète : `true` ou absente acceptées (avertissement) ; toute autre valeur refuse le démarrage. Retrait des lignes des fichiers d'environnement plus tard, dans un lot autorisé |
| **D-2** | Routes `POST /auth/2fa/*` | Suppression (404) plutôt que 403 conservé. Le front n'y fait plus appel |
| **D-3** | Ajouter au contrôle de démarrage une longueur minimale de `JWT_SECRET` et un test « production + loopback = refus » | Oui |
| **D-4** | Récupération d'accès : parcours Velarium (§8.2) ou récupération au niveau de la messagerie du domaine du cabinet ; niveau de vérification d'identité ; délai de carence | À arbitrer par le cabinet ; implémentation dans un lot distinct |
| **D-5** | Qui restaure l'accès du responsable principal | Procédure hors application ou second avocat désigné ; jamais l'intéressé lui-même |
| **D-6** | Routes et pages historiques hors 2FA (`register`, `forgot-password`, `verify-email`) et révocation globale en libre-service | Hors DEV-01.6d.2 ; à planifier |
| D-7 | Calendrier de DEV-01.6d.3 (suppression des colonnes) | Après au moins un cycle de validation de DEV-01.6d.2, avec sauvegarde Neon dédiée |
| D-8 | Correction de `start:prod` (A-1) avant tout déploiement | Lot dédié avant la mise en production |
| D-9 | Pseudonymisation de la donnée de test `tests/ui-01-9.cjs` (R-11) | Oui, dans DEV-01.6d.2 (fichier déjà modifié par le lot) |

---

## 13. Conclusion

**GO pour DEV-01.6d.2**, sous réserve de la validation de D-1, D-2, D-3 et D-9.

- L'audit ne révèle **aucun contournement** de la 2FA dans la configuration actuelle.
- Tous les éléments à retirer sont localisés : 22 dépendances historiques (H-1 à H-22), 3 paquets npm exclusifs.
  Le parcours OTP ne dépend d'aucun d'eux, à l'exception de deux utilitaires du front à conserver (`isSecureDeployment` et `FrontAuthConfigurationError`).
- Le retrait se fait sans toucher au schéma. La session active est préservée. Le retour arrière se limite au code.
- Les deux points de vigilance sont l'ordre des étapes de DEV-01.6d.2 (liste blanche de `users.service` **en premier**) et, pour DEV-01.6d.3, l'ordre « schéma sans colonnes déployé, puis migration ».

Aucune implémentation n'a été commencée.
