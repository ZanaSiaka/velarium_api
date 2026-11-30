# DEV-01.2 — Fondations de sécurité de la 2FA obligatoire par e-mail

Date : 30 novembre 2026. Cabinet Bah-Leroux — Velarium.

**Statut : fondations techniques réalisées et testées. La 2FA n'est PAS opérationnelle.** Le parcours de connexion actif (`POST /api/auth/login` → JWT 7 jours) est inchangé. Les nouveaux modèles, services et la migration ne sont branchés à aucune route, à aucun module chargé par l'application et à aucune base distante.

Référence : `docs/dev-01-1-audit-authentification-2fa.md`.

---

## 1. État Git initial et final

| | API (`velarium_api`) | Front (`velarium_front`) |
| --- | --- | --- |
| Branche (inchangée) | `BahLeroux5` | `BahLeroux6` |
| HEAD (inchangé) | `8945e4d` « Before UI_UX » | `d2954e3` « UX1 » |
| Initial | `M src/modules/finance/finance.service.ts` ; `?? docs/dev-01-1-audit-authentification-2fa.md` | 24 entrées UI-02.2.1 (17 `M`, 7 `??`) |
| Final | Initial + fichiers DEV-01.2 (§14) | **Identique** : 24 entrées, aucun fichier touché |

Aucun commit, push, stash, restauration ni changement de branche. `finance.service.ts` n'a pas été modifié par ce lot (diff identique : 11 insertions, 1 suppression, issues d'UI-02.2.1).

### 1.1 Proposition de commits de sauvegarde (NON effectués — autorisation requise)

Pour ne jamais mélanger finance et authentification, trois commits distincts sont proposés :

1. **API — UI-02.2.1 (finance)** : `src/modules/finance/finance.service.ts` uniquement.
2. **Front — UI-02.2.1** : les 24 entrées, à savoir les 17 fichiers modifiés (`src/app/(layout-pages)/dossiers/**`, `src/components/finance/ProvisionCancellationNote.tsx`, `tests/finance-f04-4b.cjs`, `tests/finance-f04-5b.cjs`, `tests/finance-f04-5d-3.cjs`, `tests/ui-01-4.cjs`) et les 7 non suivis (`docs/ui-02-1-recette-auth-navigation-dashboard.md`, `docs/ui-02-2-1-corrections-dossiers.md`, `DossierActionConfirmation.tsx`, `DossierProvisionDialog.tsx`, `src/components/patterns/dossier-search-select.tsx`, `tests/ui-02-2-1-backend.cjs`, `tests/ui-02-2-1-dossiers.cjs`).
3. **API — DEV-01.1/01.2 (authentification)** : `docs/dev-01-1-audit-authentification-2fa.md`, `docs/dev-01-2-fondations-securite-2fa.md`, `prisma/schema.prisma`, `prisma/migrations/20261130000000_add_login_otp_foundations/`, `src/modules/auth/login-security/`, `test/auth-dev01-2-otp.test.ts`, `test/auth-dev01-2-integration.pg.ts`, `test/finance-f03-integration.run.cjs` (runner de test partagé, voir §14 : seule son expression de filtrage est élargie aux suites `auth-*`).

---

## 2. Décisions DEV-01.1 résolues et restantes

| ID | Sujet | Statut |
| --- | --- | --- |
| D-01 | Exception de session d'activation | **Résolue** : abandonnée |
| D-02 | Paramètres OTP | **Résolue** : 6 chiffres, 5 min, 5 essais, 60 s, 3 renvois, 15 min (§6) |
| D-04 | Perte de messagerie | **Orientée** : récupération administrative dans un lot distinct |
| D-05 | TOTP historique | **Orientée** : retrait progressif ; colonnes conservées dans cette migration |
| D-06 | Sessions serveur | **Résolue** : `AuthSession` |
| D-07 | Jeton API hors du navigateur | **Orientée** : retrait futur (lot front) |
| D-11 | Durée de session | **Provisoire** : 7 jours (référence actuelle) |
| D-03 | Quotas par compte | Restante — non bloquante : l'index `(userId, createdAt)` les permet sans migration |
| D-08 | Attestation IP | Restante — DEV-01.4 (limitation globale) |
| D-09 | Timeout Brevo | Restante — DEV-01.3 |
| D-10 | Rétention | Restante — politique proposée §9.3, aucune suppression automatique implémentée |
| D-12 | En-têtes `/auth/verification` (`proxy.ts`) | Restante — lot front |
| D-13 | Rotation `AUTH_SECRET` | Restante — déploiement final |
| D-14 | Contenu de l'e-mail OTP | Restante — DEV-01.3 |
| D-15 | Commit préalable | Restante — §1.1, en attente d'autorisation |

**Aucune décision restante ne conditionne le modèle de données ou la sécurité de ce lot** ; aucune validation intermédiaire n'a donc été demandée. Le seul point de conception tranché sans décision explicite : l'invalidation sur changement d'adresse e-mail est assurée par une **liaison cryptographique** (§7.2), indépendante de la future route de changement d'e-mail.

---

## 3. Modèles Prisma créés

Fichier : `prisma/schema.prisma` (ajouts après `PasswordResetToken`, plus trois relations inverses **virtuelles** dans `User`, sans colonne).

### `LoginChallenge`

| Champ | Rôle |
| --- | --- |
| `id` (UUID v4 fourni par le serveur) | Identifiant interne, lié dans le HMAC |
| `userId` | Utilisateur (FK `Restrict`) |
| `referenceHash` `@unique` | SHA-256 séparé par domaine de la **référence publique** (256 bits, jamais stockée) |
| `codeHmac` | HMAC-SHA256 du code (jamais le code) |
| `codeVersion` | Version du code ; +1 à chaque renvoi, liée dans le HMAC → ancien code invalide |
| `keyVersion` | Version de clé du trousseau OTP (rotation) |
| `bindingTag` | HMAC de l'état du compte (id, e-mail canonique, hash du mot de passe) |
| `status` / `endReason` | `PENDING · CONSUMED · LOCKED · EXPIRED · REVOKED` / motif terminal |
| `failedAttempts`, `resendCount` | Compteurs (jamais remis à zéro) |
| `createdAt`, `lastSentAt`, `codeExpiresAt`, `expiresAt` | Dates serveur (horloge applicative injectable) |
| `consumedAt`, `revokedAt`, `endedAt` | Dates terminales |
| `updatedAt` | Technique |

Aucune IP, aucun e-mail, aucun user-agent : non nécessaires à ce stade (limitation par IP reportée à DEV-01.4, ajout additif possible).

### `AuthSession`

`id` (UUID v4, futur claim `sid`), `userId`, `challengeId @unique` (preuve OTP), `otpVerifiedAt`, `createdAt`, `expiresAt`, `revokedAt`, `revokedReason` (`LOGOUT · PASSWORD_CHANGED · EMAIL_CHANGED · ACCOUNT_DEACTIVATED · ADMIN_REVOKED · SECURITY_DEPLOYMENT`). **Aucun JWT stocké. Aucun refresh token.**

### `AuthSecurityEvent`

`id`, `type` (14 valeurs, §9), `occurredAt` (imposé par PostgreSQL), `userId?`, `challengeId?`, `sessionId?`, `reason?` (code contrôlé `^[A-Z][A-Z_]{0,63}$`). Aucune colonne libre.

---

## 4. Relations, contraintes et index

### 4.1 Clés étrangères — toutes `ON DELETE RESTRICT`, aucune cascade

- `LoginChallenge.userId → User.id`
- `AuthSession.userId → User.id`
- `AuthSession(challengeId, userId) → LoginChallenge(id, userId)` : **clé composite**, une session ne peut référencer qu'un challenge du **même** utilisateur (unicité `LoginChallenge(id, userId)` ajoutée à cet effet)
- `AuthSecurityEvent.userId / challengeId / sessionId` → tables respectives

Conséquence vérifiée : un utilisateur portant des preuves de sécurité ne peut pas être supprimé (`23001 restrict_violation`). Le code applicatif ne supprime jamais de compte (`user-administration.service.ts`), ce qui est compatible.

### 4.2 Unicité et index

| Objet | Rôle |
| --- | --- |
| `LoginChallenge_referenceHash_key` | Recherche par référence, unicité |
| `LoginChallenge_one_pending_per_user` (**partiel**, SQL manuel) | Au plus **un** challenge `PENDING` par utilisateur |
| `LoginChallenge_id_userId_key` | Cible de la FK composite |
| `LoginChallenge(userId, createdAt)` | Futurs quotas par compte |
| `LoginChallenge(status, expiresAt)` | Expiration logique |
| `AuthSession_challengeId_key` | **Une session par challenge** (consommation unique, garde-fou SQL) |
| `AuthSession(userId, revokedAt, expiresAt)` | Révocation globale / sessions actives |
| `AuthSession(expiresAt)`, `AuthSecurityEvent(userId, occurredAt)`, `(challengeId)`, `(sessionId)`, `(type, occurredAt)` | Consultation |

### 4.3 Contraintes CHECK (SQL manuel)

- **Formats** : `referenceHash`, `codeHmac`, `bindingTag` = 64 hex minuscules ; `keyVersion ∈ [1, 10⁶]` ; `AuthSession.id` = UUID v4.
- **Compteurs** : `failedAttempts ∈ [0,5]`, `resendCount ∈ [0,3]`, `codeVersion = resendCount + 1`, `failedAttempts = 5 ⇔ status = LOCKED`.
- **Dates** : `expiresAt ∈ ]createdAt, createdAt + 15 min]` ; `createdAt ≤ lastSentAt < expiresAt` ; `lastSentAt < codeExpiresAt ≤ min(lastSentAt + 5 min, expiresAt)`.
- **Cycle de vie** : `PENDING ⇔ endedAt NULL ⇔ endReason NULL` ; `CONSUMED ⇔ consumedAt` (= `endedAt`, motif `VERIFIED`, avant les deux expirations) ; `REVOKED ⇔ revokedAt` (motifs autorisés) ; `LOCKED ⇒ ATTEMPTS_EXHAUSTED` ; `EXPIRED ⇒ endedAt ≥ expiresAt`.
- **Sessions** : `expiresAt > createdAt`, `otpVerifiedAt ≤ createdAt`, `revokedAt` et `revokedReason` présents ensemble.
- **Journal** : motif contrôlé ; références obligatoires selon le type (challenge + utilisateur pour les événements de challenge, session + utilisateur pour les événements de session) ; motif obligatoire pour les fins et révocations.

### 4.4 Triggers

| Trigger | Effet |
| --- | --- |
| `LoginChallenge_guard` | Challenge terminal **figé** ; `id`, `userId`, `referenceHash`, `createdAt`, `expiresAt` immuables ; compteurs et `lastSentAt` non décroissants ; `DELETE` refusé |
| `AuthSession_guard` | Insertion **uniquement** si le challenge est `CONSUMED`, du même utilisateur, avec `consumedAt = otpVerifiedAt` ; ensuite seule une **révocation unique** est possible ; `DELETE` refusé |
| `AuthSecurityEvent_guard` | `occurredAt := now() AT TIME ZONE 'UTC'` à l'insertion (valeur cliente ignorée) ; `UPDATE`/`DELETE` refusés |
| `*_no_truncate` (×3) | `TRUNCATE` refusé sur les trois tables |

Les limites de la politique (5, 3, 5 min, 15 min) sont dupliquées dans les CHECK en défense en profondeur : toute modification de la politique exigera une migration (commentée dans `login-otp-policy.ts`).

---

## 5. Migration préparée

- Nom : **`20261130000000_add_login_otp_foundations`** (`prisma/migrations/20261130000000_add_login_otp_foundations/migration.sql`).
- Contenu : 4 enums, 3 tables, index, FK, CHECK, index partiel, 3 fonctions et 6 triggers. **Purement additive** : aucun `ALTER` de table existante, aucun `INSERT/UPDATE/DELETE/DROP`. Colonnes TOTP (`twoFactorEnabled`, `twoFactorSecret`) intactes. Aucun modèle financier touché.
- Génération du SQL de base : `prisma migrate diff --from-schema <schéma de HEAD> --to-schema prisma/schema.prisma --script` (**hors ligne**, aucune connexion), puis ajout manuel des invariants.
- **Validation exclusivement locale** : runner jetable `test/finance-f03-integration.run.cjs` (cluster PostgreSQL 18 créé dans le répertoire temporaire, `127.0.0.1:54329`, base `velarium_f03_test`, garde explicite de la cible avant toute écriture, `DATABASE_URL` du `.env` jamais héritée). Résultats : les 31 migrations s'appliquent ; `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` → **« No difference detected »** ; cluster supprimé.
- **Non appliquée sur Neon.** Aucune commande `migrate dev/deploy`, `db push` ou `reset` n'a visé une base distante.

Commandes à exécuter **ultérieurement**, après autorisation, sauvegarde/branche Neon et lors de l'intégration coordonnée :

```bash
# 1. Vérifier la cible (hôte, base) sans afficher le secret, puis l'état des migrations
npx prisma migrate status
# 2. Appliquer (production : deploy uniquement, jamais dev/reset/db push)
npx prisma migrate deploy
# 3. Vérifier l'absence d'écart
npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code
```

---

## 6. Paramètres et horloge

`src/modules/auth/login-security/login-otp-policy.ts` — objets figés :

| Paramètre | Valeur |
| --- | --- |
| `codeDigits` | 6 |
| `codeTtlMs` | 5 min |
| `maxFailedAttempts` | 5 (par challenge, jamais réinitialisé) |
| `resendCooldownMs` | 60 s |
| `maxResends` | 3 |
| `challengeTtlMs` | 15 min (absolu) |
| `AUTH_SESSION_POLICY.ttlMs` | 7 jours (provisoire) |

Interface `Clock` (`now(): Date`), jeton d'injection `LOGIN_SECURITY_CLOCK`, `systemClock` en production, horloge contrôlée dans les tests. Fonctions dérivées : `codeExpiry` (plafonnée à l'expiration absolue), `challengeExpiry`, `resendAvailableAt`, `sessionExpiry`. Toutes les dates sont calculées côté serveur ; l'horodatage du journal est imposé par PostgreSQL.

Ces limites par challenge **ne remplacent pas** les futures limites globales par compte et par IP (DEV-01.4).

---

## 7. Primitives cryptographiques

`src/modules/auth/login-security/login-otp-crypto.ts` — `node:crypto` uniquement, aucune dépendance installée.

### 7.1 Trousseau et séparation des usages

- Variables (**noms uniquement, aucun `.env` modifié**) : `AUTH_OTP_KEYRING` = `"1:<64 hex>[,2:<64 hex>…]"`, `AUTH_OTP_ACTIVE_KEY_VERSION` = `"1"`.
- Refus générique (`LoginOtpConfigurationError`, message fixe sans valeur) si : absente, format invalide, version dupliquée, clé dupliquée, octet unique répété (dont tout-zéro), version active absente, **ou clé égale à un autre secret configuré** : `JWT_SECRET`, `AUTH_SECRET`/`NEXTAUTH_SECRET`, `GOOGLE_TOKEN_ENCRYPTION_KEY`, `GOOGLE_OAUTH_STATE_SECRET`, `GOOGLE_CLIENT_SECRET`, `TRUSTED_CLIENT_IP_ATTESTATION_SECRET`, `BREVO_API_KEY`, clés de `INVITATION_DELIVERY_KEYRING` (comparaison sous forme hex et UTF-8).
- La clé maîtresse n'est jamais utilisée directement : **HKDF-SHA256** dérive une sous-clé par usage (`velarium/login-otp/code-hmac/v1`, `velarium/login-otp/account-binding/v1`). Clés analysées à la demande et effacées (`fill(0)`) après chaque usage.

### 7.2 Opérations

| Primitive | Implémentation |
| --- | --- |
| Code | `crypto.randomInt(0, 10⁶)` (uniforme par rejet), `padStart(6,'0')` : zéros initiaux conservés ; source injectable en test uniquement |
| Référence publique | `randomBytes(32)` → base64url (43 car.) ; stockée sous SHA-256 séparé par domaine (suffisant pour 256 bits d'entropie, contrairement au code) |
| Empreinte du code | `HMAC-SHA256(HKDF(clé, code-hmac), JSON["login-otp-code", challengeId, userId, codeVersion, code])` — encodage JSON non ambigu |
| Vérification | Format contrôlé, puis `timingSafeEqual` sur 32 octets |
| Liaison de compte | `HMAC(HKDF(clé, binding), JSON[userId, e-mail canonique, passwordHash])` : un changement d'**e-mail** ou de **mot de passe** rend le challenge inutilisable, même sans hook explicite |
| Rotation | Vérification avec la `keyVersion` du challenge ; version retirée → refus de configuration (échec fermé) |

Aucune journalisation dans ces fichiers ; aucun message d'erreur ne contient code, empreinte ou clé. Aucun `Math.random` (vérifié par test).

### 7.3 Activation coordonnée

Rien n'est lu au démarrage : le trousseau n'est consulté qu'à l'usage, et le module `LoginSecurityModule` n'est importé par aucun module. L'application démarre et fonctionne sans `AUTH_OTP_*`. La configuration sera exigée au moment du branchement (DEV-01.4/01.5), avec échec fermé.

---

## 8. Cycle de vie

### 8.1 Challenges — `LoginChallengeService`

```text
create(userId)            → PENDING (précédent PENDING → REVOKED/SUPERSEDED ou EXPIRED)
reissue(reference)        → même challenge, codeVersion+1, nouveau code ; failedAttempts conservé
verify(reference, code)   → CONSUMED + AuthSession (succès)
                          → failedAttempts+1, puis LOCKED au 5e échec
abandon(reference)        → REVOKED/ABANDONED (idempotent, silencieux)
revokeAllForUser(userId)  → REVOKED/<motif> (hook futur : mot de passe, e-mail, désactivation)
expireOverdue()           → EXPIRED (logique, sans suppression)
```

| Situation | Résultat (`LoginChallengeError.code`) | Écriture conservée |
| --- | --- | --- |
| Code mal formé | `INVALID_CODE_FORMAT` | aucune |
| Référence inconnue / consommée / révoquée | `CHALLENGE_CLOSED` | aucune |
| Expiration absolue atteinte | `CHALLENGE_EXPIRED` | `EXPIRED` + événement |
| Code expiré, challenge vivant | `CODE_EXPIRED` (renvoi possible) | aucune, essai non compté |
| Mauvais code | `INVALID_CODE` + `attemptsRemaining` | `failedAttempts+1` + événement |
| 5e mauvais code / challenge bloqué | `ATTEMPTS_EXHAUSTED` | `LOCKED` + événements |
| Renvoi < 60 s | `RESEND_TOO_EARLY` + `retryAfterSeconds` | aucune |
| 4e renvoi | `RESEND_LIMIT` | aucune |
| Compte désactivé | `ACCOUNT_UNAVAILABLE` | `REVOKED/ACCOUNT_INACTIVE` |
| E-mail ou mot de passe modifié | `ACCOUNT_UNAVAILABLE` | `REVOKED/CREDENTIALS_CHANGED` |

`create` exige que le mot de passe ait **déjà** été vérifié par l'appelant (futur `login`) et échoue fermé si le trousseau n'est pas prêt. Le code et la référence ne quittent le service que dans la valeur de retour (destinée au futur envoi et au client) ; ils ne sont ni persistés ni journalisés.

### 8.2 Sessions — `AuthSessionService`

- `createInTransaction` : appelée **uniquement** dans la transaction de `verify`, après consommation, sous verrou utilisateur. Expiration = création + 7 jours.
- `resolveActive(sid, userId, now)` : **une seule lecture indexée** (session par clé primaire + utilisateur joint), qui remplacera la lecture actuelle de `JwtStrategy` : la révocation sera effective à chaque requête sans requête supplémentaire. Renvoie `null` si la session est inconnue, d'un autre utilisateur, révoquée, expirée, ou si le compte est inactif. Le contrôle `credentialTag` reste dans `JwtStrategy` (le hash est fourni à cet effet).
- `revoke(sid, motif)` : individuelle, idempotente (`true` une seule fois).
- `revokeAllForUser(userId, motif, tx?)` : globale ; avec `tx`, l'appelant détient déjà le verrou utilisateur.

Stratégie JWT prévue (non implémentée) : claims `sid`, `typ="access"`, `amr=["pwd","otp"]` ; tout jeton sans `sid` résolu par `resolveActive` sera refusé au déploiement final.

---

## 9. Journal de sécurité

### 9.1 Contrat cible (`AuthSecurityEventType`)

| Événement | Émis dès DEV-01.2 |
| --- | --- |
| `CHALLENGE_CREATED`, `OTP_CODE_REISSUED`, `OTP_VERIFICATION_FAILED`, `CHALLENGE_LOCKED`, `CHALLENGE_EXPIRED`, `CHALLENGE_REVOKED`, `OTP_VERIFIED`, `SESSION_CREATED`, `SESSION_REVOKED`, `SESSIONS_REVOKED_ALL` | **Oui**, par les services, dans la transaction de l'état décrit |
| `LOGIN_REJECTED`, `OTP_SEND_REQUESTED`, `OTP_SEND_FAILED`, `LOGOUT` | **Non** — réservés ; aucune fonctionnalité correspondante n'existe encore, aucun événement fictif |

### 9.2 Garanties

Uniquement des identifiants, un type et un motif contrôlé : ni secret, ni mot de passe, ni code, ni empreinte, ni JWT, ni référence, ni e-mail, ni IP (colonnes vérifiées par test). Horodatage serveur UTC imposé par trigger. Append-only : `UPDATE`, `DELETE`, `TRUNCATE` refusés au niveau SQL, y compris pour un superutilisateur ne désactivant pas les triggers.

### 9.3 Conservation (proposition, D-10)

- Aucune suppression automatique n'est implémentée ; les triggers l'empêchent.
- Proposition : conserver le journal **12 mois minimum**, challenges et sessions terminés **12 mois** (preuves liées par FK).
- Au-delà : archivage puis purge par **procédure manuelle tracée** (rôle propriétaire, désactivation explicite des triggers dans une transaction dédiée, export préalable), validée juridiquement. Le marquage logique `EXPIRED` (`expireOverdue`) ne supprime rien.

---

## 10. Garanties transactionnelles

- **Isolation** : READ COMMITTED + verrous de ligne explicites (`login-security-locks.ts`). Chaque relecture suivant un verrou voit la dernière version validée.
- **Ordre global des verrous** : `User` → `LoginChallenge` → `AuthSession`. Lecteurs de l'état du compte (`verify`, `reissue`, `abandon`, `revoke`) : `User FOR SHARE`. Écrivains exclusifs (`create`, `revokeAll*`) : `User FOR NO KEY UPDATE`, compatible avec les `KEY SHARE` des contrôles de clés étrangères (évite l'interblocage avec l'insertion d'événements). L'administration existante (`FOR UPDATE`) est strictement sérialisée avec la vérification.
- **Échecs comptés malgré l'erreur** : la transaction **retourne** un résultat d'échec ; l'incrément et l'événement sont validés ; l'erreur métier est levée **après** le commit. Aucun rollback involontaire.
- **Consommation unique** : mise à jour conditionnelle (`status='PENDING'`, `codeVersion`, `failedAttempts` lus sous verrou) + trigger d'état terminal + unicité `AuthSession.challengeId` + trigger d'insertion de session.
- **Limite atomique** : sous verrou de ligne, plus CHECK `failedAttempts ≤ 5` et `= 5 ⇔ LOCKED`.
- **Aucun `Promise.all` sur une transaction** : appels séquentiels dans chaque transaction (les tests de concurrence parallélisent des transactions **distinctes**).

| Scénario | Garantie observée en PostgreSQL réel |
| --- | --- |
| Deux consommations simultanées | 1 session, l'autre `CHALLENGE_CLOSED` (entrelacement forcé + 6 parallèles) |
| Deux renvois simultanés | 1 renvoi, l'autre `RESEND_TOO_EARLY` ; `resendCount=1` |
| Vérification pendant un renvoi | L'ancien code est évalué contre la nouvelle version → refusé et compté |
| Révocation pendant une vérification | Consommé **ou** révoqué, jamais les deux ; session si et seulement si consommé |
| 8 tentatives incorrectes simultanées | Exactement 5 comptées, `LOCKED`, 5 événements d'échec |
| Désactivation pendant la validation | La vérification attend le verrou administrateur puis refuse ; aucune session |
| Trois connexions simultanées d'un compte | Un seul `PENDING`, deux `SUPERSEDED` |

---

## 11. Tests unitaires

`test/auth-dev01-2-otp.test.ts` — `node --import tsx --test test/auth-dev01-2-otp.test.ts` — **14/14 réussis**. Aucune base de données, aucun réseau, clés générées à chaque exécution.

Couverture : politique figée et dates dérivées ; génération (6 chiffres, `000042`, `000000`, `999999`, bornes de la source, 2 000 tirages sans répétition notable, source par défaut `randomInt` sur [0, 10⁶[) ; références (unicité, format, empreinte séparée par domaine, rejets) ; empreinte acceptée/rejetée (dont zéro initial significatif) ; isolation challenge/utilisateur/version/clé et non-ambiguïté de l'encodage ; séparation des sous-clés et liaison e-mail/mot de passe ; rotation et version retirée ; 10 configurations invalides sans écho de valeur ; refus de réutilisation de 6 types de secrets ; entrées invalides sans écho du code ; erreurs métier ; absence de `Math.random`.

## 12. Tests PostgreSQL

`test/auth-dev01-2-integration.pg.ts` — `PG_BIN="C:/Program Files/PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs test/auth-dev01-2-integration.pg.ts` — **31/31 réussis, deux exécutions consécutives**, sur cluster jetable (garde de cible au chargement du fichier).

Couverture : création (dates serveur, aucun secret stocké, événement) ; compte inactif/inconnu ; supersession ; vérification réussie (consommation, session, journal) ; code/référence invalides non comptés ; isolation entre utilisateurs ; limite et persistance des tentatives ; expiration du code puis renvoi ; expiration absolue ; plafond du code renvoyé ; renvoi (60 s, version, tentatives conservées, ancien code invalide, limite 3) ; changement de mot de passe, d'e-mail, désactivation ; abandon et révocation globale des challenges ; expiration logique ; sessions (actif, expiré à `expiresAt`, mauvais utilisateur, compte inactif, révocations individuelle et globale) ; 8 scénarios de concurrence (§10) ; intégrité SQL : CHECK, unicité du PENDING, durée absolue, état terminal figé, compteurs non décroissants, suppressions/TRUNCATE refusés, `RESTRICT` sur `User`, sessions nées d'un challenge consommé du même utilisateur, révocation unique, journal append-only à horodatage imposé, colonnes du journal ; compatibilité : colonnes de `User` inchangées.

---

## 13. Résultats TypeScript et build backend

| Contrôle | Résultat |
| --- | --- |
| `npx tsc --project tsconfig.build.json --noEmit --incremental false` | **Réussi** (code 0) |
| `npx tsc --noEmit --incremental false` (global) | 1 erreur, **préexistante** et inchangée : `src/modules/sanctions/sanctions-storage.spec.ts(33,54)` TS2554 (déjà documentée en UI-02.2.1). Les nouveaux fichiers de test compilent |
| 5 suites backend de la baseline | **65/65** |
| Tests unitaires 2FA | **14/14** |
| PostgreSQL 2FA | **31/31** (×2) |
| PostgreSQL finance F03 (non-régression du runner et des migrations) | **7/7**, « No difference detected » |
| `npx prisma validate` / `npx prisma generate` | Valide / client régénéré dans `generated/` (ignoré par Git) |

Non exécutés : `nest build` (émission dans `dist/`, évitée ; la compilation de production est couverte par `tsc --project tsconfig.build.json`), ESLint backend (limite mémoire documentée précédemment), autres suites PostgreSQL finance, build et tests frontend (front non modifié). **Aucune régression constatée.**

---

## 14. Fichiers modifiés

**Créés (API)** :

- `prisma/migrations/20261130000000_add_login_otp_foundations/migration.sql`
- `src/modules/auth/login-security/login-otp-policy.ts` — paramètres, horloge
- `src/modules/auth/login-security/login-otp-crypto.ts` — trousseau, primitives
- `src/modules/auth/login-security/login-security-errors.ts` — erreurs métier
- `src/modules/auth/login-security/login-security-locks.ts` — verrous, options transactionnelles
- `src/modules/auth/login-security/auth-security-events.ts` — écriture du journal
- `src/modules/auth/login-security/auth-session.service.ts` — sessions
- `src/modules/auth/login-security/login-challenge.service.ts` — cycle de vie
- `src/modules/auth/login-security/login-security.module.ts` — module **dormant**
- `test/auth-dev01-2-otp.test.ts`, `test/auth-dev01-2-integration.pg.ts`
- `docs/dev-01-2-fondations-securite-2fa.md`

**Modifiés (API)** :

- `prisma/schema.prisma` : 4 enums, 3 modèles et 3 relations inverses virtuelles dans `User` (aucune colonne).
- `test/finance-f03-integration.run.cjs` : expression de filtrage élargie de `test/finance-*.pg.ts` à `test/(finance|auth)-*.pg.ts` (+ message). Aucune autre ligne ; garde de cible inchangée.

**Non modifiés** : parcours de connexion (`auth.controller.ts`, `auth.service.ts`, `auth.module.ts`, `jwt.strategy.ts`), `AppModule`, finance (`finance.service.ts` reste avec sa seule modification UI-02.2.1), permissions métier, `.env`, `proxy.ts`, **tout le frontend**.

---

## 15. Configurations futures nécessaires

| Variable | Où | Quand |
| --- | --- | --- |
| `AUTH_OTP_KEYRING` (`1:<64 hex>`, clé aléatoire dédiée, distincte par environnement) | API | Intégration coordonnée (DEV-01.4/01.5) |
| `AUTH_OTP_ACTIVE_KEY_VERSION` | API | Idem |
| Brevo (existantes) | API | DEV-01.3 (expéditeur vérifié à confirmer) |
| `TRUSTED_CLIENT_IP_ATTESTATION_SECRET`, `TRUSTED_CLIENT_IP_HEADER` | API + front | DEV-01.4 |
| Rotation `AUTH_SECRET` | Front | Déploiement final |

Génération de clé suggérée (à exécuter sur le serveur cible, jamais dans le dépôt) : `node -e "console.log('1:' + require('crypto').randomBytes(32).toString('hex'))"`.

Ordre d'activation : migration appliquée → variables configurées → import de `LoginSecurityModule` et nouvelles routes → `JwtStrategy` durcie → front. Tant que la dernière étape n'est pas livrée, ne pas brancher partiellement.

---

## 16. Risques résiduels

| Priorité | Risque |
| --- | --- |
| **P0** | La connexion actuelle reste au mot de passe seul : **la 2FA n'est pas opérationnelle** |
| P1 | Limites globales par compte et par IP absentes (seules les limites par challenge existent) |
| P1 | `JwtStrategy` n'exige pas encore `sid`/`amr` ; les sessions historiques restent valides jusqu'au déploiement final |
| P2 | Valeurs de politique dupliquées dans les CHECK : modification = migration (choix assumé) |
| P2 | `RESTRICT` sans purge : croissance des tables ; procédure de rétention à valider (D-10) |
| P2 | `revokeAllForUser` n'est pas encore appelé par le changement de mot de passe ni par la désactivation (la liaison cryptographique couvre les challenges ; les sessions seront couvertes par `credentialTag` et le contrôle `active` existants, puis par les hooks DEV-01.5) |
| P3 | Le code et la référence existent en mémoire dans la valeur de retour du service : discipline à maintenir dans DEV-01.3/01.4 (aucun log, aucune réponse HTTP contenant le code) |
| P3 | Le runner PostgreSQL partagé porte un nom « finance » mais sert désormais aussi aux suites auth |

---

## 17. Blocages et limites

- Aucun blocage technique. PostgreSQL 18 local disponible ; aucun accès Neon ni Brevo effectué ou nécessaire.
- La migration n'est validée que sur PostgreSQL 18 local ; la version du serveur Neon n'a pas été lue (interdit). Les fonctionnalités utilisées (CHECK, index partiel, plpgsql, `FOR NO KEY UPDATE`) existent depuis PostgreSQL 9.3.
- Concurrence prouvée sur des entrelacements ciblés et des rafales parallèles ; elle ne constitue pas une preuve exhaustive de tous les ordonnancements.
- `nest build`, ESLint et tests front non exécutés (§13).

---

## 18. Préparation du lot DEV-01.3

Objet proposé : **envoi OTP via Brevo, sans branchement au login actif**.

1. Extraire de `brevo-invitation.transport.ts` un client transactionnel générique (fetch, timeout, classification existante), sans changer le comportement des invitations (non-régression des suites invitation).
2. `LoginOtpMailer` : template HTML/texte (D-14 : code seul, durée, aucun lien), tag `velarium-login-otp`, clé d'idempotence par `(challengeId, codeVersion)`.
3. Jeton d'injection de transport + **transport simulé** pour les tests ; aucun appel Brevo réel.
4. Événements `OTP_SEND_REQUESTED` / `OTP_SEND_FAILED` et motif `DELIVERY_FAILED` (déjà prévus dans les enums ; ajout éventuel, additif, d'un statut de livraison sur `LoginChallenge` si D-09 le requiert).
5. Décisions à fournir : D-09 (timeout), D-14 (contenu), confirmation de l'expéditeur vérifié.

DEV-01.4 (routes `login`/`verify`/`resend`/`abandon`/`status`, limites globales, attestation IP) et DEV-01.5 (`JwtStrategy`, `logout`, hooks de révocation, bascule) suivront.

---

**Fin du lot DEV-01.2. La 2FA n'est pas opérationnelle : seules ses fondations techniques sont en place. En attente de validation avant DEV-01.3.**
