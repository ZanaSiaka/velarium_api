# AUTH-02.5 — Runbook de recette puis de mise en service

Date : 19 novembre 2026. **Procédure préparée, non exécutée.** Chaque étape marquée 🔒 exige une autorisation explicite et nominative avant d'être lancée. Rien ici ne s'exécute automatiquement.

## 1. Prérequis

| # | Prérequis | Statut |
| --- | --- | --- |
| P-01 | Décisions D-01 à D-04 prises (`auth-02-5-decisions.md`) | À VALIDER |
| P-02 | Plan Neon confirmé : branches disponibles, fenêtre de restauration à un instant donné connue et suffisante | À VALIDER |
| P-03 | Rotation des identifiants de seed exposés dans Git (comptes réels concernés) | BLOQUANT |
| P-04 | Environnement de **recette** distinct de la production : base, API, frontend, worker, compte Brevo, adresses de test | BLOQUANT |
| P-05 | Code des deux dépôts revu et validé, puis commité **sur autorisation** (aucun commit fait jusqu'ici) | À VALIDER |
| P-06 | Accès `psql` pour les opérateurs (les scripts 04 et 05 en dépendent) | À VALIDER |

## 2. Variables d'environnement

Liste établie à partir du code réel. **Aucune valeur n'est indiquée ici.** Une clé par environnement ; jamais de réutilisation entre recette et production.

### 2.1 API (`velarium_api`)

| Variable | Service | Obligatoire | Environnement | Risque si absente |
| --- | --- | --- | --- | --- |
| `DATABASE_URL` | API, worker, Prisma | Oui | tous | Démarrage impossible |
| `JWT_SECRET` | API (AUTH-01) | Oui | tous | Authentification impossible ou non sûre |
| `PORT` | API | Non (2026 par défaut) | tous | — |
| `NODE_ENV` | API, seeds | Recommandé | tous | Seeds : garde partielle (non suffisante seule) |
| `WEB_URL` | API (origine des liens d'activation) | Oui pour les invitations | recette, production | Création et renvoi : 503 ; le worker n'envoie pas |
| `INVITATION_DELIVERY_KEYRING` | API (chiffrement), worker (déchiffrement) | Oui pour les invitations | recette, production (**distincts**) | Création : 503 avant écriture |
| `INVITATION_DELIVERY_ACTIVE_KEY_VERSION` | API, worker | Oui pour les invitations | idem | idem |
| `INVITATION_LINK_TTL_SECONDS`, `INVITATION_PASSWORD_TTL_SECONDS`, `INVITATION_MAX_ACTIVATION_ATTEMPTS`, `INVITATION_RESEND_COOLDOWN_SECONDS`, `INVITATION_MAX_PER_IDENTITY_PER_DAY` | API | Non (valeurs par défaut bornées) | — | Valeur invalide : 503 |
| `INVITATION_DELIVERY_MIN_REMAINING_SECONDS`, `_MAX_ATTEMPTS`, `_LEASE_SECONDS`, `_RETRY_BASE_SECONDS` | API, worker | Non | — | Valeur invalide : 503 ou refus de démarrer |
| `INVITATION_DELIVERY_WORKER_ENABLED` | worker | Oui (`true`) pour démarrer | recette, puis production | Le worker refuse de démarrer (voulu) |
| `INVITATION_DELIVERY_WORKER_POLL_SECONDS`, `_BATCH_SIZE`, `_RECORD_MARGIN_SECONDS` | worker | Non | — | — |
| `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME` | worker uniquement | Oui pour l'envoi | recette (compte de test), production | Envoi `NOT_SUBMITTED`, sans réseau |
| `BREVO_HTTP_TIMEOUT_MS` | worker | Non (10000) | — | Doit rester inférieur au bail moins la marge (vérifié au démarrage) |
| `INVITATION_EMAIL_TIMEZONE` | worker | Non (`Africa/Abidjan`) | — | — |
| `TRUSTED_CLIENT_IP_ATTESTATION_SECRET` | API | Non (attestation inactive) | recette puis production si D-07 | Seuil IP global via Next (actuel) |
| `S3_*`, `SANCTIONS_S3_BUCKET`, `DOCUMENT_MAX_FILE_BYTES`, `GOOGLE_*` | Documents, Sanctions, Google Calendar | Selon les modules | tous | Hors périmètre AUTH, à reprendre à l'identique |
| `SEED_ENVIRONMENT`, `SEED_TARGET_DATABASE`, `SEED_USER_*` | seeds locaux uniquement | Jamais en recette ni en production | local | Le seed refuse de s'exécuter (voulu) |

`.env.example` de l'API : `FRONTEND_URL` y figure mais n'est pas lu (le code lit `WEB_URL`), et `DATABASE_URL`, `JWT_SECRET`, `WEB_URL`, `S3_*`, `SANCTIONS_S3_BUCKET` manquent. Correction documentaire à faire dans une phase autorisée (D-11).

### 2.2 Frontend (`velarium_front`)

| Variable | Service | Obligatoire | Environnement | Risque si absente |
| --- | --- | --- | --- | --- |
| `VELARIUM_API_BASE_URL` (ou `API_URL`, nom déjà présent dans `.env.local`) | serveur Next (tout le frontend) | **Oui** | tous | Démarrage et `next build` refusés (voulu, aucun repli) |
| `AUTH_SECRET` | NextAuth | Oui | tous | Sessions impossibles |
| `AUTH_URL` | NextAuth | Selon l'hébergeur | tous | Rappels NextAuth incorrects |
| `AUTH_INVITATIONS_ENABLED` | serveur Next | Non (désactivé) | `true` en **recette seulement** d'abord | Interface d'invitation « en préparation » (voulu) |
| `TRUSTED_CLIENT_IP_ATTESTATION_SECRET` | serveur Next | Non | si D-07 | Pas d'attestation |
| `TRUSTED_CLIENT_IP_HEADER` | serveur Next | Non | si D-07, **après démonstration** de la fiabilité de l'en-tête | Pas d'attestation |

## 3. Point de restauration et répétition

1. 🔒 Confirmer la fenêtre de restauration Neon et l'heure de référence. Noter l'identifiant de la branche principale.
2. 🔒 Créer une **branche de répétition** depuis la production (copie instantanée, isolée). Toutes les étapes §4 phase A s'y déroulent d'abord.
3. Juste avant toute migration de production : noter l'horodatage exact (point de restauration) et vérifier qu'aucune transaction longue n'est en cours (prévol 01 §6).

## 4. Ordre d'activation

### Phase A — Répétition sur branche Neon (données copiées, aucun email réel)

| Étape | Action | Point de contrôle | Critère d'arrêt |
| --- | --- | --- | --- |
| A1 🔒 | Prévol `01-preflight-readonly.sql` + `prisma migrate status` | Migrations antérieures toutes appliquées ; aucune en échec ; aucun objet AUTH-02 ; PostgreSQL ≥ 13 ; enum `Role` conforme | Tout écart |
| A2 🔒 | Audits d'identité (AUTH-02.3.4 puis 02 §A et §B) | 0 collision, ou liste qualifiée | Collision non résolue par décision |
| A3 🔒 | Résolution des collisions (décision écrite, intervention ciblée), puis nouvel audit | 0 collision | Toute suppression ou fusion envisagée sans décision |
| A4 🔒 | `prisma migrate deploy` (URL de la **branche**) | 3 migrations appliquées | Échec (P3009) : procédure §7.3 |
| A5 🔒 | `06-post-migration-verification.sql` | 11 CHECK validés ; clés étrangères RESTRICT ; tables vides ; index valides ; comptes inchangés | Tout écart |
| A6 🔒 | Migration des index canoniques (03, si D-04), puis vérification | Index valides | Index invalide |
| A7 | Déployer l'API (code actuel, module d'invitation **non importé**) sur la branche | Non-régression AUTH-01, Dossiers, Finance, Documents, KYC, Sanctions, Google Calendar ; routes d'administration Users → 503 | Régression |
| A8 🔒 | Désignation du responsable de **test** (04) | Événement unique ; principal de test confirmé | Erreur du script |
| A9 🔒 | Secrets de recette (trousseau de recette, Brevo de test ; attestation si D-07) | Démarrage de l'API sans erreur de configuration | — |
| A10 🔒 | Import de `InvitationFoundationModule` (commit autorisé), déploiement de l'API de recette | `GET /invitations/capabilities` : PRINCIPAL, DELEGATE ou NONE cohérents | Tout 500 |
| A11 🔒 | Frontend de recette : `VELARIUM_API_BASE_URL`, `AUTH_INVITATIONS_ENABLED=true`, build avec accès réseau | Pages Rôles & sécurité et activation sans erreur ; CSP sans violation | Violation CSP, token visible |
| A12 🔒 | Worker `--once` vers des **adresses de test** | Livraison `SUBMITTED`, chiffré purgé, lien direct sans redirecteur Brevo | Redirecteur de suivi présent, ou secret dans les journaux |
| A13 | Matrice de tests AUTH-02.6 (`auth-02-5-test-matrix.md`) | 100 % des cas bloquants réussis, preuves archivées | Un cas bloquant en échec |

### Phase B — Décision de mise en production

Bilan de la phase A, levée de B-01 à B-10 (`auth-02-5-preflight-audit.md` §7), décision écrite, choix d'une fenêtre de maintenance.

### Phase C — Production (même ordre que la phase A, données réelles)

| Étape | Action | Particularités |
| --- | --- | --- |
| C1 | Point de restauration (§3) | Horodatage consigné |
| C2 | A1 à A6 sur la production | Fenêtre calme ; `lock_timeout` ; un opérateur et un valideur |
| C3 | A7 : code sans le module | Non-régression rapide |
| C4 | A8 : désignation du **vrai** responsable | Décision du cabinet ; règle des deux personnes |
| C5 | A9 à A11 avec les secrets de **production** (distincts de la recette) | Pas de réutilisation de clé |
| C6 | Worker en production | D'abord `--once` sur une invitation réelle contrôlée, puis boucle |
| C7 | Surveillance | Alertes UNKNOWN et FAILED ; revue quotidienne des événements la première semaine |

## 5. Points de contrôle transverses

- Après chaque étape : aucun 500 dans les journaux de l'API ; aucun token, mot de passe provisoire, clé ou corps Brevo dans les journaux de l'API, du worker et de Next.
- Avant l'import du module : migrations vérifiées, responsable désigné, trousseau présent.
- Avant le worker : invitation de test créée, adresse de test, suivi des clics désactivé.

## 6. Critères d'arrêt généraux

Tout écart à un résultat attendu ; toute erreur 500 ; toute fuite de secret ; une régression d'un module existant ; un verrou non obtenu dans le délai ; un doute sur la cible (branche ou production).

**Arrêter, ne rien corriger à chaud, documenter, décider.**

## 7. Stratégie de retour arrière

Quatre niveaux **distincts**, du moins au plus invasif. Aucun n'est automatique.

### 7.1 Désactivation d'une fonctionnalité (sans toucher aux données)

- Frontend : `AUTH_INVITATIONS_ENABLED` désactivé → interface « en préparation », aucun appel.
- Worker : arrêt (SIGTERM). L'envoi en cours se termine, rien d'autre ne part.
- API : retirer l'import de `InvitationFoundationModule` (commit et déploiement) → routes d'invitation 404. Les tables et données restent intactes.

### 7.2 Retour arrière du code

- Les migrations étant additives, le code antérieur fonctionne avec le nouveau schéma.
- **Attention :** revenir à un code antérieur à AUTH-02.3.4 **rouvre** `POST /users` et `PATCH /users/:id` (création directe, élévation de rôle). Retour arrière possible jusqu'à AUTH-02.3.4 inclus seulement, sauf décision contraire.

### 7.3 Correction SQL ciblée

- **Migration en échec (P3009)** :
  1. ne pas relancer ;
  2. lire `_prisma_migrations` et l'état réel des objets (prévol 01 §3) ;
  3. si **aucun** objet de la migration n'existe : `prisma migrate resolve --rolled-back <nom>`, puis corriger la cause et redéployer ;
  4. si des objets **partiels** existent : les supprimer par un script relu et autorisé (tables neuves et vides), **puis** `resolve --rolled-back` ;
  5. ne jamais utiliser `--applied` sans vérification complète de tous les objets.
- **Index concurrent invalide** : `DROP INDEX CONCURRENTLY`, résolution de la cause, recréation (script 03).
- **Données d'invitation incohérentes** : révocation ciblée par l'application, ou par le script 05 en dernier recours. Jamais de `DELETE`.
- **Démontage complet d'AUTH-02** (tables neuves) : possible tant qu'aucune donnée de valeur n'existe. Script dédié à rédiger et autoriser (`DROP TABLE` dans l'ordre inverse des dépendances, puis types, puis lignes `_prisma_migrations`). **Non préparé ici** volontairement.

### 7.4 Restauration complète des données (dernier recours)

- Restaurer à un instant donné ramène **toute** la base, y compris dossiers, finance, documents et sanctions, à l'état antérieur. **Toutes les données métier créées depuis sont perdues.**
- Ne jamais l'appliquer à la production comme simple procédure. Préférer :
  1. restaurer **dans une nouvelle branche** ;
  2. comparer ;
  3. récupérer sélectivement ;
  4. décider par écrit.
- Les fichiers R2, les emails déjà envoyés et les événements externes (Google Calendar) ne sont pas annulés par une restauration de base.

### 7.5 Conditions de reprise après incident

La cause est comprise et documentée, la correction est relue, la répétition sur branche réussit, et une nouvelle autorisation écrite est donnée.
