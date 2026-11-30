# DEV-01.3 — Service OTP et intégration Brevo

Date : 30 novembre 2026. Cabinet Bah-Leroux — Velarium.

**Statut : service d'envoi OTP et orchestration réalisés et testés avec un transport simulé. La 2FA n'est PAS opérationnelle.** Le parcours de connexion actif est inchangé, aucune route n'est exposée, aucun appel réel à Brevo n'a été effectué et aucun e-mail n'a été envoyé. La migration n'est toujours pas appliquée sur Neon.

Références : `docs/dev-01-1-audit-authentification-2fa.md`, `docs/dev-01-2-fondations-securite-2fa.md`.

---

## 1. État Git initial et final

| | API (`velarium_api`) | Front (`velarium_front`) |
| --- | --- | --- |
| Branche / HEAD (inchangés) | `BahLeroux5` / `8945e4d` | `BahLeroux6` / `d2954e3` |
| Initial | `finance.service.ts` (UI-02.2.1) + fichiers DEV-01.1/01.2 non commités | 24 entrées UI-02.2.1 |
| Final | Initial + fichiers DEV-01.3 (§13) | **Identique, 24 entrées, aucun fichier touché** |

Aucun commit, stash, push, restauration ni changement de branche. `finance.service.ts` est inchangé par ce lot (11 insertions, 1 suppression, issues d'UI-02.2.1). La proposition de trois commits séparés (finance API, UI-02.2.1 front, authentification) du rapport DEV-01.2 §1.1 reste valable ; elle inclut désormais les fichiers du §13.

---

## 2. Architecture du transport Brevo

```text
src/common/mail/
  brevo-settings.ts               configuration (déplacée à l'identique depuis invitations/)
  brevo-transactional.client.ts   client HTTP unique : requête, timeout, classification
  email-text.ts                   échappement HTML, valeurs mono-ligne
src/modules/auth/invitations/
  brevo-settings.ts               réexportation (compatibilité des imports existants)
  brevo-invitation.transport.ts   adaptateur invitation → client commun (contrat inchangé)
src/modules/auth/login-security/
  login-otp-email.template.ts     e-mail D-14 (HTML + texte)
  login-otp-mailer.ts             rendu + 1 envoi, plafond 10 s
  login-otp-delivery.service.ts   orchestration challenge ↔ envoi
```

`BrevoTransactionalClient` centralise :

| Responsabilité | Mise en œuvre |
| --- | --- |
| Authentification | En-tête `api-key` uniquement ; endpoint figé `https://api.brevo.com/v3/smtp/email` (non configurable : empêche l'exfiltration de la clé) |
| Expéditeur | Adresse : `BREVO_SENDER_EMAIL` (jamais par message). Nom : `BREVO_SENDER_NAME`, ou nom imposé par message (OTP : « Cabinet Bah-Leroux ») |
| Construction | Validation locale avant tout réseau : destinataire, UUID d'idempotence, objet mono-ligne (anti-injection d'en-têtes), tags, nom, corrélation |
| Délai | `AbortSignal.timeout(min(BREVO_HTTP_TIMEOUT_MS, plafond))` ; le plafond ne peut que réduire |
| Tentatives | **Une seule**, jamais de retry automatique |
| Classification | `ACCEPTED` / `REJECTED (retryable)` / `UNCERTAIN`, codes contrôlés, catégories dérivées (§6) |
| Secrets | Aucune journalisation ; corps du fournisseur jamais retourné (seuls `messageId` en 201 et `code` en 400 sont lus) ; la clé n'apparaît ni dans le corps ni dans les résultats |

`fetch` natif, aucune dépendance ajoutée, aucun SDK.

---

## 3. Réutilisation du service d'invitations

- Le corps de l'ancien `BrevoInvitationTransport` (requête, classification, erreurs réseau) a été **extrait** dans le client commun. Le transport d'invitation devient un adaptateur : préparation locale identique (lien d'activation strict, adresse, UUID, rendu), puis `client.send(...)`, puis conversion 1:1 du résultat (`ACCEPTED→SUBMITTED`, `REJECTED→NOT_SUBMITTED`, `UNCERTAIN→AMBIGUOUS`).
- `classifyBrevoResponse` et `classifyBrevoNetworkError` restent exportées avec le même contrat.
- `brevo-settings.ts` a été déplacé à l'identique dans `src/common/mail/` ; l'ancien chemin réexporte les mêmes symboles.
- Le module du worker (`invitation-delivery-worker.module.ts`), le worker, le processeur, l'outbox et le template d'invitation **ne sont pas modifiés**. Le worker reste **dormant** (processus séparé, `INVITATION_DELIVERY_WORKER_ENABLED`) : rien n'a été réactivé.
- **Preuve de non-régression** : `test/auth-dev01-3-invitation-transport.test.ts`, écrit et exécuté **avant** l'extraction (4/4), puis réexécuté après (4/4). Il fige l'URL, la méthode, les en-têtes, le **corps JSON exact octet pour octet**, la classification de 14 réponses HTTP, les erreurs réseau et l'absence de retry.

---

## 4. Service d'envoi OTP

`LoginOtpMailer.send(mail)` :

1. rend l'e-mail D-14 (`renderLoginOtpEmail`) avec l'heure serveur (`Clock`) et le fuseau `INVITATION_EMAIL_TIMEZONE` ;
2. construit le message : destinataire = **adresse du compte** transmise par le service de challenges, expéditeur « Cabinet Bah-Leroux », tag `velarium-login-otp`, clé d'idempotence **déterministe par (challenge, version de code)** au format UUID ;
3. effectue **un** envoi avec le plafond `LOGIN_OTP_POLICY.deliveryTimeoutMs` = **10 s** (D-09) ;
4. toute exception du transport est classée **UNCERTAIN** (une exception ne prouve jamais un non-envoi).

`LoginOtpDeliveryService` (orchestration, §5) :

- `start(userId)` : mot de passe **déjà** vérifié par l'appelant ; crée le challenge et envoie le premier code ;
- `resend(reference)` : renvoi contrôlé.

Le résultat (`OtpDispatchResult`) contient la référence publique, le statut `ACCEPTED|UNCERTAIN`, l'adresse **masquée**, les échéances et les compteurs. **Il ne contient jamais le code** (vérifié par test). Aucune adresse fournie par le navigateur n'est acceptée : l'API du service ne prend qu'un `userId` ou une référence.

Paramètres : uniquement ceux de `login-otp-policy.ts` (source de vérité DEV-01.2, complétée par `deliveryTimeoutMs`). Aucune constante dupliquée dans les services ; les valeurs miroir des CHECK SQL de DEV-01.2 sont inchangées.

---

## 5. Orchestration transactionnelle

```text
T1  (transaction, verrous User → LoginChallenge)
    create : PENDING précédent → SUPERSEDED ; INSERT challenge (HMAC) ; CHALLENGE_CREATED ; OTP_SEND_REQUESTED
    reissue : codeVersion+1 ; OTP_CODE_REISSUED ; OTP_SEND_REQUESTED      (ou OTP_RESEND_REJECTED + refus)
    COMMIT  ── aucun verrou ni transaction au-delà
──  Appel Brevo unique (≤ 10 s), HORS transaction ; le code n'existe qu'en mémoire dans cette pile d'appel
T2  (transaction, verrous User → LoginChallenge)
    OTP_SEND_ACCEPTED | OTP_SEND_FAILED:<code> | OTP_SEND_UNCERTAIN:<code>
    + si échec CERTAIN du PREMIER envoi et challenge encore PENDING à la même version : REVOKED / DELIVERY_FAILED
    COMMIT
```

- La configuration Brevo est vérifiée **avant T1** : en cas d'indisponibilité, `DELIVERY_UNAVAILABLE` sans aucune écriture (ni challenge ni renvoi consommé).
- La destination est lue **sous le verrou utilisateur dans T1** : c'est l'adresse du compte à l'instant de l'émission.
- Le code n'est ni persisté en clair, ni journalisé, ni retourné. Limite JavaScript : une chaîne ne peut pas être effacée de la mémoire. La référence est abandonnée dès l'appel au transport et le ramasse-miettes la libère ensuite.
- **Aucune garantie « exactement une fois »** entre PostgreSQL et Brevo : un e-mail peut être accepté sans que T2 soit écrit (crash), ou ne jamais partir après T1 (crash). Les deux cas sont traçables et récupérables (§6).
- **Aucun résultat d'envoi ne crée de session.** Seul `verify` avec le bon code le fait (DEV-01.2).

---

## 6. Gestion des échecs et résultats incertains

| Résultat Brevo | Classe | Catégorie | Premier envoi | Renvoi |
| --- | --- | --- | --- | --- |
| 201 + `messageId` valide | ACCEPTED | `ACCEPTED` | `delivery: ACCEPTED` | idem |
| 201 sans `messageId`, 202, 3xx, corps illisible | UNCERTAIN | `UNCERTAIN` | challenge conservé, `delivery: UNCERTAIN` | idem |
| 400 doublon d'idempotence | UNCERTAIN | `UNCERTAIN` | idem | idem |
| 5xx | UNCERTAIN | `PROVIDER_TEMPORARY_ERROR` | idem | idem |
| Timeout / interruption après connexion / exception | UNCERTAIN | `UNCERTAIN` | idem | idem |
| 400 générique, 404–406 | REJECTED | `PERMANENT_FAILURE` | **challenge révoqué** (DELIVERY_FAILED), `DELIVERY_FAILED` | **invalidation explicite** |
| 401, 403, 402, 400 crédits/auth | REJECTED | `CONFIGURATION_ERROR` | idem | idem |
| 429 | REJECTED (retryable) | `RATE_LIMITED` | idem | idem |
| Connexion jamais établie (ECONNREFUSED, DNS, TLS) | REJECTED (retryable) | `TEMPORARY_FAILURE` | idem | idem |
| Configuration locale invalide | REJECTED | `CONFIGURATION_ERROR` | détectée avant T1 : `DELIVERY_UNAVAILABLE`, rien écrit | idem |

Situations analysées :

| Situation | Comportement (testé) |
| --- | --- |
| Brevo accepte mais la réponse est perdue | `UNCERTAIN` : le challenge reste PENDING, **le code éventuellement reçu reste valable**, aucune session créée par ce résultat |
| Refus définitif au premier envoi | Aucun code n'a pu être reçu → challenge révoqué `DELIVERY_FAILED`, nouvelle connexion requise |
| Révocation pendant l'envoi | Possible car aucun verrou n'est tenu pendant l'appel ; le code envoyé est refusé (`CHALLENGE_CLOSED`) ; l'acceptation reste journalisée ; si l'envoi échoue, la fin d'origine n'est pas écrasée |
| Désactivation pendant l'envoi | Le code reçu est refusé (`ACCOUNT_UNAVAILABLE`), challenge `ACCOUNT_INACTIVE`, aucune session |
| Deux renvois simultanés | Sérialisés par le verrou du challenge (T1) : un seul e-mail, l'autre `RESEND_TOO_EARLY` |
| Ancien e-mail reçu après le nouveau | L'ancien code est lié à l'ancienne version : refusé (et compté comme tentative) |
| Interruption entre T1 et l'envoi | Journal : `OTP_SEND_REQUESTED` sans issue ; reprise par renvoi **après 60 s** (consomme un renvoi) ou par une nouvelle connexion (supersession) ; aucun raccourci autour des limites |
| Interruption entre l'envoi et T2 | E-mail peut-être parti, issue non journalisée ; le code reste valable ; renvoi possible dans les limites |
| Adresse du compte modifiée avant un renvoi | Liaison cryptographique : renvoi refusé, aucun envoi ni vers l'ancienne ni vers une autre adresse |

---

## 7. Gestion des renvois

- Délai de 60 s, 3 renvois au maximum, tentatives **jamais** remises à zéro, ancien code invalidé (version) : règles DEV-01.2 inchangées.
- Refus (`RESEND_TOO_EARLY` avec `retryAfterSeconds`, `RESEND_LIMIT`) : **journalisés** (`OTP_RESEND_REJECTED`), aucun e-mail.
- **Échec certain d'un renvoi (décision validée : invalidation explicite).** La nouvelle version du code est validée en T1 avant l'appel HTTP, ce qui empêche deux renvois concurrents d'envoyer deux codes. Si Brevo refuse :
  - le challenge reste PENDING ;
  - l'erreur `OtpDeliveryError('DELIVERY_FAILED')` porte `previousCodeInvalidated: true`, `retryAfterSeconds` et `resendsRemaining`. L'invalidation n'est donc **jamais silencieuse** : la future route devra l'afficher ;
  - un nouveau renvoi est possible après 60 s ; l'échec compte comme un renvoi.
- Résultat incertain d'un renvoi : le nouveau code est valable (il a pu être reçu) ; l'ancien ne l'est plus.

---

## 8. Template HTML et texte

`login-otp-email.template.ts` :

| Élément | Valeur |
| --- | --- |
| Expéditeur (nom) | Cabinet Bah-Leroux |
| Objet | Votre code de vérification de connexion (**sans le code**, pour éviter son affichage dans les aperçus d'écran verrouillé) |
| Titre | Vérification de sécurité |
| Salutation | « Bonjour {nom du compte}, » (champ `User.name`, mono-ligne, 100 caractères max., échappé) ; « Bonjour, » si absent. Aucune civilité n'est stockée en base, donc aucune n'est inventée |
| Corps | Texte D-14, mot pour mot |
| Code | Bloc isolé, police à chasse fixe 34 px, espacement des lettres, `user-select: all`, zéros initiaux conservés ; texte brut : ligne dédiée |
| Validité | Validité réelle calculée sur `codeExpiresAt` du challenge. À 5 minutes : phrase D-14 (« … pendant 5 minutes (jusqu'à HH:MM TZ), dans la limite de la durée restante du challenge. »). En dessous (derniers renvois) : « … pendant N minute(s) (jusqu'à HH:MM TZ) : il s'agit de la durée restante de votre demande de connexion. » |
| Couleurs | #051B6D (bandeau, titre, code), #ED9724 (filet et bordure du code), #F4F6FB (fond), conteneur #FFFFFF, textes #0F172A / #475569 |
| Compatibilité | Mise en page par tableaux `role="presentation"`, largeur 560 px et `max-width`, styles en ligne, `bgcolor` (Outlook), `viewport`, preheader masqué sans le code, polices système |
| Exclusions vérifiées par test | Aucun `<a>`/`href`, aucune image, aucune URL `http(s)`, aucun script, formulaire ou ressource distante, aucun pixel de suivi, aucune donnée dossier/client/finance |

**Logo** : non intégré. Aucune URL publique fiable n'est accessible aux clients de messagerie (`WEB_URL` est l'origine applicative, locale en développement), et les images en `data:` sont bloquées par Gmail. Un en-tête textuel institutionnel est utilisé. Une URL de logo hébergée publiquement en HTTPS pourra être ajoutée ultérieurement si elle est fournie.

---

## 9. Variables d'environnement nécessaires

Réutilisées (noms uniquement ; **aucun `.env` modifié**, aucune valeur lue ni affichée) :

| Variable | Usage OTP |
| --- | --- |
| `BREVO_API_KEY` | Authentification (en-tête `api-key`) |
| `BREVO_SENDER_EMAIL` | Adresse d'expédition — **doit être vérifiée dans Brevo** (non confirmé) |
| `BREVO_SENDER_NAME` | Non utilisé pour l'OTP (nom imposé « Cabinet Bah-Leroux ») ; reste utilisé par les invitations |
| `BREVO_HTTP_TIMEOUT_MS` | Plafonné à 10 s pour l'OTP (ne peut que réduire) |
| `INVITATION_EMAIL_TIMEZONE` | Fuseau d'affichage de l'heure d'expiration (défaut `Africa/Abidjan`) |

Nouvelles (déjà documentées en DEV-01.2) : `AUTH_OTP_KEYRING`, `AUTH_OTP_ACTIVE_KEY_VERSION`.

Aucune variable n'est requise au démarrage : `LoginSecurityModule` reste importé nulle part et toute configuration est lue à l'usage. Aucune nouvelle variable Brevo n'est nécessaire.

---

## 10. Journalisation

Migration `20261130000000_add_login_otp_foundations` (**non appliquée**, modifiée avec validation explicite) : trois valeurs ont été ajoutées à `AuthSecurityEventType`, avec leurs règles CHECK.

| Événement | Quand | Motif |
| --- | --- | --- |
| `OTP_SEND_REQUESTED` | T1, même transaction que la création ou le renvoi | — |
| `OTP_SEND_ACCEPTED` *(nouveau)* | T2, acceptation Brevo — **pas une preuve de livraison** | — |
| `OTP_SEND_FAILED` | T2, échec certain | Obligatoire (`PROVIDER_RATE_LIMITED`, `PROVIDER_AUTH_REJECTED`, …) |
| `OTP_SEND_UNCERTAIN` *(nouveau)* | T2, résultat incertain | Obligatoire (`TIMEOUT`, `PROVIDER_UNAVAILABLE`, `AMBIGUOUS_RESPONSE`, …) |
| `OTP_CODE_REISSUED` | T1, renvoi effectif | — |
| `OTP_RESEND_REJECTED` *(nouveau)* | T1, renvoi refusé | Obligatoire (`RESEND_TOO_EARLY`, `RESEND_LIMIT`) |
| `CHALLENGE_REVOKED` | T2, premier envoi en échec certain | `DELIVERY_FAILED` |

Les trois nouveaux types exigent `challengeId` et `userId` ; `OTP_SEND_UNCERTAIN` et `OTP_RESEND_REJECTED` exigent un motif contrôlé. Jamais enregistrés (vérifié en base par test) : code, empreinte HMAC, clé Brevo, clé OTP, contenu de l'e-mail, adresse, référence publique, JWT, corps du fournisseur. Le journal reste append-only, horodaté par PostgreSQL. Un refus de renvoi sur un challenge inconnu ou clos n'est pas journalisé : aucune référence de challenge exploitable n'existe.

---

## 11. Résultats des tests

| Suite | Commande | Résultat |
| --- | --- | --- |
| Non-régression invitations (avant **et** après extraction) | `node --import tsx --test test/auth-dev01-3-invitation-transport.test.ts` | **4/4** et **4/4** |
| Client Brevo, template, mailer | `node --import tsx --test test/auth-dev01-3-brevo-otp.test.ts` | **18/18** |
| Orchestration PostgreSQL (transport simulé) | `PG_BIN=… node test/finance-f03-integration.run.cjs test/auth-dev01-3-delivery.pg.ts` | **17/17**, migrations appliquées, « No difference detected » |
| DEV-01.2 unitaires | `test/auth-dev01-2-otp.test.ts` | **14/14** (attente mise à jour pour `deliveryTimeoutMs`) |
| DEV-01.2 PostgreSQL | `test/auth-dev01-2-integration.pg.ts` | **31/31** |
| Baseline backend (5 suites) | cf. DEV-01.2 | **65/65** |
| PostgreSQL finance F03 | runner sans argument | **7/7** |

Couverture demandée : construction de la requête ; adresse du compte ; objet et contenu ; HTML et texte ; zéros initiaux ; échappement (`<script>`, guillemets, CR/LF) ; timeout de 10 s (plafond mesuré, délai réel dépassé → `TIMEOUT`) ; réponse valide et inattendue ; 400, 401, 402, 403, 404, 429, 5xx, 202, 3xx ; interruption réseau avant et après connexion ; incertain ; **absence de retry** (un seul appel dans chaque cas) ; limites de renvoi ; concurrence des renvois ; révocation et désactivation **pendant** l'envoi (ces scénarios provoqueraient un interblocage si un verrou était tenu pendant l'appel HTTP) ; invalidation des anciens codes ; interruption simulée entre T1 et l'envoi ; absence de secrets en base et dans le journal ; aucune sortie console pendant les envois ; absence statique de `console`, `Logger` ou `process.stdout/stderr` dans les fichiers concernés ; non-régression des invitations.

Toutes les bases utilisées sont des clusters PostgreSQL 18 jetables (`127.0.0.1:54329`), avec garde de cible au chargement de chaque fichier ; configurations Brevo et clés OTP fictives et locales.

---

## 12. TypeScript, ESLint et build

| Contrôle | Résultat |
| --- | --- |
| `tsc --project tsconfig.build.json --noEmit --incremental false` | **Réussi** |
| `tsc --noEmit --incremental false` (global) | Seule l'erreur **préexistante** `sanctions-storage.spec.ts(33,54)` TS2554 |
| `nest build` (sortie dans `dist/`, ignoré par Git) | **Réussi** |
| `prisma validate` / `prisma generate` | Valide / client régénéré (`generated/`, ignoré) |
| ESLint ciblé (16 fichiers : `src/common/mail/*`, transport et réexportation d'invitation, `login-security/*` ; sans `--fix`, 4 Go de mémoire) | **Exécuté**. Règles de fond : **0** pour le code nouveau. 1 `no-control-regex` sur `src/common/mail/brevo-settings.ts:36`, ligne **préexistante** déplacée à l'identique (rejet volontaire des caractères de contrôle). 380 `prettier/prettier` de mise en forme : style compact identique au code existant (référence : 205 erreurs Prettier sur 3 fichiers d'authentification non touchés, plus 5 erreurs de fond préexistantes). Aucun reformatage massif n'a été appliqué |

Non exécutés : tests et build frontend (front non modifié), autres suites PostgreSQL finance, specs Jest (interdites).

---

## 13. Fichiers modifiés

**Créés** :

- `src/common/mail/brevo-settings.ts` (déplacé à l'identique, commentaire d'en-tête ajusté)
- `src/common/mail/brevo-transactional.client.ts`
- `src/common/mail/email-text.ts`
- `src/modules/auth/login-security/login-otp-email.template.ts`
- `src/modules/auth/login-security/login-otp-mailer.ts`
- `src/modules/auth/login-security/login-otp-delivery.service.ts`
- `test/auth-dev01-3-invitation-transport.test.ts`, `test/auth-dev01-3-brevo-otp.test.ts`, `test/auth-dev01-3-delivery.pg.ts`
- `docs/dev-01-3-service-otp-brevo.md`

**Modifiés** :

- `src/modules/auth/invitations/brevo-invitation.transport.ts` : adaptateur du client commun, contrat inchangé
- `src/modules/auth/invitations/brevo-settings.ts` : réexportation
- `src/modules/auth/login-security/login-challenge.service.ts` : destinataire retourné, `OTP_SEND_REQUESTED` optionnel en T1, refus de renvoi journalisés, `settleDelivery` (T2)
- `src/modules/auth/login-security/login-otp-policy.ts` : `deliveryTimeoutMs: 10_000`
- `src/modules/auth/login-security/login-security.module.ts` : fournisseurs Brevo, mailer, orchestration (module toujours **dormant**)
- `prisma/schema.prisma` et `prisma/migrations/20261130000000_add_login_otp_foundations/migration.sql` : 3 types d'événements et règles CHECK (migration non appliquée)
- `test/auth-dev01-2-otp.test.ts` : attente de la politique (`deliveryTimeoutMs`)

**Non modifiés** : parcours de connexion (`auth.controller.ts`, `auth.service.ts`, `auth.module.ts`, `jwt.strategy.ts`), `AppModule`, worker, processeur et template d'invitation, finance, permissions, `.env`, `proxy.ts`, **frontend**.

---

## 14. Risques résiduels

| Priorité | Risque |
| --- | --- |
| **P0** | La connexion reste au mot de passe seul : **2FA non opérationnelle** |
| P1 | Expéditeur Brevo non vérifié, clé et quotas non testés en réel (§16) |
| P1 | Disponibilité : une panne Brevo bloquera toutes les connexions après la bascule (choix assumé : aucun contournement) |
| P1 | Limites globales par compte et par IP toujours absentes (DEV-01.4) : seul le plafond par challenge (4 e-mails) borne le spam |
| P2 | Pas de garantie « exactement une fois » ; un e-mail peut arriver pour un challenge révoqué entre-temps (code alors refusé) |
| P2 | Un échec certain lors d'un renvoi invalide l'ancien code (décision validée, signalée explicitement à l'appelant) |
| P2 | L'envoi synchrone ajoute jusqu'à 10 s à la future réponse de connexion ou de renvoi |
| P2 | Les refus de renvoi sont journalisés à chaque appel : volume à borner par la limitation globale |
| P3 | `INVITATION_EMAIL_TIMEZONE` sert aussi à l'OTP (nom historique) |
| P3 | Le code existe en mémoire sous forme de chaîne JavaScript non effaçable jusqu'au ramasse-miettes |
| P3 | Les règles Prettier ne sont pas respectées, comme pour le code existant |

---

## 15. Décisions encore ouvertes

| ID | Sujet | Statut |
| --- | --- | --- |
| D-09 | Timeout et envoi | **Résolue** (10 s, synchrone, sans retry, sans file) |
| D-14 | Contenu de l'e-mail | **Résolue** (texte D-14 ; adaptation de la phrase de validité pour une durée réduite) |
| — | Journal : 3 nouveaux types | **Résolue** (validée) |
| — | Échec certain d'un renvoi | **Résolue** (invalidation explicite, validée) |
| D-03 | Quotas par compte | Ouverte — DEV-01.4 |
| D-08 | Attestation IP | Ouverte — DEV-01.4 |
| D-10 | Rétention | Ouverte — proposition DEV-01.2 §9.3 |
| D-12 | En-têtes de la page OTP (`proxy.ts`) | Ouverte — lot front |
| D-13 | Rotation `AUTH_SECRET` | Ouverte — déploiement |
| D-15 | Commits de sauvegarde | Ouverte — autorisation requise |
| Nouveau | URL publique HTTPS du logo officiel | Ouverte, facultative |
| Nouveau | Confirmation de l'expéditeur vérifié et autorisation d'un envoi de test | Ouverte — §16 |

Aucune décision ouverte ne bloquait DEV-01.3.

---

## 16. Procédure future de vérification réelle de Brevo

**À exécuter uniquement après autorisation explicite.** Aucun de ces points n'a été réalisé.

1. **Expéditeur** : dans l'interface Brevo, confirmer que l'adresse `BREVO_SENDER_EMAIL` appartient à un domaine authentifié (SPF, DKIM, DMARC alignés), et que la clé API est active, avec des crédits et des quotas suffisants. Ne copier aucune valeur dans un ticket ou un document.
2. **Environnement** : poste ou serveur de recette ; `.env` de recette distinct ; base locale ou branche Neon dédiée, jamais la production.
3. **Envoi de test unique** : script ponctuel (non commité), utilisant `BrevoTransactionalClient` et `renderLoginOtpEmail` avec un code fictif évident (par exemple `000000`), vers **une adresse interne désignée par écrit**. Une seule exécution, sans boucle.
4. **Contrôles** : résultat `ACCEPTED` et `messageId` ; réception ; rendu dans Outlook (bureau et web), Gmail (web et mobile) et Apple Mail ; absence de lien et d'image ; code copiable ; objet et nom d'expéditeur ; en-têtes SPF/DKIM `pass` ; classement hors spam.
5. **Cas d'erreur** (facultatif, sur autorisation) : clé révoquée volontairement → `CONFIGURATION_ERROR`. Ne pas provoquer de 429 sur le compte réel.
6. **Traçabilité** : consigner la date, l'auteur, le `messageId` et le résultat, sans secret.

---

## 17. Préparation de DEV-01.4

Objet proposé : **routes d'authentification OTP, encore non branchées au frontend, avec bascule différée**.

1. Adapter `POST /api/auth/login` derrière un interrupteur explicite (désactivé par défaut) : mot de passe vérifié, puis `LoginOtpDeliveryService.start`, sans aucun JWT.
2. Ajouter `POST /api/auth/login/verify`, `/resend`, `/abandon`, `/status` (contrat DEV-01.1 §11) ; mapper `LoginChallengeError` et `OtpDeliveryError` vers les statuts HTTP et les codes métier, y compris `previousCodeInvalidated`.
3. Limitation globale : quotas persistants par compte (D-03), limitation par IP avec attestation signée (D-08), adaptation de `AuthRateLimitGuard` (identité extraite de la référence).
4. Importer `LoginSecurityModule` dans `AuthModule` uniquement derrière cet interrupteur. Aucune variable ne doit devenir obligatoire avant la bascule.
5. Prérequis de l'activation réelle : migration appliquée sur Neon (autorisation), `AUTH_OTP_*` configurées, §16 réalisé.

DEV-01.5 portera ensuite sur `JwtStrategy` (`sid`/`amr`), `/auth/logout`, les hooks de révocation et la bascule coordonnée avec le frontend.

---

**Fin du lot DEV-01.3. La 2FA n'est pas opérationnelle. En attente de validation avant le branchement des routes d'authentification.**
