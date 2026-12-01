# DEV-01.7 — Clôture du module d'authentification à deux facteurs

| | |
|---|---|
| Date | 1er décembre 2026 |
| Nature | Audit de clôture (lecture seule), fondé sur les preuves des rapports DEV-01.1 à DEV-01.6d.3b |
| Backend | `velarium_api`, `BahLeroux5`, HEAD `3327a3a` (arbre propre) |
| Frontend | `velarium_front`, `BahLeroux6`, HEAD `25bb41c` (seul `docs/ui-02-1-recette-auth-navigation-dashboard.md` non suivi, intact) |
| Neon | 32 migrations, « Database schema is up to date! » (lecture seule) |

## 1. Acquis

| Domaine | État | Preuve |
|---|---|---|
| **2FA par e-mail obligatoire par construction** | Aucun mode, aucun provider « mot de passe seul », aucun JWT avant l'OTP ; `AUTH_2FA_REQUIRED` ne peut que refuser le démarrage (`false`, vide ou invalide) | DEV-01.6d.2 (§2, §7, §10) ; vrai binaire `next build` |
| **Parcours de connexion** | `/auth/login` répond par un challenge, jamais par un jeton ; seul `/auth/login/verify` émet un JWT, après l'OTP, avec une session serveur | DEV-01.4, DEV-01.6d.2 (23/23 et 6/6), 6d.3b |
| **Autres parcours sans session** | Activation d'invitation (`sessionIssued: false`), réinitialisation du mot de passe, Google Calendar : aucune session ni aucun cookie | DEV-01.6d.2 §10, 6d.3b §9 |
| **Sessions révocables** | Validation en base à chaque requête (`sid`, `amr`, `typ`, `credentialTag`), sans cache. Révocation : déconnexion, changement ou réinitialisation du mot de passe, désactivation. Les anciens JWT sont refusés (`OTP_AUTHENTICATION_REQUIRED`) | DEV-01.4, 6d.2, 6d.3b (continuité) |
| **Protections** | Limitations persistantes (D-03/D-08), attestation d'IP signée, cookies HttpOnly/SameSite=Strict (`__Host-` en HTTPS), transfert scellé, aucun jeton dans la session publique | DEV-01.4, DEV-01.5, 6d.2 |
| **Réponses utilisateur** | Liste blanche Prisma typée ; aucun hash, secret ni jeton dans les réponses | 6d.2 §3, 6d.3b §9 |
| **TOTP retiré** | Routes, services, interface, dépendances (`otplib`, `qrcode`) et colonnes Neon supprimés. **0** référence active dans le code de production : il ne reste que la liste défensive `FORBIDDEN_USER_RESPONSE_FIELDS` et des commentaires (côté front, 4 faux positifs sur `"credentials"` dans les étapes d'activation) | Audit de ce jour |
| **Migration Neon** | `20261201000000_remove_legacy_totp_fields` appliquée ; 42/42 tables identiques (620 lignes) ; sessions actives conservées ; aucune dérive ; sauvegarde `nv_branche` | DEV-01.6d.3c.2 |
| **Recette navigateur** | Recettes validées par l'utilisateur : DEV-01.6c.4, puis 9 tests (DEV-01.6d.2), puis 6 tests après migration | Confirmations de l'utilisateur |
| **Services** | Backend sur 2026 (`dist/src/main`, démarré à 14 h 17), front sur 3000 ; **aucune erreur** dans les journaux depuis le redémarrage (ni P2022 ni « does not exist ») ; trafic de recette nominal (`/auth/verify-otp`, `/dashboard`, dossiers, rôles et sécurité) | Audit de ce jour |
| **Commits** | API : `11a6e02`, `d7cd038`, `3327a3a` ; front : `2b3f37d`, `25bb41c` ; **non poussés** | `git log` |

## 2. Anomalies restantes (connues, documentées)

| Réf. | Anomalie | Impact |
|---|---|---|
| TECH-04 | Test Finance dépendant d'une échéance fixe (`finance-f04-5d-2`, cas 2026-026), reproduit sur HEAD | Test seulement |
| A-1 | Erreur TypeScript historique de `sanctions-storage.spec.ts` (Jest, non exécuté) | Contrôle de types seulement |
| A-2 | Latence de connexion : 5 à 11 s (aller-retour Neon d'environ 167 ms × requêtes séquentielles du limiteur ; envoi Brevo synchrone) | Confort utilisateur |
| A-3 | Fins de ligne mélangées des migrations historiques. `.gitattributes` (`*.sql eol=lf`) protège désormais les nouvelles ; deux anciennes sommes de contrôle Neon diffèrent des fichiers, ce qui est toléré par `migrate deploy` | Risque faible |
| A-4 | Noms présumés réels dans `tests/ui-01-6.cjs` et dans d'anciens documents (`docs/auth-02-6-integration-log.md`, `docs/ui-02-0-preparation-recette.md`) | Données personnelles |
| A-5 | Avertissement Next sur les lockfiles multiples (`package.json` et `package-lock.json` dans le dossier personnel) ; Google Fonts exige les certificats système lors du build sur ce poste | Environnement |
| A-6 | Pression mémoire du poste. Au moment de l'audit, un superviseur `nest start --watch` (PID 28068, lancé à 14 h 20, sans application ni port) coexiste avec le backend compilé qui sert le port 2026. À ne garder que l'un des deux | Environnement |
| A-7 | Répertoires temporaires de validation dans `%TEMP%` (arborescences HEAD, espaces « old » et « new », bancs de test) | Nettoyage |

## 3. Risques résiduels avant production

| # | Risque | Classement | Action attendue |
|---|---|---|---|
| P-1 | **`start:prod` → `node dist/main`** : fichier inexistant (le point d'entrée est `dist/src/main.js`) | **Bloquant production** | Corriger le script (une ligne), puis tester un démarrage en mode production |
| P-2 | **Attestation d'IP en production** : seule la règle « loopback de développement » est configurée ; en production, elle est refusée hors `NODE_ENV=development`. Sans `TRUSTED_CLIENT_IP_HEADER` adapté à l'hébergeur (en-tête d'IP fiable posé par la plateforme), **toute connexion échoue** (`ATTESTATION_UNAVAILABLE`) | **Bloquant production** | Identifier l'en-tête de l'hébergeur, le configurer, puis valider en préproduction |
| P-3 | **HTTPS** : `AUTH_URL` / `WEB_URL` en `http://localhost` ; il faut une URL `https://` pour les cookies `Secure` et `__Host-` et pour le lien d'activation | **Bloquant production** | Configuration de production (TLS, URL publiques) |
| P-4 | **Secrets de production** : les secrets actuels sont locaux. Il faut des secrets **distincts et neufs** en production (`JWT_SECRET` d'au moins 32 octets, `AUTH_SECRET`, trousseau OTP, secret d'attestation, clé Brevo), stockés dans le gestionnaire de secrets de l'hébergeur ; rotation d'`AUTH_SECRET` recommandée en DEV-01.6 | **Bloquant production** | Génération et injection hors dépôt |
| P-5 | **Délivrabilité Brevo (SPF, DKIM, DMARC)** du domaine expéditeur : si les codes OTP arrivent en indésirables ou sont rejetés, **plus personne ne peut se connecter** (aucun repli, par conception). Un statut `ACCEPTED` de Brevo ne prouve pas la livraison | **Bloquant production** | Authentifier le domaine dans Brevo, puis faire des essais de livraison vers les messageries du cabinet |
| P-6 | **Récupération des comptes** : la perte de la boîte e-mail entraîne le blocage du compte ; il n'existe ni parcours de récupération ni changement d'adresse | **Bloquant production (organisationnel)** | Décisions D-4 / D-5 (audit 6d.1 §8) : au minimum une procédure écrite, idéalement le parcours de restauration proposé |
| P-7 | **Mot de passe oublié** : `forgot-password` répond 503 (aucun envoi) | Bloquant production si aucune procédure de remplacement n'existe | Implémenter l'envoi Brevo du lien de réinitialisation ou une procédure administrative |
| P-8 | Sauvegarde `nv_branche` : expire environ 23 h après sa création | Non bloquant | La conserver jusqu'à la clôture validée, ou la prolonger |
| P-9 | Push des commits et revue | Non bloquant | Décision de l'utilisateur |

## 4. Améliorations non bloquantes (poursuite du développement)

- Latence de connexion : regrouper les réservations du limiteur dans une seule transaction, rapprocher la région Neon et le serveur.
- Révocation globale en libre-service (« déconnecter mes autres appareils ») ; journal de connexions consultable.
- Correction de TECH-04 (date relative ou horloge contrôlée) et de l'erreur TypeScript du fichier Jest de sanctions.
- Pseudonymisation des données de test et des documents (A-4).
- Correction de l'avertissement sur les lockfiles (`turbopack.root`) ; journalisation des URL d'API en mode debug seulement.
- `sslmode=verify-full` explicite (avertissement `pg`).
- Nettoyage des répertoires temporaires (A-7) et d'un superviseur Nest en double (A-6).

## 5. Priorités

1. **Avant toute mise en production** : P-1, P-2, P-3, P-4 et P-5, à traiter ensemble dans un lot « préparation production », avec une recette en préproduction HTTPS.
2. **Décisions du cabinet** : P-6 et P-7 (récupération et mot de passe oublié).
3. **Développement courant** : poursuivre DEV-02 ; les éléments du §4 au fil de l'eau.

## 6. Conclusion

**GO pour DEV-02.**

- Le module d'authentification est clos : 2FA par e-mail obligatoire par construction, sessions serveur révocables, TOTP et parcours historique retirés jusque dans la base, migration Neon appliquée sans perte, recettes validées.
- Les blocages identifiés concernent **la mise en production** (P-1 à P-7), pas la poursuite du développement local.
- Ils doivent être levés avant tout déploiement.

DEV-02 n'est pas commencé.
