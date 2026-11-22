# AUTH-02.5 — Décisions à prendre

Date : 19 novembre 2026. **Aucune de ces décisions n'a été prise ni appliquée.** Chacune indique les options, la recommandation technique, l'impact et l'autorisation nécessaire.

## Décisions bloquantes pour la recette (AUTH-02.6)

### D-01 — Sauvegarde, branche de répétition et restauration Neon — BLOQUANT

| Option | Impact |
| --- | --- |
| A. **Branche Neon de répétition** créée depuis la production, pour le prévol, l'audit, les migrations et la recette ; restauration à un instant donné réservée au dernier recours, et de préférence dans une nouvelle branche | Aucun risque pour la production pendant la recette ; coût et durée de vie de la branche |
| B. Base de recette séparée, alimentée par des données de test | Pas de données réelles en recette, mais l'audit d'identité ne dit rien de la production |
| C. Recette directement sur la production | **Refusée** |

**Recommandation : A**, après confirmation du plan Neon et de la fenêtre de restauration. Les données personnelles de la branche doivent être traitées comme la production (accès restreint) ; supprimer la branche après la recette.
**Autorisation :** création de la branche et connexion à Neon (lecture, puis migrations sur la branche uniquement).

### D-02 — Environnement de recette — BLOQUANT

Hébergement de l'API, du frontend et du worker de recette ; domaine frontend (`WEB_URL`) ; compte Brevo de test et domaine d'envoi ; adresses de test.
**Recommandation :** environnements entièrement distincts, avec des secrets propres à la recette (trousseau, `JWT_SECRET`, `AUTH_SECRET`, Brevo). **Autorisation :** configuration des secrets de recette.

### D-03 — Rotation des identifiants de seed exposés dans Git — BLOQUANT

| Option | Impact |
| --- | --- |
| A. **Le titulaire change son mot de passe** par le parcours AUTH-01 (les JWT sont invalidés par `credentialTag`) | Aucune intervention SQL |
| B. Désactiver le compte s'il est inutilisé (par le principal, une fois désigné) | Compte conservé, inutilisable |
| C. Réécrire l'historique Git | Coûteux, sans effet sur les copies existantes ; la rotation reste nécessaire |

**Recommandation : A ou B**, après vérification en lecture seule (sur la branche) de l'existence de ces comptes. **Autorisation :** lecture sur la branche ; action des titulaires.

### D-04 — Index d'unicité canonique — BLOQUANT pour l'activation

| Option | Impact |
| --- | --- |
| A. **Migration Prisma dédiée**, création non concurrente avec `lock_timeout` (script 03) | Versionnée ; blocage des écritures `User` de quelques millisecondes (table de petite taille) |
| B. `CREATE UNIQUE INDEX CONCURRENTLY` hors Prisma | Aucun blocage ; hors historique Prisma ; risque d'index invalide à traiter |
| C. Pas d'index | Unicité garantie seulement par les verrous applicatifs ; les écritures SQL manuelles et les seeds restent non protégés |

**Recommandation : A**, après un audit sans collision. **Autorisation :** création du fichier de migration (phase corrective), puis application sur la branche, puis sur la production.

## Décisions bloquantes pour la production

### D-05 — Transfert de l'autorité

| Option | Impact |
| --- | --- |
| A. **Implémenter le transfert applicatif** (governance §3.1 : réauthentification, compare-and-set sur la version, révocation de toutes les délégations et invitations PENDING) et garder le script 05 pour la reprise exceptionnelle | Développement et tests supplémentaires ; transfert tracé avec un acteur authentifié |
| B. Script 05 seul, pour transfert et reprise | Aucun développement ; chaque transfert exige un opérateur SQL et la règle des deux personnes |

**Recommandation : A** avant la production ; **B** suffit pour la recette. Point lié : au transfert, **révoquer toutes** les invitations PENDING et délégations actives (recommandé, pour un état net) plutôt que de les laisser devenir inopérantes. **Autorisation :** phase de développement dédiée.

### D-06 — Stockage des compteurs de limitation

| Option | Impact |
| --- | --- |
| A. En mémoire, par processus (actuel) | Insuffisant en multi-instance et nul en serverless |
| B. **Table PostgreSQL** (clé HMAC, compteur, expiration ; incrément atomique `INSERT … ON CONFLICT … RETURNING`) ; purge périodique | Une migration ; une écriture par requête limitée ; aucune nouvelle infrastructure |
| C. Magasin externe (Redis ou équivalent) | Nouvelle dépendance, déjà écartée pour le worker |

**Recommandation : B**, si l'API est déployée sur plusieurs instances ou en serverless (hébergement à confirmer, D-02). **Autorisation :** phase corrective (modifie un guard d'AUTH-01 : audit des consommateurs fait au §6.1 du prévol).

### D-07 — Attestation d'IP (activation, connexion, oubli, réinitialisation)

| Option | Impact |
| --- | --- |
| A. **Activer l'attestation** après démonstration que l'hébergeur du frontend écrit et écrase un en-tête IP unique, et **l'étendre** à `authorize` (connexion), `forgot-password` et `reset-password` | Supprime le seuil IP global (déni de service) ; un secret partagé de plus |
| B. Laisser inactif | Seuil IP global via Next : un tiers peut bloquer les connexions du cabinet |

**Recommandation : A**, en deux temps : preuve de l'hébergeur et test de falsification SE-18 en recette, puis extension à AUTH-01 dans une phase corrective. **Jamais** d'en-tête IP accepté sans signature. **Autorisation :** secret, configuration de l'en-tête, modification d'AUTH-01.

### D-08 — Connexion et emails canoniques

| Option | Impact |
| --- | --- |
| A. **Recherche par `lower(btrim(email))` à la connexion**, après l'index canonique (D-04) et un audit sans collision | Les invités se connectent quelle que soit la casse ; requiert l'unicité canonique, sans quoi l'utilisateur trouvé serait ambigu |
| B. Normaliser seulement côté frontend (minuscules et trim avant `authorize`) | Rapide, mais casse la connexion des comptes historiques non canoniques (02 §B) |
| C. Statu quo | Échecs de connexion d'invités selon la casse saisie |

**Recommandation : A**, dans une phase corrective, après D-04. Les comptes historiques non canoniques (02 §B) doivent être revus avant : leur connexion continuerait de fonctionner avec A, puisque `lower(btrim)` est appliqué des deux côtés. **Autorisation :** modification d'AUTH-01.

### D-09 — Instance habilitée pour la reprise exceptionnelle

Désigner **qui**, au sein du cabinet, peut ordonner une reprise (associés, gérance), et les deux personnes requises (décideur et opérateur). **Aucun compte de secours** n'est proposé. **Autorisation :** décision interne du cabinet, consignée.

### D-10 — Valeur probante du journal de sécurité

`InvitationSecurityEvent` n'est pas immuable face à un administrateur SQL. Options : export périodique signé, journal d'audit de l'hébergeur, ou statu quo documenté. **Recommandation :** export périodique vers un stockage à écriture unique, si une valeur probante est exigée.

## Décisions non bloquantes

| ID | Sujet | Recommandation |
| --- | --- | --- |
| D-11 | `.env.example` de l'API : retirer `FRONTEND_URL` (non lu), ajouter `DATABASE_URL`, `JWT_SECRET`, `WEB_URL`, `S3_*`, `SANCTIONS_S3_BUCKET` (noms seulement) | Correction documentaire dans une phase autorisée |
| D-12 | Hors périmètre AUTH : URL de retour Google Calendar et origines CORS codées en dur | À configurer par environnement avant une recette Google Calendar |
| D-13 | Décisions AUTH-02.3.4 encore ouvertes : qui peut renommer un profil (actuellement tout AVOCAT) ; route pour rattacher un contrat RH à un utilisateur existant | À trancher avant la mise en service de l'interface d'administration |
| D-14 | CSP de `/auth/activate` : `style-src 'unsafe-inline'` (styles seulement) ; rendu dynamique global dû à `headers()` dans le layout racine | Accepter pour la recette ; réexaminer après les mesures en navigateur |

## Éléments nécessitant votre autorisation explicite (récapitulatif)

1. Connexion à Neon et création d'une branche de répétition (D-01).
2. Exécution des scripts en lecture seule 01 et 02 et de l'audit AUTH-02.3.4 sur la branche.
3. Toute correction de données d'identité (au cas par cas, par décision écrite).
4. Application des migrations sur la branche, puis, séparément, sur la production.
5. Création et application de la migration des index canoniques (D-04).
6. Désignation d'un responsable : de test sur la branche, puis réel en production (script 04).
7. Configuration des secrets de recette, puis de production.
8. Import de `InvitationFoundationModule`, activation de `AUTH_INVITATIONS_ENABLED`, démarrage du worker.
9. Phases correctives : D-05, D-06, D-07, D-08, D-11.
10. Commits et déploiements de l'ensemble du travail AUTH-02.
