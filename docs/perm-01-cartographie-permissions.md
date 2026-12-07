# PERM-01 — Cartographie des rôles et permissions actuels de Velarium

> Document interne : il décrit des faiblesses d'accès non corrigées. Ne pas diffuser hors de l'équipe.
>
> État du code analysé au 4 décembre 2026 : API (branche `BahLeroux7`) et frontend (branche `BahLeroux8`), modifications locales non commitées comprises.
>
> Méthode : lecture statique du code et inventaire automatique des 151 routes de l'API. Aucun code modifié, aucun test exécuté, aucune requête Neon. Les comportements décrits ne sont pas rejoués en conditions réelles.

## 1. Synthèse

- Il existe **7 rôles** en base et **aucun rôle « administrateur »**. L'« administrateur principal » est un avocat désigné ; l'« administrateur ordinaire » est un avocat comme les autres.
- Le code ne distingue réellement que **trois profils** : Avocat, Comptable, et les cinq autres rôles, strictement identiques entre eux.
- Les protections **fortes** (vérifiées par l'API) couvrent : finances, sanctions et personnes suivies, KYC, contrats utilisateurs, invitations, rôles et activation des comptes.
- Les protections **faibles ou absentes** (toute personne connectée) concernent : modification et archivage des dossiers, création et modification des clients, agenda (suppression comprise), consultation et dépôt de tous les documents, liste des utilisateurs, journal d'activité général.
- Il n'existe **aucun périmètre « dossiers assignés »**. Hors tâches et données strictement personnelles, tout accès accordé porte sur l'ensemble du cabinet.

## 2. Rôles

Source : [schema.prisma](../prisma/schema.prisma) (enum `Role`).

| Sigle | Rôle | Traitement dans le code |
|---|---|---|
| **P** | `AVOCAT` désigné responsable principal | Avocat, plus les droits d'administration |
| **AV** | `AVOCAT` ordinaire | Tous les droits « avocat » |
| **CPT** | `COMPTABLE` | Droits financiers, sans droits « avocat » |
| **AUT** | `COLLABORATEUR_ASSOCIE`, `AVOCAT_STAGIAIRE`, `JURISTE`, `ARCHIVISTE`, `SECRETARIAT` | Aucun code ne les distingue : droits identiques |

Notions complémentaires :

- **Responsable principal** : enregistrement `InvitationAuthority` (`principalUserId`). Il doit être un avocat actif, sinon les opérations d'administration répondent 503.
- **Délégué** : avocat actif habilité par le principal (`InvitationDelegation`). Il ne gagne que la gestion d'invitations, pour des rôles listés explicitement, jamais `AVOCAT`. Sources : [invitation-policy.ts](../src/modules/auth/invitations/invitation-policy.ts), [invitation-authorization.service.ts](../src/modules/auth/invitations/invitation-authorization.service.ts).

## 3. Mécanismes de contrôle backend

| Mécanisme | Effet | Référence |
|---|---|---|
| `JwtAuthGuard` (global) | Toute route exige une session valide, sauf `@Public()` | [jwt-auth.guard.ts](../src/common/guards/jwt-auth.guard.ts), [app.module.ts](../src/app.module.ts) |
| Stratégie JWT | Jeton d'accès issu de la double authentification ; session, compte actif et **rôle relus en base** à chaque requête | [jwt.strategy.ts](../src/modules/auth/jwt.strategy.ts) |
| `RolesGuard` (global) + `@Roles()` | N'agit **que** sur les routes annotées. Sans annotation, tout rôle passe | [roles.guard.ts](../src/common/guards/roles.guard.ts) |
| `FinancialDataGuard` | Compte actif Avocat ou Comptable ; réponse non mise en cache | [financial-data.guard.ts](../src/common/guards/financial-data.guard.ts) |
| `FinancePermissionService` | Les 10 capacités financières valent toutes « Avocat ou Comptable » | [finance-permission.service.ts](../src/modules/finance/finance-permission.service.ts) |
| `FinanceCancellationPermissionService` | Annulations : Comptable **ou** principal uniquement | [finance-cancellation-permission.service.ts](../src/modules/finance/finance-cancellation-permission.service.ts) |
| `SanctionsGuard` | Avocat actif, vérifié en base (aussi dans le service) | [sanctions.service.ts](../src/modules/sanctions/sanctions.service.ts) |
| Guards d'invitation | Principal ou délégué ; principal seul pour les délégations | [auth/invitations](../src/modules/auth/invitations/) |
| `CronSecretGuard` | Routes planifiées protégées par secret, sans session | [cron-secret.guard.ts](../src/modules/internal/cron-secret.guard.ts) |
| Attestation d'IP, limitation de débit | Routes publiques d'authentification et d'activation | [auth.controller.ts](../src/modules/auth/auth.controller.ts) |

## 4. Matrice des permissions actuelles (appliquées par l'API)

Légende : ✅ autorisé · ❌ refusé par l'API · ◐ autorisé sous condition · — action inexistante.

### 4.1 Clients

Références : [clients.controller.ts](../src/modules/clients/clients.controller.ts), [clients.service.ts](../src/modules/clients/clients.service.ts), [client-import.controller.ts](../src/modules/clients/import/client-import.controller.ts).

| Action | P | AV | CPT | AUT | Contrôle |
|---|:-:|:-:|:-:|:-:|---|
| Liste et fiche (coordonnées, n° contribuable, dossiers) | ✅ | ✅ | ✅ | ✅ | Session seule |
| Créer | ✅ | ✅ | ✅ | ✅ | Session seule ; journalisé |
| Modifier | ✅ | ✅ | ✅ | ✅ | Session seule ; **aucune journalisation** |
| Supprimer | — | — | — | — | Pas de route |
| Import (aperçu, confirmation) | ✅ | ✅ | ❌ | ❌ | `@Roles(AVOCAT)` + service |
| Livre des paiements | ✅ | ✅ | ✅ | ❌ | `FinancialDataGuard` |
| Export de la liste (CSV, Excel, PDF, impression) | ✅ | ✅ | ✅ | ✅ | Généré dans le navigateur à partir des données reçues |

### 4.2 Dossiers

Références : [dossiers.controller.ts](../src/modules/dossiers/dossiers.controller.ts), [dossiers.service.ts](../src/modules/dossiers/dossiers.service.ts).

| Action | P | AV | CPT | AUT | Contrôle |
|---|:-:|:-:|:-:|:-:|---|
| Liste et archives (**tous** les dossiers) | ✅ | ✅ | ✅ | ✅ | Session ; jamais de KYC en liste |
| Montant des frais d'ouverture dans les listes | ✅ | ✅ | ✅ | ❌ | Service |
| Fiche (dont coordonnées du client) | ✅ | ✅ | ✅ | ✅ | Session |
| Lire le KYC (soupçon, déclaration) | ✅ | ✅ | ❌ | ❌ | Service, champs omis |
| Créer (encaisse les frais d'ouverture) | ✅ | ✅ | ✅ | ❌ | Droits caisse et mouvement |
| Saisir ou modifier le KYC | ✅ | ✅ | ❌ | ❌ | Service |
| **Modifier** (statut, clôture, client, responsable, collaborateurs, autres champs) | ✅ | ✅ | ✅ | ✅ | **Session seule** (hors KYC) |
| **Archiver / désarchiver** | ✅ | ✅ | ✅ | ✅ | **Session seule** ; archivage réservé aux dossiers clôturés (règle d'état) |
| Supprimer | — | — | — | — | Pas de route |
| Historique du dossier | ✅ | ✅ | ❌ | ❌ | `@Roles(AVOCAT)` + service |
| Livre des paiements du dossier | ✅ | ✅ | ✅ | ❌ | Service |
| Liste des frais d'ouverture | ✅ | ✅ | ✅ | ❌ | Service |
| Export de la liste (navigateur) | ✅ | ✅ | ✅ | ✅ | Aucun droit distinct |

Règles métier indépendantes du rôle : le client d'un dossier ayant un historique financier ne peut plus être changé ; le « responsable » désigné doit seulement être un compte actif, **pas nécessairement un avocat**.

### 4.3 Documents des dossiers

Référence : [documents.service.ts](../src/modules/documents/documents.service.ts). La règle écrite dans le code est « accès interne global, sans restriction d'affectation ».

| Action | P | AV | CPT | AUT | Contrôle |
|---|:-:|:-:|:-:|:-:|---|
| Liste, dossiers documentaires | ✅ | ✅ | ✅ | ✅ | Compte actif |
| Déposer | ✅ | ✅ | ✅ | ✅ | Compte actif ; clé de stockage contrôlée |
| Consulter, télécharger | ✅ | ✅ | ✅ | ✅ | Compte actif ; consultation journalisée |
| Supprimer (fichier et enregistrement, définitif) | ✅ | ✅ | ◐ | ◐ | ◐ : seulement ses propres dépôts |
| Modifier | — | — | — | — | Pas de route |

Le champ `visibilite` (`INTERNE` / `VISIBLE_CLIENT`) est enregistré mais **ne restreint aucun accès**. Les pièces de sanctions et les contrats utilisateurs sont exclus de ces circuits.

### 4.4 Agenda et Google Calendar

Références : [evenements.controller.ts](../src/modules/evenements/evenements.controller.ts), [evenements.service.ts](../src/modules/evenements/evenements.service.ts), [google-calendar.controller.ts](../src/modules/google-calendar/google-calendar.controller.ts).

| Action | P | AV | CPT | AUT | Contrôle |
|---|:-:|:-:|:-:|:-:|---|
| Consulter **tous** les événements | ✅ | ✅ | ✅ | ✅ | Session seule |
| Créer | ✅ | ✅ | ✅ | ✅ | Session seule |
| **Modifier, y compris l'événement d'autrui** | ✅ | ✅ | ✅ | ✅ | **Session seule** |
| **Supprimer, y compris l'événement d'autrui** | ✅ | ✅ | ✅ | ✅ | **Session seule** |
| Google Calendar : connecter, lire, écrire, synchroniser, déconnecter | ✅ | ✅ | ✅ | ✅ | Limité à sa propre connexion |

Aucune journalisation observée sur les créations, modifications et suppressions d'événements du cabinet.

### 4.5 Tâches

Référence : [tasks.service.ts](../src/modules/tasks/tasks.service.ts).

| Action | P | AV | CPT | AUT | Contrôle |
|---|:-:|:-:|:-:|:-:|---|
| Consulter | ✅ toutes | ✅ toutes | ◐ assignées | ◐ assignées | Service |
| Créer | ✅ | ✅ | ◐ pour soi | ◐ pour soi | Peut rattacher n'importe quel dossier |
| Modifier (titre, description, priorité, échéance, dossier, statut) | ✅ | ✅ | ◐ assignées | ◐ assignées | Service |
| Réassigner | ✅ | ✅ | ❌ | ❌ | Service |
| Supprimer | ✅ | ✅ | ❌ | ❌ | Service |

### 4.6 Tableau de bord

Références : [dashboard.controller.ts](../src/modules/dashboard/dashboard.controller.ts), [dashboard.service.ts](../src/modules/dashboard/dashboard.service.ts).

| Action | P | AV | CPT | AUT | Contrôle |
|---|:-:|:-:|:-:|:-:|---|
| Indicateurs opérationnels | ✅ | ✅ | ✅ | ✅ | Session |
| Indicateurs financiers (soldes, flux, impayés, derniers paiements) | ✅ | ✅ | ✅ | ❌ | Champs omis |
| Flux annuels | ✅ | ✅ | ✅ | ❌ | 403 |

### 4.7 Finances

Références : [finance.controller.ts](../src/modules/finance/finance.controller.ts), [finance.service.ts](../src/modules/finance/finance.service.ts), [finance-attachments.service.ts](../src/modules/finance/finance-attachments.service.ts), [finance-cancellation.service.ts](../src/modules/finance/finance-cancellation.service.ts), [factures](../src/modules/factures/), [paiements](../src/modules/paiements/), [provisions](../src/modules/provisions/), [recus](../src/modules/recus/).

| Action | P | AV | CPT | AUT | Contrôle |
|---|:-:|:-:|:-:|:-:|---|
| Connaître ses propres permissions financières | ✅ | ✅ | ✅ | ✅ | Session |
| Tableau de bord financier, caisses, mouvements : consulter | ✅ | ✅ | ✅ | ❌ | Service |
| Caisses : créer, modifier | ✅ | ✅ | ✅ | ❌ | Service |
| Caisses : supprimer | ✅ | ✅ | ✅ | ❌ | Solde nul et aucun historique |
| Mouvement manuel, dépense de dossier : créer | ✅ | ✅ | ✅ | ❌ | Service |
| Factures : liste, détail, PDF, aperçu | ✅ | ✅ | ✅ | ❌ | `FinancialDataGuard` |
| Factures : créer, enregistrer un paiement | ✅ | ✅ | ✅ | ❌ | `FinancialDataGuard` |
| Factures : modifier, supprimer | — | — | — | — | Pas de route |
| **Corriger le taux d'affichage d'une facture** | ✅ | ❌ | ✅ | ❌ | Droit d'annulation |
| Paiements, reçus : consulter, PDF, impression | ✅ | ✅ | ✅ | ❌ | `FinancialDataGuard` |
| Provisions : consulter, créer, imputer | ✅ | ✅ | ✅ | ❌ | Guard et service |
| **Retirer une imputation** | ✅ | ❌ | ✅ | ❌ | Droit d'annulation (la suppression directe répond 410) |
| Annulations : aperçu et liste | ✅ | ✅ | ✅ | ❌ | Droit de consultation des mouvements |
| **Annuler une opération financière** | ✅ | ❌ | ✅ | ❌ | Comptable ou principal |
| Justificatifs : consulter, télécharger | ✅ | ✅ | ✅ | ❌ | Service |
| Justificatifs : déposer, supprimer | ✅ | ✅ | ✅ | ❌ | Service (les messages d'erreur citent « le comptable » alors que l'avocat est aussi autorisé) |

Un délégué d'invitations n'obtient **aucun** droit d'annulation.

### 4.8 Sanctions et personnes suivies

Références : [sanctions.controller.ts](../src/modules/sanctions/sanctions.controller.ts), [sanctions.service.ts](../src/modules/sanctions/sanctions.service.ts).

| Action | P | AV | CPT | AUT | Contrôle |
|---|:-:|:-:|:-:|:-:|---|
| Consulter, rechercher, historique | ✅ | ✅ | ❌ | ❌ | Rôle + `SanctionsGuard` |
| Créer et modifier personnes et signalements, lier un dossier | ✅ | ✅ | ❌ | ❌ | Idem, version contrôlée |
| Valider (confirmer, écarter, rouvrir, changer la mesure) | ✅ | ✅ | ❌ | ❌ | Identité et justificatif exigés pour confirmer ; pas de second validateur |
| Justificatifs : déposer, télécharger | ✅ | ✅ | ❌ | ❌ | Stockage privé dédié |
| Supprimer | — | — | — | — | Pas de route |

### 4.9 Utilisateurs, rôles et contrats

Références : [users.controller.ts](../src/modules/users/users.controller.ts), [users.service.ts](../src/modules/users/users.service.ts), [user-administration.service.ts](../src/modules/users/user-administration.service.ts), [user-pieces.service.ts](../src/modules/users/user-pieces.service.ts), [user-contracts.service.ts](../src/modules/users/user-contracts.service.ts).

| Action | P | AV | CPT | AUT | Contrôle |
|---|:-:|:-:|:-:|:-:|---|
| Liste simple (nom, rôle, comptes inactifs compris) | ✅ | ✅ | ✅ | ✅ | Session |
| Liste d'administration (e-mail, statut, dates) | ✅ | ✅ | ❌ | ❌ | `@Roles(AVOCAT)` |
| Fiche détaillée, avec **anciens contrats** et pièces administratives | ✅ | ✅ | ❌ | ❌ | `@Roles(AVOCAT)` |
| Créer un compte directement | ❌ | ❌ | ❌ | ❌ | Route fermée (403) |
| Modifier le **nom** d'un utilisateur, principal compris | ✅ | ✅ | ❌ | ❌ | `@Roles(AVOCAT)` ; non journalisé |
| Changer un rôle, désactiver, réactiver | ✅ | ❌ | ❌ | ❌ | Principal vérifié en base ; jamais sur soi |
| Pièces administratives de **tout** utilisateur : liste, dépôt, téléchargement | ✅ | ✅ | ❌ | ❌ | `@Roles(AVOCAT)` |
| Pièces administratives : **supprimer** | ✅ | ✅ | ❌ | ❌ | `@Roles(AVOCAT)` ; non journalisé |
| Contrats utilisateurs (nouveau module) : liste, ajout, consultation, téléchargement | ✅ | ❌ | ❌ | ❌ | `@Roles(AVOCAT)` + principal ; ajout seul |

Un utilisateur non avocat **ne peut pas** consulter ses propres contrats ou pièces par ces routes.

### 4.10 Invitations et délégations

| Action | P | AV délégué | AV non délégué | CPT, AUT | Contrôle |
|---|:-:|:-:|:-:|:-:|---|
| Connaître ses propres habilitations | ✅ | ✅ | ✅ | ✅ | Session |
| Créer une invitation | ✅ tous rôles | ◐ rôles délégués, sans `AVOCAT` | ❌ | ❌ | Guard + service |
| Liste, détail, renvoi, révocation | ✅ toutes | ◐ les siennes, version d'autorité courante | ❌ | ❌ | Guard + périmètre |
| Délégations : liste, accorder, révoquer | ✅ | ❌ | ❌ | ❌ | `InvitationPrincipalGuard` |
| Activer un compte invité | Public, avec jeton et limitation de débit | | | | |

### 4.11 Journal d'activité, notifications, compte

| Action | P | AV | CPT | AUT | Contrôle |
|---|:-:|:-:|:-:|:-:|---|
| Journal général, filtrable **par n'importe quel utilisateur** | ✅ | ✅ | ◐ | ◐ | Voir ci-dessous |
| Filtre du journal par dossier | ✅ | ✅ | ❌ | ❌ | Service |
| Notifications : lire, marquer lues | ✅ siennes | ✅ siennes | ✅ siennes | ✅ siennes | Personnel |
| Profil courant, changement de son mot de passe | ✅ | ✅ | ✅ | ✅ | Personnel |

Référence : [activity-log.service.ts](../src/modules/activity-log/activity-log.service.ts). Pour tous : KYC, soupçons et sanctions exclus, métadonnées masquées. Comptable : entrées hors dossier, dont les caisses et mouvements sans dossier. Autres rôles : entrées hors dossier et hors finances.

### 4.12 Routes publiques ou techniques

| Routes | Protection |
|---|---|
| Connexion, code OTP (vérifier, renvoyer, abandonner, statut), mot de passe oublié et réinitialisation | Publiques, attestation d'IP |
| Déconnexion | Publique, agit sur le jeton présenté |
| Inscription | Publique mais toujours refusée (403) |
| Activation d'invitation | Publique, jeton et limitation de débit |
| Retour OAuth Google | Public, paramètre `state` |
| Tâches planifiées (`/internal/cron/*`) | Secret serveur obligatoire |
| Racine `/` | Session requise |

## 5. Périmètres d'accès

| Périmètre | Données concernées |
|---|---|
| **Personnel** | Notifications, connexion Google Calendar, mot de passe |
| **Assigné** | Tâches uniquement, et seulement pour les non-avocats |
| **Dossiers assignés** | **N'existe pas** : responsable et collaborateurs n'ouvrent ni ne ferment aucun accès (ils servent aux notifications) |
| **Ensemble du cabinet** | Clients, dossiers, documents, agenda ; finances (Avocat, Comptable) ; sanctions, KYC, historique des dossiers, utilisateurs détaillés (Avocat) |

## 6. Informations confidentielles

| Domaine | Qui y accède | Solidité |
|---|---|---|
| Finances | Avocat, Comptable | Backend, solide |
| Annulations financières | Comptable, principal | Backend, solide |
| KYC des dossiers | Avocat | Backend, solide ; absent des listes, des relations et du journal |
| Sanctions, personnes suivies | Avocat | Backend, solide ; stockage séparé |
| Contrats utilisateurs (nouveau) | Principal | Backend, solide ; stockage séparé |
| **Anciens contrats** et pièces administratives | **Tout avocat** | Backend, mais plus large que les nouveaux contrats |
| Documents des dossiers | **Tout compte actif** | Aucune confidentialité par rôle ni par dossier |
| Coordonnées clients, n° contribuable | **Tout compte actif** | Aucune restriction |
| Historique d'un dossier | Avocat | Backend, solide |
| Journal général | Tout compte actif, filtré | Backend, filtrage par rôle |

## 7. Frontend

Dépôt `velarium_front`. [proxy.ts](../../velarium_front/src/proxy.ts) et la configuration d'authentification vérifient **uniquement la connexion** ; aucun routage par rôle. Le layout principal exige une session issue de la double authentification.

### 7.1 Restrictions affichées, doublées par le backend

| Élément | Visible pour | Référence |
|---|---|---|
| Menu Finances | Avocat, Comptable | [navigation.ts](../../velarium_front/src/lib/navigation.ts) |
| Pages finance, caisses, mouvements (redirection sur 403) | Avocat, Comptable | pages sous `app/(layout-pages)/finance` |
| Menu et pages Personnes suivies, sanctions, relais `/api/suivi-sanctions` | Avocat vérifié auprès de l'API | [sanctions-auth.ts](../../velarium_front/src/lib/sanctions-auth.ts), [sanctions-proxy.ts](../../velarium_front/src/lib/sanctions-proxy.ts) |
| Champs KYC, onglet historique | Avocat | [dossier-kyc-access.ts](../../velarium_front/src/lib/dossier-kyc-access.ts), [dossier-history-access.ts](../../velarium_front/src/lib/dossier-history-access.ts) |
| Sections financières du dossier et du client | Selon permissions serveur | pages `dossiers/[id]`, `clients/[id]` |
| Annuler, retirer une imputation, corriger un taux | Comptable, principal | composants `components/finance` |
| Import de clients (bouton, page, relais) | Avocat | [client-import-proxy.ts](../../velarium_front/src/lib/client-import-proxy.ts) |
| Suppression de document | Selon droit calculé par le serveur | `DocumentRowActions.tsx` |
| Assignation d'une tâche à autrui | Avocat | page et formulaires des tâches |
| Actions sur les rôles et statuts ; onglet contrats ; délégations | Principal | [roles-securite](../../velarium_front/src/app/%28layout-pages%29/roles-securite/) |
| Raccourci d'en-tête et bouton du tableau de bord « Nouveau dossier » | Avocat, Comptable | [dossier-creation-access.ts](../../velarium_front/src/lib/dossier-creation-access.ts) |

### 7.2 Restrictions **seulement visuelles** (l'API reste plus ouverte)

| Interface | Ce que l'API autorise réellement | Référence |
|---|---|---|
| Page « Utilisateurs & permissions » : « Accès réservé » aux non-avocats (le menu reste visible pour tous) | `GET /users` et `GET /activity-logs` restent appelables par tout compte | [RolesSecuritePage.tsx](../../velarium_front/src/app/%28layout-pages%29/roles-securite/RolesSecuritePage.tsx) (l. 64) |
| Sélecteur d'utilisateurs des tâches réservé aux avocats | La liste simple est ouverte à tous | page `tasks` |
| Menu Finances et indicateurs masqués | Pas d'écart : l'API refuse aussi | — |

### 7.3 Incohérences : action proposée alors que l'API la refuse

| Interface | Refus API | Référence |
|---|---|---|
| « Supprimer » une tâche affiché à tous, y compris sur le tableau de bord | Non-avocats | [TaskCard.tsx](../../velarium_front/src/app/%28layout-pages%29/tasks/TaskCard.tsx) (l. ~118) |
| « Nouveau dossier » sur la liste des dossiers et « Ouvrir un dossier » sur liste vide, affichés à tous | Les cinq autres rôles (alors que l'en-tête et le tableau de bord le masquent) | [DossiersPage.tsx](../../velarium_front/src/app/%28layout-pages%29/dossiers/DossiersPage.tsx) (l. ~38), `DossiersTable.tsx` (l. ~291) |
| `/honoraires` et `/honoraires/nouvelle` accessibles par adresse directe ; boutons « Nouvelle facture » sans condition propre | Les cinq autres rôles | pages sous `app/(layout-pages)/honoraires` |

### 7.4 Cohérents mais ouverts à tous (interface **et** API)

« Modifier », « Archiver » et « Désarchiver » un dossier ; « Nouveau client » et modification d'un client ; création, modification et suppression d'événements ; consultation et dépôt de documents ; export des listes clients et dossiers.

### 7.5 Interface plus restrictive qu'une partie de l'API, ou plus large que l'intention apparente

- La fiche utilisateur réserve l'onglet « contrats » au principal, mais l'onglet « informations » montre à **tout avocat** l'historique des anciens contrats et les pièces administratives ([UserDetailsDialog.tsx](../../velarium_front/src/app/%28layout-pages%29/roles-securite/UserDetailsDialog.tsx)). L'API autorise la même chose.

## 8. Routes insuffisamment protégées

Le classement ci-dessous mesure l'exposition ; la décision sur ce qui doit être restreint reste à prendre.

### Exposition élevée

| Route | Constat |
|---|---|
| `PATCH /dossiers/:id` | Tout compte peut clôturer, rouvrir, changer le client (sans historique financier), le responsable et les collaborateurs |
| `PATCH /dossiers/:id/archive` et `/unarchive` | Aucun contrôle de rôle |
| `PATCH /evenements/:id`, `DELETE /evenements/:id` | Aucun contrôle de rôle ni d'auteur ; suppression définitive sans trace observée |
| `GET /documents`, `/documents/:id/view`, `/download` | Tous les documents de tous les dossiers pour tout compte actif (choix écrit dans le code) |

### Exposition moyenne

| Route | Constat |
|---|---|
| `POST /clients`, `PATCH /clients/:id` | Aucun contrôle de rôle ; modification non journalisée |
| `POST /users/:id/pieces` | Le champ `url` est libre ([create-user-piece.dto.ts](../src/modules/users/dto/create-user-piece.dto.ts)) : un avocat peut référencer une autre clé du stockage partagé, puis la télécharger ou la **supprimer** via la pièce. Les espaces finances, sanctions et contrats restent bloqués ([s3.service.ts](../src/common/s3/s3.service.ts)) |
| `POST /users/:id/pieces/presign` | Nom de fichier repris tel quel dans la clé ; aucune taille maximale |
| `DELETE /users/:id/pieces/:pieceId` | Tout avocat, sur tout utilisateur, principal compris |
| `PATCH /users/:id`, `/users/:id/profile` | Tout avocat peut renommer n'importe qui, principal compris, sans trace |
| `GET /users/:id` | Anciens contrats et clés de stockage des pièces visibles par tout avocat |

### Exposition faible ou à confirmer

| Route | Constat |
|---|---|
| `GET /users` | Noms et rôles de tous les comptes, inactifs compris, pour tout compte |
| `GET /activity-logs?userId=` | Chacun peut consulter les actions (filtrées) d'un autre utilisateur |
| `POST /tasks`, `PATCH /tasks/:id` | Un non-avocat peut rattacher une tâche à n'importe quel dossier |
| `PATCH /dossiers/:id` | Le « responsable » peut être un compte non avocat |

## 9. Administrateur principal et administrateur ordinaire

| Capacité | Principal | Avocat ordinaire |
|---|:-:|:-:|
| Changer un rôle, désactiver, réactiver un compte | ✅ | ❌ |
| Inviter | ✅ tous rôles | ◐ seulement s'il est délégué, sans `AVOCAT` |
| Gérer les délégations | ✅ | ❌ |
| Contrats utilisateurs (nouveau module) | ✅ | ❌ |
| Annuler une opération financière | ✅ | ❌ |
| Retirer une imputation de provision | ✅ | ❌ |
| Corriger le taux d'affichage d'une facture | ✅ | ❌ |
| Anciens contrats, pièces administratives, renommage | ✅ | ✅ |
| Finances (hors les trois lignes d'annulation et de correction), KYC, sanctions, historique, import clients | ✅ | ✅ |

Le principal ne peut pas être rétrogradé ni désactivé par les routes ordinaires, ni modifier son propre rôle ou statut. Si l'enregistrement d'autorité manque ou désigne un compte invalide, les opérations d'administration échouent par sécurité.

## 10. Points à trancher ensemble (sans proposition à ce stade)

1. Qui peut modifier, clôturer, archiver un dossier ?
2. Faut-il un périmètre « dossiers assignés », en particulier pour les documents ?
3. Qui peut créer et modifier les clients ?
4. Qui peut modifier ou supprimer un événement qui n'est pas le sien ?
5. Les anciens contrats et pièces administratives restent-ils visibles et supprimables par tout avocat ?
6. Les cinq rôles aujourd'hui identiques doivent-ils être différenciés ?
7. L'avocat ordinaire doit-il conserver tous les droits financiers hors annulation ?
8. Que doit signifier la visibilité « client » d'un document ?
9. Qui consulte la liste des utilisateurs et le journal d'activité ?

## 11. Limites de l'analyse

- Analyse statique : les refus et autorisations n'ont pas été rejoués contre une API en fonctionnement.
- L'identité du responsable principal et les délégations réellement enregistrées en base n'ont pas été vérifiées.
- Les règles du stockage de fichiers et de l'hébergement (droits du compartiment, réseau) sont hors périmètre.
