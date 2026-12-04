# Déploiement Vercel — projet API (NestJS)

Branche : `BahLeroux6`. Aucune valeur secrète n'est écrite ici : les colonnes « Valeur recommandée » ne contiennent que des
valeurs non secrètes ou le **format** attendu. Les secrets se génèrent hors dépôt et se saisissent dans *Project Settings →
Environment Variables* (jamais dans un fichier `.env` committé).

## Projet Vercel

| Réglage | Valeur |
|---|---|
| Framework / entrée | NestJS (détection automatique), entrée `src/main.ts` |
| Install / Build | `npm ci` / `npm run build` (`prisma generate && nest build`) — **aucun `migrate deploy`** |
| Node.js | 22.x (`engines`) |
| Région | `iad1` (proche de Neon `us-east-1`) |
| Durée max. d'une fonction | 60 s (`vercel.json`) |
| Ressources incluses | `node_modules/pdfkit/js/data/**` (polices PDFKit), `src/assets/**`, `dist/src/assets/**` (logo) |
| Protection de déploiement | **Désactivée en production** pour ce projet (le front l'appelle de serveur à serveur) |
| Crons | **Non activés** : voir `deploy/vercel.crons.json` |

Les migrations Prisma se jouent depuis un poste ou une CI avec l'URL **directe** de Neon, jamais pendant le build.

## Variables d'environnement

Légende : **O** obligatoire · **C** conditionnel · **F** facultatif.

### Base de données et sécurité

| Variable | | Valeur recommandée / format |
|---|---|---|
| `DATABASE_URL` | O | URL Neon **pooler** (`…-pooler…`), `sslmode` conservé. Les migrations utilisent l'URL directe, hors Vercel |
| `DATABASE_POOL_MAX` | F | `3` (valeur par défaut hébergée si absente ; 1 à 20) |
| `JWT_SECRET` | O | secret aléatoire ≥ 32 octets ; **différent** de tous les autres secrets |
| `TRUSTED_CLIENT_IP_ATTESTATION_SECRET` | O | ≥ 32 octets aléatoires en base64/hex (`[A-Za-z0-9+/=_-]{43,}`), **identique** à celui du projet front, différent de `JWT_SECRET` |
| `AUTH_OTP_KEYRING` | O | `1:<64 caractères hex>` (clé maître 256 bits par version, plusieurs versions séparées par des virgules) |
| `AUTH_OTP_ACTIVE_KEY_VERSION` | O | `1` (version utilisée pour les nouveaux codes ; doit exister dans le trousseau) |
| `AUTH_2FA_REQUIRED` | F | **absente** ou `true` (toute autre valeur empêche le démarrage) |
| `WEB_URL` | O | origine HTTPS du front, sans chemin (ex. `https://app.<domaine>`) : liens des e-mails, CORS, retour Google |
| `CRON_SECRET` | C | ≥ 32 caractères aléatoires ; requis pour les tâches planifiées (Vercel Cron l'envoie en `Authorization: Bearer`) |

### Stockage Cloudflare R2 (S3 compatible)

| Variable | | Valeur recommandée / format |
|---|---|---|
| `S3_BUCKET` | O | nom du bucket **privé** (documents, justificatifs financiers, contrats) |
| `S3_ENDPOINT` | O | `https://<account>.r2.cloudflarestorage.com` |
| `S3_REGION` | F | `auto` |
| `S3_ACCESS_KEY_ID` | O | clé d'accès R2 (droits lecture/écriture/suppression/liste sur le bucket) |
| `S3_SECRET_ACCESS_KEY` | O | secret R2 |
| `SANCTIONS_S3_BUCKET` | C | bucket **privé distinct** des justificatifs de sanctions (requis si le module est utilisé) |
| `DOCUMENT_MAX_FILE_BYTES` | F | limite documentaire (octets) ; vide = pas de limite configurée |

Configuration R2 à faire hors code : CORS du/des bucket(s) pour l'origine du front (méthode `PUT`, en-têtes `Content-Type`,
`If-None-Match`), bucket privé sans domaine public, règle de cycle de vie facultative sur les préfixes `user-contracts-tmp/` et
`sanctions-private/tmp/` (la tâche `maintenance` les purge déjà).

### E-mail (Brevo) et invitations

| Variable | | Valeur recommandée / format |
|---|---|---|
| `BREVO_API_KEY` | O | clé API Brevo (ASCII imprimable, 20 à 512 caractères) |
| `BREVO_SENDER_EMAIL` | O | adresse expéditrice vérifiée chez Brevo |
| `BREVO_SENDER_NAME` | O | `Cabinet de Maître Bah-Leroux` (70 caractères max.) |
| `BREVO_HTTP_TIMEOUT_MS` | F | `10000` (1000 à 30000) |
| `INVITATION_EMAIL_TIMEZONE` | F | `Africa/Abidjan` |
| `INVITATION_DELIVERY_KEYRING` | O | `1:<64 hex>[,2:<64 hex>]` — **différent** de `AUTH_OTP_KEYRING` |
| `INVITATION_DELIVERY_ACTIVE_KEY_VERSION` | O | `1` |
| `INVITATION_DELIVERY_WORKER_ENABLED` | C | `true` **seulement** pour activer l'envoi des invitations par la tâche planifiée ; sinon absente |
| `NOTIFICATIONS_EMAIL_SWEEPER` | F | `off` (le balayage permanent est de toute façon inactif sur Vercel) |
| `INVITATION_LINK_TTL_SECONDS` | F | `172800` |
| `INVITATION_PASSWORD_TTL_SECONDS` | F | `172800` |
| `INVITATION_MAX_ACTIVATION_ATTEMPTS` | F | `5` |
| `INVITATION_RESEND_COOLDOWN_SECONDS` | F | `60` |
| `INVITATION_MAX_PER_IDENTITY_PER_DAY` | F | `5` |
| `INVITATION_DELIVERY_MIN_REMAINING_SECONDS` | F | `3600` |
| `INVITATION_DELIVERY_MAX_ATTEMPTS` | F | `3` |
| `INVITATION_DELIVERY_LEASE_SECONDS` | F | `60` (doit dépasser `BREVO_HTTP_TIMEOUT_MS` + marge) |
| `INVITATION_DELIVERY_RETRY_BASE_SECONDS` | F | `60` |
| `INVITATION_DELIVERY_RECORD_MARGIN_SECONDS` | F | `15` |
| `INVITATION_DELIVERY_WORKER_POLL_SECONDS` | F | `30` (sans effet hébergé : une passe par appel) |
| `INVITATION_DELIVERY_WORKER_BATCH_SIZE` | F | `10` |

### Google Calendar

| Variable | | Valeur recommandée / format |
|---|---|---|
| `GOOGLE_CLIENT_ID` | C | identifiant OAuth Google (requis si Google Calendar est utilisé) |
| `GOOGLE_CLIENT_SECRET` | C | secret OAuth Google |
| `GOOGLE_REDIRECT_URI` | C | `https://<domaine-api>/api/google-calendar/callback` — déclarée à l'identique dans la console Google (domaine **fixe**) |
| `GOOGLE_OAUTH_STATE_SECRET` | C | secret aléatoire ≥ 32 octets |
| `GOOGLE_TOKEN_ENCRYPTION_KEY` | C | 64 caractères hexadécimaux (clé AES-256) |
| `GOOGLE_CALENDAR_TIMEZONE` | F | `Africa/Abidjan` |

### Environnement et options

| Variable | | Valeur recommandée / format |
|---|---|---|
| `NODE_ENV` | — | positionnée par Vercel (`production`) |
| `PORT` | — | positionnée par la plateforme |
| `VERCEL` | — | positionnée par Vercel : active le mode hébergé (pool de 3, pas de minuteur, Swagger fermé, CORS strict) |
| `HOSTED` | F | `true` pour un autre hébergeur serverless (mêmes effets que `VERCEL`) |
| `SWAGGER_ENABLED` | F | hors hébergement seulement ; `false` pour fermer Swagger en local |

## Tâches planifiées (préparées, non activées)

| URL (GET ou POST, `Authorization: Bearer <CRON_SECRET>`) | Rôle | Cadence |
|---|---|---|
| `/api/internal/cron/notifications` | e-mails de notification en attente, reprises, verrous expirés (1 lot) | 1 min (Pro) |
| `/api/internal/cron/invitations` | e-mails d'invitation : récupération, expiration, purge, une passe bornée à 40 s | 2 min (Pro) |
| `/api/internal/cron/maintenance` | purge des envois directs abandonnés ou invalides (> 1 h) et des marqueurs consommés | 1 h |

Sur le plan **Hobby**, le cron Vercel est quotidien : appeler les trois URL depuis un planificateur externe toutes les 1 à 5
minutes. Le plan **Pro** est requis pour un usage commercial (cabinet) et les cadences à la minute.
