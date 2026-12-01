# DEV-01.6d.2 — Suppression définitive du parcours LEGACY et du TOTP

| | |
|---|---|
| Date | 1er décembre 2026 |
| Référence | `docs/dev-01-6d-1-audit-retrait-authentification-historique.md` (audit validé ; décisions D-1, D-2, D-3, D-9 validées) |
| Backend | `velarium_api`, branche `BahLeroux5`, HEAD `11a6e025276526210b7ae6eb40a56b88d4274957` (inchangé, **aucun commit**) |
| Frontend | `velarium_front`, branche `BahLeroux6`, HEAD `2b3f37d7854206327cace5d3ac43ff8f7090935f` (inchangé, **aucun commit**) |
| Neon | Aucune écriture par ce lot, aucune migration, schéma inchangé |

---

## 1. Résumé exécutif

- **La vérification OTP par e-mail est obligatoire par construction.**
  - Il n'existe plus de mode, d'interrupteur, de provider « mot de passe seul » ni de route qui délivre un JWT avant l'OTP.
  - `AUTH_2FA_REQUIRED` ne sert plus qu'à un **contrôle de compatibilité** : variable absente ou `true` → démarrage ; `false`, valeur vide explicite ou toute autre valeur → **refus de démarrer**, côté API comme côté front.
- **Le TOTP historique est retiré**, tant dans le code que dans les dépendances.
  - Les routes `/auth/2fa/*` n'existent plus (404).
  - Le service, le DTO, le composant `TwoFactorSetup`, les actions serveur et la colonne d'administration sont supprimés.
  - `otplib`, `qrcode` et `@types/qrcode` sont désinstallés.
  - Les colonnes `twoFactorEnabled` et `twoFactorSecret` sont **conservées** dans le schéma, conformément au §8 ; elles seront traitées en DEV-01.6d.3.
- **Étape prioritaire faite en premier.**
  - Chaque réponse qui sérialise un `User` passe désormais par une **liste blanche Prisma typée** (`user-response.contract.ts`).
  - Les tests de contrat ont été écrits et ont passé **avant** tout retrait des protections historiques.
- **Sessions existantes : compatibilité prouvée.** Des sessions OTP créées **par le code HEAD réel** sur une base locale jetable restent valides avec le nouveau code. Une session révoquée et un ancien JWT sans preuve OTP restent refusés.
- **Tests et builds** :
  - toutes les suites d'authentification passent ;
  - Dossiers et Finance : 1 échec, **préexistant et reproduit sur HEAD (TECH-04)** ;
  - les builds backend et frontend réussissent, et `tsc` front aussi ;
  - `tsc` backend ne signale qu'une erreur, préexistante, dans un fichier Jest.
- **Conclusion : GO pour la recette de DEV-01.6d.2** (§16).

---

## 2. Décisions appliquées

| Décision | Application |
|---|---|
| **D-1** Configuration | API : `assertAuth2faCompatibility()` (`auth-2fa-mode.ts`), appelée par `Auth2faStartupCheck` (inconditionnel). Front : `next.config.ts` (refus au démarrage de `next dev` / `build` / `start`) + `assertFrontAuth2faCompatibility()` en **échec fermé** dans l'action de connexion, l'action de vérification, la page OTP et le provider Auth.js. Les fichiers d'environnement sont **inchangés** (`AUTH_2FA_REQUIRED=true` toujours présent, accepté). |
| **D-2** Retrait TOTP | Routes `POST /auth/2fa/setup`, `/enable`, `/disable` supprimées (404, authentifié ou non). `setupTwoFactor`, `enableTwoFactor`, `disableTwoFactor`, `assertTotpAvailable`, `Enable2faDto`, code `TOTP_RETIRED`, `TwoFactorSetup.tsx`, actions front TOTP, colonne « TOTP historique » supprimés. Routes `/auth/login/*` conservées. |
| **D-3** Contrôles | `JWT_SECRET` ≥ **32 octets UTF-8** (`requireJwtSecret`), vérifié au démarrage **et** à la construction de `JwtStrategy` (sinon erreur Passport générique). Secret d'attestation : format et différent de `JWT_SECRET`. Contrôles inchangés : trousseau OTP (format, version active, refus des secrets étrangers dont `JWT_SECRET`, `AUTH_SECRET` et l'attestation), Brevo, `AUTH_SECRET` côté front. Attestation loopback refusée hors `NODE_ENV=development` / API locale (testé). Erreurs sans valeur de secret. |
| **D-9** Données de test | `tests/ui-01-9.cjs` : nom présumé réel (non reproduit) / adresse associée (`ancien.nom@cabinet.example`, générique) → **« Me Prénom Exemple » / `prenom.exemple@cabinet.example`**. Aucune donnée réelle modifiée. |

---

## 3. Sécurisation des réponses utilisateurs (étape prioritaire)

**Audit.** J'ai recherché toutes les sérialisations de `User` : requêtes `user.*` sans `select`, et relations vers `User` incluses en entier (37 champs de relation examinés).

| Point | Constat | Action |
|---|---|---|
| `GET /users/admin`, `GET /users/:id`, `PATCH /users/:id`, `PATCH /users/:id/profile` | Ligne entière, avec exclusion de `passwordHash` et `twoFactorSecret` (`toPublicUser`) | **Liste blanche** `USER_ADMIN_SELECT` (`id, name, email, role, image, active, createdAt, updatedAt`) et `USER_DETAIL_SELECT` (+ contrats et pièces, contenu inchangé), avec types `UserAdminView` et `UserDetailView` |
| `GET /auth/me`, réponse de `/auth/login/verify` | Liste explicite avec `twoFactorEnabled` | `twoFactorEnabled` retiré (`id, name, email, role, image`) |
| `GET /users` | `select` `id, name, role` | Inchangé (conforme) |
| `POST /users/:id/role`, `/deactivate`, `/reactivate` | `PUBLIC_USER_SELECT` explicite | Inchangé (conforme) |
| Relations `include: { <relation User>: true }` | **0 occurrence** | — |
| `user.findUnique` sans `select` (dossiers, tâches, OTP) | Vérifications internes, jamais renvoyées | Inchangé (documenté) |
| Sélections internes de `passwordHash` (`jwt.strategy`, `auth-session.service`, `login-challenge.service`) | Calcul du `credentialTag`, jamais sérialisées | Inchangé |

**Tests de contrat**, exécutés **avant** le retrait (passés) puis après :
- **Unitaire** (`test/auth-dev01-4-policy.test.ts`) : les listes blanches sont exactes, aucun champ interdit n'est sélectionnable, aucune relation ne ramène un `User`.
- **HTTP**, sur l'application complète (`test/auth-dev01-6d2-http.pg.ts`). Douze réponses sont parcourues récursivement : aucun des 14 champs interdits (`passwordHash`, `password`, `twoFactorSecret`, `twoFactorEnabled`, `credentialTag`, `tokenHash`, `token`, `provisionalPassword(Hash)`, `resetToken`, `accessToken`, `refreshToken`, `codeHmac`, `secret`) ne doit y apparaître.
  - Les réponses ne doivent pas non plus contenir les **valeurs** suivantes : un secret TOTP marqueur (base locale), le hash du mot de passe, le mot de passe, `JWT_SECRET`, le secret d'attestation, la clé OTP.
  - Les clés renvoyées doivent être exactement celles de la liste blanche.
  - Les permissions sont inchangées : un non-AVOCAT reçoit 403.
  - Seule exception légitime : `accessToken` dans la réponse serveur de `/auth/login/verify`, consommée par le BFF et jamais par le navigateur.

---

## 4. Fichiers backend modifiés

| Fichier | Modification |
|---|---|
| `src/modules/users/user-response.contract.ts` (**nouveau**) | Listes blanches, types, champs interdits |
| `src/modules/users/users.service.ts` | `select` explicite partout ; suppression de `toPublicUser` par exclusion |
| `src/modules/users/user-administration.service.ts` | Révocation des challenges et sessions à la désactivation, **inconditionnelle** |
| `src/modules/auth/login-security/auth-2fa-mode.ts` | Réécrit : contrôle de compatibilité D-1 seulement (plus de `readAuth2faMode`, `Auth2faMode`, `AUTH_2FA_MODE`) |
| `src/modules/auth/login-security/login-security.module.ts` | Plus de fournisseur de mode ; `AUTH_RATE_LIMITS` = `readAuthRateLimits(process.env)` toujours |
| `src/modules/auth/two-factor/auth-2fa-startup.check.ts` | Inconditionnel ; `assertAuth2faSecurityConfiguration`, `requireJwtSecret`, `JWT_SECRET_MIN_BYTES = 32` |
| `src/modules/auth/two-factor/two-factor-guards.ts` | `Auth2faRequiredGuard` supprimée ; `ClientIpAttestationGuard` inconditionnelle |
| `src/modules/auth/auth-rate-limit.guard.ts` | Option `legacyOnly` et jeton `AUTH_2FA_MODE_FOR_GUARD` supprimés |
| `src/modules/auth/auth.controller.ts` | `POST /auth/login` → OTP uniquement ; routes OTP et `logout` inconditionnelles ; routes `/auth/2fa/*` supprimées |
| `src/modules/auth/auth.service.ts` | Supprimés : `login`, `buildAuthResponse`, `twoFactorRequired`, TOTP, imports `otplib` / `qrcode`. Révocations inconditionnelles. `issueSessionToken` (seul émetteur de JWT) inchangé |
| `src/modules/auth/jwt.strategy.ts` | Branche LEGACY supprimée ; seule la validation par session serveur subsiste ; secret via `requireJwtSecret` |
| `src/modules/auth/auth.module.ts` | Fournisseurs mis à jour |
| `src/modules/auth/two-factor/auth-http-errors.ts` | `TOTP_RETIRED` supprimé |
| `src/modules/auth/two-factor/two-factor-login.service.ts` | Commentaire seulement |
| `package.json`, `package-lock.json` | Désinstallation `otplib`, `qrcode`, `@types/qrcode` (§6) |
| Tests | `test/auth-dev01-4-http.pg.ts`, `test/auth-dev01-4-policy.test.ts`, `test/auth-dev01-5-bff-http.pg.ts`, `test/helpers/auth-e2e-env.ts` adaptés ; `test/auth-dev01-6d2-http.pg.ts` **nouveau** |
| Supprimés | `src/modules/auth/dto/enable-2fa.dto.ts` ; `auth.controller.spec.ts` et `auth.service.spec.ts` (Jest, non exécutés, testaient le login historique) |

`prisma/schema.prisma`, les migrations, `.env` et les données sont **inchangés**.

## 5. Fichiers frontend modifiés

| Fichier | Modification |
|---|---|
| `src/lib/auth-2fa-compat.ts` (**nouveau**) | Règle pure D-1 (sans `server-only`) |
| `src/lib/auth-2fa-mode.ts` | `readFrontAuth2faMode` supprimé ; `assertFrontAuth2faCompatibility` ; `FrontAuthConfigurationError` et `isSecureDeployment` conservés |
| `next.config.ts` | Refus de démarrer si `AUTH_2FA_REQUIRED` est présent et différent de `true` (message sans valeur) |
| `src/auth.ts` | Provider `credentials` (mot de passe seul), `AuthModeMismatch` et `LoginResponse` supprimés ; **un seul provider : `otp`** ; `getApiAccessToken` → `selectApiAccessToken(token)` |
| `src/lib/auth-session-callbacks.ts` | `selectApiAccessToken(token)` : **toujours** `authMethod === "otp"`, plus de paramètre de mode |
| `src/app/(no-layout-pages)/auth/login/actions.ts` | Branche LEGACY supprimée ; OTP uniquement ; `next` = `/auth/verify-otp` |
| `src/app/(no-layout-pages)/auth/verify-otp/actions.ts`, `page.tsx` | Contrôle D-1 en échec fermé |
| `src/app/(layout-pages)/layout.tsx` | Session non OTP **toujours** renvoyée vers `/api/session-expired` (aucune configuration ne l'assouplit) |
| `src/app/(layout-pages)/compte/securite/page.tsx`, `actions.ts` | Carte « Vérification à deux facteurs » seule ; actions TOTP supprimées |
| `src/app/(layout-pages)/roles-securite/UsersTable.tsx`, `actions.ts` | Colonne et champ `twoFactorEnabled` supprimés |
| `src/lib/logout-action.ts` | Commentaire seulement |
| Supprimé | `src/app/(layout-pages)/compte/securite/TwoFactorSetup.tsx` |
| Tests | `tests/dev-01-5-2fa.cjs`, `tests/ui-01-9.cjs` (D-9), `tests/ui-01-2.cjs`, `tests/live/dev-01-5-bff-live.cjs` |

**Préservés** :
- design et marque blanche Cabinet Bah-Leroux, pages de connexion et OTP (`login-form.tsx`, `VerifyOtpView.tsx` inchangés) ;
- cookies HttpOnly, transfert scellé, attestation et messages d'erreur ;
- `src/proxy.ts` et `src/auth.config.ts` (**inchangés**, vérifié par test). Le JWT d'accès reste absent de la session Auth.js publique (testé).

---

## 6. Composants et dépendances supprimés

- **Backend** : routes `/auth/2fa/*`, méthodes TOTP, login mot de passe seul, `buildAuthResponse`, `Auth2faRequiredGuard`, mode `LEGACY/REQUIRED`, `legacyOnly`, `Enable2faDto`, `TOTP_RETIRED`.
- **Frontend** : provider `credentials`, `TwoFactorSetup`, actions TOTP, colonne « TOTP historique », `readFrontAuth2faMode`.
- **Dépendances** : usages vérifiés au préalable (aucun dans `src`, `test`, `scripts` ni `prisma`) ; désinstallation avec `npm uninstall otplib qrcode @types/qrcode`.
  - `package.json` : 3 lignes retirées.
  - `package-lock.json` : **23 paquets retirés** (`otplib`, `@otplib/*`, `thirty-two`, `qrcode` et ses dépendances propres, `pngjs`, `dijkstrajs`, `@types/qrcode`…), **0 ajouté, 0 changement de version**.
  - 6 paquets partagés passent `"dev": true` (`camelcase`, `p-try`, `wrap-ansi`, `get-caller-file`, `path-exists`, `require-directory`), car ils ne sont plus tirés en production par `qrcode`.
  - Le front n'avait aucune de ces dépendances.

## 7. Comportement de la configuration

| `AUTH_2FA_REQUIRED` | API (NestJS) | Front (Next.js) |
|---|---|---|
| absente | démarre, OTP obligatoire | démarre, OTP obligatoire |
| `true` | démarre, OTP obligatoire | démarre, OTP obligatoire |
| `false` | **refus** `Auth2faConfigurationError (AUTH_2FA_REQUIRED)` | **refus** au chargement de `next.config.ts` (vérifié sur le vrai binaire `next build`) ; à l'exécution, `CONFIGURATION_ERROR` sans appel API ni session |
| `""` (vide explicite) | **refus** | **refus** |
| autre (`yes`, `TRUE`, `1`, `legacy`…) | **refus** | **refus** |

Autres refus de démarrage de l'API, testés :
- `JWT_SECRET` absent ou de moins de 32 octets ;
- `AUTH_OTP_KEYRING` absent ou malformé ;
- version de clé inactive ;
- clé égale à un secret étranger ;
- Brevo incomplet ;
- secret d'attestation absent, invalide ou égal à `JWT_SECRET` ;
- seuil de limitation invalide.

**Aucune valeur ne permet de réactiver un mode LEGACY.** Avec votre vraie configuration (`.env`, `AUTH_2FA_REQUIRED=true`), le backend a démarré normalement (« API démarrée »).

## 8. Compatibilité des sessions existantes

- **Format inchangé** : claims `sub, email, role, credentialTag, sid, amr ["pwd","otp"], typ "access"`, même `JWT_SECRET`, même table `AuthSession`.
- **Preuve sur le code réel de HEAD** (`auth-dev01-6d2-http.pg.ts`, test « Compatibilité »).
  - Les sources HEAD ont été extraites avec `git archive` dans `%TEMP%\velarium-head-11a6e02`, hors dépôt. Les versions exactes `otplib@12.0.1` et `qrcode@1.5.4`, requises par HEAD, sont installées à part dans `%TEMP%\velarium-head-11a6e02-deps`.
  - Le code HEAD (mode REQUIRED) a créé deux sessions OTP sur une base PostgreSQL **locale jetable**, puis en a révoqué une.
  - Avec le nouveau code : la session restante → **200** ; la session révoquée → **401 `SESSION_REVOKED`** ; un ancien JWT sans `sid` → **401 `OTP_AUTHENTICATION_REQUIRED`**. La déconnexion d'une session HEAD par le nouveau code fonctionne. L'expiration normale n'est pas modifiée.
- **Neon** : aucune session révoquée par ce lot. `JWT_SECRET` et `AUTH_SECRET` sont inchangés.
- **Front** : un cookie Auth.js sans `authMethod: "otp"` est refusé (redirection vers `session-expired`, aucun bearer utilisé).

## 9. Références LEGACY et TOTP résiduelles (justifiées)

| Référence | Raison |
|---|---|
| `AUTH_2FA_REQUIRED` (`auth-2fa-mode.ts` API et front, `auth-2fa-compat.ts`, `next.config.ts`, `.env`, `.env.local`) | Contrôle de compatibilité D-1, jamais un aiguillage ; fichiers d'environnement conservés |
| `twoFactorEnabled`, `twoFactorSecret` dans `prisma/schema.prisma` et le client généré | Conservés jusqu'à DEV-01.6d.3 (§8 du lot) ; plus lus ni écrits par aucun parcours applicatif |
| Ces mêmes noms dans `user-response.contract.ts` (`FORBIDDEN_USER_RESPONSE_FIELDS`) et dans les tests | Listes d'interdits et données de test sur base **locale** |
| `authMethod: "password"` (`applyJwtCallback`, `next-auth.d.ts`) | Étiquetage défensif de toute session non OTP (anciens cookies) : systématiquement refusée |
| `AUTH_MODE_MISMATCH` (front `otp-login-api.ts`, `otp-login-messages.ts`) | Garde-fou si une API répondait par un jeton après le seul mot de passe : échec explicite, jamais de session |
| Pages `auth/register`, `auth/verify-email`, `auth/forgot-password` ; `POST /auth/register` (403) | Hors 2FA (D-6 de l'audit), aucune session possible |
| `otplib` / `qrcode` dans `test/auth-dev01-6d2-http.pg.ts` (commentaire, variable `VELARIUM_HEAD_DEPS`) | Uniquement pour charger le code HEAD lors de la preuve de compatibilité, hors dépôt |
| « LEGACY » dans `financial-read.ts`, `provisions.service.ts`, front Finance et Documents, `legacy-theme.ts` | Concepts métier ou thème, sans rapport |
| Documents `docs/` | Historique des lots |

## 10. Résultats des tests

Tous les tests utilisent `node:test`, jamais Jest. Les tests avec écriture tournent exclusivement sur un **cluster PostgreSQL local jetable**, supprimé à chaque exécution. Brevo est **simulé**, aucun e-mail n'est envoyé.

| Suite | Résultat |
|---|---|
| `test/auth-dev01-6d2-http.pg.ts` (**nouvelle**) : compatibilité HEAD, contrats, invitation, mot de passe oublié, Google Calendar, TOTP absent + désactivation | **6/6** (avant et après la désinstallation) |
| `test/auth-dev01-4-http.pg.ts` : configuration D-1/D-3, plus de mode historique, connexion, vérification, expiration, renvoi et ancien code, rejeu et concurrence, limites D-03/D-08, attestation, révocations, TOTP absent | **23/23** (avant et après) |
| `test/auth-dev01-5-bff-http.pg.ts` → `velarium_front/tests/live/dev-01-5-bff-live.cjs` (front contre la vraie API) | **3/3** + harnais 1/1 (avant et après) |
| `test/auth-dev01-2-integration.pg.ts` | 31/31 |
| `test/auth-dev01-3-delivery.pg.ts` | 17/17 |
| Unitaires backend (`auth-dev01-2-otp`, `auth-dev01-3-brevo-otp`, `auth-dev01-3-invitation-transport`, `auth-dev01-4-policy`, `finance-*.test.ts`) | **155/155** (avant et après) |
| Finance PostgreSQL (17 suites, incluant les flux de dossiers) | **16 suites OK** ; `finance-f04-5d-2-integration` **8/9** → **TECH-04** (préexistant, §14) |
| Front : `node --test tests/*.cjs` (Dossiers, Finance, UI, 2FA…) | **543/543** |

**Couverture des scénarios exigés** :

| Scénario | Résultat |
|---|---|
| Démarrage avec `true` ; avec la variable absente | Accepté |
| Démarrage avec `false`, une valeur invalide ou une valeur vide | Refus (API et front) |
| `JWT_SECRET` trop court ; configuration cryptographique invalide | Refus |
| Attestation loopback en production | Refusée |
| Connexion valide | Aucun JWT émis |
| Identifiants incorrects | 401 générique |
| Vérification OTP valide ou incorrecte | Correcte |
| Expiration ; renvoi et invalidation de l'ancien code ; rejeu | Comportement attendu |
| Limitation des tentatives | Active |
| Anciens JWT | Refusés |
| Sessions OTP existantes | Compatibles (code HEAD réel) |
| Déconnexion et révocation | Effectives |
| Désactivation d'un utilisateur | Sessions révoquées |
| Modification du mot de passe | Sessions révoquées |
| Activation d'invitation | Réelle, **sans** session |
| Mot de passe oublié | 503 préservé |
| Google Calendar | Aucune session ni cookie |
| Routes TOTP | Absentes (404) |
| `GET /users/admin` | Aucun secret |
| Réponses front accessibles au navigateur | Aucun JWT d'accès (session publique, props, URL, stockage, journaux) |

## 11. Résultats des builds et vérifications

| Vérification | Résultat |
|---|---|
| TypeScript backend (`tsc --noEmit`, projet + tests) | 1 erreur, **préexistante** : `src/modules/sanctions/sanctions-storage.spec.ts(33,54)` TS2554 (fichier Jest identique à HEAD ; **la même erreur est reproduite sur l'arborescence HEAD**) |
| TypeScript frontend (`tsc --noEmit`) | **0 erreur** |
| Build backend | **OK** : `tsc -p tsconfig.build.json` dans un répertoire **séparé** (`%TEMP%\velarium-6d2-build-api`), pour ne pas écraser le `dist/` de votre service en cours. Le build ne contient plus `otplib`, `qrcode`, `readAuth2faMode` ni `buildAuthResponse`. Votre `npm run start` (`nest build` en mode watch) a ensuite compilé le code final : « Found 0 errors ». `prisma generate` n'a pas été relancé (schéma inchangé) |
| Build frontend isolé (copie dans `%TEMP%`, sans `.env*`) | **OK**, 31 pages (`/auth/login`, `/auth/verify-otp`, `/compte/securite`, `/api/auth/[...nextauth]`…). Conditions d'environnement : `NEXT_TURBOPACK_EXPERIMENTAL_USE_SYSTEM_TLS_CERTS=1` (téléchargement TLS de Google Fonts) et `API_URL` / `AUTH_URL` (valeurs non secrètes) injectées en mémoire |
| ESLint ciblé (lignes modifiées) | Front : **0 problème**. Backend `src/` : 26 écarts **Prettier** seulement, aucune erreur de fond (dette de format préexistante du dépôt). Tests backend : écarts de style identiques aux suites existantes (`no-unsafe-*`, `no-floating-promises` sur `test()`, Prettier) |
| `git diff --check` | **Propre** (deux dépôts) |

## 12. État Git

| | Backend | Frontend |
|---|---|---|
| Branche / HEAD | `BahLeroux5` / `11a6e02` | `BahLeroux6` / `2b3f37d` |
| Modifiés | 19 fichiers (dont `package.json`, `package-lock.json`) | 17 fichiers |
| Nouveaux (non suivis) | `src/modules/users/user-response.contract.ts`, `test/auth-dev01-6d2-http.pg.ts`, `docs/dev-01-6d-1-…md`, ce rapport | `src/lib/auth-2fa-compat.ts` |
| Supprimés | 3 (`enable-2fa.dto.ts`, `auth.controller.spec.ts`, `auth.service.spec.ts`) — **suppression indexée** via `git rm` | 1 (`TwoFactorSetup.tsx`) — **suppression indexée** via `git rm` |
| Préservés | — | `docs/ui-02-1-recette-auth-navigation-dashboard.md` (non suivi, intact) |

- Aucun commit, aucun push, aucun changement de branche, aucun stash.
- Fins de ligne : la convention CRLF du dépôt (`core.autocrlf=true`) est rétablie sur les fichiers touchés ; aucun bruit dans le diff.
- Les quatre suppressions sont **indexées** (`git rm`), ce qui ne constitue pas un commit. Elles entreront dans le prochain commit autorisé ; pour les désindexer : `git restore --staged <fichier>` (à votre initiative).

## 13. Confirmation de l'absence de modification Neon

- Ce lot n'a **rien écrit** dans Neon. Mes seuls accès ont été des lectures : `prisma migrate status`, `migrate diff`, et des requêtes `BEGIN READ ONLY … ROLLBACK` (comptages uniquement).
- Toutes les suites avec écriture refusent toute cible autre que `127.0.0.1:<port>/velarium_f03_test`.
- **État constaté après le lot** :
  - 31 migrations, aucune inachevée, « Database schema is up to date! », « No difference detected » ;
  - 10 utilisateurs ;
  - `twoFactorEnabled = true` : 0 ; `twoFactorSecret` présent : 1 (conservé, jamais affiché) ;
  - colonnes TOTP présentes.
- Les compteurs de sessions et d'événements d'authentification ont augmenté depuis l'audit (10 sessions, 76 événements, dernier à 11:03 UTC). C'est **votre propre usage** : vos serveurs tournaient de 10 h 23 à 11 h 20. Ces écritures ne proviennent pas des tests.

## 14. Risques et anomalies restantes

| Réf. | Anomalie | Classement |
|---|---|---|
| **TECH-04** | **Test Finance dépendant d'une échéance fixe.** `finance-f04-5d-2-integration.pg.ts`, cas « référence 2026-026 » : la facture est créée avec `due = '2026-11-28'` et le test attend `statutAvant: 'PARTIELLEMENT_PAYEE'`, valeur en dur. Depuis le 29 novembre 2026, la facture est logiquement `EN_RETARD`. **Reproduit sur HEAD dans un environnement isolé** (sources, tests et migrations de HEAD via `git archive`, cluster jetable) : **même assertion, même écart** (`EN_RETARD` au lieu de `PARTIELLEMENT_PAYEE`), 8/9 dans les deux versions. Le test et le code Finance sont identiques à HEAD. | **Préexistant**, indépendant de DEV-01.6d.2 ; test **non modifié** (consigne) ; à corriger dans un lot dédié (date relative ou horloge contrôlée) |
| A-1 | Erreur TypeScript dans `sanctions-storage.spec.ts` (Jest), présente sur HEAD | Préexistante ; à référencer |
| A-2 | Build front : Google Fonts nécessite `NEXT_TURBOPACK_EXPERIMENTAL_USE_SYSTEM_TLS_CERTS=1` sur ce poste ; le build exige une URL d'API | Environnement, préexistant |
| A-3 | Mémoire du poste : `nest start --watch` (environ 2,6 Go) + `next dev` (1 à 2,3 Go) + Oracle (environ 7,7 Go, hors projet). Les opérations lourdes ont été séquentialisées et l'arrêt de vos services a été demandé avant chacune | Environnement |
| A-4 | Nom de personne possiblement réel encore présent dans `tests/ui-01-6.cjs` (nom présumé réel (non reproduit)) et dans `docs/auth-02-6-integration-log.md` / `docs/ui-02-0-preparation-recette.md` (nom présumé réel (non reproduit) du responsable principal) | Hors périmètre de D-9 (limité à `ui-01-9`) ; à pseudonymiser dans un lot autorisé |
| A-5 | Suppressions indexées par `git rm` (§12) | Information |
| A-6 | Répertoires temporaires conservés pour reproductibilité : `%TEMP%\velarium-head-11a6e02`, `…-deps`, `velarium-6d2-build-api`, copie de build front | Hors dépôts, supprimables |
| Hors périmètre, documentés pour les lots suivants | Récupération administrative des comptes ; réinitialisation du mot de passe indisponible (503) ; modification d'adresse e-mail ; latence Neon (environ 167 ms par aller-retour) ; `start:prod` → `dist/main` inexistant ; DKIM ; avertissement Next sur les lockfiles multiples ; **suppression physique des colonnes TOTP et de l'ancien secret (DEV-01.6d.3)** ; rotation des secrets | — |

Note : le retrait de `AuthRateLimitGuard` de `POST /auth/login` ne change rien en pratique. Il était déjà neutralisé dans le mode REQUIRED (`legacyOnly`), et la route reste protégée par le limiteur persistant (D-03/D-08, testé).

## 15. Procédure de retour arrière sécurisé (non exécutée)

Principe : **un retour arrière ne doit jamais réactiver le mot de passe seul.** L'ancien code (HEAD) contient encore le mode LEGACY : il n'est sûr que si `AUTH_2FA_REQUIRED=true` est présent des deux côtés.

1. **Avant tout**, vérifier que `AUTH_2FA_REQUIRED=true` figure exactement une fois dans `velarium_api/.env` et `velarium_front/.env.local`. Ne **jamais** retirer ni modifier cette ligne pendant ou après un retour arrière.
2. Arrêter le backend et le front du projet, après avoir vérifié les PID.
3. Rétablir le code de HEAD, sur autorisation explicite : restaurer les fichiers listés aux §4 et §5, supprimer les nouveaux fichiers (`user-response.contract.ts`, `auth-2fa-compat.ts`, `auth-dev01-6d2-http.pg.ts`), puis `npm install` côté API pour retrouver `otplib` et `qrcode` selon le lockfile de HEAD.
4. Redémarrer, puis vérifier **avant toute utilisation** :
   - `POST /api/auth/login` sans attestation → 403 ;
   - connexion par le front → page OTP ;
   - routes `/auth/login/verify|resend|abandon|status` → 403 sans attestation, et non 404 (le 404 signalerait un mode LEGACY) ;
   - ancien JWT sans `sid` → 401 `OTP_AUTHENTICATION_REQUIRED`.
5. Aucune action sur Neon : le schéma n'a pas changé, aucune migration n'est à défaire et les sessions OTP restent valides.

## 16. Conclusion

**GO pour la recette de DEV-01.6d.2.**

- Mécanismes historiques retirés, 2FA par e-mail obligatoire par construction, configuration ne pouvant que refuser.
- Réponses utilisateur en liste blanche, sessions existantes compatibles.
- Toutes les suites d'authentification passent, ainsi que les tests front (543/543) et les builds.
- Le seul échec (TECH-04) est préexistant et reproduit à l'identique sur HEAD.

Services actuellement démarrés pour la recette :
- backend `npm run start` (port 2026, vraie configuration, démarrage accepté) ;
- front `next dev` (port 3000, démarré par vous).

DEV-01.6d.3 n'est pas commencé.
