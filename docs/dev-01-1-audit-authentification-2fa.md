# DEV-01.1 — Audit préparatoire : authentification à deux facteurs obligatoire par e-mail

Date : 30 novembre 2026. Cabinet Bah-Leroux — Velarium.

**Nature du document : audit en lecture seule.** Aucun code applicatif, schéma Prisma, migration, fichier `.env`, `proxy.ts`, donnée Neon ou configuration n'a été modifié. Aucun appel à Brevo, aucune installation, aucun commit, aucun push, aucun changement de branche. Seul ce rapport a été créé.

Conventions :

- **[EXISTANT]** : comportement constaté dans le code actuel, avec preuve.
- **[ANOMALIE]** : écart ou risque constaté dans le code actuel.
- **[PROPOSITION]** : recommandation pour DEV-01.2 et suivants, non implémentée.
- Chemins relatifs au dépôt concerné : `api:` = `velarium_api`, `front:` = `velarium_front`.

---

## 1. État Git réel

### 1.1 Branches et HEAD

| Dépôt | Branche active | HEAD | Date / auteur | Suivi distant |
| --- | --- | --- | --- | --- |
| `velarium_api` | `BahLeroux5` | `8945e4d9a9831fc09ede1f72a1facb3d17553fee` « Before UI_UX » | 2026-11-26 17:30 UTC, yeoal | Aucune branche amont configurée (`git status -sb` → `## BahLeroux5`) ; `origin/BahLeroux5` et `upstream/BahLeroux5` existent |
| `velarium_front` | `BahLeroux6` | `d2954e3336bd7f8af1d7fb6908d8b1b7361b9a96` « UX1 » | 2026-11-27 10:11 UTC, yeoal | Aucune branche amont configurée ; `origin/BahLeroux6` et `upstream/BahLeroux6` existent |

Aucune remise (`git stash list` vide dans les deux dépôts).

### 1.2 Modifications locales préservées (non commitées)

**API** — 1 fichier :

- `M src/modules/finance/finance.service.ts` : correctif UI-02.2.1 (exclusion des contre-passations de la projection des dépenses de dossier, total zéro confirmé). Sans lien avec l'authentification. **Non touché.**

**Front** — 24 entrées, toutes issues du lot UI-02.2.1 (Codex) :

- 17 fichiers modifiés : `src/app/(layout-pages)/dossiers/**` (ArchiveDossierButton, DossierForm, DossierStatusSelect, DossiersPage, DossiersTable, DossierExpenses, DossierSecondarySections, LivrePaiements, modifier/page, [id]/page, actions, ArchivesWorkspace), `src/components/finance/ProvisionCancellationNote.tsx`, `tests/finance-f04-4b.cjs`, `tests/finance-f04-5b.cjs`, `tests/finance-f04-5d-3.cjs`, `tests/ui-01-4.cjs`.
- 7 fichiers non suivis : `docs/ui-02-1-recette-auth-navigation-dashboard.md`, `docs/ui-02-2-1-corrections-dossiers.md`, `src/app/(layout-pages)/dossiers/DossierActionConfirmation.tsx`, `src/app/(layout-pages)/dossiers/[id]/DossierProvisionDialog.tsx`, `src/components/patterns/dossier-search-select.tsx`, `tests/ui-02-2-1-backend.cjs`, `tests/ui-02-2-1-dossiers.cjs`.

Le nombre d'entrées `git status --short` du front est identique avant et après les contrôles (24) : aucun fichier modifié par l'audit.

**Point d'attention** : les travaux UI-02.2.1 ne sont pas commités. L'implémentation DEV-01.2 se ferait sur ces arbres de travail non propres ; une décision de commit préalable (hors de ce lot) est souhaitable pour isoler les diffs 2FA (§17, D-15).

### 1.3 Versions constatées (node_modules installés)

| Composant | Version |
| --- | --- |
| Node.js | 26.13.1 |
| @nestjs/core | 11.1.27 |
| @nestjs/jwt | 11.0.2 (jsonwebtoken 9.0.3) |
| @nestjs/passport / passport-jwt | 11.0.5 / 4.0.1 |
| bcryptjs | 2.4.3 |
| otplib (TOTP historique) | 12.0.1 |
| @prisma/client / prisma | 7.8.0 / 7.8.0 |
| TypeScript (API) | 5.9.3 |
| next | 16.1.6 |
| next-auth | **5.0.0-beta.31** (@auth/core 0.41.2) |
| react | 19.2.3 |

Aucune dépendance SDK Brevo : le transport existant utilise `fetch` natif (§7).

### 1.4 Contrôles réellement exécutés pendant l'audit

| Contrôle | Commande | Résultat constaté le 30/11/2026 |
| --- | --- | --- |
| TypeScript API production | `npx tsc --project tsconfig.build.json --noEmit --incremental false` | **Réussi**, code 0, aucun diagnostic |
| Tests backend (5 suites de la baseline) | `node --import tsx --test test/finance-f02-reserved-categories.test.ts test/finance-f03-idempotency.test.ts test/finance-f04-2-cancellation.test.ts test/finance-f04-4-payments.test.ts test/finance-f04-5-provisions.test.ts` | **65 réussis**, 0 échec, 0 ignoré |
| TypeScript front | `npx tsc --noEmit --incremental false` | **Réussi**, code 0 |
| Tests front | `node --test --test-reporter=tap tests/*.cjs` | **515 réussis**, 0 échec, 0 ignoré |

Non exécutés dans cet audit (aucun verdict revendiqué) : build Next.js, ESLint front et back, runners PostgreSQL jetables, `tsc` global API (échec préexistant documenté dans `front:docs/ui-02-2-1-corrections-dossiers.md:142`). Aucune des suites exécutées ne couvre l'authentification backend : il n'existe **aucun test node:test d'authentification côté API** (seuls `api:src/modules/auth/auth.controller.spec.ts` et `auth.service.spec.ts`, au format Jest, existent et n'ont pas été exécutés conformément à la consigne « pas de Jest »). Côté front, `tests/auth-02-4.cjs` et `tests/auth-02-4-1.cjs` font partie des 515.

### 1.5 Documents de référence auth / sécurité

API : `docs/auth-audit-01.md` (audit initial, §C « 2FA email » déjà proposé), `docs/auth-01-implementation.md` (credentialTag, limites de révocation), `docs/auth-02-1…auth-02-6-*.md` (invitations, outbox Brevo, gouvernance), `docs/security-dependencies-2026-10-27.md`.
Front : `docs/auth-02-4-implementation.md`, `docs/auth-02-4-1-frontend.md`, `docs/ui-02-0-preparation-recette.md`, `docs/ui-02-1-recette-auth-navigation-dashboard.md`, `docs/ui-02-2-1-corrections-dossiers.md`.

---

## 2. Architecture actuelle de l'authentification

### 2.1 Backend (NestJS)

| Élément | Preuve | Constat |
| --- | --- | --- |
| Préfixe global | `api:src/main.ts:11` | Toutes les routes sous `/api` |
| CORS | `api:src/main.ts:13-19` | Origines `velaruim.vercel.app`, `localhost:3000`, `127.0.0.1:3000`, sans `credentials` (Bearer uniquement) |
| Validation | `api:src/main.ts:22-27` | `whitelist`, `forbidNonWhitelisted`, `transform` |
| Guard global JWT | `api:src/app.module.ts:54` → `api:src/common/guards/jwt-auth.guard.ts:15-26` | **Toute route exige un JWT valide sauf `@Public()`** |
| Guard global rôles | `api:src/app.module.ts:55` → `api:src/common/guards/roles.guard.ts:13-25` | `@Roles(...)` comparé à `request.user.role` |
| Stratégie JWT | `api:src/modules/auth/jwt.strategy.ts:15-38` | Bearer depuis `Authorization` (l.18), expiration contrôlée (l.19), secret `JWT_SECRET` (l.20) ; `validate` relit `User` en base : existence, `active`, `credentialTag` (l.26-35) ; renvoie `{id,email,role}` (l.37) |
| Émission JWT | `api:src/modules/auth/auth.module.ts:15-18`, `auth.service.ts:183-190` | **Un seul jeton d'accès, durée 7 jours**, payload `{sub,email,role,credentialTag}` ; pas de `typ`, `aud`, `iss`, `sid`, `amr`, `jti` |
| Liaison identifiants | `api:src/modules/auth/auth-credentials.ts:6-14` | HMAC-SHA256(`JWT_SECRET`, `auth-credentials-v1`, userId, passwordHash) : tout changement de hash invalide tous les JWT |
| Refresh token | — | **Inexistant** (aucune route, aucun modèle) |
| Logout serveur | — | **Inexistant** : aucune route `/auth/logout`, aucun registre de sessions |
| Limitation | `api:src/modules/auth/auth-rate-limit.guard.ts:45-85` | Seaux **en mémoire du processus** (l.47-49), clé IP (pair TCP ou IP attestée signée, l.61-62) + identité (`body.email` ou `body.token`, l.64-65) |
| Garde financière | `api:src/common/guards/financial-data.guard.ts:9-17` | Relit `active` + permissions finance |

### 2.2 Routes d'authentification et routes publiques

| Méthode / chemin | Fichier:ligne | Garde / limite | Effet |
| --- | --- | --- | --- |
| POST `/api/auth/register` | `auth.controller.ts:20-24` | Public | 403 systématique (`auth.service.ts:32-34`) |
| POST `/api/auth/login` | `auth.controller.ts:26-34` | Public, `AuthRateLimitGuard` 30/IP, 10/identité par 5 min (l.31), `no-store` | **Délivre directement le JWT 7 j** |
| POST `/api/auth/forgot-password` | `auth.controller.ts:36-43` | Public, 10/IP, 3/identité par 15 min | 503 systématique (`auth.service.ts:98-101`) : récupération désactivée |
| POST `/api/auth/reset-password` | `auth.controller.ts:45-52` | Public, 20/IP, 5/identité par 15 min | Consomme atomiquement un `PasswordResetToken` (`auth.service.ts:103-131`) ; aucun jeton n'est plus émis |
| GET `/api/auth/me` | `auth.controller.ts:54-59` | JWT | Profil public (inclut `twoFactorEnabled`) |
| POST `/api/auth/change-password` | `auth.controller.ts:61-71` | JWT, 30/IP, 5/identité | Transaction `FOR UPDATE`, invalide les reset tokens (`auth.service.ts:75-96`) |
| POST `/api/auth/2fa/setup` | `auth.controller.ts:73-77` | JWT seul | Écrit un secret TOTP **en clair**, renvoie secret + QR (`auth.service.ts:137-153`) |
| POST `/api/auth/2fa/enable` | `auth.controller.ts:79-84` | JWT seul | `twoFactorEnabled=true` après un code TOTP (`auth.service.ts:155-172`) |
| POST `/api/auth/2fa/disable` | `auth.controller.ts:86-91` | **JWT seul, sans réauthentification** | Efface secret et drapeau (`auth.service.ts:174-181`) |
| POST `/api/invitations/activation/validate` | `invitations.controller.ts:45-48` | Public, 20/IP, 10/identité | Vérifie lien + secret provisoire ; **aucune session** |
| POST `/api/invitations/activation/complete` | `invitations.controller.ts:50-53` | Public, idem | Crée le `User` ; réponse `sessionIssued:false` (`invitations.service.ts:206`) |
| GET `/api/google-calendar/callback` | `google-calendar.controller.ts:42-43` | Public | Callback OAuth Google (state signé) ; **n'émet aucune session Velarium** |

Constat important : **il n'existe qu'un seul point d'émission d'un jeton applicatif, `AuthService.buildAuthResponse` (`auth.service.ts:183-190`), appelé uniquement par `login` (l.64).** `JwtService` n'est injecté nulle part ailleurs (recherche `JwtService|jwtService` sur `api:src`). Aucune route alternative (activation, Google, reset) n'émet de session. C'est un point très favorable : la 2FA peut être imposée en un seul endroit côté émission.

### 2.3 Statuts de compte

- Champ unique `User.active` (`api:prisma/schema.prisma:167`). Pas de statut « non activé » : un compte invité n'existe en `User` qu'après activation complète (`invitations.service.ts:197`, `active:true`).
- Désactivation / réactivation : `api:src/modules/users/user-administration.service.ts:68-87`, réservées au principal, transaction Serializable, événements `USER_DEACTIVATED` / `USER_REACTIVATED`.
- Contrôle d'activité : à la connexion (`auth.service.ts:60`) et **à chaque requête** (`jwt.strategy.ts:31`). Une désactivation coupe donc immédiatement l'accès API, mais **une réactivation rend à nouveau valides les JWT non expirés émis avant la désactivation** (limite déjà notée dans `api:docs/auth-01-implementation.md:63`).

### 2.4 Frontend (Next.js + Auth.js v5 beta)

| Élément | Preuve | Constat |
| --- | --- | --- |
| Configuration Auth.js | `front:src/auth.ts:19-77` | Stratégie `jwt`, `maxAge` 7 j (l.25), un provider `Credentials` email/mot de passe (l.27-56) |
| `authorize` | `front:src/auth.ts:32-55` | Appelle `POST /auth/login` côté serveur, stocke `accessToken` → `apiAccessToken` |
| Callback `jwt` | `front:src/auth.ts:60-67` | Copie `id`, `role`, `apiAccessToken` dans le cookie chiffré |
| Callback `session` | `front:src/auth.ts:68-75` | **Expose `apiAccessToken` dans l'objet session** (l.73) |
| `SessionProvider` client | `front:src/app/layout.tsx:61` ; `useSession` dans `front:src/lib/use-request-key.ts:38` | L'objet session (donc le bearer API) est lisible par le JavaScript du navigateur via `/api/auth/session` |
| Configuration edge | `front:src/auth.config.ts:13-82` | `authorized` : `/auth/activate` toujours public (l.51-53), `/auth/*` redirige vers `/dashboard` si connecté (l.55-71), le reste exige `auth.user` (l.77) |
| `proxy.ts` | `front:src/proxy.ts:37-46` | Traitement spécial `/auth/activate` (CSP nonce), sinon `auth` d'Auth.js ; matcher exclut `api`, `_next/*`, `favicon.ico` (l.45) |
| Layout protégé | `front:src/app/(layout-pages)/layout.tsx:56-60` | `auth()` puis `redirect('/auth/login')` si pas de `session.user` |
| Formulaire de connexion | `front:src/components/login-form.tsx:74-103` | `signIn("credentials", {email,password,redirect:false})` **côté client**, puis `router.push('/dashboard')` |
| Appels API authentifiés | `front:src/lib/api.ts:10-28`, `api-raw-authed.ts:11-62`, `client-import-proxy.ts:10,35`, `sanctions-auth.ts:12-20`, `dossier-history-access.ts:10` | Bearer lu dans `session.apiAccessToken` côté serveur ; 401 → `redirect('/api/session-expired')` |
| Session expirée | `front:src/app/api/session-expired/route.ts:7-9` | `GET` → `signOut` Auth.js (cookie seulement) |
| Déconnexion | `front:src/components/layout/user-menu.tsx:107`, `PasswordSettings.tsx:54` | `signOut` Auth.js : **le bearer API reste valide jusqu'à 7 jours** |
| Attestation IP | `front:src/lib/client-ip-attestation.ts:50-55` | Utilisée seulement par les Server Actions d'activation ; **pas par `authorize`** ; inactive sans `TRUSTED_CLIENT_IP_ATTESTATION_SECRET` + `TRUSTED_CLIENT_IP_HEADER` (absents de `front:.env.local`) |
| Page Sécurité | `front:src/app/(layout-pages)/compte/securite/page.tsx:13-33`, `TwoFactorSetup.tsx:20-128`, `actions.ts:46-91` | Carte « Configuration TOTP historique » avec mise en place et **bouton de désactivation** (`TwoFactorSetup.tsx:58`), message « aucun second facteur n'est exigé » (l.82, l.115) |
| Rôles & sécurité | `front:src/app/(layout-pages)/roles-securite/UsersTable.tsx:220,279` | Colonne « TOTP historique (non exigé) » |
| Pages auth annexes | `front:src/app/(no-layout-pages)/auth/` | `login`, `activate`, `forgot-password` (503 relayé), `reset-password`, `password-reset-success`, `register` (fermé), `verify-email` (message d'indisponibilité, `VerifyEmailForm.tsx:11-30`) |

Cookies : cookie de session Auth.js par défaut (JWE chiffré avec `AUTH_SECRET`, `HttpOnly`, `SameSite=Lax`, `Secure` en HTTPS). Aucun `cookies`/`updateAge` personnalisé (`front:src/auth.ts`, `auth.config.ts`). Aucun stockage du bearer en `localStorage` ; `sessionStorage` n'est utilisé que pour les intentions financières, liées à l'id utilisateur et non au jeton (`use-request-key.ts:30-33`).

---

## 3. Diagramme du parcours actuel

```mermaid
sequenceDiagram
    autonumber
    participant B as Navigateur
    participant N as Next.js (Auth.js)
    participant A as API NestJS
    participant DB as PostgreSQL (Neon)

    B->>N: POST /api/auth/callback/credentials (email, mot de passe) via signIn() client
    N->>A: POST /api/auth/login {email, password} (pas d'attestation IP)
    A->>A: AuthRateLimitGuard (mémoire : IP = serveur Next, identité = email)
    A->>DB: findLoginUser (exact puis canonique)
    A->>A: bcrypt.compare (hash factice si inconnu)
    alt inconnu / inactif / mot de passe faux
        A-->>N: 401 « Email ou mot de passe incorrect. »
        N-->>B: erreur CredentialsSignin
    else valide
        A->>A: jwtService.sign({sub,email,role,credentialTag}) — 7 jours
        A-->>N: 200 {accessToken, user}
        Note over A,N: SESSION PLEINEMENT AUTHENTIFIÉE CRÉÉE ICI<br/>(mot de passe seul, sans second facteur)
        N->>N: callback jwt : apiAccessToken dans le cookie JWE
        N-->>B: Set-Cookie authjs.session-token (7 j)
        B->>N: GET /dashboard
        N->>N: proxy.ts → authorized() → layout auth()
        N->>A: GET /api/... Authorization: Bearer apiAccessToken
        A->>A: JwtAuthGuard → JwtStrategy.validate (actif + credentialTag)
        A->>A: RolesGuard / FinancialDataGuard / permissions métier
        A-->>N: données protégées
    end
```

**Moment exact de création d'une session pleinement authentifiée** : `api:src/modules/auth/auth.service.ts:64` (`return this.buildAuthResponse(user)`), qui signe le JWT (l.187). Ce JWT est immédiatement utilisable par toutes les routes protégées. Le drapeau `twoFactorEnabled` n'est **jamais** lu par `login` ni par `JwtStrategy`.

---

## 4. Inventaire des fichiers concernés

### 4.1 Backend — à modifier en DEV-01.2+

| Fichier | Rôle actuel | Impact 2FA |
| --- | --- | --- |
| `src/modules/auth/auth.controller.ts` | Routes `/auth/*` | `login` modifié ; routes verify/resend/abandon/status/logout ajoutées ; routes `2fa/*` TOTP neutralisées (décision D-05) |
| `src/modules/auth/auth.service.ts` | Login, mot de passe, TOTP, émission JWT | `login` ne signe plus de JWT ; émission déplacée après OTP |
| `src/modules/auth/auth.module.ts` | `JwtModule` 7 j | Options de signature (claims `typ`/`aud`), import du service e-mail |
| `src/modules/auth/jwt.strategy.ts` | Validation bearer | Exiger les nouveaux claims + session (§12) |
| `src/modules/auth/auth-credentials.ts` | credentialTag, empreinte reset | Réutilisé ; HMAC OTP dans un module séparé |
| `src/modules/auth/auth-rate-limit.guard.ts` | Limitation mémoire | Identité extraite de `body.challenge` pour verify/resend |
| `src/modules/auth/dto/*` | DTO | Nouveaux DTO `VerifyLoginOtpDto`, `LoginChallengeDto` |
| `src/modules/auth/invitations/brevo-invitation.transport.ts` | Transport Brevo des invitations | Extraire le noyau HTTP réutilisable (§7) |
| `src/modules/auth/invitations/brevo-settings.ts` | Configuration Brevo | Réutilisé tel quel |
| `src/modules/users/user-administration.service.ts` | Désactivation | Révoquer sessions et challenges dans la même transaction |
| `prisma/schema.prisma` + migration | — | `LoginChallenge`, `AuthSession`, `AuthSecurityEvent` (§10) |

### 4.2 Backend — à relire mais a priori inchangés

`src/common/guards/jwt-auth.guard.ts`, `roles.guard.ts`, `financial-data.guard.ts`, `src/common/decorators/public.decorator.ts`, `current-user.decorator.ts`, `src/modules/auth/invitations/invitations.service.ts` (activation sans session), `invitation-delivery*.ts` (worker dormant), `src/modules/google-calendar/google-calendar.controller.ts`, `prisma/seed.ts`, `prisma/seed-user.ts`.

### 4.3 Frontend — à modifier / créer

| Fichier | Impact |
| --- | --- |
| `src/auth.ts` | Remplacer le provider mot de passe par un provider « OTP » ; retirer `apiAccessToken` de l'objet session (D-07) |
| `src/components/login-form.tsx` | Appel d'une Server Action de démarrage au lieu de `signIn` direct |
| `src/app/(no-layout-pages)/auth/login/actions.ts` (nouveau) | `startLogin`, cookie de challenge HttpOnly, attestation IP |
| `src/app/(no-layout-pages)/auth/verification/*` (nouveau) | Page, formulaire OTP, actions verify/resend/abandon |
| `src/components/auth/otp-input.tsx` (nouveau) | Saisie 6 chiffres accessible |
| `src/lib/api.ts`, `api-raw-authed.ts`, `client-import-proxy.ts`, `sanctions-auth.ts`, `dossier-history-access.ts`, `clients/import/page.tsx` | Lecture du bearer côté serveur sans l'exposer au client (si D-07 retenue) |
| `src/components/layout/user-menu.tsx`, `compte/securite/PasswordSettings.tsx`, `app/api/session-expired/route.ts` | Appel de la révocation serveur avant `signOut` |
| `src/app/(layout-pages)/compte/securite/page.tsx`, `TwoFactorSetup.tsx`, `actions.ts` | Carte « Vérification par e-mail obligatoire », retrait TOTP |
| `src/app/(layout-pages)/roles-securite/UsersTable.tsx`, `actions.ts` | Retrait / renommage de la colonne TOTP |
| `src/auth.config.ts` | Vérifier que `/auth/verification` reste accessible sans session (déjà couvert par `startsWith('/auth')`, l.55-71) |
| `src/proxy.ts` | **Non modifié dans ce lot.** À n'ajuster en DEV-01.x que si une CSP/no-store spécifique est décidée pour la page OTP (D-12) |

---

## 5. Analyse des sessions et tokens

1. **[EXISTANT] Jeton unique et long** : JWT HS256 de 7 jours (`auth.module.ts:17`), sans refresh, sans identifiant de session, sans `typ`/`aud`. Toute personne détenant une copie l'utilise pendant 7 jours.
2. **[EXISTANT] Révocation dérivée du mot de passe uniquement** : `credentialTag` (`auth-credentials.ts:6-14`) invalide tous les jetons sur changement/reset de mot de passe. Pas de révocation par session, par logout, ni par désactivation durable.
3. **[EXISTANT] Désactivation** : bloque à chaque requête (`jwt.strategy.ts:31`), mais la réactivation restaure les anciens jetons.
4. **[ANOMALIE] Logout local seulement** : `signOut` supprime le cookie Auth.js ; le bearer API reste valide (`user-menu.tsx:107`).
5. **[ANOMALIE] Bearer exposé au navigateur** : `session.apiAccessToken` (`auth.ts:73`) est renvoyé par `GET /api/auth/session` et lisible via `useSession` (`SessionProvider` monté dans `app/layout.tsx:61`). Une XSS récupérerait un bearer de 7 jours utilisable hors navigateur. Avec la 2FA, ce jeton post-OTP resterait la cible principale.
6. **[EXISTANT] Durées non alignées** : le cookie Auth.js est glissant (`maxAge` 7 j, renouvelé à l'usage), le bearer ne l'est pas ; l'API (401) reste l'autorité, ce qui force la reconnexion (`api.ts:23-25`).
7. **[EXISTANT] `JWT_SECRET` multi-usage** : signature JWT, credentialTag, tickets d'upload documents (`documents.service.ts:58-62`), d'upload finance (`finance-upload.ts:10-11`), d'import clients (`client-import.service.ts:37-40`) — avec séparation de domaine par préfixe, mais sans séparation de clé. **Ne pas y ajouter l'OTP** : secret dédié proposé (§10.3).
8. **Point de bascule unique** : seul `login` émet un JWT ; la 2FA peut donc être imposée sans toucher les autres modules.

**Risque de contournement si l'on « ajoute simplement une étape »** : si `login` continuait à renvoyer un `accessToken` (même marqué `pending`), `authorize` le stockerait et toutes les routes l'accepteraient, car `JwtStrategy` ne contrôle aucun claim d'étape. La seule conception sûre : **`login` ne renvoie plus jamais de JWT**, et `JwtStrategy` refuse tout JWT dépourvu de la preuve OTP (claims + session serveur).

---

## 6. Analyse du schéma Prisma

### 6.1 Modèles existants pertinents

| Modèle | Lignes `schema.prisma` | Constat |
| --- | --- | --- |
| `User` | 144-222 | `email @unique` (l.151) + index canonique manuel `User_email_canonical_key` (commentaire l.149-150) ; `passwordHash` ; `role` ; `twoFactorEnabled Boolean @default(false)` (l.159) ; `twoFactorSecret String?` **en clair** (l.161) ; `active` (l.167). Pas d'`emailVerifiedAt`, pas de `securityVersion`. |
| `PasswordResetToken` | 423-433 | `identifier`, `token @unique` (empreinte `sha256:`), `expires` ; plus alimenté (forgot = 503) |
| `UserInvitation` | 260-291 | Modèle de référence pour un secret à usage unique : `tokenHash @unique`, compteur `activationAttempts`, expirations, statut ; index partiel manuel « une PENDING par identité » (`migrations/20261119020000_add_canonical_identity_indexes/migration.sql:29`) |
| `InvitationDelivery` | 343-368 | Outbox chiffrée Brevo, statuts `PENDING/SUBMITTED/FAILED/UNKNOWN/EXPIRED` |
| `InvitationSecurityEvent` | 310-331 | Journal sécurité **du domaine invitations** ; `authorityVersion Int` obligatoire → inadapté aux événements de connexion |
| `ActivityLog` | 964-~985 | Fil d'activité métier ; `userId` obligatoire, `metadata Json` libre → inadapté (échecs anonymes, risque de données sensibles) |

Aucun modèle de session, de challenge, de refresh ni de journal de connexion n'existe. Les jetons Google (`GoogleCalendarConnection`) concernent l'OAuth Google, pas l'accès Velarium.

### 6.2 Conclusion

Un **modèle dédié aux challenges OTP est nécessaire** : aucun modèle existant ne porte expiration double, compteurs, génération de code et consommation unique pour la connexion. Un **modèle de session serveur** est recommandé pour la révocation (§12). Un **journal de sécurité d'authentification** dédié est recommandé.

Les propositions sont détaillées au §10. Le schéma n'a pas été modifié.

---

## 7. État de l'intégration Brevo

### 7.1 Existant

| Élément | Preuve | Constat |
| --- | --- | --- |
| Configuration | `api:src/modules/auth/invitations/brevo-settings.ts:12-39` | Endpoint figé `https://api.brevo.com/v3/smtp/email` (l.12, non configurable pour éviter l'exfiltration de clé) ; lecture et validation stricte de `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME`, `BREVO_HTTP_TIMEOUT_MS` (1-30 s, défaut 10 s), `INVITATION_EMAIL_TIMEZONE` ; erreur générique sans valeur |
| Transport | `brevo-invitation.transport.ts:65-106` | `fetch` natif, `redirect:'error'`, `AbortSignal.timeout`, en-tête `api-key`, `idempotencyKey`, tag `velarium-invitation` (l.82) ; ne journalise rien, ne lève pas pour les échecs attendus |
| Classification | `brevo-invitation.transport.ts:30-63` | Fonctions **pures et exportées** `classifyBrevoResponse` / `classifyBrevoNetworkError` → `SUBMITTED` / `NOT_SUBMITTED(retryable)` / `AMBIGUOUS` |
| Template | `invitation-email.template.ts` | Rendu HTML + texte des invitations (échappement) |
| Outbox + worker | `invitation-delivery-outbox.ts`, `invitation-delivery.processor.ts`, `invitation-delivery.worker.ts`, `invitation-delivery-worker.main.ts:15-20` | Processus **séparé**, dormant, démarré seulement si `INVITATION_DELIVERY_WORKER_ENABLED=true`, sondage 30 s par défaut (`invitation-settings.ts:33`) |
| Branchement | `invitation-delivery-worker.module.ts:15-18` | Le transport n'est fourni **que** par le module du worker, jamais par `AppModule` |

Pas de module « mail » transversal, pas de SDK, pas de file de messages externe. Les retries existent uniquement pour l'outbox des invitations (backoff exponentiel, jamais de renvoi sur résultat ambigu).

### 7.2 Variables d'environnement (noms uniquement)

`api:.env` contient, avec une valeur non vide : `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME`, `BREVO_HTTP_TIMEOUT_MS`, `INVITATION_EMAIL_TIMEZONE`, `INVITATION_DELIVERY_KEYRING`, `INVITATION_DELIVERY_ACTIVE_KEY_VERSION`, `INVITATION_DELIVERY_WORKER_ENABLED`, `WEB_URL`, `JWT_SECRET`, `DATABASE_URL` (hôte Neon).

Absentes de `api:.env` : `TRUSTED_CLIENT_IP_ATTESTATION_SECRET` (prévue par `.env.example`), et toute variable OTP (à créer : §10.3). `MAIL_PROVIDER` figure dans `.env.example` mais n'est lu par aucun code (**[ANOMALIE] P3**). `api:.env` l.22 contient une ligne de texte libre non préfixée par `#` (ignorée par dotenv, **P3**).

Absentes de `front:.env.local` : `TRUSTED_CLIENT_IP_ATTESTATION_SECRET`, `TRUSTED_CLIENT_IP_HEADER`.

### 7.3 Limites non vérifiables sans appel externe

- **Expéditeur vérifié** : la présence de `BREVO_SENDER_EMAIL` est constatée, sa vérification de domaine (SPF/DKIM/DMARC) dans Brevo **ne l'est pas** (appel externe interdit). Bloquant avant mise en production.
- **Validité de la clé API, crédits, quotas Brevo** : non vérifiés.
- Le format de `BREVO_API_KEY` est validé localement par `brevo-settings.ts:33` ; ce contrôle n'a pas été exécuté (lecture de valeur évitée).

### 7.4 Réutilisation pour l'OTP

- **Réutiliser** `BrevoSettings` et les fonctions de classification. **Ne pas créer** un second service d'envoi.
- **[PROPOSITION]** Extraire de `BrevoInvitationTransport` un client générique `BrevoTransactionalClient.send({to, subject, html, text, tags, idempotencyKey})` (corps actuel l.93-105), utilisé par le transport d'invitations (inchangé fonctionnellement) et par un `LoginOtpMailer` (template dédié `login-otp-email.template.ts`, tag `velarium-login-otp`).
- **Ne pas passer par l'outbox/worker** pour l'OTP : il est dormant, séparé, sonde toutes les 30 s ; un code de 5 minutes doit partir pendant la requête. Le code étant un secret court et invalidé au renvoi, il ne doit pas être chiffré/persisté pour retry. Envoi **synchrone après commit**, hors transaction, avec le timeout Brevo existant (10 s par défaut — à réduire éventuellement, D-09).
- Les tests automatisés injectent un transport simulé via un jeton d'injection (`LOGIN_OTP_TRANSPORT`), sur le modèle de `INVITATION_EMAIL_TRANSPORT` (`invitation-contracts.ts:52`).

---

## 8. Architecture cible proposée

### 8.1 Principes

1. **Un seul émetteur de jetons**, après OTP. `POST /auth/login` ne renvoie plus jamais de JWT.
2. **Le challenge n'est pas un JWT** : c'est un identifiant opaque aléatoire (32 octets, base64url), stocké en base sous empreinte. Il ne passe jamais par `Authorization`. `JwtStrategy` ne peut donc pas l'accepter, même par erreur.
3. **Imposé par le backend** : `JwtStrategy` exige `typ="access"`, `amr` contenant `otp`, un `sid` correspondant à une `AuthSession` non révoquée. Tout jeton antérieur au déploiement est rejeté.
4. **Aucune session Auth.js avant OTP** : le cookie de session n'est créé que par le provider OTP, après réponse positive de `verify`. Le challenge transite dans un cookie dédié HttpOnly de courte durée.
5. **Aucune exemption** : pas d'appareil de confiance, pas de bypass administratif, pas de session d'activation. La proposition antérieure d'« exception de session d'activation » (`api:docs/auth-audit-01.md`, §C ; `auth-02-2-delivery-and-session-proposals.md:29-31`) est **incompatible** avec la décision métier et doit être formellement abandonnée (D-01).
6. **Pas de compte technique impacté** (§12.5).

### 8.2 Composants backend proposés

- `LoginChallengeService` (création, renvoi, vérification, abandon, purge).
- `LoginOtpCrypto` (génération `crypto.randomInt(0, 1_000_000)`, HMAC, comparaison `timingSafeEqual`, empreinte du handle).
- `LoginOtpMailer` (template + client Brevo commun ; transport simulé en test).
- `AuthSessionService` (création atomique, révocation par session / par utilisateur).
- `AuthSecurityEventService` (journal sans secret).
- `JwtStrategy` durci.

---

## 9. Diagramme du nouveau parcours

```mermaid
sequenceDiagram
    autonumber
    participant B as Navigateur
    participant N as Next.js
    participant A as API NestJS
    participant DB as PostgreSQL
    participant M as Brevo

    B->>N: Server Action startLogin(email, mot de passe)
    N->>A: POST /api/auth/login (+ attestation IP signée)
    A->>DB: utilisateur, bcrypt, actif
    alt invalide / inactif
        A-->>N: 401 INVALID_CREDENTIALS (inchangé)
    else valide
        A->>DB: TX : verrou User, quotas, PENDING précédents → REVOKED(SUPERSEDED), INSERT LoginChallenge (codeHmac, génération 1), événement
        A->>M: envoi OTP (après commit, hors transaction)
        alt envoi certainement refusé / config absente
            A->>DB: challenge → REVOKED(DELIVERY_FAILED)
            A-->>N: 503 OTP_DELIVERY_UNAVAILABLE
        else accepté ou ambigu
            A-->>N: 200 {status:OTP_REQUIRED, challenge, maskedEmail, échéances}
            Note over A,N: AUCUN JWT, AUCUNE SESSION
            N-->>B: Set-Cookie velarium-login-challenge (HttpOnly, SameSite=Strict, 15 min) puis /auth/verification
        end
    end
    B->>N: saisie du code → signIn("otp") / Server Action
    N->>A: POST /api/auth/login/verify {challenge (cookie), code}
    A->>DB: TX : SELECT challenge FOR UPDATE, états, HMAC à temps constant
    alt code faux
        A->>DB: attempts+1 (LOCKED si 5) — commit puis erreur
        A-->>N: 400 OTP_INVALID {attemptsRemaining}
    else code correct
        A->>DB: CONSUMED, verrou User : actif + credentialTag inchangé, INSERT AuthSession, événement
        A-->>N: 200 {accessToken(sid, amr:[pwd,otp], typ:access), user}
        N-->>B: cookie de session Auth.js créé MAINTENANT ; cookie challenge supprimé
    end
    B->>N: /dashboard
    N->>A: Bearer → JwtStrategy : claims + AuthSession active + actif + credentialTag
    A-->>N: ressources selon permissions existantes (inchangées)
```

---

## 10. Proposition de modèle de données (non appliquée)

### 10.1 `LoginChallenge`

```prisma
enum LoginChallengeStatus {
  PENDING
  CONSUMED
  LOCKED     // tentatives épuisées
  EXPIRED    // matérialisé par la purge ou à la lecture
  REVOKED    // remplacé, abandonné, échec d'envoi, compte désactivé, identifiants changés
}

enum LoginChallengeEndReason {
  VERIFIED
  ATTEMPTS_EXHAUSTED
  EXPIRED
  SUPERSEDED
  ABANDONED
  DELIVERY_FAILED
  ACCOUNT_INACTIVE
  CREDENTIALS_CHANGED
}

enum LoginOtpDeliveryStatus {
  PENDING
  SUBMITTED
  FAILED
  UNKNOWN
}

model LoginChallenge {
  id               String   @id @default(cuid())
  userId           String
  user             User     @relation("UserLoginChallenges", fields: [userId], references: [id], onDelete: Restrict)
  // SHA-256 séparé par domaine du handle opaque remis au client ; le handle n'est jamais stocké.
  handleHash       String   @unique @db.VarChar(64)
  // HMAC-SHA256 hex du code courant ; liée à id, userId, génération et version de clé.
  codeHmac         String   @db.VarChar(64)
  codeKeyVersion   Int
  generation       Int      @default(1)            // +1 à chaque renvoi ; invalide l'ancien code
  // credentialTag au moment de la création : refus si le mot de passe change pendant le challenge.
  credentialTag    String   @db.VarChar(64)
  status           LoginChallengeStatus @default(PENDING)
  endReason        LoginChallengeEndReason?
  attempts         Int      @default(0)            // global au challenge, jamais remis à zéro
  resendCount      Int      @default(0)
  codeExpiresAt    DateTime                        // min(envoi + 5 min, expiresAt)
  expiresAt        DateTime                        // création + 15 min (absolue)
  lastSentAt       DateTime
  deliveryStatus   LoginOtpDeliveryStatus @default(PENDING)
  deliveryKey      String   @db.Uuid                // clé d'idempotence Brevo, renouvelée par génération
  providerMessageId String? @db.VarChar(255)
  lastDeliveryCode String?  @db.VarChar(64)         // code d'erreur contrôlé, jamais le corps Brevo
  clientIpHmac     String?  @db.VarChar(64)         // HMAC de l'IP (quotas/forensic), jamais l'IP brute
  createdAt        DateTime @default(now())
  updatedAt        DateTime @updatedAt
  consumedAt       DateTime?
  endedAt          DateTime?
  session          AuthSession?

  @@index([userId, createdAt])
  @@index([status, expiresAt])
  @@index([clientIpHmac, createdAt])
}
```

SQL manuel complémentaire (même technique que `UserInvitation_one_pending_per_email`) :

```sql
-- Proposition non exécutée.
CREATE UNIQUE INDEX "LoginChallenge_one_pending_per_user" ON "LoginChallenge" ("userId") WHERE "status" = 'PENDING';
ALTER TABLE "LoginChallenge" ADD CONSTRAINT "LoginChallenge_counters_chk"
  CHECK ("attempts" >= 0 AND "attempts" <= 5 AND "resendCount" >= 0 AND "resendCount" <= 3 AND "generation" >= 1);
ALTER TABLE "LoginChallenge" ADD CONSTRAINT "LoginChallenge_dates_chk"
  CHECK ("codeExpiresAt" <= "expiresAt" AND "expiresAt" > "createdAt");
ALTER TABLE "LoginChallenge" ADD CONSTRAINT "LoginChallenge_end_chk"
  CHECK (("status" = 'PENDING') = ("endedAt" IS NULL) AND ("status" = 'CONSUMED') = ("consumedAt" IS NOT NULL));
```

Couverture des exigences :

| Exigence | Champ / mécanisme |
| --- | --- |
| Rattachement utilisateur | `userId` (Restrict : jamais de suppression en cascade) |
| Référence imprévisible | handle 256 bits côté client ; `handleHash` en base |
| Empreinte OTP | `codeHmac` + `codeKeyVersion` |
| Expiration du code / absolue | `codeExpiresAt` / `expiresAt` |
| Tentatives / renvois / délai | `attempts`, `resendCount`, `lastSentAt` |
| Invalidation des anciens codes | `generation` incluse dans le HMAC, `codeHmac` remplacé |
| Consommation atomique et unique | transition conditionnelle `PENDING → CONSUMED` sous `FOR UPDATE` + `AuthSession.challengeId @unique` |
| Révocation | `status=REVOKED` + `endReason` |
| Nettoyage | index `(status, expiresAt)` ; purge des lignes terminées au-delà d'une rétention (D-10) |

### 10.2 `AuthSession` (révocation serveur)

```prisma
enum AuthSessionRevocationReason {
  LOGOUT
  PASSWORD_CHANGED
  ACCOUNT_DEACTIVATED
  ADMIN_REVOKED
  SECURITY_DEPLOYMENT
}

model AuthSession {
  id            String   @id @default(cuid())   // = claim "sid"
  userId        String
  user          User     @relation("UserAuthSessions", fields: [userId], references: [id], onDelete: Restrict)
  challengeId   String   @unique                // preuve OTP consommée : une session par challenge
  challenge     LoginChallenge @relation(fields: [challengeId], references: [id], onDelete: Restrict)
  createdAt     DateTime @default(now())
  expiresAt     DateTime                        // = exp du JWT
  revokedAt     DateTime?
  revokedReason AuthSessionRevocationReason?

  @@index([userId, revokedAt])
  @@index([expiresAt])
}
```

`JwtStrategy.validate` lit déjà `User` à chaque requête (`jwt.strategy.ts:26-29`) ; la session peut être lue dans la même requête Prisma (`findFirst` session avec `include user`) : **une seule requête** au lieu d'une aujourd'hui.

### 10.3 Secret OTP et séparation cryptographique

- Nouvelle variable **`AUTH_OTP_HMAC_KEYRING`** (format inspiré de `INVITATION_DELIVERY_KEYRING` : `1:<64 hex>`) + **`AUTH_OTP_ACTIVE_KEY_VERSION`**. Refus au démarrage de la fonctionnalité si absente, invalide, nulle, ou égale à `JWT_SECRET`, à une clé d'invitation ou à `GOOGLE_TOKEN_ENCRYPTION_KEY` (même logique que `invitation-delivery-crypto.ts:48-55`).
- Code : `crypto.randomInt(0, 1_000_000)`, zéro-padding à 6 chiffres.
- `codeHmac = HMAC-SHA256(key[v], "velarium.login-otp.v1\0" + challengeId + "\0" + userId + "\0" + generation + "\0" + code)`.
- Handle : `randomBytes(32).toString('base64url')` ; `handleHash = SHA-256("velarium.login-challenge.v1." + handle)` (le handle a 256 bits d'entropie : un hachage non salé suffit, comme `resetTokenFingerprint`).
- Comparaison : `timingSafeEqual` sur buffers de longueur fixe.
- `clientIpHmac` : HMAC avec une clé dérivée séparée (`HKDF(key, "ip-v1")`) pour ne pas stocker d'IP brute.
- Le code n'est **jamais** journalisé, renvoyé, persisté en clair, ni placé dans une URL. Il n'existe qu'en mémoire entre génération et envoi.

Justification du HMAC (et non SHA-256) : l'espace de 10⁶ codes se parcourt instantanément ; sans clé hors base, une fuite de la table révélerait les codes actifs.

### 10.4 Concurrence

| Scénario | Mécanisme | Résultat attendu |
| --- | --- | --- |
| Deux `verify` simultanés, bon code | `SELECT … FOR UPDATE` sur le challenge ; transition conditionnelle ; `AuthSession.challengeId @unique` en garde-fou | Une seule session ; le second voit `CONSUMED` → 410 |
| Deux `verify` simultanés, codes faux | Sérialisés par le verrou ; chaque échec incrémente `attempts` | Pas de dépassement de 5 (CHECK SQL en défense) |
| `verify` concurrent d'un `resend` | Même verrou de ligne | Le code vérifié est celui de la génération courante à l'instant du verrou |
| Deux `resend` simultanés | Verrou + contrôle `lastSentAt + 60 s` | Un seul renvoi ; l'autre 429 |
| Deux `login` simultanés du même compte | Verrou `User` `FOR UPDATE` + index unique partiel | Un seul PENDING ; l'autre est révoqué (`SUPERSEDED`) ou échoue en 409 contrôlé |
| `verify` pendant une désactivation | `verify` prend `FOR SHARE` sur `User` ; la désactivation prend `FOR UPDATE` (`user-administration.service.ts:37`) et révoque challenges/sessions | Soit la session est créée puis révoquée par la désactivation, soit `verify` voit `active=false` |
| Échec à compter | Échec : incrément **commité**, erreur levée **après commit** (motif déjà utilisé, `invitations.service.ts:204-205`) | Un échec n'est jamais annulé par rollback |

Isolation : `ReadCommitted` + verrous explicites suffit ; `Serializable` (comme `invitationTransaction`) est possible mais oblige à gérer P2034 → 409.

---

## 11. Proposition de contrat API

Conventions observées et reprises : préfixe `/api`, `@Public()` + `AuthRateLimitGuard`/`@AuthRateLimit`, `@HttpCode(200)` sur les POST non créateurs, `Cache-Control: private, no-store`, erreurs Nest `{statusCode, message}` avec champ `code` métier optionnel lu par `ApiError` (`front:src/lib/api-client.ts:145`, ex. `api:src/modules/finance/finance-cancellation.service.ts:276`). Chemins regroupés sous `/auth/login/*` pour adapter la route existante plutôt que d'en créer une parallèle.

### 11.1 `POST /api/auth/login` (adaptée)

| Rubrique | Contenu |
| --- | --- |
| DTO | `LoginDto` inchangé (`dto/login.dto.ts`) |
| Guards | `@Public`, `AuthRateLimitGuard` (30/IP, 10/identité par 5 min — existant) |
| Réponse 200 | `{ status: "OTP_REQUIRED", challenge: "<43 car. base64url>", maskedEmail: "a•••@g•••.com", codeExpiresAt, expiresAt, resendAvailableAt, resendsRemaining: 3, attemptsRemaining: 5 }` — **jamais d'`accessToken`** |
| Erreurs | 401 `INVALID_CREDENTIALS` (inconnu, inactif, mot de passe faux : message identique à l'actuel) ; 429 (garde existante, `Retry-After`) ; 429 `OTP_CHALLENGE_QUOTA` (quota par compte en base) ; 503 `OTP_DELIVERY_UNAVAILABLE` (config Brevo/clé OTP absente ou refus certain) ; 503 `AUTH_UNAVAILABLE` (secret JWT absent) |
| Base | TX : `User FOR UPDATE`, quotas, PENDING précédents → `REVOKED/SUPERSEDED`, insertion challenge, événement `OTP_CHALLENGE_CREATED` ; après commit : envoi, mise à jour `deliveryStatus` |
| Sessions | Aucune |
| Concurrence | Index unique partiel + verrou utilisateur |

Ordre recommandé : vérifier la configuration Brevo et la clé OTP **avant** bcrypt/écriture pour échouer fermé sans créer de challenge orphelin.

### 11.2 `POST /api/auth/login/verify`

| Rubrique | Contenu |
| --- | --- |
| DTO | `VerifyLoginOtpDto { challenge: string /^[A-Za-z0-9_-]{43}$/ ; code: string /^\d{6}$/ }` |
| Guards | `@Public`, `AuthRateLimitGuard` action `login-otp-verify` (ex. 30/IP, 10/challenge par 5 min) ; l'identité du seau doit lire `body.challenge` (adaptation de `auth-rate-limit.guard.ts:64-65`) |
| Réponse 200 | Identique à l'actuelle réponse de login : `{ accessToken, user }` (contrat `authorize` préservé), JWT `{sub, sid, typ:"access", amr:["pwd","otp"], credentialTag, email, role}` |
| Erreurs | 400 `OTP_INVALID` `{attemptsRemaining}` ; 400 `OTP_CODE_EXPIRED` (challenge encore vivant → renvoi possible) ; 429 `OTP_ATTEMPTS_EXHAUSTED` (challenge `LOCKED`) ; 410 `OTP_CHALLENGE_CLOSED` (inconnu, consommé, révoqué, expiré — réponse uniforme) ; 401 `OTP_CHALLENGE_REJECTED` (compte désactivé ou identifiants changés : challenge révoqué) |
| Base | Échec : `attempts+1` (+ `LOCKED`) commité ; succès : `CONSUMED`, `AuthSession` créée, événement `OTP_VERIFIED` |
| Sessions | **Seul point de création d'une session** |
| Concurrence | §10.4 |

### 11.3 `POST /api/auth/login/resend`

| Rubrique | Contenu |
| --- | --- |
| DTO | `LoginChallengeDto { challenge }` |
| Guards | `@Public`, `AuthRateLimitGuard` action `login-otp-resend` (ex. 10/IP, 4/challenge par 15 min) |
| Réponse 200 | `{ codeExpiresAt, resendAvailableAt, resendsRemaining, attemptsRemaining }` |
| Erreurs | 429 `OTP_RESEND_TOO_EARLY` + `Retry-After` ; 429 `OTP_RESEND_LIMIT` ; 410 `OTP_CHALLENGE_CLOSED` ; 503 `OTP_DELIVERY_UNAVAILABLE` |
| Base | TX `FOR UPDATE` : `generation+1`, nouveau `codeHmac`, nouvelle `deliveryKey`, `codeExpiresAt = min(now+5 min, expiresAt)`, `lastSentAt`, `resendCount+1` ; **`attempts` inchangé** ; envoi après commit |
| Sessions | Aucune |

### 11.4 `POST /api/auth/login/abandon`

DTO `{ challenge }` ; `@Public`, limité ; **204 toujours** (idempotent, aucun oracle) ; `PENDING → REVOKED/ABANDONED`. Appelé par « Retour à la connexion ».

### 11.5 `POST /api/auth/login/status` (rafraîchissement de la page OTP)

DTO `{ challenge }` ; `@Public`, limité ; 200 `{ maskedEmail, codeExpiresAt, expiresAt, resendAvailableAt, resendsRemaining, attemptsRemaining }` ; 410 `OTP_CHALLENGE_CLOSED`. Lecture seule. POST (et non GET) pour ne pas mettre le handle dans une URL.

### 11.6 `POST /api/auth/logout` (nouvelle)

JWT requis ; 204 ; révoque l'`AuthSession` du `sid` courant (`LOGOUT`). Corrige l'anomalie « logout local seulement ».

### 11.7 Routes TOTP historiques

`POST /api/auth/2fa/setup|enable|disable` : **proposition** de les fermer (403 explicite, comme `users.controller.ts:62-71` l'a fait pour la création directe) et de retirer l'UI, sans effacer les colonnes (D-05). `disable` sans réauthentification contredit la règle « aucune désactivation individuelle ».

---

## 12. Stratégie de sécurité et de révocation

### 12.1 Règle backend

`JwtStrategy.validate` refuse tout jeton si : `typ !== "access"`, `amr` n'inclut pas `"otp"`, `sid` absent, session introuvable / révoquée / expirée / d'un autre utilisateur, utilisateur inactif, `credentialTag` invalide. Le contrôle est global (guard `APP_GUARD`) : **aucune ressource (dossiers, clients, documents, finances…) n'est accessible sans OTP**, sans toucher aux permissions métier.

### 12.2 Déploiement sans contournement par les anciennes sessions

1. Appliquer la migration (tables vides, aucune modification de `User` nécessaire).
2. Configurer `AUTH_OTP_HMAC_KEYRING`, vérifier l'expéditeur Brevo.
3. Déployer API et front **ensemble** (le contrat `login` change).
4. Effet automatique : tous les JWT existants n'ont ni `sid` ni `amr` → 401 → `/api/session-expired` → reconnexion avec OTP. Aucun mode de compatibilité.
5. **Recommandé** : faire tourner `AUTH_SECRET` du front au déploiement pour invalider d'un coup tous les cookies Auth.js (sinon chaque utilisateur passe une fois par le 401).
6. Ne pas mélanger anciennes et nouvelles instances API (un ancien code accepterait encore les jetons sans `sid`).

### 12.3 Révocations

| Événement | Effet proposé |
| --- | --- |
| Logout | Révocation du `sid` (`/auth/logout`) puis `signOut` |
| Changement / reset de mot de passe | `credentialTag` invalide déjà tout ; en plus, révoquer sessions et challenges PENDING dans la transaction existante (`auth.service.ts:87-93`, `116-128`) |
| Désactivation | Dans `user-administration.service.ts:68-77`, même transaction : sessions `ACCOUNT_DEACTIVATED`, challenges `REVOKED/ACCOUNT_INACTIVE`. Corrige la réactivation qui réveillait d'anciens jetons |
| Réactivation | Aucune session restaurée |

### 12.4 Limitation et anti-spam

- Garde existante (mémoire, par processus) pour IP et identité.
- **Quotas persistants par compte** (en base, résistants au redémarrage) : par exemple 5 challenges / 15 min et 20 / 24 h ; au plus 4 e-mails par challenge (1 + 3 renvois). Borne de devinette : 5 essais × 20 challenges/jour = 100 essais/jour ≈ 10⁻⁴ de probabilité, et chaque challenge exige le mot de passe.
- **Ajustement indispensable** : la limite IP n'a de sens que si l'IP réelle parvient à l'API. Aujourd'hui `authorize` appelle `/auth/login` sans attestation et les secrets d'attestation sont absents des deux `.env` : **tous les utilisateurs partagent le seau IP du serveur Next.js** (30 connexions/5 min pour tout le cabinet). Le démarrage du login doit passer par une Server Action qui ajoute `clientIpAttestationHeaders` (existant), et `TRUSTED_CLIENT_IP_ATTESTATION_SECRET` + `TRUSTED_CLIENT_IP_HEADER` doivent être configurés (D-08).
- Pas de verrouillage durable du compte : seul le challenge se verrouille.

### 12.5 Comptes techniques et intégrations

Inventaire : rôles `Role` tous humains (`schema.prisma:1263-1277`) ; aucun compte de service, clé d'API entrante ou webhook authentifié par JWT (recherche `api-key|webhook|service-account` : seuls Brevo sortant et l'idempotence finance). Mécanismes non humains :

- Worker d'invitations : processus séparé, accès Prisma direct, **aucun JWT** → non impacté.
- Callback Google OAuth : `@Public`, state signé, n'émet pas de session → non impacté ; la route `connect` exige un utilisateur connecté (donc post-OTP).
- Activation d'invitation : `@Public`, `sessionIssued:false` → l'utilisateur doit ensuite se connecter **avec OTP**. Aucun contournement.
- Routes API du front (`/api/recus/*`, `/api/clients/import/*`, `/api/suivi-sanctions/*`) : relaient le bearer de la session utilisateur → protégées par la nouvelle validation.
- Seeds (`prisma/seed.ts:22-24`, `seed-user.ts:27-29`) : écrivent directement en base ; les comptes créés devront passer l'OTP.

Conclusion : **aucun mécanisme technique ne repose sur `/auth/login`**, la 2FA n'en casse aucun.

### 12.6 Cas particuliers

| Cas | Comportement recommandé |
| --- | --- |
| Mot de passe incorrect | 401 générique inchangé ; aucun challenge, aucun e-mail |
| Compte désactivé | 401 générique identique (pas de divulgation) ; aucun e-mail |
| Compte non activé | N'existe pas en `User` → même 401 |
| E-mail indisponible / non vérifié | Aucun `emailVerifiedAt` ; l'adresse d'un compte issu d'invitation est prouvée par l'activation ; les comptes antérieurs (seed) la prouvent à leur premier OTP. Adresse rejetée par `isSimpleEmail` (`brevo-settings.ts:19-20`) → 503 `OTP_DELIVERY_UNAVAILABLE`, aucune session |
| Échec / timeout Brevo | Refus certain ou config absente → challenge révoqué, 503. Résultat ambigu (timeout, 5xx) → challenge conservé (`deliveryStatus=UNKNOWN`), réponse normale, renvoi possible après 60 s. Jamais de session de secours |
| OTP incorrect | 400 + tentatives restantes ; 5ᵉ échec → `LOCKED` |
| OTP expiré (code) | 400 `OTP_CODE_EXPIRED` ; renvoi possible si challenge vivant |
| OTP déjà utilisé | 410 (challenge `CONSUMED`) |
| Challenge expiré (15 min) | 410 ; retour à la connexion |
| Tentatives max | 429 ; nouveau login requis (compte non verrouillé) |
| Renvoi prématuré | 429 + `Retry-After` |
| Connexions simultanées | Un seul PENDING par compte : le plus récent remplace le précédent |
| Rafraîchissement page OTP | Cookie HttpOnly conservé → `/auth/login/status` restaure l'écran |
| Fermeture du navigateur | Cookie de session de navigateur (sans `Max-Age` long) ou 15 min max ; le challenge expire seul |
| Déconnexion pendant le challenge | « Retour à la connexion » → `abandon` + suppression du cookie |
| Désactivation pendant le challenge | Challenge révoqué dans la transaction de désactivation ; `verify` → 401 `OTP_CHALLENGE_REJECTED` |
| Changement de mot de passe pendant le challenge | `credentialTag` du challenge ≠ courant → refus et révocation |
| Activation d'un nouveau compte | Pas de session émise (existant) ; première connexion = OTP |
| Réinitialisation du mot de passe | Route actuellement inopérante (forgot = 503) ; si réactivée, ne délivre aucune session et la connexion suivante exige l'OTP. Attention : reset et OTP via la même boîte = un seul facteur réel si la boîte est compromise (limite assumée, `auth-audit-01.md` §C) |
| Sessions ouvertes avant déploiement | Rejetées (§12.2) |
| Perte d'accès à la messagerie | **Aucune connexion sans OTP.** Il n'existe aujourd'hui **aucune route de modification d'e-mail** (`update-user-profile.dto.ts:7-10` : `name` seulement). Procédure à décider (D-04) : modification d'adresse par le principal, tracée, révoquant sessions et challenges, sans connexion directe ni code de secours |

---

## 13. Risques et anomalies détectés

| ID | Priorité | Constat | Preuve | Traitement |
| --- | --- | --- | --- | --- |
| R-01 | **P0** | La connexion délivre une session complète au mot de passe seul ; la 2FA n'existe pas au login | `auth.service.ts:55-65`, `jwt.strategy.ts:24-38` | Objet de DEV-01 |
| R-02 | **P0** | Tout JWT existant (7 j) resterait valide après ajout d'une étape OTP si `JwtStrategy` n'exige pas de preuve | `auth.module.ts:17`, `jwt.strategy.ts:31` | §12.1-12.2 |
| R-03 | **P0** | Le provider Credentials email/mot de passe créerait une session si `login` renvoyait encore un jeton | `front:src/auth.ts:32-55` | Retirer ce provider ; `login` sans jeton |
| R-04 | P1 | Bearer API exposé au JavaScript du navigateur via la session Auth.js | `front:src/auth.ts:73`, `app/layout.tsx:61` | D-07 |
| R-05 | P1 | Logout sans révocation serveur ; réactivation réveillant d'anciens jetons | `user-menu.tsx:107`, `user-administration.service.ts:79-87` | `AuthSession` |
| R-06 | P1 | Limitation IP inopérante : IP = serveur Next pour tous (pas d'attestation au login, secrets absents) ; seaux en mémoire perdus au redémarrage, non partagés entre instances | `auth.ts:38-41`, `auth-rate-limit.guard.ts:47-62`, `.env` | Quotas persistants + attestation (D-08) |
| R-07 | P1 | TOTP historique : secret en clair, `disable` sans réauthentification, badge « activé » trompeur | `schema.prisma:161`, `auth.service.ts:137-181`, `TwoFactorSetup.tsx:58` | D-05 |
| R-08 | P1 | Expéditeur Brevo non vérifiable sans appel externe ; une panne Brevo bloque toutes les connexions | §7.3 | Vérification préalable ; supervision |
| R-09 | P2 | `JWT_SECRET` réutilisé pour 5 usages (séparation de domaine mais pas de clé) | §5 point 7 | Ne pas étendre ; clé OTP dédiée |
| R-10 | P2 | Aucun journal des événements de connexion | `ActivityLog` (`schema.prisma:964+`) inadapté | `AuthSecurityEvent` |
| R-11 | P2 | Pas de route de changement d'e-mail ; perte de messagerie = blocage | `update-user-profile.dto.ts` | D-04 |
| R-12 | P2 | Travaux UI-02.2.1 non commités dans les deux dépôts | §1.2 | D-15 |
| R-13 | P2 | Aucun test d'authentification backend exécutable sans Jest | §1.4 | §16 |
| R-14 | P3 | `GET /api/session-expired` déconnecte par simple navigation (CSRF de déconnexion) | `session-expired/route.ts:7-9` | Faible impact ; à revoir avec logout |
| R-15 | P3 | `MAIL_PROVIDER` documenté mais inutilisé ; ligne non commentée dans `api:.env` (l.22) | §7.2 | Nettoyage de configuration |
| R-16 | P3 | `apiFetch` journalise chaque URL appelée (`[Velarium API]`) | `front:src/lib/api-client.ts:78-81` | Sans risque OTP si le code reste dans le corps ; ne jamais mettre de handle en URL |
| R-17 | P3 | Phishing en temps réel / relais : limite inhérente de l'OTP e-mail | `auth-audit-01.md` §C | Assumé par la décision métier |

Risques spécifiques vérifiés : appel direct API (couvert par R-01/R-02), refresh token (inexistant, rien à contourner), rejeu OTP (consommation unique), énumération (aucun e-mail ni message différent avant validation du mot de passe), fixation de session (aucune session pré-OTP ; cookie Auth.js créé seulement après `verify`), CSRF (POST JSON depuis Server Actions protégées par Next ; cookie challenge `SameSite=Strict`), XSS (R-04), journalisation (aucun code/handle/IP brute), disponibilité (R-08).

---

## 14. Plan d'implémentation backend (proposé)

| Lot | Contenu | Prérequis |
| --- | --- | --- |
| DEV-01.2 | Migration `LoginChallenge`, `AuthSession`, `AuthSecurityEvent` + SQL manuel ; validation locale sur PostgreSQL jetable (runner existant) ; **aucune application Neon** sans autorisation | Validation de ce rapport |
| DEV-01.3 | `LoginOtpCrypto`, configuration du trousseau OTP ; extraction `BrevoTransactionalClient` sans changement de comportement des invitations ; `LoginOtpMailer` + template ; transport simulé | DEV-01.2 |
| DEV-01.4 | `LoginChallengeService` (create/verify/resend/abandon/status/purge), DTO, routes, adaptation de la garde de limitation | DEV-01.3 |
| DEV-01.5 | `AuthSessionService`, durcissement `JwtStrategy`, `/auth/logout`, révocations dans change/reset/désactivation ; fermeture des routes TOTP | DEV-01.4 |
| DEV-01.6 | Journal de sécurité, purge (commande ou tâche explicite), documentation runbook de déploiement | DEV-01.5 |

Contraintes : pas de modification des permissions métier, des modules finance, ni de `proxy.ts` sans décision explicite.

## 15. Plan d'implémentation frontend (proposé)

1. **Server Action `startLogin`** (`auth/login/actions.ts`) : appelle `/auth/login` avec attestation IP, pose le cookie `velarium-login-challenge` (`HttpOnly`, `Secure` en production, `SameSite=Strict`, `Path=/`, durée ≤ 15 min), renvoie seulement l'état d'affichage, redirige vers `/auth/verification`. Le handle n'est jamais rendu au JavaScript client.
2. **Provider Auth.js `otp`** remplaçant le provider email/mot de passe : `authorize` lit le cookie de challenge depuis la requête et le code depuis les credentials, appelle `/auth/login/verify`, renvoie l'utilisateur + bearer. Erreurs typées via `CredentialsSignin` personnalisé (`code`) pour afficher tentatives restantes. Comportement exact de `signIn` serveur/client et suppression du cookie à valider sur next-auth 5.0.0-beta.31 lors de l'implémentation.
3. **Page `/auth/verification`** (`AuthLayout` existant, logo officiel, fond clair, bleu `#051B6D`) : redirection vers `/auth/login` si cookie absent ; état restauré par `status` ; `OtpInput` 6 cases (`inputMode="numeric"`, `autoComplete="one-time-code"`, `aria-label` par case, groupe annoncé, collage du code complet, navigation clavier, soumission automatique optionnelle) ; e-mail masqué ; compte à rebours de renvoi (`aria-live="polite"`) ; états de chargement ; erreurs (`Alert` existant) ; lien « Retour à la connexion » → `abandon` + suppression du cookie.
4. **Logout** : Server Action appelant `/auth/logout` puis `signOut` (menu utilisateur, changement de mot de passe, session expirée).
5. **Sécurité du compte** : carte statique « Vérification en deux étapes par e-mail — obligatoire pour tous les comptes du cabinet », sans bouton ; retrait de `TwoFactorSetup` et des actions TOTP ; colonne TOTP retirée de `UsersTable`.
6. **Bearer hors du navigateur** (si D-07) : retirer `apiAccessToken` du callback `session`, lecture serveur via `getToken`/`auth` côté serveur dans un utilitaire unique.
7. `proxy.ts` inchangé sauf décision D-12.

---

## 16. Stratégie de tests

Infrastructures existantes uniquement : `node:test` + `tsx` (API), `node --test tests/*.cjs` (front), runner PostgreSQL jetable `api:test/finance-f03-integration.run.cjs`. **Aucun Jest.** Transport d'e-mail simulé injecté par jeton ; aucun appel Brevo.

| Niveau | Tests |
| --- | --- |
| Unitaires API (`test/auth-dev01-*.test.ts`) | Génération (format, `randomInt`, distribution grossière), HMAC lié à id/userId/génération/version, refus de clé absente/réutilisée, comparaison à temps constant, masquage d'e-mail, classification des résultats d'envoi, calcul `codeExpiresAt ≤ expiresAt` |
| Service avec Prisma simulé | Login valide → challenge sans jeton ; invalide/inactif → 401 sans e-mail ; quotas ; échec d'envoi certain → révoqué/503 ; ambigu → conservé |
| Guards | `JwtStrategy` : refus sans `sid`, sans `amr otp`, `typ` faux, session révoquée/expirée/d'un autre utilisateur, compte inactif, credentialTag changé ; ancien JWT AUTH-01 refusé ; handle de challenge utilisé comme Bearer refusé |
| Intégration PostgreSQL locale (`test/auth-dev01-integration.pg.ts`, runner à étendre au motif `auth-*`) | Contraintes et index partiel ; consommation unique ; double `verify` concurrent (une session) ; `verify` ∥ `resend` ; double `resend` ; double `login` ; `verify` ∥ désactivation ; incrément d'échec commité ; expiration du code et du challenge (horloge injectée) ; 5 tentatives ; 3 renvois ; compteur non réinitialisé ; ancien code invalide après renvoi ; abandon ; révocation sur changement de mot de passe ; purge |
| Sessions historiques | JWT signé au format actuel → 401 ; logout → 401 au prochain appel ; réactivation → anciens `sid` toujours révoqués |
| Non-régression | Les 65 tests backend et 515 tests front ; activation d'invitation (`sessionIssued:false`) ; routes publiques inchangées ; permissions finance/dossiers inchangées |
| Front (`tests/dev-01-*.cjs`) | `OtpInput` (collage, clavier, accessibilité), parcours `startLogin` → vérification, cookie HttpOnly/SameSite, absence du handle et du code dans le DOM persistant / URL / storage, page Sécurité sans bouton de désactivation, absence d'`apiAccessToken` dans la session client (si D-07) |
| Navigateur (manuel ou outillé, environnement local) | Connexion complète, rafraîchissement, retour arrière, onglets multiples, mobile 360 px, clavier seul, lecteur d'écran, expiration, renvoi, déconnexion |

---

## 17. Décisions métier ou techniques restant à valider

| ID | Question | Recommandation |
| --- | --- | --- |
| D-01 | Abandon formel de l'« exception de session d'activation » proposée dans les audits antérieurs | **Abandonner** (conforme à « sans exception ») |
| D-02 | Paramètres OTP (§10 du cahier) | **Compatibles** avec l'existant ; retenir 6 chiffres, 5 min, 5 essais, 60 s, 3 renvois, 15 min |
| D-03 | Quotas par compte (création de challenges) | 5 / 15 min et 20 / 24 h |
| D-04 | Perte d'accès à la messagerie | Changement d'adresse par le principal, tracé, avec révocation ; aucun code de secours ni connexion directe |
| D-05 | Sort du TOTP historique | Fermer les routes (403), retirer l'UI, conserver les colonnes jusqu'à une migration de nettoyage ultérieure |
| D-06 | `AuthSession` (révocation serveur) ou version minimale par claims seuls | **`AuthSession`** (logout réel, désactivation durable, une seule requête par appel) |
| D-07 | Retirer le bearer de la session exposée au navigateur | Oui, dans DEV-01 (même zone de code, risque P1) |
| D-08 | Configuration de l'attestation IP (secret + en-tête d'infrastructure) | Obligatoire avant production ; nom d'en-tête à fournir par l'hébergement |
| D-09 | Timeout Brevo pour l'OTP | 8-10 s ; comportement « ambigu = renvoi possible » |
| D-10 | Rétention des challenges / sessions / événements | Challenges terminés 30 j, événements 12 mois (à confirmer juridiquement) |
| D-11 | Durée de session | Conserver 7 j (cohérent avec l'existant) ou réduire (ex. 12 h) : arbitrage confort / risque |
| D-12 | En-têtes dédiés à `/auth/verification` (`no-store`, `Referrer-Policy`, CSP) | Utile ; nécessiterait de toucher `proxy.ts` : décision explicite requise |
| D-13 | Rotation d'`AUTH_SECRET` au déploiement | Oui |
| D-14 | Contenu de l'e-mail OTP (objet, mentions, absence de lien cliquable) | Code seul, durée de validité, mention « si ce n'est pas vous, changez votre mot de passe » ; aucun lien |
| D-15 | Commit des travaux UI-02.2.1 avant DEV-01.2 | Recommandé pour isoler les diffs |

## 18. Blocages et limites de l'audit

- **Brevo** : vérification de l'expéditeur, de la clé, du domaine et des quotas impossible sans appel externe (interdit). Statut : **non vérifié**.
- **Neon** : aucune lecture de données. Le nombre d'utilisateurs actifs, de secrets TOTP configurés et la validité des adresses e-mail des comptes existants ne sont **pas connus**. Le journal `auth-02-6-integration-log.md:480` mentionne un seul compte AVOCAT éligible à cette date, information historique non revérifiée.
- **Tests** : seuls les contrôles du §1.4 ont été exécutés. Build Next.js, ESLint (front et back), runners PostgreSQL et specs Jest **non exécutés**. Aucune suite ne teste aujourd'hui l'authentification backend.
- **next-auth 5.0.0-beta.31** : le comportement précis de `authorize(credentials, request)`, des erreurs `CredentialsSignin` personnalisées et de la manipulation de cookies dans ce contexte devra être vérifié par un test local avant de figer le parcours front (§15.2).
- **Hébergement** : l'en-tête d'IP client fiable dépend de l'infrastructure de production (Vercel annoncé par CORS) ; non vérifiable ici.
- Les valeurs des secrets n'ont été ni lues ni affichées ; seule leur présence (non vide) a été constatée.

---

**Fin du lot DEV-01.1. Aucune implémentation n'a été commencée. En attente de validation avant DEV-01.2.**
