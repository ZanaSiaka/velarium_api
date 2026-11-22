# AUTH-02.5 — Matrice de tests pour la recette AUTH-02.6

Date : 19 novembre 2026. **Plan préparé, aucun test exécuté.** Environnement : **branche Neon de recette** ou base de recette dédiée, API, frontend et worker de recette, compte Brevo de test, adresses email de test contrôlées. **Jamais sur la production ni sur la base Neon principale.**

## Conventions

- **Critère de réussite** commun : le résultat observé est identique au résultat attendu **et** la preuve est archivée dans le dossier de recette (horodatée, sans secret). Toute fuite de token, de mot de passe provisoire, de clé ou de corps Brevo, et toute erreur 500, invalide le cas.
- **B** = bloquant pour la mise en service.
- Comptes de test :
  - **P** : principal de test ;
  - **D** : AVOCAT délégué (rôles JURISTE et COMPTABLE) ;
  - **A** : AVOCAT sans délégation ;
  - **J** : JURISTE existant ;
  - **I** : invité (adresse de test).
- Preuves types :
  - capture d'écran ;
  - réponse HTTP (statut et corps sans secret) ;
  - extrait SQL en lecture seule (statuts, compteurs) ;
  - journaux filtrés.
- Nettoyage par défaut : révoquer par l'application les invitations de test restantes. **Aucun `DELETE` SQL.**

## 1. Responsable principal (P)

| ID | B | Préconditions | Action | Résultat attendu | Preuve | Nettoyage |
| --- | --- | --- | --- | --- | --- | --- |
| PR-01 | B | P désigné | `GET /invitations/capabilities` | 200 `PRINCIPAL`, 7 rôles, `canAdministerUsers:true`, `no-store` | Réponse et en-têtes | — |
| PR-02 | B | Trousseau présent | Inviter I en JURISTE | 201 ; `delivery.status=PENDING`, `emailSubmitted:false` ; message « en attente de traitement » ; aucun secret | Réponse, capture, SQL (1 invitation PENDING, 1 livraison PENDING chiffrée) | Révoquer |
| PR-03 | B | — | Inviter un AVOCAT | 201 (le principal peut inviter un AVOCAT) | Réponse | Révoquer |
| PR-04 | B | A actif | Accorder à A une délégation (JURISTE) | 201 ; événement `DELEGATION_GRANTED` | Réponse, SQL | Révoquer (PR-08) |
| PR-05 | | — | Délégation incluant AVOCAT (appel API direct) | 400 ; rien n'est créé | Réponse | — |
| PR-06 | | — | Délégation à soi-même | 403 | Réponse | — |
| PR-07 | | J ou compte inactif | Délégation à un non-AVOCAT ou un inactif | 403 | Réponse | — |
| PR-08 | B | Délégation de A, invitation PENDING créée par A | Retirer la délégation | 200 ; invitations PENDING de A révoquées ; livraisons EXPIRED ; événements | SQL, capture | — |
| PR-09 | B | J actif | Changer le rôle de J en COMPTABLE (confirmation) | 200 ; `USER_ROLE_CHANGED` (avant/après) ; accès Finance effectifs à la requête suivante | Réponse, SQL, capture | Rétablir JURISTE |
| PR-10 | B | — | Changer son propre rôle (API directe) | 403 ; contrôle absent de l'interface pour sa ligne | Réponse, capture | — |
| PR-11 | B | J actif | Désactiver J | 200 ; J refusé (401) à sa requête suivante ; données intactes | Réponse, connexion de J | Réactiver |
| PR-12 | B | J inactif | Réactiver J | 200 ; aucune délégation restaurée | Réponse, SQL | — |
| PR-13 | | Délégations existantes | Liste des délégations | Au plus 100 entrées, aucune donnée superflue | Capture | — |

## 2. AVOCAT délégué (D)

| ID | B | Préconditions | Action | Résultat attendu | Preuve | Nettoyage |
| --- | --- | --- | --- | --- | --- | --- |
| DE-01 | B | Délégation de D (JURISTE, COMPTABLE) | Capacités | 200 `DELEGATE`, exactement ces 2 rôles, `canAdministerUsers:false` | Réponse | — |
| DE-02 | B | — | Inviter en JURISTE | 201, PENDING | Réponse | Révoquer |
| DE-03 | B | — | Inviter en ARCHIVISTE (API directe) | 403 | Réponse | — |
| DE-04 | B | — | Inviter un AVOCAT | Absent de l'interface ; API directe → 403 | Capture, réponse | — |
| DE-05 | B | — | `POST /users/:id/role` | 403 ; contrôles absents de l'interface | Réponse, capture | — |
| DE-06 | B | — | `POST /users/:id/deactivate` | 403 | Réponse | — |
| DE-07 | B | — | `GET /invitation-delegations` | 403 ; onglet Délégations absent | Réponse, capture | — |
| DE-08 | B | — | `POST /invitation-delegations` | 403 | Réponse | — |
| DE-09 | B | Invitations de P et de D | Liste des invitations | Uniquement les siennes, de la version courante et de ses rôles | Capture, SQL | — |
| DE-10 | | Invitation de D, délai minimal écoulé | Renvoyer | Nouvelle invitation ; ancienne REVOKED | Réponse, SQL | Révoquer |
| DE-11 | B | Invitation de P | Révoquer l'invitation de P (API directe) | 403 | Réponse | — |

## 3. AVOCAT non délégué (A) et autres rôles

| ID | B | Préconditions | Action | Résultat attendu | Preuve | Nettoyage |
| --- | --- | --- | --- | --- | --- | --- |
| ND-01 | B | A sans délégation | Capacités | 200 `NONE`, `[]`, `false` | Réponse | — |
| ND-02 | B | — | `POST /invitations` | 403 | Réponse | — |
| ND-03 | B | — | Changement de rôle ou de statut | 403 ; aucun contrôle dans l'interface | Réponse, capture | — |
| ND-04 | | — | Ouvrir l'onglet Invitations | Message « Aucune habilitation » ; aucun appel de liste | Capture, journaux Next | — |
| ND-05 | | J connecté | Rôles & sécurité ; capacités | Page « Accès réservé » ; API `NONE` | Capture, réponse | — |

## 4. Collaborateur invité (I)

| ID | B | Préconditions | Action | Résultat attendu | Preuve | Nettoyage |
| --- | --- | --- | --- | --- | --- | --- |
| CI-01 | B | PR-02 et worker `--once` | Réception | Un seul email : cabinet, email permanent, rôle, lien, mot de passe provisoire, dates, consigne ; SPF, DKIM et DMARC `pass` | En-têtes de l'email (sans le contenu secret) | — |
| CI-02 | B | Suivi des clics désactivé | Inspecter le `href` | Exactement `WEB_URL/auth/activate#token=…`, aucun domaine de suivi | Capture du code source de l'email (token masqué) | — |
| CI-03 | B | — | Ouvrir le lien | Fragment retiré de la barre d'adresse et de l'historique ; formulaire affiché | Capture, historique | — |
| CI-04 | B | — | Étape 1 : email et mot de passe provisoire corrects | `valid:true` ; passage à l'étape 2 ; invitation non consommée | Capture, SQL (PENDING) | — |
| CI-05 | B | — | Étape 2 : nom, nouveau mot de passe, confirmation | `activated:true`, `sessionIssued:false` ; User créé avec le rôle de l'invitation ; invitation ACCEPTED | Capture, SQL | — |
| CI-06 | B | CI-05 | Vérifier la session | Aucun cookie de session ni JWT créé par l'activation | Outils du navigateur | — |
| CI-07 | B | CI-05 | Connexion AUTH-01 (casse exacte, puis casse différente) | Casse exacte : OK. Casse différente : refus tant que D-08 n'est pas appliquée (écart connu) | Capture | — |
| CI-08 | B | CI-05 | Rouvrir le même lien et revalider | Réponse générique ; aucun second compte | Capture, SQL | — |
| CI-09 | B | — | Se connecter avec le mot de passe provisoire | Refus | Capture | — |
| CI-10 | B | Navigateur déjà connecté (autre compte) | Ouvrir le lien | Pas de redirection vers `/dashboard` ; fragment retiré ; formulaire affiché | Capture, onglet réseau | — |

## 5. Sécurité

| ID | B | Préconditions | Action | Résultat attendu | Preuve | Nettoyage |
| --- | --- | --- | --- | --- | --- | --- |
| SE-01 | B | — | Token inexistant (format valide) | 400 générique | Réponse | — |
| SE-02 | B | Lien expiré (TTL court en recette) | Valider | Générique ; invitation EXPIRED ; livraison invalidée | Réponse, SQL | — |
| SE-03 | B | Mot de passe provisoire expiré | Valider | Générique ; EXPIRED | Réponse, SQL | — |
| SE-04 | B | Invitation révoquée | Valider | Générique | Réponse | — |
| SE-05 | B | — | Mot de passe provisoire incorrect | Générique ; `activationAttempts` +1 ; `ACTIVATION_REJECTED` | Réponse, SQL | — |
| SE-06 | B | — | N échecs (N = plafond) | EXPIRED au plafond ; même message ; le compteur survit au refus | SQL | Renvoyer si nécessaire |
| SE-07 | B | — | Rafale de validations | 429 avec `Retry-After` | Réponse | Attendre la fin de la fenêtre |
| SE-08 | B | Activation faite | Rejouer la requête `complete` capturée | Générique ; aucun second compte | Réponse, SQL | — |
| SE-09 | B | — | Deux `complete` simultanés | Un seul succès ; l'autre générique ou 409 ; un seul User | Réponses, SQL | — |
| SE-10 | B | Invitation envoyée | Renvoyer, puis utiliser l'ancien lien | Ancien lien refusé ; nouveau lien valide | Réponses, SQL | Révoquer |
| SE-11 | B | Livraison réclamée par le worker | Révoquer pendant l'envoi | Livraison EXPIRED (preuve d'envoi éventuelle conservée) ; lien refusé | SQL, journaux | — |
| SE-12 | B | D a une invitation PENDING | P rétrograde D (JURISTE) | Délégation révoquée ; invitation PENDING révoquée ; livraisons invalidées | SQL | Rétablir D et accorder une nouvelle délégation |
| SE-13 | B | — | P désactive D | Idem SE-12 ; D refusé (401) | SQL, réponse | Réactiver |
| SE-14 | B | SE-12 ou SE-13 | Repromouvoir ou réactiver D, puis lire ses capacités | `NONE` : aucune restauration | Réponse | — |
| SE-15 | B | JWT expiré ou compte désactivé | Appeler une route protégée | 401 ; frontend : redirection vers la session expirée | Réponse, capture | — |
| SE-16 | | Deux onglets | Double renvoi simultané | Un seul succès ; 409 affiché pour l'autre | Captures | Révoquer |
| SE-17 | B | **Avant** la désignation (A8) | Capacités ; routes Users sensibles | 503 contrôlé ; aucun 500 | Réponses | — |
| SE-18 | B si D-07 | Attestation activée | Envoyer de faux en-têtes `x-velarium-client-ip*` et `X-Forwarded-For` depuis un navigateur, directement vers l'API et via Next | Ignorés : seau du pair TCP ; l'IP attestée n'est jamais celle choisie par le client | Réponses, compteurs 429 | — |
| SE-19 | | — | Nouveau mot de passe identique au provisoire | Refus (frontend, puis API) | Capture | — |
| SE-20 | B | — | Email différent de celui de l'invitation | Générique ; tentative comptée | Réponse, SQL | — |

## 6. Concurrence et worker

| ID | B | Préconditions | Action | Résultat attendu | Preuve | Nettoyage |
| --- | --- | --- | --- | --- | --- | --- |
| CO-01 | B | 5 livraisons PENDING | Deux workers simultanés | Chaque livraison réclamée une fois ; aucun double envoi | Journaux, SQL (`attempts`), boîte de test | — |
| CO-02 | B | — | Tuer le worker pendant un envoi (bail court) | Livraison UNKNOWN après expiration du bail ; **aucun renvoi automatique** | SQL | Procédure manuelle UNKNOWN |
| CO-03 | B | — | Deux créations simultanées pour la même adresse | Une PENDING, l'autre 409 | Réponses, SQL | Révoquer |
| CO-04 | | — | P change le rôle de D pendant que D crée une invitation | Résultat sérialisé : soit l'invitation est créée puis révoquée, soit elle est refusée | SQL | — |
| CO-05 | B | Branche de recette | Script 05 (transfert de test) pendant une invitation PENDING | Version +1 ; délégations et PENDING révoquées ; lien refusé | SQL | — |
| CO-06 | | — | SIGTERM pendant un cycle | L'envoi en cours se termine ; arrêt propre | Journaux | — |
| WK-01 | B | Clé Brevo absente | Worker `--once` | `CONFIGURATION_UNAVAILABLE`, aucun appel réseau, nouvelle tentative bornée | Journaux, SQL | — |
| WK-02 | B | Configuration de test | `--once` | SUBMITTED ; `providerMessageId` ; chiffré purgé | SQL | — |
| WK-03 | | Brevo renvoie 429 (simulation de recette) | — | PENDING avec backoff ; FAILED au plafond ou à la date limite | SQL | — |
| WK-04 | | Expéditeur invalide | — | FAILED ; chiffré purgé | SQL | — |
| WK-05 | B | Livraison UNKNOWN | Procédure manuelle (AUTH-02.3.2 §10) | Décision documentée ; renvoi autorisé ; nouveaux secrets | Dossier de recette | — |
| WK-06 | B | Après toute la recette | Recherche dans les journaux de l'API, du worker et de Next | Aucun token, mot de passe provisoire, clé, `api-key` ni corps Brevo | Résultat de la recherche | — |
| WK-07 | | Livraison PENDING non traitée | Dépasser `deadlineAt` | EXPIRED (`DEADLINE_PASSED`) ; chiffré purgé | SQL | — |
| WK-08 | | Worker sans `INVITATION_DELIVERY_WORKER_ENABLED` | Démarrage | Refus (code 2), aucun accès à la base | Sortie | — |

## 7. Frontend

| ID | B | Préconditions | Action | Résultat attendu | Preuve | Nettoyage |
| --- | --- | --- | --- | --- | --- | --- |
| FE-01 | B | Build de production | En-têtes de `/auth/activate` | CSP finale (AUTH-02.4.1 §5.3), `no-referrer`, `no-store`, `DENY` ; aucune violation en console | Outils du navigateur | — |
| FE-02 | B | — | Deux chargements | Nonce différent ; script `next-themes` porteur du nonce ; thème appliqué sans flash | Code source, console | — |
| FE-03 | B | — | Lien avec fragment | Fragment absent après chargement ; historique sans token | Capture | — |
| FE-04 | B | — | Onglet réseau | Token uniquement dans le corps des POST d'activation ; jamais dans une URL ni un `Referer` | Export HAR (token masqué) | — |
| FE-05 | B | — | Stockage | Rien dans `localStorage`, `sessionStorage`, les cookies ni IndexedDB | Outils du navigateur | — |
| FE-06 | | — | Recharger la page d'activation | « Lien incomplet » ; aucun appel | Capture | — |
| FE-07 | | Mobile | Parcours complet | Responsive, clavier mobile correct | Captures | — |
| FE-08 | | — | Clavier seul et lecteur d'écran | Focus des dialogues, libellés, annonces d'erreur | Notes de test | — |
| FE-09 | B | — | Provoquer 403, 409, 429, 503 | Message explicite ; aucun succès simulé ; état resynchronisé | Captures | — |
| FE-10 | | — | Double clic sur les soumissions | Une seule requête | Onglet réseau | — |
| FE-11 | B | D connecté | Rôles & sécurité | Bouton d'invitation avec les seuls rôles délégués ; aucun contrôle sensible ; pas d'onglet Délégations | Capture | — |
| FE-12 | | Drapeau désactivé | Rôles & sécurité | « En préparation » ; aucun appel aux routes d'invitation | Journaux Next | — |

## 8. Gouvernance (branche de recette uniquement)

| ID | B | Préconditions | Action | Résultat attendu | Preuve | Nettoyage |
| --- | --- | --- | --- | --- | --- | --- |
| GV-01 | B | Migrations appliquées, aucune autorité | Script 04 (candidat de test) | Désignation et événement uniques | Sortie psql, SQL | — |
| GV-02 | B | GV-01 | Relancer le script 04 | Arrêt « une autorité existe déjà », aucune modification | Sortie psql | — |
| GV-03 | B | Délégation et invitation PENDING existantes | Script 05, `expected_version` erronée, puis correcte | Arrêt, puis transfert avec tous les effets | Sorties, SQL | — |
| GV-04 | B | GV-03 | Nouveau principal désactive l'ancien via l'application | 200 ; ancien principal en 401 | Réponse | — |

## 9. Non-régression

| ID | B | Action | Résultat attendu | Preuve |
| --- | --- | --- | --- | --- |
| NR-01 | B | Connexion, déconnexion, TOTP historique, session expirée (AUTH-01) | Inchangés | Captures |
| NR-02 | B | Changement de mot de passe, oubli, réinitialisation | Inchangés ; seuils 429 respectés | Captures |
| NR-03 | B | Dossiers : création, consultation, confidentialité D2 | Inchangés | Captures |
| NR-04 | B | Finance F1–F5 : comptes, dépenses, trésorerie, factures, provisions, audit | Inchangés ; permissions selon le rôle | Captures |
| NR-05 | B | Documents (R2) : dépôt, consultation, téléchargement | Inchangés | Captures |
| NR-06 | B | KYC du dossier | Inchangé | Captures |
| NR-07 | B | Sanctions (proxy frontend) | Inchangées | Captures |
| NR-08 | | Google Calendar (retour OAuth vers la recette : point hors périmètre, préexistant) | Comportement connu documenté | Notes |
| NR-09 | B | `POST /users` → 403 ; renommage par `PATCH /users/:id/profile` | Conformes AUTH-02.3.4 | Réponses |
| NR-10 | B | Seed lancé sur une cible non locale | Refusé, sans écriture | Sortie |

**Total : 99 cas** (PR 13, DE 11, ND 5, CI 10, SE 20, CO 6, WK 8, FE 12, GV 4, NR 10), dont **78 bloquants** (SE-18 seulement si D-07 est retenue).
