# AUTH-02.5 — Gouvernance du responsable principal

Date : 19 novembre 2026. Document de procédure. **Aucune désignation, aucun transfert et aucune reprise n'ont été effectués.** Les scripts cités sont **préparés, non exécutés** et exigent une autorisation explicite pour chaque exécution.

## 1. Modèle actuel (analysé dans le code)

| Élément | Règle effective |
| --- | --- |
| Autorité | Une seule ligne `InvitationAuthority` d'identifiant `'cabinet'` (clé primaire + CHECK `id = 'cabinet'`), contenant `principalUserId` (**unique**, clé étrangère RESTRICT vers `User`), `version` (> 0), `designatedAt` et `designationReference` (non vide, 128 caractères au maximum) |
| Éligibilité | Compte existant, `active = true`, `role = AVOCAT`. Vérifiée **en base** à chaque opération (`InvitationAuthorizationService.evaluate`) ; jamais déduite du JWT |
| Autorité inopérante | Ligne absente, ou principal inactif ou non AVOCAT → **503** pour les invitations, délégations, capacités et l'administration des comptes |
| Version | Les délégations portent `authorityVersion` : une délégation d'une version antérieure n'est **plus effective**, même non révoquée. Une invitation d'une version antérieure est **refusée** à l'activation (tentative comptée) |
| Délégations | Au plus une délégation non révoquée par délégué (index unique partiel), jamais AVOCAT, jamais au principal lui-même |
| Protection du principal | `UserAdministrationService` refuse toute modification de rôle ou de statut du principal et toute auto-modification ; `POST /users` est fermé |
| Traçabilité | `InvitationSecurityEvent` (actions `PRINCIPAL_DESIGNATED`, `PRINCIPAL_TRANSFERRED`, …). Le CHECK impose un `actorUserId` **ou** une `adminOperationReference` non vide |
| Lacune | **Aucune route** de désignation, de transfert ni de reprise. Les valeurs d'enum de trace existent, pas le code qui les produit |

## 2. Désignation initiale — PRÉPARÉ

> **Base vierge** (premier déploiement, aucun compte) : utiliser la commande `npm run bootstrap:principal` ([procédure](deploy/bootstrap-principal.md)). Le script ci-dessous reste la voie pour désigner un compte **déjà existant**.

Script : `docs/sql/auth-02-5/04-designate-principal.psql` (requiert `psql`, à cause des méta-commandes `\if`, `\gset` et `\prompt`).

### 2.1 Préconditions (toutes obligatoires)

1. Migrations AUTH-02 appliquées et vérifiées (script 06).
2. Audit d'identité sans collision non résolue.
3. **Décision écrite du cabinet** désignant nominativement le responsable : référence de décision et identifiant `User.id` du candidat. Aucun choix automatique ni « premier AVOCAT de la base ».
4. Le candidat est un compte **existant, actif, AVOCAT**, dont le titulaire a confirmé son identité et sa maîtrise de son accès. Recommandé : mot de passe personnel récent ; après la rotation des seeds, **pas** un compte issu d'un seed.
5. Point de restauration récent (runbook §3).
6. Deux personnes : l'opérateur technique qui exécute, et un représentant du cabinet qui valide la sortie avant le `COMMIT`.

### 2.2 Vérifications avant opération (lecture seule)

- L'identifiant du candidat correspond bien à la personne désignée : vérification par l'application, page Rôles & sécurité, sans exposer de hash.
- `SELECT count(*) FROM "InvitationAuthority"` doit renvoyer 0.

### 2.3 Transaction (contenu du script)

1. `SERIALIZABLE`, `lock_timeout` de 5 s, `statement_timeout` de 30 s.
2. `LOCK TABLE "InvitationAuthority" IN SHARE ROW EXCLUSIVE MODE` : sérialise toute désignation concurrente.
3. `SELECT … FOR SHARE` sur le candidat : son rôle et son statut restent stables jusqu'au `COMMIT`.
4. Contrôles, avec **arrêt sans modification** si l'un échoue :
   - aucune autorité existante ;
   - candidat actif et AVOCAT ;
   - référence valide ;
   - aucune délégation ni invitation préexistante.
5. Insertion `version = 1` et événement `PRINCIPAL_DESIGNATED` (acteur NULL, sujet = candidat, référence obligatoire).
6. Affichage des lignes, puis confirmation explicite `VALIDER` ; toute autre saisie entraîne un `ROLLBACK`.

**Idempotence :** une seconde exécution s'arrête (« une autorité existe déjà ») sans rien écraser. **Concurrence :** verrou de table et clé primaire `'cabinet'` garantissent une seule désignation.

### 2.4 Gestion des erreurs et conditions d'arrêt

`ON_ERROR_STOP` : toute erreur SQL interrompt le script ; la transaction ouverte est annulée à la déconnexion. Un verrou non obtenu en 5 s provoque un arrêt : réessayer seulement après avoir identifié la transaction bloquante. Aucune correction « à chaud » n'est faite dans la même session.

### 2.5 Vérifications après opération

1. Depuis l'application, connecté comme le candidat : `GET /api/invitations/capabilities` doit renvoyer `PRINCIPAL`, 7 rôles, `canAdministerUsers: true` (quand le module est activé).
2. Pour un autre AVOCAT : `NONE`.
3. Un événement `PRINCIPAL_DESIGNATED`, et un seul.
4. Consigner dans le dossier d'intervention : horodatage, opérateur, valideur, référence (**aucun secret**).

## 3. Transfert normal (responsable disponible)

### 3.1 Cible recommandée : transfert **applicatif** — NON IMPLÉMENTÉ (décision D-05)

Architecture proposée, pour une phase distincte et autorisée :

- `POST /api/invitation-authority/transfer`, avec le corps `{ successorUserId, expectedVersion, reason }`. Il est réservé au principal (`InvitationPrincipalGuard`, puis revérification dans la transaction).
- **Réauthentification** : saisie du mot de passe actuel, vérifiée en bcrypt dans la requête, en plus du JWT. Un JWT volé seul ne suffit donc pas à transférer.
- Transaction Serializable unique :
  1. `lockInvitationAuthority` ;
  2. verrous `FOR UPDATE` de l'acteur et du successeur ;
  3. revérification : acteur principal ; successeur actif, AVOCAT, différent de l'acteur ; `expectedVersion` égale à la version courante ;
  4. `principalUserId := successeur`, `version + 1` ;
  5. révocation de **toutes** les délégations actives, y compris celle du successeur, et de **toutes** les invitations PENDING, avec invalidation des livraisons (réutiliser `revokeInvitationCapabilitiesOf` et `invalidateInvitationDeliveries`) ;
  6. événement `PRINCIPAL_TRANSFERRED` (acteur = ancien principal, sujet = successeur, référence = `reason`).
- Ce que le transfert **ne fait pas** : modifier le rôle ou le statut de l'ancien principal (il reste AVOCAT actif, sans privilège particulier), accorder une délégation, restaurer quoi que ce soit.
- Interface : action dans Rôles & sécurité, réservée à `kind = PRINCIPAL`, avec double confirmation et liste des effets.

### 3.2 En attendant : transfert administratif — PRÉPARÉ

Script `05-exceptional-authority-recovery.psql`, avec en plus l'**accord écrit de l'ancien principal** joint à la décision du cabinet. Effets identiques au §3.1 ; acteur NULL et référence obligatoire, faute d'acteur applicatif authentifié.

### 3.3 Pourquoi tout révoquer

- Les délégations de l'ancienne version ne sont plus effectives, mais restent « non révoquées ». L'index `InvitationDelegation_one_current_per_delegate` bloquerait alors tout nouvel octroi au même délégué, avec un 409 trompeur.
- Les invitations PENDING de l'ancienne version seraient refusées à l'activation (tentative comptée) et resteraient dans un état ambigu.

Les révoquer explicitement donne un état net et tracé. Le nouveau principal accorde ensuite de **nouvelles** délégations explicites.

### 3.4 Vérifications après transfert

- Capacités : nouveau principal `PRINCIPAL` ; ancien principal `NONE`.
- 0 délégation active, 0 invitation PENDING.
- Événements présents sous la référence.
- Information des délégués et des invités concernés (renvois à faire par le nouveau principal).

## 4. Reprise exceptionnelle (responsable indisponible) — PRÉPARÉ

**Situations :** départ sans transfert, désactivation accidentelle (le principal inactif rend l'autorité inopérante : 503), perte d'accès, compte compromis, cabinet sans responsable opérationnel.

### 4.1 Gouvernance (aucun mécanisme privilégié ni compte de secours)

- **Décision écrite et motivée** de l'instance du cabinet habilitée (à définir : associés ou gérance, décision D-09), désignant nominativement le successeur.
- **Règle des deux personnes** : un opérateur technique autorisé exécute, une personne du cabinet valide la sortie avant le `COMMIT`. Aucune exécution par l'un seul.
- **Vérification d'identité** du successeur hors bande (en personne ou par un canal déjà connu).
- **Point de restauration** préalable et journal d'intervention.

### 4.2 Exécution

Script 05 :
1. verrou `FOR UPDATE` de la ligne d'autorité (même verrou que l'application) ;
2. `expectedVersion` obligatoire (contrôle de concurrence) ;
3. successeur actif, AVOCAT et différent de l'actuel ;
4. `version + 1` ;
5. révocation de toutes les délégations et invitations PENDING, livraisons expirées et chiffrés purgés ;
6. événements ;
7. confirmation `VALIDER`.

### 4.3 Compte compromis

1. Reprise immédiate (§4.2) vers un successeur sûr : le compte compromis perd toute autorité dès le `COMMIT`.
2. Le nouveau principal **désactive** l'ancien compte via l'application (`POST /users/:id/deactivate`), désormais autorisé puisqu'il n'est plus principal. `JwtStrategy` refuse alors ses sessions immédiatement, sans SQL sur `User`.
3. Revue des événements de sécurité depuis la compromission présumée : invitations créées, délégations, changements de rôle.
4. Révocation ou renvoi des invitations suspectes ; rotation des secrets si un accès serveur est suspecté.

### 4.4 Désactivation accidentelle du principal

Elle ne peut pas venir de l'application (le principal est protégé), seulement d'une intervention SQL ou d'un ancien code. Deux options, par décision du cabinet : réactivation du même compte par une intervention SQL ciblée, autorisée et tracée (une ligne, preuve avant et après), **ou** reprise vers un autre AVOCAT (§4.2).

## 5. Délégations

- Octroi uniquement par le principal, à un autre AVOCAT actif, avec une liste explicite de rôles (jamais AVOCAT).
- Révoquées automatiquement, dans la même transaction, quand le délégué perd le rôle AVOCAT ou est désactivé (AUTH-02.3.4), et lors de tout transfert ou reprise.
- **Jamais restaurées implicitement** : une repromotion, une réactivation ou un nouveau principal n'en rouvrent aucune.

## 6. Traçabilité

| Opération | Événement | Acteur | Sujet | Référence |
| --- | --- | --- | --- | --- |
| Désignation initiale (SQL) | `PRINCIPAL_DESIGNATED` | NULL | candidat | obligatoire |
| Transfert ou reprise (SQL) | `PRINCIPAL_TRANSFERRED` (+ `DELEGATION_REVOKED`, `INVITATION_REVOKED`) | NULL | successeur ou délégué | obligatoire |
| Transfert applicatif (futur) | `PRINCIPAL_TRANSFERRED` | ancien principal | successeur | motif |
| Changements de comptes | `USER_ROLE_CHANGED`, `USER_DEACTIVATED`, `USER_REACTIVATED` | principal | cible | — |

Limite : ce journal est applicatif. Il **ne garantit pas l'immutabilité** face à un administrateur SQL. Des journaux externes (export régulier, journal d'audit de l'hébergeur) sont à prévoir si une valeur probante est requise (D-10).

## 7. Conditions de sécurité (récapitulatif)

Ne jamais :
- désigner, transférer ou reprendre sans décision écrite nominative ;
- utiliser `db push` ou une modification SQL ad hoc à la place des scripts relus ;
- créer un compte de secours ou un mot de passe partagé ;
- élever un AVOCAT au rang de principal par un simple changement de rôle ;
- restaurer des délégations ;
- exécuter les scripts sur la production sans répétition préalable sur une branche.
