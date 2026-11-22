# AUTH-02.1 — Modèles et habilitations d'invitation

Date : 17 novembre 2026. **Fondations préparées mais non activées.** Aucune migration exécutée, aucune requête Neon, aucun compte/habilitation créé ou modifié, aucun secret généré, aucun email envoyé. Aucune API d'invitation, interface d'activation ou 2FA email développée. Attendre validation avant AUTH-02.2.

## 1. Résumé et décisions appliquées

La décision nouvelle prévaut sur les propositions d'AUTH-AUDIT-01 : **Brevo sera le prestataire et le lien ainsi que le mot de passe provisoire seront transmis dans le même email.** Cette phase ne choisit pas un autre canal. Le risque de compromission de la boîte est conservé explicitement et devra être limité par expiration, essais bornés, consommation unique et invalidation des anciennes invitations.

Quatre modèles spécialisés sont ajoutés, sans RBAC générique ni nouveau rôle : autorité principale, délégations, invitations et événements dédiés. Les politiques, DTO, projections et guards sont compilables, mais le module n'est importé ni par AppModule ni par AuthModule. Il n'a aucun contrôleur, hook de démarrage ou méthode de mutation. **Aucune route actuelle ne lit ces nouvelles tables absentes.** La génération locale du client ne crée aucun objet dans PostgreSQL.

## 2. Fichiers et état réel

Inspectés : `docs/auth-audit-01.md`, `docs/auth-01-implementation.md`, `prisma/schema.prisma`, configuration/migrations Prisma, AuthService/Controller/Module/JwtStrategy et helpers AUTH-01, UsersController/Service/DTO, guards JWT/Roles/FinancialDataGuard et FinancePermissionService, décorateur CurrentUser, modules actifs. Le rôle User et les mécanismes existants ne représentent pas déjà une habilitation d'invitation. Aucun schéma de permissions réutilisable adapté trouvé ; FinancePermissionService reste inchangé.

Fichiers modifiés/créés par AUTH-02.1 :

- `prisma/schema.prisma` : quatre modèles, deux enums spécialisés et seules relations inverses ajoutées à User.
- `prisma/migrations/20261117000000_add_invitation_foundations/migration.sql` : migration additive **NON EXÉCUTÉE**.
- `src/modules/auth/invitations/invitation-policy.ts` : matrice explicite, normalisation d'identité future, contrôles de périmètre et transitions.
- `src/modules/auth/invitations/invitation-authorization.service.ts` : relecture serveur des habilitations, rôle cible, périmètre et autorité principale.
- `src/modules/auth/invitations/invitation-authorization.guard.ts` : guards de gestion et de responsable, non raccordés aux routes actives.
- `src/modules/auth/invitations/dto/invitation-foundation.dto.ts` : contrats futurs de brouillon d'invitation et de délégation.
- `src/modules/auth/invitations/invitation-contracts.ts` : projection sans empreintes et contrat interne de transport email, sans implémentation.
- `src/modules/auth/invitations/invitation-foundation.module.ts` : module dormant, sans contrôleur et non importé.
- `docs/auth-02-1-implementation.md` : ce rapport.

Le client `generated/prisma` a été régénéré localement avec la CLI installée, sans installation de dépendance ; il est ignoré par Git comme auparavant. Aucun fichier frontend touché, aucun module métier Finance F1–F5, Dossier, KYC, Documents ou Sanctions modifié. Les requêtes et claims de connexion AUTH-01 sont conservés.

## 3. Modèles Prisma préparés

| Modèle | Rôle et données |
| --- | --- |
| InvitationAuthority | Singleton `id=cabinet`, principalUserId unique lié au User, version positive, date et référence de décision administrative. Aucun enregistrement par défaut : zéro responsable tant qu'il n'est pas désigné explicitement |
| InvitationDelegation | Avocat destinataire, auteur d'octroi, version d'autorité, liste explicite de Role autorisés, date, révocation/date/auteur. Active se déduit de revokedAt=null et de sa concordance avec l'autorité courante |
| UserInvitation | Email de destination et identité canonique, rôle demandé, auteur, version d'autorité, tokenHash unique, hash bcrypt provisoire, dates/expirations distinctes, statut, acceptation/révocation/auteur, tentatives, lien éventuel vers User activé, dates techniques |
| InvitationSecurityEvent | Action, acteur User éventuel ou référence d'opération administrative, sujet User éventuel, version d'autorité, invitation/délégation liées et date. Pas de champ JSON/libellé libre contenant des secrets, pas d'intégration dans le journal générique |

Enums : `UserInvitationStatus = PENDING / ACCEPTED / EXPIRED / REVOKED` ; `InvitationSecurityAction` distingue désignation/transfert, octroi/retrait de délégation, cycle de vie d'invitation et activation rejetée.

Les champs scalaires de User, passwordHash non nullable, email unique existant et tous ses liens métier restent inchangés. Seules des relations inverses virtuelles sont ajoutées : aucun ALTER TABLE User dans le SQL préparé. Aucun emailVerifiedAt/securityVersion/refresh token n'est ajouté dans cette phase.

Les clés étrangères des nouveaux modèles sont RESTRICT à la suppression ; aucune cascade supprimant un User ou un historique métier n'est introduite. L'auteur d'un échec d'activation anonyme peut être absent, sans inventer un User ; une désignation administrative sans acteur applicatif doit porter sa référence d'opération autorisée. Ces événements restent un journal applicatif, pas une garantie d'immutabilité contre un administrateur SQL.

## 4. Politique et matrice des rôles assignables

Le serveur relit le User de l'acteur et exige active=true et role=AVOCAT. Il relit aussi le responsable courant, qui doit rester un avocat actif. Sans singleton, sans responsable effectif ou sans délégation valable : **refus par défaut**. Aucun premier AVOCAT sélectionné, aucune permission déduite d'un JWT ou envoyée par le frontend.

| Acteur | Inviter AVOCAT | Inviter les six autres rôles actuels | Lire/gérer des invitations | Octroyer/retirer délégation | Désigner/transférer responsable |
| --- | --- | --- | --- | --- | --- |
| Responsable principal, AVOCAT actif | Oui | Oui, matrice des rôles actuels | Ensemble, y compris historiques | Oui, autre avocat actif seulement | Initial : opération administrative explicite ; transfert protégé à préparer |
| AVOCAT actif délégué | **Non** | Seulement les rôles explicitement inscrits dans sa délégation | Ses propres invitations, version d'autorité courante et rôle encore autorisé | **Non**, y compris ses propres droits | **Non** |
| AVOCAT sans délégation | Non | Non | Non | Non | Non |
| Autre rôle ou compte inactif | Non | Non | Non | Non | Non |

Rôles déléguables : COLLABORATEUR_ASSOCIE, AVOCAT_STAGIAIRE, JURISTE, ARCHIVISTE, SECRETARIAT, COMPTABLE. La matrice principale est explicitement listée dans le code, pas étendue automatiquement par un futur rôle ajouté à l'enum. Aucune délégation accordée automatiquement.

Le périmètre délégué est volontairement conservateur : invitations créées par cet avocat, sous l'autorité courante et pour un rôle encore permis. Le responsable voit l'ensemble ; aucune portée « toutes les invitations des autres délégués » n'est inférée. Toute extension de périmètre serait une décision distincte avant activation.

Le service vérifie grantor=responsable courant, authorityVersion identique, revokedAt=null, rôles non vides et absence d'AVOCAT. Il refuse toute auto-délégation du responsable. Les contrôles de gestion chargent l'invitation par ID avec une projection minimale, **sans croire un createdById fourni dans le corps**. `managementWhere` prépare le filtrage serveur des listes. Les DTO ne permettent ni acteur, ni version, ni statut, ni empreinte ou habilitation arbitraire ; les rôles sont validés par l'enum et de nouveau par le service.

Les guards ne suffiront pas pour une future mutation : il faudra revérifier les autorisations dans la transaction après verrou de l'autorité, car une délégation peut être retirée entre le guard et le commit. Le service accepte un TransactionClient pour cette réutilisation. Aucun cache d'habilitations ni bypass temporaire.

## 5. Désignation initiale et transfert — procédure préparée, non exécutée

La désignation initiale n'est ni un seed, ni un endpoint public ou « premier utilisateur », ni une conséquence du rôle AVOCAT. **Aucune API ou commande exécutable de bootstrap n'est livrée dans cette phase**, afin de ne pas rendre une attribution accidentelle possible ; la procédure contrôlée est préparée ci-dessous pour une opération administrative séparément autorisée.

1. Faire approuver l'ID précis du candidat et une référence de décision administrative, sans secret. Vérifier restauration et cible Neon. Ne pas utiliser l'absence d'autorité comme permission pour n'importe quel AVOCAT de se nommer.
2. Après autorisation explicite de l'opération : transaction bornée, sérialisation du bootstrap (verrou administratif stable et singleton unique), relecture du candidat actif/AVOCAT et de l'absence du singleton. Une autorité existante provoque un conflit ; jamais d'upsert qui la remplace.
3. Insérer le singleton version 1 et l'événement PRINCIPAL_DESIGNATED avec référence d'administration dans la même transaction. Aucun User.role/active/passwordHash modifié, aucune délégation implicite.
4. Vérifier identité/version/événement et refus des autres acteurs. Le contrôle de l'opérateur administratif doit être indépendant d'un rôle AVOCAT auto-déclaré dans une requête ; authentification de l'opérateur et fenêtre d'exécution font partie du plan à autoriser.

Transfert ultérieur : procédure dédiée, pas un PATCH User ou une délégation. Revalidation forte de l'autorité/opérateur selon procédure approuvée, ancien ID et version attendus, nouveau candidat actif AVOCAT, référence de décision. Dans une transaction sous verrou singleton : changement de principal, incrément de version, révocation des délégations précédentes et invalidation explicite des invitations PENDING liées à l'ancienne autorité, événement avant/après par IDs. Ne pas copier silencieusement les délégations. La version rend déjà les anciennes délégations inopérantes pour le service préparé ; les écritures de transfert ne sont pas implémentées.

Responsable absent/inactif/non AVOCAT : fermeture de la gestion et procédure administrative de reprise à valider ; jamais de désignation automatique du premier avocat disponible. Si le futur responsable figurait dans une ancienne délégation, la révoquer lors du transfert pour éviter un statut ambigu et libérer l'unicité de délégation active.

## 6. Invitations, transitions et secrets

Transitions préparées : PENDING vers ACCEPTED, EXPIRED ou REVOKED uniquement. Un statut terminal ne redevient pas PENDING. Le helper de transition ne consomme pas d'invitation, ne vérifie pas encore les preuves d'activation et n'envoie aucun email.

Le SQL vérifie la cohérence des champs : ACCEPTED exige acceptedAt et activatedUserId ; REVOKED exige revokedAt et revokedById ; PENDING/EXPIRED n'ont ni acceptation ni révocation. Le statut seul ne suffit jamais à exploiter une invitation : la future activation doit aussi vérifier les deux expirations, les essais et les droits courants de son émetteur.

Pour le renvoi, préparer une révocation de l'ancienne invitation et création d'une nouvelle, atomiques, avec nouveaux secrets ; pas de réouverture d'une invitation acceptée/révoquée/expirée. Les annulations/retraits de délégations doivent invalider ou faire refuser les invitations encore exploitables de cet émetteur. Aucun renvoi ou mutation implémenté dans AUTH-02.1.

Génération prévue pour AUTH-02.2 : token crypto-aléatoire ≥32 octets, empreinte SHA-256 séparée du reset ; mot de passe provisoire aléatoire robuste, bcrypt (algorithme déjà disponible), comparaison bcrypt future. Une proposition de coût et de longueur sera validée avec le débit/tentatives ; aucune valeur provisoire n'est générée aujourd'hui. Le mot de passe provisoire n'est pas placé dans User.passwordHash et n'est jamais accepté par login.

`tokenHash` est borné à 64 caractères hexadécimaux dans le SQL, `provisionalPasswordHash` exige une représentation bcrypt, les expirations sont après création et la durée du mot de passe provisoire ne dépasse pas celle du lien, les tentatives sont non négatives. Aucune durée par défaut n'est inventée dans le schéma : les limites courtes et le maximum d'essais devront être fournis et imposés par AUTH-02.2. Un format d'empreinte en base ne dispense pas de réellement hacher le secret dans le futur service.

La projection `INVITATION_MANAGEMENT_SELECT` exclut tokenHash et provisionalPasswordHash, de même que toute réponse ordinaire ne doit exposer ni lien utilisable ni mot de passe provisoire. Le contrat email est interne au transport et contient les valeurs temporaires nécessaires à l'envoi, jamais une réponse controller. Les événements n'ont pas de champ secret ni de metadata libre ; aucun secret en logs/erreurs/URL, sauf le token de lien nécessaire dans l'email d'activation.

## 7. Identités existantes et stratégie anti-doublon

User.email reste une String unique sur la valeur enregistrée. La casse/collation ne doit pas être présumée équivalente à une unicité canonique ; **aucune contrainte canonique ajoutée à User et aucune modification des emails**.

Pour les futures invitations uniquement, le helper propose trim + minuscules ; il ne supprime ni plus-tags ni points, ne fusionne pas les fournisseurs et ne réécrit aucune adresse existante. La compatibilité des identités Unicode/provider et les collisions doivent être examinées avant activation.

| Situation | Politique préparée |
| --- | --- |
| Email canonique correspondant à un User actif | Refuser une nouvelle création d'accès ; ne pas remplacer son hash/augmenter son rôle, orienter vers le compte existant via parcours autorisé |
| User désactivé | Ne pas réactiver ni changer son secret ; décision administrative distincte |
| Plusieurs User correspondant à la même identité canonique | Blocage, qualification manuelle ; aucune fusion |
| Invitation PENDING exploitable | Pas de deuxième invitation ; renvoi/rotation sous autorisation et quotas |
| Invitation PENDING aux dates dépassées | La rendre EXPIRED dans la future transaction avant une nouvelle création ; le statut seul ne vaut pas validité |
| Invitation expirée/révoquée | Nouvel objet possible après contrôles, anciens secrets définitivement refusés |
| Créations ou activations simultanées | Sérialisation par identité, relecture sous verrou, consommation conditionnelle et contraintes adaptées ; un seul résultat exploitable |

**BLOQUÉ : contrôle de collisions sur Neon non effectué et aucune autorisation de lecture demandée/exécutée dans cette phase.** Pour respecter la consigne, le SQL actif ne crée même pas l'index unique canonique des nouvelles invitations ; il figure seulement comme proposition commentée à la fin de la migration. Le nouvel index `(emailCanonical,status)` est non unique. L'unicité « une invitation exploitable par identité » ne doit donc pas être présentée comme une garantie actuellement opérationnelle.

Prérequis à soumettre séparément : lecture PostgreSQL strictement READ ONLY des groupes `lower(btrim(User.email))` ayant plusieurs lignes, sans noms/emails publiés, et examen autorisé des cas. Après revue, préparer/valider l'index partiel unique `UserInvitation(emailCanonical) WHERE status='PENDING'`. Pas d'index basé sur `expiresAt > now()` ; les expirations doivent être matérialisées sous verrou avant remplacement.

Stratégie transactionnelle à implémenter dans AUTH-02.2 : ordre commun verrou autorité puis identité canonique (advisory lock transactionnel ou mécanisme équivalent validé), relecture de l'acteur et de sa délégation, recherche des User existants par identité et refus des conflits, expiration/révocation de l'ancienne invitation puis insertion/événement. À l'activation : même ordre de verrous, relecture de l'invitation et de la disponibilité email, essai borné durable, consommation conditionnelle PENDING/non expiré et création User dans la même transaction. Conserver le refus des courses d'unicité et des opérations obsolètes. Aucun de ces chemins de création/activation n'est implémenté ici.

**Autre dépendance avant activation :** POST `/api/users` crée encore directement un compte et PATCH `/api/users/:id` permet aux AVOCATS d'administrer rôle/active selon le mécanisme historique préservé par AUTH-01. Ces routes n'acquièrent pas les nouvelles habilitations par magie. Elles devront être fermées ou resserrées de façon coordonnée avant d'annoncer « tout nouvel accès passe uniquement par invitation » et avant d'exposer la gestion déléguée ; protéger aussi les modifications du responsable et les élévations de rôle par cette voie. Cette compatibilité administrative n'est pas modifiée dans une phase de fondations sans API d'invitation activée. Aucun droit de déléguer n'est accessible via ces routes existantes puisqu'elles ne modifient pas les nouvelles tables.

## 8. Préparation Brevo, sans intégration effective

Prestataire et email unique contenant lien + secret sont des décisions validées, pas des questions rouvertes. Le compromis de sécurité est réel : une boîte compromise expose les deux éléments, qui ne constituent donc pas deux canaux indépendants. Limiter la durée, les tentatives et le rejeu ; pas de mot de passe provisoire dans une URL ou de mise en log du payload.

`InvitationEmailTransport.sendInvitation` décrit uniquement une frontière interne : destinataire, invitation, URL, secret transitoire et expirations ; résultat `provider=BREVO`, messageId, submittedAt. « Soumis » ne veut pas dire livré. Aucun provider enregistré, faux succès, endpoint Brevo, SDK ou appel réseau implémenté.

Besoins de configuration **futurs, noms proposés et non ajoutés** : `BREVO_API_KEY` côté serveur, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME`, origine d'activation de confiance (réutiliser WEB_URL si approprié). Choix de template et destination de recette/capture des emails, quotas et traitement des erreurs à préciser en AUTH-02.3. Aucun secret demandé ; aucune variable d'environnement modifiée.

Brevo nécessite ensuite un domaine/expéditeur autorisé, gestion des erreurs/retries/idempotence d'envoi et suivi d'état ; ne pas confondre réponse du transport et livraison. Les empreintes ne permettent pas de reconstituer le secret pour un renvoi. En cas de panne/crash avant envoi, définir une rotation/réémission contrôlée ; ne pas persister le mot de passe provisoire en clair dans une outbox. Une éventuelle outbox chiffrée serait une conception/migration distincte à valider, non ajoutée ici. Aucun contenu email réellement envoyé ou reçu pendant les travaux.

## 9. Migration préparée et compatibilité

Nom : **`20261117000000_add_invitation_foundations`**.

Le SQL est généré par la CLI locale à partir de deux fichiers de schéma (`--from-schema` / `--to-schema`), sans datasource ou shadow database, puis complété d'invariants sur les seuls nouveaux objets :

- Deux nouveaux enums et quatre nouvelles tables.
- Clés primaires, index de consultation, tokenHash unique, principalUserId unique et 11 clés étrangères RESTRICT vers les tables concernées.
- CHECK singleton cabinet/version, périmètre de délégation sans AVOCAT ni auto-délégation et cohérence de révocation.
- Index partiel unique sur delegateUserId tant que revokedAt=null, pas un index d'email canonique.
- CHECK dates/empreintes/tentatives et cohérence des champs selon le statut d'invitation.
- CHECK acteur/ref administrative pour événements, exception structurée pour rejet d'activation anonyme.

**Aucun INSERT, UPDATE de données, DELETE, DROP, TRUNCATE, changement d'enum Role, ALTER TABLE User ou backfill. Aucun responsable/délégué créé.** Les deux ALTER COLUMN/ADD CONSTRAINT concernent des tables créées dans la même migration. Les relations inverses User n'ajoutent pas de colonnes existantes.

La compatibilité additive avec le schéma du dépôt est établie statiquement. L'absence de conflits de noms dans la base réelle, la restauration et le statut effectif de déploiement doivent être contrôlés séparément avant toute autorisation d'application ; cette préparation ne les atteste pas. Les FK peuvent prendre des verrous lors de l'application : prévoir une fenêtre adaptée. Les CHECK et l'index partiel manuel ne sont pas intégralement représentés par le schéma Prisma ; conserver leur SQL dans l'historique, ne pas les perdre par un futur db push/diff non revu.

La migration est un fichier **en attente, non exécuté**, pas un mécanisme d'activation. Le client généré connaît les tables, mais aucun chemin actif ne les appelle. Les champs scalaires User des requêtes existantes sont inchangés, donc la génération n'impose pas à elle seule une lecture de colonne absente.

## 10. Vérifications

| Contrôle | Résultat |
| --- | --- |
| `prisma validate --schema prisma/schema.prisma` avec CLI locale | Réussi, sans connexion à la base |
| Diff local entre schéma avant/après, rendu SQL | Réussi ; uniquement créations d'objets et invariants de nouveaux modèles |
| `prisma generate --schema prisma/schema.prisma` | Client Prisma 7.8.0 généré localement, aucune migration |
| TypeScript backend production (`tsc -p tsconfig.build.json --noEmit --incremental false`) | Réussi, code 0, après les dernières adaptations de politique/guards |
| TypeScript frontend | Non relancé : aucun fichier frontend touché |
| `git diff --check` | Réussi, code 0 |
| Routes/modules et secrets | Module absent des imports actifs, aucun controller, pas de génération de secret, logs, clé Brevo, requête HTTP ou write service dans les fondations |
| Jest/tests authentifiés/concurrence réelle | Non exécutés, conformément au périmètre |
| Migration/Neon/R2/email | Aucune opération exécutée |

Les assertions d'autorisation et contraintes ne sont pas une recette de sécurité ; leur comportement réel devra être validé après migration autorisée sur un environnement restaurable, y compris rôle modifié, responsable inactif, délégation retirée pendant une opération, ancienne version, élévation AVOCAT, accès aux invitations d'autrui, corps malveillant et transitions concurrentes.

## 11. Classification et prérequis d'AUTH-02.2

| Élément | Classement |
| --- | --- |
| Définition des modèles, politique pure, DTO/projection et contrat transport | **IMPLÉMENTÉ** dans les fichiers locaux |
| Module/service/guards et migration | **PRÉPARÉ MAIS NON ACTIVÉ** ; tables non appliquées, module non importé |
| Désignation initiale/transfert | **PRÉPARÉ MAIS NON ACTIVÉ** sous forme de procédure, aucun exécuteur ni attribution |
| Collisions d'identité et unicité canonique finale | **BLOQUÉ**, lecture Neon et revue/autorisations nécessaires |
| Activation opérationnelle | **BLOQUÉE** par migration/restauration, désignation explicite et revue des routes administratives historiques |
| Génération et API complète d'invitation | **REPORTÉES** à AUTH-02.2 |
| Envois Brevo/livraison/récupération email | **REPORTÉS** à AUTH-02.3 |
| Interface et activation complète | **REPORTÉES** à AUTH-02.4 |
| 2FA email/intégration NextAuth complète | **REPORTÉES** à AUTH-03/04 |

Avant AUTH-02.2 : valider cette modélisation et le périmètre délégué conservateur ; autoriser la lecture des collisions et des conflits SQL, attester la restauration puis autoriser séparément les migrations nécessaires ; décider et autoriser le candidat responsable sans désignation automatique ; cadrer le bootstrap/transfert et l'administration User historique ; valider expirations/essais/quotas et stratégie de renvoi ; préparer tests d'autorisation, transitions et concurrence sans annoncer un résultat non exécuté.

**Aucun utilisateur actuel n'a reçu d'habilitation. AUTH-02.2 n'est pas commencé.**
