# AUTH-02.2 — API backend des invitations

Date : 18 novembre 2026. **API préparées mais inactives.** Le module d'invitation n'est importé ni dans AppModule ni dans AuthModule. Aucune nouvelle route n'est joignable dans l'application active, aucune table appliquée, désignation, écriture Neon, email, génération de secret à l'exécution ou test authentifié réalisé. AUTH-02.3/02.4/03 ne sont pas commencés.

## 1. Résumé et sources réutilisées

Lecture de l'audit Auth, du rapport AUTH-01, du rapport AUTH-02.1, du schéma et du SQL des fondations, et inspection de tous les fichiers existants dans `src/modules/auth/invitations/`. État Git vérifié avant modification ; les modèles/migration AUTH-02.1 non commités sont conservés.

InvitationAuthority/Delegation/UserInvitation/SecurityEvent, enums, InvitationAuthorizationService, guards, DTO de création/délégation, matrice de rôles et INVITATION_MANAGEMENT_SELECT sont réutilisés. Aucun modèle parallèle, rôle, transport factice ou changement de permissions Finance. Les services déjà présents ne sont pas recréés.

Le code ajoute création, listes/détail, révocation, renvoi par remplacement, validation/activation transactionnelle et gestion de délégations. Le transport est une dépendance optionnelle **sans provider enregistré** : création et renvoi refusent 503 avant génération/écriture si elle manque. Ils ne prétendent pas avoir envoyé une invitation.

## 2. Fichiers de cette intervention

Modifiés :

- `src/modules/auth/invitations/invitation-foundation.module.ts` : déclaration locale des contrôleurs/providers dans le module dormant seulement.
- `src/modules/auth/invitations/invitation-contracts.ts` : token d'injection du contrat transport existant, projection sûre conservée.

Créés :

- `dto/invitation-lifecycle.dto.ts` dans le même répertoire : pagination et activation.
- `invitation-settings.ts` : configuration bornée et origine de confiance.
- `invitation-transactions.ts` : transactions, verrous paramétrés et vérification d'identité existante.
- `invitations.service.ts`, `invitations.controller.ts`.
- `invitation-delegations.service.ts`, `invitation-delegations.controller.ts`.
- `docs/auth-02-2-implementation.md` et `docs/auth-02-2-delivery-and-session-proposals.md`.

Aucun changement frontend, Prisma, AuthModule, AppModule, UsersController/Service, Finance, Dossier, KYC, Documents ou Sanctions. Les changements Prisma présents dans Git proviennent d'AUTH-02.1. Aucun SDK installé, client régénéré ou variable d'environnement modifiée pendant AUTH-02.2.

## 3. Routes préparées, NON EXPOSÉES

Préfixe `/api` prévu par main.ts ; protections JWT/Roles globales de l'application à conserver au futur raccordement. Aucun contrôleur de gestion n'est public. Réponses privées no-store.

| Méthode / route | Habilitation / réponse prévue |
| --- | --- |
| POST /invitations | InvitationManagerGuard + anti-abus ; création projetée et delivery=SUBMITTED uniquement après remise confirmée/commit ; 503 sans transport |
| GET /invitations | Manager ; liste paginée dans le périmètre effectif |
| GET /invitations/:id | Manager ; vérification serveur du propriétaire/version/rôle, projection sûre |
| POST /invitations/:id/revoke | Manager ; 200 ou 409 si invitation terminée/expirée |
| POST /invitations/:id/resend | Manager + anti-abus ; nouveaux secrets et nouvel objet, 503 sans transport |
| POST /invitations/activation/validate | Public **dans le module dormant seulement**, anti-abus ; token/email/secret provisoire vérifiés, aucun JWT/session |
| POST /invitations/activation/complete | Même accès limité ; acceptation/création User transactionnelles ; sessionIssued=false |
| GET /invitation-delegations | InvitationPrincipalGuard ; maximum 100 entrées récentes, pas une pagination exhaustive |
| POST /invitation-delegations | Principal ; délégation explicite à un autre AVOCAT actif, jamais AVOCAT dans les rôles assignables |
| POST /invitation-delegations/:id/revoke | Principal ; révocation + invalidation définitive des invitations PENDING de l'émetteur |

Les deux actions publiques d'activation sont séparées des routes métier et ne reconnaissent pas un « JWT partiel ». Leur présence dans le code ne les expose pas tant que le module n'est pas raccordé. Aucun endpoint bootstrap/transfert de responsable ajouté.

## 4. Contrats des DTO et configuration

- InvitationDraftDto existant : email + rôle uniquement. Acteur, createdBy, authorityVersion, statut, token ou empreinte ne sont jamais pris du client.
- GrantInvitationDelegationDto existant : delegateUserId et liste explicite de rôles, validée et dédupliquée par le service ; AVOCAT refusé.
- Liste : page=1, limit=20 (max100), filtre status optionnel sur enum ; tri createdAt/id descendant, enveloppe items/total/page/limit dans un instantané RepeatableRead.
- ValidateInvitationActivationDto : token hexadécimal64, email valide ≤254, mot de passe provisoire chaîne ≤128. Il n'accepte aucun rôle, statut ou identité d'acteur.
- ActivateInvitationDto ajoute name non blanc ≤255 (nécessaire à User.name existant), newPassword et confirmPassword ≥8 caractères/≤72 octets UTF-8. Confirmation vérifiée dans le service ; un nouveau mot de passe égal au provisoire est refusé.

La ValidationPipe globale avec whitelist/forbidNonWhitelisted doit rester active. Les formes invalides sont rejetées avant association à une invitation ; les erreurs de preuve pour une invitation identifiée, elles, sont persistées comme décrit plus bas. Aucun mot de passe provisoire n'est accepté par le contrat de login ou enregistré comme hash User.

Configuration préparée, **aucune variable ajoutée/modifiée** :

| Variable | Défaut | Bornes |
| --- | ---: | --- |
| INVITATION_LINK_TTL_SECONDS | 172800 (48 h) | 60 à 604800 |
| INVITATION_PASSWORD_TTL_SECONDS | 172800 | 60 à 172800, jamais supérieur au lien |
| INVITATION_MAX_ACTIVATION_ATTEMPTS | 5 | 1 à 20 |
| INVITATION_RESEND_COOLDOWN_SECONDS | 60 | 1 à 86400 |
| INVITATION_MAX_PER_IDENTITY_PER_DAY | 5 | 1 à 100, créations et renvois réunis sur 24 h |

Une configuration invalide provoque 503, sans réduction silencieuse d'expiration. WEB_URL est utilisé comme origine de confiance : HTTPS, ou HTTP loopback en développement ; credentials/query/hash refusés. L'origine n'est jamais construite depuis Host/X-Forwarded-Host. Le chemin futur `/auth/activate` est seulement un contrat d'email, pas une page frontend développée dans cette phase.

## 5. Services, transactions et habilitations

Ordre de mutation commun :

1. Transaction Serializable (attente5s, timeout20s), FOR UPDATE sur le singleton d'autorité ; absence =>503, jamais de création automatique.
2. Verrou advisory transactionnel d'identité canonique, namespace726520 et hashtext lié par paramètre ; collisions de hash peuvent sur-sérialiser mais pas supprimer un verrou.
3. Verrous FOR SHARE ordonnés sur les User d'autorité/acteur/émetteur utiles, afin de stabiliser active/role pendant la décision ; relecture des droits et objets.
4. Mutation et événements de sécurité dans la même transaction.

Les créations/renvois revalident rôle attribuable et périmètre après verrous ; la gestion des délégations utilise le même verrou d'autorité. Le responsable peut attribuer les sept rôles explicitement listés ; le délégué jamais AVOCAT, seulement ses propres invitations/version courante/rôle toujours accordé. Aucun droit envoyé dans le corps ne remplace InvitationAuthorizationService.

Les lectures utilisent aussi le service d'autorisation et la projection existants ; les capacités ne sont pas mémorisées dans un cache long. Les guards seuls ne sont pas considérés comme suffisants pour une mutation. Les contraintes P2002, P2034 et SQLSTATE40001/40P01 deviennent des 409 explicites ; **pas de retry automatique**, notamment pour ne pas doubler une future soumission email ayant déjà eu lieu avant un échec de commit. Aucune garantie de concurrence réelle revendiquée sans recette.

## 6. Création, secrets et frontière de transport

Après une première vérification d'habilitation, le service exige un transport lié et une configuration valide avant de générer les secrets. Le module ne fournit pas ce transport : dans cette phase un appel théorique de création/renvoi se termine donc par 503 avant toute création d'invitation.

Avec un futur provider authentique autorisé : token `randomBytes(32)` (256bits), secret provisoire `randomBytes(24)` encodé base64url (192bits, 32caractères ASCII), empreinte SHA-256 séparée par domaine `user-invitation-v1`, bcrypt coût12 pour le provisoire. Calcul bcrypt hors transaction pour réduire le temps de verrou. Seules les empreintes sont écrites dans UserInvitation ; aucun User n'est créé à l'invitation.

Après relecture transactionnelle des doublons/permissions et création de l'objet/événement, le secret encore en mémoire est remis à `InvitationEmailTransport.sendInvitation` **avant commit**, sans SDK/API concret. La réponse doit identifier BREVO et une soumission cohérente ; les erreurs de transport sont remplacées par un 503 sans secret. La réponse HTTP ordinaire contient seulement la projection d'invitation et SUBMITTED, jamais token/secret/empreintes. SUBMITTED ne signifie pas livré en boîte.

**Limites assumées :** l'appel externe futur tiendrait les verrous pendant son attente et doit avoir un timeout compatible ; timeout réseau avec acceptation réelle, commit refusé après soumission ou perte d'accusé peuvent laisser un email inutilisable ou un résultat client incertain. Le rollback protège les données, pas la rétraction d'un email. Aucun envoi n'est fait aujourd'hui, aucun faux succès et aucun hash-only record commit quand le transport manque. Les IDs de message ne sont pas persistés faute de modèle de livraison ; pas de reprise durable ni de statut SENT supposé.

La proposition distincte [livraison et session](auth-02-2-delivery-and-session-proposals.md) expose les options d'outbox chiffrée/livraison, sans les ajouter au schéma validé. Il faut la décider avant mise en service Brevo, pas activer ce point comme une garantie d'envoi exactement une fois.

## 7. Doublons et dépendances de migration

Avant toute création : recherche paramétrée des User par `lower(btrim(email))`, sans en extraire noms, hashes ou mots de passe dans une réponse. Tout compte existant, actif ou inactif, fait refuser le nouvel accès : aucune réactivation, mise à jour de hash ou élévation. Toute invitation PENDING exploitable empêche une deuxième création. Les PENDING dépassant l'une des expirations sont matérialisées EXPIRED avec trace sous les mêmes verrous avant remplacement.

La canonicalisation réutilise trim/minuscules sans fusion fournisseur/plus-tags. Les deux transactions de ce module ciblant la même identité sont sérialisées par l'autorité puis l'identité ; un findFirst seul n'est pas présenté comme garantie. À l'activation, plusieurs PENDING pour la même identité provoquent un refus de précaution, pas le choix arbitraire d'une invitation.

Le SQL des fondations reste **inchangé et non appliqué**. La contrainte partielle proposée `UserInvitation(emailCanonical) WHERE status='PENDING'` reste commentée, non activée, tant que revue de collisions/compatibilité n'a pas été autorisée. Aucun index canonique User ajouté. Toute future application doit vérifier aussi les objets réels, la restauration et l'état des migrations.

**Limite bloquante :** la création administrative historique User n'acquiert pas ces verrous d'identité. Les garanties du nouveau protocole ne s'étendent pas magiquement aux anciens writers, aux écritures SQL manuelles ou aux différences de canonicalisation Unicode entre moteurs. Avant raccordement, revoir les collisions et la fermeture des writers concurrents, puis valider les contraintes adéquates. Aucune lecture Neon, modification de schéma ou migration nouvelle dans AUTH-02.2.

## 8. Activation et comptage durable

Le token brut n'est jamais cherché en clair. Le service retrouve son empreinte, compare bcrypt hors transaction, puis sous verrous relit l'invitation : PENDING, deux dates, tentatives, autorité/version, état de l'émetteur et délégation/rôle effectifs, identité et secret, absence de compte et unicité PENDING observée. Le nouveau mot de passe personnel doit être différent du provisoire et identique à sa confirmation.

Pour une invitation identifiée, une preuve incorrecte augmente activationAttempts et crée ACTIVATION_REJECTED ; le callback transactionnel retourne un résultat d'échec, **puis l'exception HTTP est levée après commit**. Cela évite que le compteur soit annulé par le rejet. Les dates dépassées ou le budget de tentatives épuisé matérialisent EXPIRED avec trace. Au plafond, le statut terminal empêche qu'une hausse ultérieure de configuration rende l'ancien lien utilisable. Les appels suivants n'augmentent pas indéfiniment compteurs/journaux et un renvoi doit être autorisé.

Un token inconnu ne permet pas d'identifier une invitation à incrémenter ; réponse générique, limites IP/processus. Les formes HTTP invalides sont également rejetées avant accès à un objet. Une panne SQL n'est pas un essai d'identifiant incorrect ; elle entraîne rollback/conflit, pas de faux compteur de succès. Les requêtes sont aussi bornées par le garde anti-abus AUTH-01 sur les routes préparées, avec les mêmes limites de stockage local/non distribué et sans confiance X-Forwarded-For.

Validation réussie : `{valid:true,sessionIssued:false}`, pas de consommation, User ou JWT. Activation réussie : consommation conditionnelle et création d'un **nouveau** User avec rôle de l'invitation, name demandé et hash personnel (bcrypt coût10 comme AUTH-01) ; ACCEPTED/acceptedAt/activatedUserId et événement dans le même commit. Aucun update d'un compte existant. Une seconde activation échoue ; aucune facture, rôle existant ou permission métier n'est modifié.

Réponse d'activation : activated=true, sessionIssued=false, activationSessionAvailable=false. Il n'y a ni JwtService ni preuve de première session dans ces services. Le modèle supplémentaire proposé pour un échange éphémère à usage unique figure dans le document distinct et reste reporté. Le login AUTH-01 existant demeure au mot de passe, non modifié ; l'obligation de 2FA future ne peut pas être revendiquée par ce code.

## 9. Révocation, renvoi et délégations

Révocation d'une PENDING valide : statut REVOKED, date et auteur actuels, événement sans secret. Une PENDING aux dates dépassées devient EXPIRED avec événement, puis 409 après commit ; les statuts terminaux ne redeviennent jamais PENDING. Révoquer une ACCEPTED/REVOKED/EXPIRED est refusé sans réouverture.

Renvoi : seulement PENDING ou EXPIRED dans le périmètre ; ACCEPTED/REVOKED refusées. Cooldown et quota par identité contrôlés sous verrous. Ancienne PENDING révoquée ou expirée, nouveaux secrets/ID/objet, événements ancien/nouveau partageant une référence administrative opaque RESEND (pas un secret). Une requête simultanée ne produit pas deux nouvelles PENDING ; une ancienne EXPIRED renvoyée ne peut pas servir à contourner une nouvelle PENDING existante. Échec de transport/commit : rollback des modifications SQL, pas promesse d'annulation d'une soumission email déjà acceptée.

Délégation : octroi réservé au principal, autre AVOCAT actif, rôles explicites sans AVOCAT, refus d'un remplacement silencieux d'une délégation existante. Retrait réservé au principal, sous verrou autorité ; identités des invitations PENDING du délégué pour la version d'autorité de cette délégation verrouillées en ordre stable, révocation définitive de ces invitations et traces. Une ancienne délégation ne peut pas annuler les invitations d'une autorité ultérieure. Un nouvel octroi à cet avocat ne réactive ainsi pas ses anciens liens. Aucune modification de son compte.

La liste des délégations est bornée à100 entrées récentes ; pagination complète à ajouter si le volume l'exige avant usage administratif intensif. Aucun service d'initialisation/transfert du responsable exécutable ajouté : politique AUTH-02.1 inchangée, procédure administrative explicitement autorisée nécessaire.

## 10. Anciennes routes Users et plan de bascule obligatoire

Inspection : UsersController protège POST `/users` et PATCH `/users/:id` par le seul rôle AVOCAT ; UsersService.create crée directement un User actif avec rôle demandé (AVOCAT compris), update modifie role/active/name. Tout AVOCAT actuel peut donc encore créer un accès, augmenter un rôle ou désactiver un futur responsable. Le nouveau système d'habilitations n'est pas appliqué à ces chemins historiques.

Ils restent **inchangés dans l'application courante**, pour ne pas supprimer l'administration avant disponibilité des invitations. Ce n'est pas un contournement nouveau activé par cette phase, mais c'est un **blocage de raccordement** : ne pas exposer les nouvelles invitations tout en prétendant appliquer une politique exclusive si ces routes restent inchangées.

Changements précis à coordonner avant mise en service :

1. Fermer POST `/users` aux créations ordinaires d'accès et retirer/adapter UserCreateDialog dans la phase frontend ; la création User ne doit être possible que par l'acceptation transactionnelle d'invitation. Pas de dérogation « tous AVOCATS » ou de route administrative cachée ouverte.
2. Pour PATCH `/users/:id`, séparer le droit de modifier un profil du droit de modifier role/active. Les mutations sensibles doivent être réservées à une autorité explicitement validée, verrouiller/revalider l'autorité et le User visé, empêcher les délégués de s'élever ou d'agir sur les permissions du principal.
3. Refuser la désactivation/rétrogradation du responsable par un PATCH ordinaire : transfert protégé préalable. Préserver une procédure de reprise administrative contrôlée si l'autorité est inopérante, pas un premier AVOCAT choisi automatiquement.
4. Révoquer les habilitations/invitations concernées lors des changements de rôle/active, maintenir les lecteurs Nest et les protections D2/Finance. Revoir TOUS les writers d'identités avant de promettre l'unicité canonique.
5. Raccorder backend/frontend et contrôler absence de vieux endpoints/Server Actions créateurs ; conserver le refus `/auth/register`. Aucun de ces changements de bascule n'est appliqué prématurément dans AUTH-02.2.

## 11. Brevo, sessions et désignation : dépendances restantes

Transport réel Brevo, clé et expéditeur, templates, idempotence, identifiant de message persistant, suivi et gestion des pannes : reportés à AUTH-02.3. Aucun SDK/API/clé demandé ou ajouté. Lien et mot de passe dans le même email : décision respectée, risque de boîte compromise toujours présent.

Outbox/livraison durable et preuve de session exceptionnelle : propositions distinctes, aucun changement silencieux de schéma. Pas de faux provider dans le module pour faire retourner un succès. Désignation initiale du principal : toujours une opération d'administration autorisée sur un candidat identifié, jamais seed/bootstrap automatique.

## 12. Vérifications techniques

| Contrôle | Résultat |
| --- | --- |
| TypeScript backend production, `node node_modules/typescript/bin/tsc -p tsconfig.build.json --noEmit --incremental false` | Réussi après le dernier ajustement, code 0 |
| Prisma validate/generate | Non relancés : aucun schéma modifié, client généré AUTH-02.1 réutilisé |
| TypeScript frontend | Non relancé : aucun fichier frontend touché |
| git diff --check | Réussi ; aucune erreur d'espacement signalée |
| Imports actifs | Aucun import InvitationFoundationModule dans AppModule/AuthModule ; contrôleurs déclarés uniquement dans le module dormant |
| Projections/logs | INVITATION_MANAGEMENT_SELECT réutilisé ; aucune réponse avec secret/empreinte, aucun logger/console dans les nouveaux services ; erreurs du transport expurgées |
| Tests Jest/authentifiés/concurrence ou appels SMTP/Neon | NON EXÉCUTÉS |

Les opérations de mutation sont du code préparé, pas des écritures réalisées pendant les travaux. Aucune migration, désignation, seed, email, installation npm, changement de rôle existant, commit ou push. Les modifications locales AUTH-02.1 sont conservées.

## 13. Classement et validation avant AUTH-02.3

| Fonctionnalité | État |
| --- | --- |
| Génération/empreintes, DTO, transactions, contrôleurs, événements | **IMPLÉMENTÉE dans le code**, non exécutée |
| CRUD limité d'invitation, renvoi/révocation, délégations | **PRÉPARÉS MAIS INACTIFS** dans le module dormant |
| Validation/acceptation de compte | **PRÉPARÉES MAIS INACTIVES**, aucune session créée |
| Frontière de livraison sans reprise persistante | **PARTIELLEMENT IMPLÉMENTÉE**, transport absent ; outbox proposée seulement |
| Activation en base/raccordement | **BLOQUÉS** par migration non appliquée, collisions/contraintes, restauration et responsable non désigné |
| Exclusivité des invitations face aux routes User historiques | **BLOQUÉE avant bascule**, stratégie documentée mais routes courantes conservées |
| Brevo réel, UI d'activation, session exceptionnelle, 2FA email | **REPORTÉS** aux phases explicitement suivantes |

Avant AUTH-02.3 : validation de ce rapport et du compromis transactionnel, choix de livraison durable/reprise et éventuel schéma séparé, transport de recette et restauration attestés, autorisation de revue des collisions puis migrations, procédure de désignation initiale validée, plan de fermeture coordonnée des anciens writers User. Tester ensuite sur environnement autorisé : doubles créations/renvois/acceptations, permissions révoquées pendant opération, plafond durable, faux email/secret, nouveau secret égal au provisoire, collision avec User existant, panne après soumission et avant commit, rejeu, absence de fuite et de JWT.

Compatibilité du login : le nouvel User utilise l'email canonique ; AUTH-01 recherche une correspondance exacte. La future interface devra transmettre cette identité canonique, ou une adaptation du login devra être validée après revue des collisions. Aucun compte historique ni login actif modifié ici.

**AUTH-02.3 n'est pas commencé. Aucune API d'invitation n'est annoncée opérationnelle ; attendre la validation du responsable.**
