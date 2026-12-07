# PERM-05.2 — Préparation de la recette réelle

Rédigé pour : le responsable du cabinet et les personnes qui exécutent la recette.

La recette se fait avec la **2FA active** (code envoyé par e-mail à chaque connexion). Aucun compte ni aucune donnée n'a été créé pour la préparer.

## 0. Avant de commencer

**Base utilisée** : la branche principale Neon, qui sert actuellement de base de test. Sauvegarde avant migrations : `backup-pre-perm05-20261207`. Le journal d'activité ne peut plus être modifié ni purgé, et un compte qui y a écrit ne peut plus être supprimé : tout ce que la recette produit y reste.

**Migrations** : les 45 migrations sont appliquées (les deux de PERM-05.1 le 7 décembre 2026 à 16:17 UTC). Rien à exécuter avant la recette.

**Configuration** : backend et frontend déployés dans la même version ; `WEB_URL`, `CRON_SECRET`, stockage R2 (dont `SANCTIONS_S3_BUCKET`), envoi d'e-mails ; worker d'invitations actif ; règle CORS R2 autorisant `PUT` depuis l'origine du frontend avec les en-têtes `content-type` et `if-none-match`.

## 1. Comptes nécessaires

Dix comptes de test, chacun avec une **boîte e-mail distincte et consultable** (pour le code 2FA) :

| Code | Profil |
| --- | --- |
| PR | Avocat responsable principal (existant, désigné) |
| AV | Avocat ordinaire, responsable du dossier A |
| AV2 | Avocat ordinaire sans affectation (contrôle des accès refusés) |
| DE | Avocat délégué aux invitations (rôles délégués : juriste, secrétariat) |
| CA | Collaborateur associé |
| ST | Avocat stagiaire |
| JU | Juriste |
| CO | Comptable |
| SE | Secrétariat |
| AR | Archiviste |

## 2. Données nécessaires (préfixe « RECETTE », jamais de vraies données)

- 2 clients.
- Dossier A (en cours) : responsable AV ; collaborateurs CA, ST, JU, AR.
- Dossier B : responsable PR, sans autre affectation.
- Dossier C : clôturé et archivé, AR affecté.
- 1 tâche du dossier A assignée à JU ; 1 événement général avec participants.
- 1 compte de trésorerie XOF ; 1 facture sur le dossier A.
- 1 personne suivie liée au dossier A.
- Fichiers : un PDF de moins de 10 Mo, un PDF de plus de 10 Mo.

## 3. Authentification (tous les profils)

- [ ] Mot de passe puis code e-mail ; aucun accès avant le code.
- [ ] Code faux plusieurs fois : refus puis blocage temporaire.
- [ ] Déconnexion, puis retour arrière du navigateur : aucune donnée affichée.
- [ ] Mot de passe oublié : lien reçu, nouveau mot de passe, connexion avec code.
- [ ] Désactivation d'un compte connecté (par PR) : accès coupé à la requête suivante.

## 4. Permissions par ressource

Pour chaque profil : le menu ne propose que ses modules ; une adresse interdite saisie à la main affiche un refus ou « introuvable » sans contenu fugace.

| Action | PR | AV | CA / ST / JU | CO | SE | AR |
| --- | --- | --- | --- | --- | --- | --- |
| Créer un dossier | oui | oui | non | oui | oui | non |
| Lire un dossier | tous | affectés | affectés | affectés | affectés | affectés |
| Modifier les champs opérationnels | tous | affectés | affectés | non | non | non |
| Clôturer, changer les affectations | tous | responsable | non | non | non | non |
| Archiver / désarchiver | tous | affectés | non | non | non | affectés |
| Voir la suspicion / déclaration | tous | responsable | non | non | non | non |
| Historique du dossier | tous | affectés | non | non | non | non |
| Créer ou importer des clients | oui | oui | non | oui | oui | non |
| Déposer un document | tous | affectés | affectés | affectés | affectés | affectés |
| Supprimer un document | tous | responsable | non | non | non | non |
| Annuaire des utilisateurs | oui | oui | non | non | oui | non |
| Administration des comptes | oui | non | non | non | non | non |

- [ ] AV2 ne voit ni le dossier A ni ses documents (« introuvable »).
- [ ] AR désarchive le dossier C **depuis la liste des archives**.
- [ ] CO crée un dossier et peut choisir le responsable et les collaborateurs.
- [ ] Liste des destinataires d'une tâche du dossier A : son équipe et le principal, sans e-mails.

## 5. Finances

| Action | PR | CO | AV | SE | autres |
| --- | --- | --- | --- | --- | --- |
| Comptes de trésorerie, soldes | oui | oui | non | non | non |
| Créer une facture | oui | oui | responsable | non | non |
| Paiement, provision, dépense | oui | oui | affectés | non | non |
| Encaisser les frais d'ouverture | oui | oui | oui | oui | non |
| Annuler une opération | oui | oui | non | non | non |

- [ ] SE crée un dossier avec frais d'ouverture, retrouve et imprime **ses** reçus seulement.
- [ ] AV : aucun bouton de facturation ne réussit sur un dossier dont AV n'est pas responsable.

## 6. Invitations et délégation

- [ ] PR invite chaque rôle ; l'e-mail arrive ; l'activation n'ouvre pas de session ; la première connexion exige le code.
- [ ] DE n'invite que les rôles délégués, et ne peut pas sous-déléguer.
- [ ] PR retire la délégation : les invitations non utilisées de DE sont révoquées.

## 7. Révocation d'affectation

- [ ] JU a le dossier A ouvert ; AV retire JU. Au retour sur l'onglet (ou à l'action suivante), l'accès disparaît.
- [ ] La tâche de JU est signalée « à réaffecter » et AV reçoit **une** notification ; AV réaffecte.

## 8. Sanctions

- [ ] PR et AV (dossier lié) consultent ; CA, ST, JU, CO, SE, AR sont refusés.
- [ ] Seul le responsable du dossier lié (ou PR) valide une alerte.
- [ ] Plus de 30 recherches en une minute : message « trop de tentatives », puis rétablissement.
- [ ] Dépôt et consultation d'un justificatif.

## 9. Journal

- [ ] PR : journal général et sécurité, filtre par utilisateur, export CSV (sans détails ni donnée sensible).
- [ ] CO : journal financier complet ; AV : ses dossiers seulement ; chacun : son historique personnel.
- [ ] Les détails affichés se limitent aux références, numéros, montants, noms de compte et rôles.

## 10. Téléversements R2 (à vérifier sur le stockage réel)

C'est la partie qu'aucun test automatique ne couvre.

- [ ] Pièce administrative, contrat, document de dossier, justificatif financier, justificatif de sanction : dépôt puis téléchargement réussis.
- [ ] PDF de plus de 10 Mo en pièce administrative : refusé avant l'envoi.
- [ ] Avec les outils du navigateur, rejouer le même `PUT` signé avec un fichier d'une autre taille, puis une seconde fois à l'identique : R2 refuse les deux.
- [ ] Un profil non autorisé ne télécharge pas la pièce d'un tiers.

## Consigner

Pour chaque anomalie : profil, écran, heure, action, message affiché. Ne copier ni code 2FA, ni jeton, ni lien signé.
