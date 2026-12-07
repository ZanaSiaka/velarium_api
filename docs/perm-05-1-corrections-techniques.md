# PERM-05.1 — Corrections techniques finales des permissions

Rédigé pour : l'équipe de développement du cabinet (backend et frontend Velarium).

Aucun commit, aucun accès à Neon, aucune migration appliquée sur Neon, `.env` et `proxy.ts` inchangés.

## 1. Capacités contextuelles

Calculées uniquement par `AuthorizationService` (`dossierCapabilities`, `documentCapabilities`, `clientCapabilities`, `eventCapabilities`) à partir du registre `permissions.ts` (`evaluateActions`). Lots : une requête de contexte par page de dossiers, deux pour les clients (pas de N+1). Les relations (collaborateurs, etc.) ne sont jamais exposées.

| Ressource | Champ `capabilities` |
| --- | --- |
| Dossier (liste, archives, détail) | `read, updateLegal, updateOperational, close, assign, archive, history, suspicionRead, suspicionWrite, financeLedger, createEvent, documentUpload, manageEvents, assignTasks` |
| Client (liste, détail) | `update, export, ledger` |
| Document (liste, corbeille) | actions documentaires (`canDelete` conservé) |
| Événement (liste, détail) | `read, manage` |
| Tâche | `manage, reassign` (+ `reaffectationRequise`) |
| Sanctions (personne, signalement) | actions sur la personne |

Le frontend (`resource.ts`) traite ces verdicts comme faisant foi ; sans verdict, repli « refus par défaut ». Chaque mutation reste vérifiée côté serveur. Le désarchivage par l'archiviste depuis la liste est corrigé.

## 2. Sélecteurs d'utilisateurs

`GET /users` reste l'annuaire minimal. Nouveau `GET /users/selection?purpose=…&dossierId=…` (id, nom, rôle), comptes actifs uniquement : `dossier-create`, `dossier-assign`, `task-assignee`, `event-participants`.

## 3. Confidentialité

E-mails des assignés retirés des tâches. `@Roles(Role.AVOCAT)` retiré de l'historique de dossier et des sanctions (le contrôle passe par l'autorisation).

## 4. Journal

Cause du `metadata` toujours `null` : valeur codée en dur, colonne jamais lue. Désormais projection par liste blanche par action (`activity-metadata.policy.ts`), sans clés ni valeurs sensibles (secrets, OTP, jetons, clés R2, soupçon, déclarations), valeurs limitées à 120 caractères. Export, pagination et filtres inchangés.

## 5. Migrations additives (non appliquées sur Neon)

- `20261210000000_add_activity_log_immutability` : triggers interdisant UPDATE, DELETE et TRUNCATE sur `"ActivityLog"` (même schéma que `ContratUtilisateurDocument`).
- `20261210010000_add_sanction_search_rate_limit_scopes` : deux valeurs d'enum (`SANCTION_SEARCH_ACCOUNT`, `SANCTION_SEARCH_IP`).

Testées sur PostgreSQL jetable (`migrate deploy` + `migrate diff --exit-code` : aucune différence).

## 6. Stockage R2 (pièces administratives)

URL présignée avec `content-length`, `content-type` et `if-none-match: *` signés ; `taille` obligatoire ; revérification serveur de taille, type, propriétaire et clé avant enregistrement ; objet non conforme supprimé après nouvelle vérification ; purge des téléversements abandonnés (clé générée serveur, non référencée, ancienne) via `internal/cron/maintenance` (`pieces`). Les fichiers historiques ne sont jamais supprimés.

Risque non vérifiable sans R2 réel : le respect de la taille signée repose sur le comportement de R2 avec `content-length` signé (non testé contre R2). La vérification serveur à l'enregistrement reste le garde-fou.

## 7. Limitation de débit

La recherche de sanctions passe sur le limiteur persistant (`AuthRateLimiter`) : 30/min par compte, 60/min par adresse, 429 + `Retry-After`, partagé entre instances. Pas de cache de permissions (coût d'autorisation mesuré : une requête de contexte par page).

## 8. Tests

- Backend : 209/209 tests unitaires ; `tsc -p tsconfig.build.json` propre ; nouvelle suite `auth-perm05-1-contextual.pg.ts` 15/15 ; toutes les autres suites PG rejouées (voir le rapport pour les deux échecs d'environnement).
- Frontend : 693/693 (dont `tests/perm-05-1-contextual.cjs`, 10 tests) ; `tsc` propre ; build Next isolé réussi.
- Tests navigateur : non réalisés (aucun outil de navigateur installé ; pas de contournement de la 2FA).

## 9. Reste à vérifier en PERM-05.2 (manuel, hors Neon sans autorisation)

Désarchivage par l'archiviste ; sélecteurs par profil (COMPTABLE créant un dossier, secrétariat, avocat délégué) ; révocation d'affectation en cours de session ; reçus et frais d'ouverture du secrétariat ; notifications et réaffectation de tâche ; détails du journal ; recherche de sanctions au-delà du seuil ; téléversement d'une pièce > 10 Mo et d'un objet substitué sur R2 réel.
