# PERM-03.4 — Administration, supervision et contrat d'API des permissions (backend)

Rédigé pour : l'équipe frontend (PERM-04) et le responsable du cabinet. Le backend reste la **seule autorité** : le frontend
adapte l'interface, il n'accorde jamais un droit.

## 1. Autorisation obligatoire (fail-closed)

- `AuthorizationService` est une dépendance **requise** de tous les services migrés (finance, factures, paiements, reçus,
  provisions, dossiers, clients/import, tâches, tableau de bord, utilisateurs, contrats, journal, permissions). Aucune
  injection facultative, aucun repli sur les anciens rôles, aucun service de permissions parallèle en production
  (`finance-permission.service.ts` est conservé uniquement comme *oracle de test* et n'est plus câblé).
- L'acteur (rôle, compte actif, principal) est **relu en base à chaque appel** ; le rôle du jeton n'est jamais décisif.
  Identifiant absent, inconnu ou compte inactif → `401`. Permission inconnue → refusée. Aucun privilège implicite pour `AVOCAT`.
- Interdictions absolues (même pour le principal) : `USER_CONTRACT_UPDATE`, `USER_CONTRACT_DELETE`, `ACTIVITY_LOG_UPDATE`,
  `ACTIVITY_LOG_DELETE`, `GOOGLE_CALENDAR_READ_OTHER`.

## 2. Permissions par module (PERM-03.4)

| Module | Principal | AVOCAT | COLLAB. ASSOCIÉ / STAGIAIRE / JURISTE | COMPTABLE | ARCHIVISTE | SECRÉTARIAT |
|---|---|---|---|---|---|---|
| Annuaire utilisateurs actifs (`id`, `name`, `role`) | oui | oui | non | non | non | oui |
| Fiches administratives, rôle, (dés)activation | oui | non | non | non | non | non |
| Son propre profil (lecture, nom) | oui | oui | oui | oui | oui | oui |
| Contrats : ajout | oui | non | non | non | non | non |
| Contrats : lecture / téléchargement | tous | les siens | les siens | les siens | les siens | les siens |
| Contrats : modification / suppression | **jamais** | jamais | jamais | jamais | jamais | jamais |
| Pièces administratives | toutes | les siennes | les siennes | les siennes | les siennes | les siennes |
| Invitations : inviter un AVOCAT | oui | non | non | non | non | non |
| Invitations : autres profils | oui | si délégué | non | non | non | non |
| Invitations : vue globale / délégations | oui | non (voit les siennes si délégué) | non | non | non | non |
| Journal général, sécurité, filtre utilisateur, export | oui | non | non | non | non | non |
| Historique de dossier | oui | dossiers affectés | affectés (selon règle dossier) | non | non | non |
| Journal financier | global | dossiers affectés | non | global | non | non |
| Historique personnel | oui | oui | oui | oui | oui | oui (limité à ses permissions courantes) |
| Statistiques globales de dossiers | oui | oui | affectés | oui | affectés | affectés |
| Statistiques globales de clients | oui | portée autorisée | portée autorisée | oui | portée autorisée | oui |
| Indicateurs financiers globaux et graphique mensuel | oui | non | non | oui | non | non |
| Indicateurs financiers d'un avocat | — | dossiers affectés, ni solde ni agrégat du cabinet | non | — | non | non |

Une statistique globale n'ouvre **jamais** la ressource individuelle. Une donnée financière indisponible n'est jamais
remplacée par zéro (`null` + avertissement).

## 3. Routes ajoutées ou modifiées

| Route | Accès | Réponse |
|---|---|---|
| `GET /permissions/me` | tout compte actif | contrat des capacités (voir §4) |
| `GET /users` | principal, avocats, secrétariat | `[{ id, name, role }]`, comptes actifs seulement |
| `GET /users/admin` | principal | liste administrative complète (inactifs inclus) |
| `GET /users/:id` | principal ou la personne concernée | fiche, contrats historiques, pièces ; sinon `403` |
| `PATCH /users/:id/profile` | principal ou la personne (nom uniquement) | profil |
| `POST /users/:id/role`, `/deactivate`, `/reactivate` | principal (`@Roles(AVOCAT)` + principal vérifié en base) | utilisateur + compteurs de révocations ; le principal ne se cible pas lui-même |
| `GET /users/me/contrats` | personne connectée | liste de ses contrats (métadonnées, jamais la clé de stockage) |
| `GET /users/me/contrats/:contratId/acces?mode=view\|download` | personne connectée | URL signée courte |
| `GET /users/:id/contrats`, `/:contratId/acces` | principal ou la personne | idem |
| `POST /users/:id/contrats/envoi`, `/confirmation` | principal | ajout (aucune modification ni suppression n'existe) |
| `POST /users/:id/pieces/presign` | principal ou la personne | `{ uploadUrl, storageKey }` ; `taille` optionnelle (≤ 10 Mo) vérifiée avant signature |
| `GET /activity-logs` | principal | journal général paginé (keyset DEV-12), `metadata` toujours `null` |
| `GET /activity-logs/me` | tout compte actif | historique personnel (ne contourne jamais une affectation retirée) |
| `GET /activity-logs/finance` | principal, comptable, avocats (dossiers affectés) | journal financier |
| `GET /activity-logs/security` | principal | journal sécurité et administration |
| `GET /activity-logs/export` | principal | `{ filename, rows, truncated, csv }` (≤ 5 000 lignes, export journalisé) |
| `GET /dashboard/summary`, `/dashboard/flux-annuels` | selon profil (§2) | `flux-annuels` : principal et comptable, `403` sinon |

Toutes ces réponses portent `Cache-Control: private, no-store`.

## 4. Contrat `GET /permissions/me`

```json
{
  "version": 1,
  "actor": { "id": "…", "role": "AVOCAT", "isPrincipal": false },
  "modules": { "finance": { "access": true, "global": false }, "users": { "access": true, "global": false }, "invitations": { "access": false, "global": false } },
  "capabilities": {
    "USER_DIRECTORY_READ": { "scopes": ["GLOBAL"], "global": true, "contextual": false },
    "ACTIVITY_LOG_FINANCE_READ": { "scopes": ["ASSIGNED"], "global": false, "contextual": true },
    "USER_CONTRACT_UPDATE": { "scopes": [], "global": false, "contextual": false }
  },
  "invitations": { "kind": "NONE", "assignableRoles": [] },
  "notes": "…"
}
```

- **Accès au module** : `modules.<nom>.access` ; `global` vrai seulement si une capacité du module est globale.
- **Capacité par action** : `capabilities.<PERMISSION>` ; `scopes` ∈ `GLOBAL`, `OWN`, `CREATOR`, `ASSIGNED`, `RESPONSIBLE`,
  `PARTICIPANT`. `scopes: []` = refus (y compris les interdictions absolues).
- **`global` / `contextual`** ne sont jamais confondus : une capacité contextuelle (ex. `ASSIGNED`) ne doit pas être présentée
  comme un droit global ; la décision par ressource reste celle de l'endpoint de la ressource (ex. `GET /finance/permissions`,
  PERM-03.3, pour le détail financier).
- Invitations : `invitations.kind` ∈ `PRINCIPAL | DELEGATE | NONE` et `assignableRoles` viennent de l'autorité d'invitation
  (les délégations ne font pas partie du registre statique).

## 5. Corrections résiduelles

- **Champs de dossier** (`src/modules/dossiers/dossier-field-policy.ts`) : liste blanche opérationnelle modifiable par
  COLLABORATEUR_ASSOCIE, AVOCAT_STAGIAIRE et JURISTE affectés : `natureAffaire`, `typeDossier`, `statut`, `juridiction`,
  `partieAdverse`, `avocatClientNom/Email/Telephone`. Champs gouvernés : `clientId`, `avocatResponsableId`,
  `collaborateurIds`, `kycSoupcon`, `declarationSoupcon`. Tout champ inconnu est refusé.
- **KYC réellement présents dans le modèle** : uniquement `kycSoupcon` et `declarationSoupcon` (permissions de suspicion, distinctes
  de l'écriture opérationnelle). **Champs métier absents, non inventés** : niveau de risque, statut de vérification d'identité,
  bénéficiaires effectifs.
- **Affectations** : plus aucune nouvelle affectation ni réaffectation (collaborateur, responsable, tâche) vers un compte inactif ;
  les affectations historiques ne sont pas supprimées.
- **Tâche à réaffecter** : quand un utilisateur est retiré d'un dossier, une notification interne idempotente
  (`TACHE_REAFFECTATION_REQUISE`, clé de déduplication par tâche/version) est envoyée au responsable ; aucune réaffectation automatique.
- **Recherche de sanctions** : limitation `30/min` par utilisateur et `60/min` par adresse (`429` + `Retry-After`), compteur en mémoire par instance.
- **Import de clients** : une collision avec un client hors de la portée de l'importateur donne la ligne « non importée,
  vérification auprès du responsable » sans confirmer l'existence du client.
- **`PieceUtilisateur.url`** : verrou consultatif + contrôle sous verrou + index unique partiel (migration `20261209000000`),
  limité aux lignes récentes ; les doublons historiques sont conservés.
- **Téléversements administratifs** : taille annoncée vérifiée avant signature, taille et type réels revérifiés à l'enregistrement,
  clé générée par le serveur sous le préfixe du propriétaire. **Adaptation frontend** : envoyer `taille` au presign ; consommer
  `GET /users` (annuaire minimal) à la place de la liste complète ; lire ses contrats par `/users/me/contrats`.
- **Dossiers documentaires** : le modèle ne contient aucun module de dossiers documentaires. **Non implémenté**, volontairement.

## 6. Migration préparée (non appliquée à Neon)

`prisma/migrations/20261209000000_add_perm034_foundations/migration.sql` : ajout de la valeur d'enum `TACHE_REAFFECTATION_REQUISE`
et index unique partiel `PieceUtilisateur_url_recent_key`. Voir le rapport final pour les conditions d'application.
