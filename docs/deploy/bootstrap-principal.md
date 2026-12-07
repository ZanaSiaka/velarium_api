# Initialiser le premier avocat responsable principal

Rédigé pour : la personne qui déploie Velarium sur une base de production vierge (OVHcloud).

La commande `npm run bootstrap:principal` crée **un** compte avocat actif et le désigne responsable principal. Elle ne s'utilise qu'une fois, sur une base **sans aucun compte**. Tous les comptes suivants passent par les invitations.

## Avant de lancer

1. Décision du cabinet désignant la personne ; préparer sa référence (sans secret, 128 caractères au maximum).
2. Migrations appliquées sur la base cible : `npx prisma migrate deploy`.
3. API compilée : `npm run build` (la commande exécute `dist/`).
4. `DATABASE_URL` pointe vers la base de **production**. Une variable définie pour le processus est prioritaire sur le fichier `.env`.
5. Envoi d'e-mails et 2FA configurés comme pour l'API : sans eux, le compte est créé mais **la connexion est impossible** (code obligatoire).
6. La personne désignée est présente pour saisir elle-même son mot de passe, et a accès à sa boîte e-mail.

## Lancer

Depuis la racine de l'API, dans un **terminal interactif**.

Linux (VPS) :

```bash
npm run bootstrap:principal -- --reference="PV-2026-001"
```

Docker (conteneur de l'API démarré, ou conteneur éphémère) :

```bash
docker compose exec api npm run bootstrap:principal -- --reference="PV-2026-001"
docker compose run --rm api npm run bootstrap:principal -- --reference="PV-2026-001"
docker exec -it <conteneur-api> npm run bootstrap:principal -- --reference="PV-2026-001"
```

`api` est un nom de service à adapter. Ne pas ajouter `-T` (il retire le terminal). L'image doit contenir `dist/` et les dépendances de production.

Windows (PowerShell) :

```powershell
npm run build
npm run bootstrap:principal -- --reference="PV-2026-001"
```

`--reference` est facultatif ; à défaut, la référence est `BOOTSTRAP-CLI <date et heure>`. Aucun autre argument n'est accepté : le mot de passe ne se passe ni en argument ni par variable d'environnement.

## Saisie

1. La commande affiche le nom et l'hôte de la base : **vérifiez-les**, puis retapez le nom de la base.
2. Nom complet, adresse e-mail.
3. Mot de passe (affiché en `*`), puis confirmation. 8 caractères minimum, 72 octets au maximum.

Une saisie invalide arrête la commande : la relancer. `Ctrl+C` annule sans rien écrire.

## Résultat

Succès (code de sortie 0) : `Responsable principal initialisé (identifiant …)`. Sont écrits, dans une seule transaction : le compte (rôle `AVOCAT`, actif), la ligne `InvitationAuthority` et un événement `PRINCIPAL_DESIGNATED`. Rien d'autre n'est affiché ni journalisé (ni nom, ni e-mail, ni mot de passe).

Vérifier ensuite : se connecter (mot de passe puis code reçu par e-mail) ; la page Rôles & sécurité doit permettre d'inviter. Noter la date, la personne qui a exécuté et la référence.

## Refus (code de sortie 1)

| Message | Cause | Que faire |
| --- | --- | --- |
| Un responsable principal est déjà désigné | Base déjà initialisée | Rien |
| Le responsable principal désigné est inactif ou n'est plus avocat | État incohérent | [Reprise](../auth-02-5-principal-governance.md), §4 |
| Un compte utilise déjà cette adresse | Compte existant | Il n'est ni modifié ni promu |
| Des comptes existent sans responsable principal | Base non vierge | Désigner un compte existant : [script 04](../sql/auth-02-5/04-designate-principal.psql) |
| Des données d'invitation existent sans responsable principal | État incohérent | Analyser avant toute action |
| Un terminal interactif est obligatoire | Lancé sans terminal (CI, `-T`) | Utiliser un terminal |
| Initialisation interrompue (code …) | Connexion, migrations manquantes, verrou | Corriger, vérifier la base, relancer : si le compte avait été créé, la commande le refusera |
