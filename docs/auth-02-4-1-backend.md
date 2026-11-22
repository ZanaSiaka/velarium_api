# AUTH-02.4.1 — Correctifs d'intégration (backend)

Date : 19 novembre 2026. Dépôt `velarium_api`. Aucune migration, aucun accès Neon, aucun compte modifié, aucun seed, aucun email, aucun worker, `InvitationFoundationModule` **toujours non importé**, aucun secret `.env` modifié, aucun test Jest, aucun commit, push ni déploiement. Aucun changement de schéma Prisma.

Légende : **IMPLÉMENTÉ** · **PRÉPARÉ MAIS INACTIF** · **NON IMPLÉMENTÉ** · **À VALIDER**.

## 1. Fichiers examinés

`docs/auth-02-1…02-3-4-implementation.md`, `velarium_front/docs/auth-02-4-implementation.md` ; `invitation-authorization.service.ts`, `invitation-authorization.guard.ts`, `invitation-policy.ts`, `invitation-transactions.ts`, `invitations.controller.ts`, `invitations.service.ts`, `invitation-delegations.service.ts`, `invitation-authority-core.module.ts`, `invitation-foundation.module.ts`, `user-administration.service.ts`, `auth-rate-limit.guard.ts`, `auth.controller.ts`, `main.ts`, `.env.example`.

Comment le backend détermine les habilitations (avant cette phase) :

| Cas | Règle (`InvitationAuthorizationService.capabilities`) |
| --- | --- |
| Responsable principal | `InvitationAuthority(id='cabinet').principalUserId === acteur`, principal actif et AVOCAT, acteur actif et AVOCAT |
| AVOCAT délégué | Délégation `revokedAt=null`, `grantedById` = principal courant, `authorityVersion` = version courante, rôles non vides et tous dans `DELEGATE_ASSIGNABLE_ROLES` (jamais AVOCAT) |
| Rôles du délégué | Ceux de sa délégation, dédupliqués |
| AVOCAT sans délégation, ou autre rôle | 403 |
| Compte inactif ou absent | 401 |
| Autorité absente ou principal inopérant | **403** (« Aucune autorité d'invitation effective ») |

## 2. Problèmes confirmés

1. **Aucun endpoint n'expose les capacités** de l'utilisateur courant.
2. **Erreurs 500 avant migration.** `InvitationManagerGuard` et `InvitationPrincipalGuard` appelaient `capabilities()` avec le client Prisma direct, hors de `invitationTransaction` : table absente → `P2021` brut → 500. Même défaut pour `list`, `detail`, la liste des délégations (`$transaction` sans mappage) et la recherche initiale de l'activation publique.
3. **Autorité absente traitée comme un refus** (403) et non comme une indisponibilité.
4. **Limitation par IP faussée.** `AuthRateLimitGuard` utilise uniquement `req.socket.remoteAddress` (aucun `trust proxy`, aucun `X-Forwarded-For`, ce qui est correct). Or le frontend appelle l'API **depuis son serveur** (Server Actions, `authorize` de NextAuth). Le pair TCP est donc le serveur Next, et le seuil par IP devient **global pour tout le cabinet** :
   - connexion AUTH-01 : 30 par 5 min ;
   - activation : 20 par 5 min.

   Un tiers peut ainsi bloquer tout le monde. Les seuils par identité (email ou token) et le plafond persistant de tentatives d'activation restent efficaces.

## 3. Modifications réalisées

| Fichier | Changement | État |
| --- | --- | --- |
| `invitation-transactions.ts` | `mapInvitationPersistenceError()` extrait de `invitationTransaction` (mêmes règles : conflits → 409 ; table, colonne ou enum absents → 503 ; **tout le reste relancé tel quel**) ; nouveau `invitationReadTransaction()` (RepeatableRead, sans verrou d'écriture) | IMPLÉMENTÉ |
| `invitation-authorization.service.ts` | Évaluation unique privée `evaluate()` (sans duplication) ; `capabilities()` conserve son contrat (lève 403) ; nouveau `describeCapabilities()` (renvoie `NONE`) ; autorité absente ou inopérante → **503** | IMPLÉMENTÉ |
| `invitation-authorization.guard.ts` | Les deux guards évaluent dans `invitationReadTransaction` → 503 contrôlé au lieu de 500 | IMPLÉMENTÉ (module inactif) |
| `invitations.controller.ts` | `GET /invitations/capabilities`, déclaré **avant** `GET /invitations/:id` | PRÉPARÉ MAIS INACTIF |
| `invitations.service.ts` | `list`/`detail` via `invitationReadTransaction` ; recherche initiale de l'activation mappée (503 contrôlé) | IMPLÉMENTÉ (module inactif) |
| `invitation-delegations.service.ts` | Liste via `invitationReadTransaction` | IMPLÉMENTÉ (module inactif) |
| `auth-rate-limit.guard.ts` | Attestation d'IP signée (§5), espaces de seaux `peer:` / `attested:` séparés | PRÉPARÉ MAIS INACTIF (aucun secret) |
| `.env.example` | Nom `TRUSTED_CLIENT_IP_ATTESTATION_SECRET`, **vide** | IMPLÉMENTÉ |

**Effets sur les consommateurs existants de `capabilities()` (À VALIDER) :**
- Ordre des contrôles : acteur (401) → autorité (503) → rôle et délégation (403). Un non-AVOCAT reçoit donc 503, et non 403, tant que l'autorité est absente.
- `UserAdministrationService` (actif) : comportement inchangé tant que l'autorité est absente (503 déjà renvoyé par le verrou). Un principal devenu inactif donne désormais 503 au lieu de 403.
- Activation publique : si l'autorité est inopérante pendant une activation, la réponse est **503 sans compter de tentative** (avant : 403 interne, compté comme un essai). La personne invitée n'est pas fautive, et ce message n'ouvre aucun oracle : il dépend de l'autorité, pas de l'invitation.

## 4. Contrat API définitif

`GET /api/invitations/capabilities` — JWT obligatoire (guard global), **sans autre guard** (un utilisateur sans habilitation reçoit `NONE`), `Cache-Control: private, no-store`. Une seule lecture cohérente (RepeatableRead) de l'acteur, de l'autorité et de la délégation.

```json
{ "kind": "PRINCIPAL" | "DELEGATE" | "NONE", "assignableRoles": ["…"], "canAdministerUsers": true, "authorityVersion": 4 }
```

| Situation | Réponse |
| --- | --- |
| Principal actif, AVOCAT | 200 `PRINCIPAL`, 7 rôles de `PRINCIPAL_ASSIGNABLE_ROLES`, `canAdministerUsers: true` |
| Délégation valide | 200 `DELEGATE`, rôles de la délégation (jamais AVOCAT), `canAdministerUsers: false` |
| AVOCAT sans délégation valide, autre rôle, délégation invalide (ancienne version, rôle interdit) | 200 `NONE`, `[]`, `false` |
| Non authentifié, compte inactif | 401 |
| Schéma non migré, autorité absente, principal inactif ou non AVOCAT | **503** contrôlé (jamais `NONE`) |
| Erreur inattendue | non masquée (500) |

La réponse ne contient ni identifiant de délégation, ni identité du principal, ni donnée sur d'autres utilisateurs. Routes de gestion existantes : guards → 401, 403 ou 503 contrôlés, plus de 500 avant migration.

## 5. Limitation par IP — modèle de confiance retenu

**Option A retenue : attestation signée d'IP cliente, produite par le serveur Next.js.**
- L'option B (appel direct du navigateur) obligerait à exposer l'API en CORS public, à élargir `connect-src` sur la page d'activation et à exposer l'URL de l'API au navigateur.
- Elle ne résoudrait pas non plus le problème si l'API est elle-même derrière un proxy, ce qu'on ne peut exclure faute de connaître l'hébergement.
- L'option A ne change pas l'architecture et reste désactivable.

| Élément | Décision |
| --- | --- |
| Frontières de confiance | Navigateur : **non fiable**. Serveur Next : fiable s'il détient le secret. Infrastructure d'hébergement du frontend : fiable pour **un seul** en-tête configuré, qu'elle écrit elle-même |
| En-têtes acceptés | `x-velarium-client-ip`, `x-velarium-client-ip-ts`, `x-velarium-client-ip-sig`, **uniquement si** la signature HMAC-SHA256 est valide |
| Signature | `HMAC(secret, "velarium-client-ip-v1\nMÉTHODE\nCHEMIN_API\nIP\nTIMESTAMP_ms")`, comparaison en temps constant, écart maximal ±30 s, IP vérifiée par `net.isIP`, chemin sans query string |
| En-têtes refusés | `X-Forwarded-For`, `X-Real-IP`, `Forwarded`, ou tout en-tête IP non signé : **jamais** utilisés par l'API |
| Échec de vérification | Attestation ignorée, retour au **pair TCP** (comportement actuel), jamais de rejet ni d'IP devinée |
| Inactivité par défaut | `TRUSTED_CLIENT_IP_ATTESTATION_SECRET` vide ou absent → code inerte, comportement **identique** à AUTH-01 |
| Seaux | `attested:<ip>` et `peer:<adresse>` séparés : une IP attestée ne partage jamais le seau du serveur Next |
| Consommateurs | Toutes les routes `@AuthRateLimit` (login, mot de passe oublié, réinitialisation, changement de mot de passe, invitations, activation). Activation conditionnée au secret, donc sans effet aujourd'hui. Côté frontend, seules les Server Actions d'activation produisent une attestation : la connexion AUTH-01 reste inchangée (§9) |

**Risques d'usurpation :**
- Un client externe ne peut pas forger l'attestation sans le secret.
- Il peut envoyer des en-têtes faux : ils sont ignorés.
- Le vrai risque est **en amont**. Si l'en-tête configuré côté Next (`TRUSTED_CLIENT_IP_HEADER`) peut être fixé par le client, parce que l'hébergeur ne l'écrase pas, Next signera une IP choisie par l'attaquant. Celui-ci pourrait alors répartir ses essais sur des IP fictives : le seuil par IP serait contourné, mais pas le seuil par identité ni le plafond persistant.
- Rejeu : une attestation interceptée sur le lien Next → API (TLS) reste valable 30 s pour la même route ; elle ne fait que consommer le seau de l'IP attestée.

**Conditions d'exploitation (BLOQUANT avant recette de ce point) :**
1. Générer un secret aléatoire d'au moins 32 octets **distinct** de tous les autres, et le placer dans `TRUSTED_CLIENT_IP_ATTESTATION_SECRET` sur l'API **et** sur le serveur Next.
2. Désigner, côté Next, l'en-tête que l'hébergeur **écrit et écrase lui-même**, avec une valeur unique (`TRUSTED_CLIENT_IP_HEADER`). Cette garantie de l'hébergeur doit être vérifiée dans sa documentation officielle. **Non vérifié ici.**
3. Horloges des deux serveurs synchronisées (NTP), écart inférieur à 30 s.
4. TLS entre Next et l'API.

**Tests encore nécessaires (recette) :** en-tête forgé par un navigateur à travers l'hébergeur réel ; deux clients distincts ; seuil atteint pour un seul client ; secret absent ; décalage d'horloge ; journaux sans secret.

## 6. Décisions et justifications

- **Pas de duplication :** une seule fonction d'évaluation sert les guards, les mutations et la consultation.
- **503 plutôt que `NONE`** pour une autorité absente ou inopérante : `NONE` affirmerait « vous n'avez pas de droit » alors que le système est simplement indisponible.
- **RepeatableRead sans verrou** pour la consultation et les guards ; les mutations gardent leur transaction Serializable avec verrous et revérification.
- **Mappage d'erreurs restreint :** seuls les codes de schéma manquant et de conflit sont convertis ; `TypeError` et les autres erreurs Prisma restent visibles (vérifié).
- **Attestation sans rejet :** une attestation invalide ne bloque pas la requête, elle est ignorée. On ne crée pas de nouveau déni de service et on ne fait jamais confiance au client.

## 7. Vérifications locales

| Contrôle | Résultat |
| --- | --- |
| `tsc -p tsconfig.build.json --noEmit --incremental false` | Code 0 |
| Prisma | Schéma non modifié : `validate` et `generate` non nécessaires |
| `git diff --check` | Aucun problème (avertissements de normalisation CRLF seulement) |
| Contrôles en mémoire (`tsx`, faux client Prisma, sans base ni réseau) | **32/32** : `PRINCIPAL` (7 rôles, lecture RepeatableRead, aucune clé superflue) ; `DELEGATE` (rôles exacts) ; délégation contenant AVOCAT → `NONE` ; AVOCAT sans délégation → `NONE` ; JURISTE → `NONE` ; schéma absent, autorité absente, principal inactif → 503 ; acteur inactif ou non authentifié → 401 ; erreur inattendue non masquée ; guards (principal et délégué OK, sans habilitation 403, délégué sur route principal 403, schéma absent 503, autorité absente 503, non authentifié 401) ; **interopérabilité de la signature produite par `velarium_front` et vérifiée par l'API** ; refus si secret absent, autre chemin, autre méthode, horodatage périmé, IP modifiée, en-tête non signé, mauvais secret, `X-Forwarded-For` ; seuil par IP attestée ; autre client non affecté ; en-têtes forgés → pair TCP |
| Non-régression des contrôles précédents | administration Users 32/32, garde de seed 11/11, chiffrement 17/17, Brevo 37/37, lien 14/14 |
| Jest, Neon, services réels, navigateur | **Non exécutés** |

## 8. Éléments préparés mais inactifs

- `GET /invitations/capabilities` et toutes les routes d'invitation : module non importé (404 aujourd'hui).
- Attestation d'IP : aucun secret configuré, donc comportement AUTH-01 inchangé.
- Migrations AUTH-02 : non appliquées.

## 9. Risques résiduels

1. **Connexion AUTH-01 toujours limitée globalement** tant que `authorize` (NextAuth) ne produit pas d'attestation. Le câblage est prêt côté frontend (`clientIpAttestationHeaders("POST", apiPathname("/auth/login"))`) mais **non appliqué** pour ne pas modifier AUTH-01 dans cette phase (**À VALIDER**).
2. Fiabilité de l'en-tête IP de l'hébergeur frontend : non vérifiée (§5).
3. Seaux de limitation en mémoire, par processus (inchangé) : plusieurs instances d'API = plusieurs compteurs.
4. Changement du statut renvoyé pour une autorité inopérante (403 → 503) sur les routes existantes (§3).
5. Risques antérieurs inchangés : migrations non appliquées, responsable non désigné, collisions d'identité, rotation des identifiants de seed.

## 10. Prérequis avant AUTH-02.5

1. Valider le contrat de capacités et le passage 403 → 503 pour l'autorité absente ou inopérante.
2. Décider de l'activation de l'attestation : secret, en-tête fiable de l'hébergeur, NTP, et décision sur le câblage de la connexion AUTH-01.
3. Prérequis AUTH-02.3.4 et AUTH-02.4 inchangés : rotation des seeds, audit des collisions, migrations sur la recette, import du module, désignation du responsable, Brevo et worker de recette.
