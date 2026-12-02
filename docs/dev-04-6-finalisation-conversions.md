# DEV-04.6 — Finalisation des conversions EUR/USD (facture imprimée, reçus)

Date : 2026-12-01 — Branches : `BahLeroux5` (API), `BahLeroux6` (front).
Périmètre : facture imprimée A4, auteur du taux renvoyé par le backend, reçus (devise et taux figés à l'émission), documents PDF et imprimables, correction de l'espacement des montants FCFA.
Hors périmètre : DEV-02 et DEV-05, nouveaux circuits d'encaissement.
Contraintes respectées : aucune écriture Neon, aucun `.env` modifié, aucune migration historique touchée, aucun push, pas de Jest.

## 1. Clôture DEV-04.5

Deux commits locaux séparés, sans push :

| Dépôt | SHA | Message |
|---|---|---|
| Front | `b1e541ecdbaa58aef8892ab732d1ab5553c8fc23` | `feat(finance): add indicative EUR/USD display on invoices` (12 fichiers) |
| API | `7d2368aa98ddd8f1a2839f6a90f11f3f6a036da7` | `docs(finance): record DEV-04.4 Neon migration` (rapport DEV-04.4 actualisé) |

## 2. Décision de périmètre (reçus associés à une facture)

Dans le modèle actuel, **aucun reçu n'est lié à une facture à son émission** :
- le reçu de provision est émis à l'encaissement, et l'imputation à une facture vient après ;
- le reçu de frais d'ouverture est émis à la création du dossier ;
- les règlements de facture (`Paiement`) n'ont pas de reçu.

Décision de l'utilisateur : **règle prête, sans nouveau circuit**.
- La règle d'héritage existe, est centralisée (`receiptDisplayFromInvoice`) et est prouvée par des tests PostgreSQL. Aucun circuit ne l'appelle encore : le premier reçu de règlement de facture devra l'appeler dans sa transaction d'émission (DEV-05 ou lot ultérieur).
- Provision et frais d'ouverture sont des **reçus indépendants** : devise facultative, taux manuel, dernier taux proposé.

## 3. Schéma et migration

Migration additive `20261201030000_add_receipt_display_currency` :

| Contrôle | Valeur |
|---|---|
| SHA-256 | `c745df608b07774e859e1ed83a3d1ec2b63af17ec02ff4d2834c19da5cf1b446` |
| Taille | 2 917 octets, 50 lignes |
| Fins de ligne | LF uniquement : 0 CRLF, 0 CR, dernière ligne terminée par LF, sans BOM |
| Attributs Git | `text: set`, `eol: lf` |
| Diff schéma ↔ migrations (runner) | « No difference detected » |
| Migrations historiques | Les 34 existantes ne sont pas modifiées. |

Contenu (SQL généré par `prisma migrate diff` depuis une base jetable à 34 migrations, complété à la main) :
- enum `SourceTauxAffichage` (`FACTURE`, `MANUEL`) ;
- `RecuEncaissement` : 4 colonnes **nullables** (`deviseAffichage`, `tauxAffichage` NUMERIC(18,6), `tauxAffichageSource`, `tauxAffichageFactureId`), 2 index, clé étrangère vers `Facture` en `ON DELETE RESTRICT` ;
- contrainte `recu_affichage_coherence_check` : tout NULL, ou devise + taux > 0 + source renseignés, avec une facture référencée exactement lorsque la source est `FACTURE` ;
- trigger `RecuEncaissement_affichage_immutable` (BEFORE UPDATE) : devise, taux, source et facture de référence ne peuvent plus changer après l'insertion. Il garantit « enregistré définitivement » et « une correction de facture ne modifie jamais un reçu émis » ; un ancien reçu ne peut pas non plus recevoir de devise après coup.

Rétrocompatibilité : tous les reçus existants gardent leurs 4 colonnes à NULL = **FCFA uniquement**. Aucune réécriture de table.

## 4. Backend

- **Auteur du taux de la facture** : la lecture d'une facture (liste et détail) renvoie `affichage.fixePar { id, name }`, issu de la même requête SQL (jointure sur `User`, `tauxAffichagePar` ajouté à `BILLING_INVOICE_INCLUDE` dans le même ordre que l'arbre SQL). L'identité est minimale (id et nom). Plus aucune dépendance à `GET /users`.
- **Mention obligatoire** : « Conversion indicative. Seul le montant en FCFA fait foi. » (constante unique `DISPLAY_MENTION`), reprise sur les factures, reçus, PDF et HTML.
- **Reçus indépendants** :
  - `POST /provisions` accepte `deviseAffichage` et `tauxAffichage` (facultatifs, mêmes validations que la facture : EUR/USD, décimal exact > 0, 6 décimales au plus) ;
  - `POST /dossiers` accepte `deviseAffichageFraisOuverture` et `tauxAffichageFraisOuverture` ;
  - le couple est validé **avant toute transaction** (aucun numéro de reçu consommé en cas de refus), puis copié sur le reçu avec la source `MANUEL` ;
  - le **rejeu** compare le couple figé sur le reçu : même demande → même résultat sans doublon ; devise ou taux différent, ou absence de devise face à un reçu avec devise → 409. Une preuve antérieure sans devise se rejoue à l'identique ;
  - le journal d'activité conserve la devise et le taux.
- **Reçu associé à une facture (règle prête)** : `receiptDisplayFromInvoice(tx, factureId)` verrouille la facture (même verrou qu'une correction de taux), puis **copie** la devise et le taux applicables à cet instant (source `FACTURE`). Le reçu ne référence jamais le taux courant de la facture. Une facture sans devise donne un reçu en FCFA seul.
- **Équivalent d'un reçu** : montant **réellement encaissé** ÷ taux, Decimal, arrondi HALF UP à 2 décimales, calculé à la lecture (jamais le TTC d'une facture). Exemple vérifié : règlement partiel de 500 sur une facture TTC 1 180 à 655,957 → 0,76 EUR (et non 1,80).
- **Dernier taux utilisé** : `GET /factures/taux-affichage/derniers` tient maintenant compte aussi des taux figés sur les reçus.
- **Lecture des reçus** : bloc `affichage` (devise, taux à 6 décimales, source, facture, équivalent, mention), `null` pour un ancien reçu. Le bloc figure aussi dans la réponse de création d'une provision.
- **Documents** : PDF et version imprimable affichent le montant en FCFA, puis la ligne « Équivalent indicatif : 381,12 EUR (1 EUR = 655,957 FCFA) » et la mention. Un reçu annulé garde son taux et sa mention d'annulation.

### Anomalie d'espacement des montants FCFA (corrigée)

- **Cause** : `Intl.NumberFormat('fr-FR')` groupe les milliers avec une espace fine insécable (U+202F), que la police Helvetica standard de pdfkit (encodage WinAnsi) ne sait pas afficher : les montants du PDF étaient imprimés avec un mauvais glyphe ou un espacement erroné. Les décimales étaient aussi irrégulières (« 1 180,5 »).
- **Correction** : nouveau module `receipt-format.ts`. Montants formatés depuis le **texte décimal exact**, sans flottant ni `Intl` : espace ordinaire dans le PDF, espace insécable U+00A0 dans le HTML, centimes toujours affichés (« 1 234 567,50 FCFA »). Un montant invalide donne « Montant indisponible », jamais un montant faux.

## 5. Frontend

- **Facture imprimée A4** (`InvoiceCard`) : sous le total TTC en FCFA (qui reste le montant principal), bloc « Équivalent indicatif TTC », taux, date de fixation et mention. L'auteur n'est pas imprimé. Une ancienne facture n'affiche rien.
- **Détail de facture** : l'auteur du taux vient du backend (`fixePar`) ; `listUserNames` et l'appel à `GET /users` sont supprimés.
- **Reçu** : équivalent indicatif du montant encaissé, taux, source (« taux de la facture à l'émission » le cas échéant), mention ; masqué pour un ancien reçu.
- **Provision** et **frais d'ouverture du dossier** : section « Devise d'affichage » (FCFA par défaut, EUR/USD facultatifs), dernier taux proposé et modifiable, 6 décimales au plus. En FCFA seul, la requête envoyée est **strictement identique** à celle d'avant (aucun champ ajouté). Le taux n'est jamais calculé ni converti côté client.
- Intentions persistées : les champs d'affichage sont ajoutés au scope `provision` (le rejeu doit renvoyer la même requête).

## 6. Fichiers

### API (non commités)

| Fichier | Nature |
|---|---|
| `prisma/schema.prisma` | Enum, champs du reçu, relation inverse de `Facture`. |
| `prisma/migrations/20261201030000_add_receipt_display_currency/migration.sql` | Nouveau. |
| `src/common/finance/receipt-display.ts` | Nouveau : règles d'émission (héritage, manuel). |
| `src/modules/recus/receipt-format.ts` | Nouveau : format exact des montants des documents. |
| `src/modules/factures/facture-display-currency.ts` | Mention unique, `fixePar`, règles et lecture des reçus. |
| `src/common/finance/billing.ts`, `billing-tree-read.ts` | Auteur du taux, `tauxAffichage` des reçus, sérialisation. |
| `src/modules/provisions/` (DTO, service) | Devise du reçu de provision. |
| `src/modules/dossiers/` (DTO, service) | Devise du reçu des frais d'ouverture. |
| `src/modules/recus/recus.service.ts` | Lecture, PDF et HTML. |
| `src/modules/factures/factures.service.ts`, `dto/create-facture.dto.ts` | Dernier taux (reçus), export d'un utilitaire de DTO. |
| `test/finance-dev04-6-receipt-display.test.ts` et `.pg.ts` | Nouveaux. |
| `test/finance-dev04-4-display-currency.test.ts` | Mention exacte et `fixePar`. |
| `docs/dev-04-6-finalisation-conversions.md` | Ce rapport. |

### Front (non commités)

| Fichier | Nature |
|---|---|
| `src/lib/invoice-display-currency.ts`, `intent-store.ts` | Mention, type du reçu, auteur, scope `provision`. |
| `src/app/(layout-pages)/honoraires/` : `InvoiceCard.tsx`, `ProvisionForm.tsx`, `actions.ts`, `[id]/page.tsx` | Facture imprimée, devise du reçu de provision, auteur du backend. |
| `src/app/(layout-pages)/dossiers/` : `DossierForm.tsx`, `actions.ts` | Devise du reçu des frais d'ouverture. |
| `src/app/(layout-pages)/recus/` : `[id]/page.tsx`, `actions.ts` | Affichage de l'équivalent. |
| `src/components/finance/InvoiceDisplayCurrency.tsx` | Auteur par `fixePar`. |
| `tests/finance-dev04-6-receipts.cjs` | Nouveau. |
| `tests/finance-dev04-5-display-currency.cjs` | Contrats mis à jour. |
| `tests/dossier-creation.cjs`, `tests/ui-02-2-1-dossiers.cjs` | Une ligne de mock chacun pour les nouvelles dépendances (harnais seulement, assertions inchangées). |

## 7. Tests (séquentiels, PostgreSQL local isolé, sans Neon ni Jest)

### 7.1 Backend

| Exécution | Résultat |
|---|---|
| Unitaires `node:test` (`test/*.test.ts`) | **169/169** (dont 7 nouveaux DEV-04.6) |
| PostgreSQL `finance-dev04-6-receipt-display` | **15/15** |
| Non-régression PostgreSQL | `finance-dev04-4` 17/17, `f03` 7/7, `f04-2` 18/18, `f04-5` 13/13, `f04-6-1` 6/6, `f04-7-2a` 7/7, `f04-7-2b` 7/7, `f04-7-2c` 9/9 (arbre des factures = oracle Prisma, auteur compris), `f04-7-2e1` 11/11, `f04-5d-2` 8/9 (**TECH-04**, préexistant) |
| `tsc --noEmit` | Seule l'erreur historique `sanctions-storage.spec.ts(33,54)` |
| ESLint (lignes modifiées) | Aucun constat sur `src` ; les tests suivent le style existant (`any`, `test()` sans `await`) |
| Build Nest (copie isolée, sans `.env`) | OK |

Les 15 tests PostgreSQL couvrent :
- reçu sans devise (FCFA seul, réponse inchangée) ;
- reçu de provision EUR : taux figé, équivalent sur le montant encaissé, journal ;
- dernier taux : un taux figé sur un reçu est proposé ensuite ;
- reçu des frais d'ouverture : création, rejeu, 409 ;
- idempotence des provisions (dont rejeu parallèle) ;
- refus des taux invalides avant toute écriture ;
- **héritage** : taux applicable à l'émission, paiement partiel (500, pas le TTC), corrections ultérieures de la facture sans effet sur le reçu émis, reçu émis après retrait ou nouvelle correction ;
- héritage **concurrent** d'une correction : le reçu porte l'état d'avant OU d'après, jamais un mélange ;
- trigger de gel (UPDATE refusé, y compris sur un ancien reçu) ;
- contraintes SQL de cohérence et clé étrangère RESTRICT ;
- annulation d'une provision avec reçu EUR ;
- permissions inchangées (garde financière, encaisseurs, correction de facture réservée) ;
- documents (PDF généré, HTML avec équivalent, mention et montants sans U+202F) ;
- auteur du taux renvoyé avec la facture (id et nom seulement) ;
- intégrité financière (soldes, sommes et tableaux de bord identiques avec ou sans devise).

### 7.2 Frontend

| Exécution | Résultat |
|---|---|
| Suite `tests/*.cjs`, 32 fichiers, un par un | **32/32 fichiers sans échec** |
| `finance-dev04-6-receipts` | **9/9** |
| `finance-dev04-5-display-currency` | 16/16 |
| `tsc --noEmit` | Aucune erreur |
| ESLint (fichiers modifiés) | 2 `any` d'`actions.ts` et 2 avertissements `watch` (React Hook Form), **déjà présents sur HEAD** |
| Build Next.js (copie isolée, sans `.env`) | OK, routes `/honoraires`, `/dossiers`, `/recus/[id]` générées |

Au passage, la suite complète a révélé deux harnais qui énumèrent les dépendances des modules testés (`dossier-creation`, `ui-02-2-1-dossiers`) : une ligne de mock a été ajoutée à chacun, comme pour DEV-04.5, sans modifier d'assertion.

## 8. Anomalies et points d'attention

1. **TECH-04** (préexistant) : `finance-f04-5d-2` 8/9 (échéance figée dans le test). Non corrigé, comme demandé.
2. **Empreintes d'anciennes migrations** (préexistant, constaté en DEV-04.4c ; **correction DEV-04.7** : seules **2** migrations, `20260713021625_init` et `20260713102259_add_user_active`, diffèrent du fichier de la copie de travail ; 3 autres, `20260928105808_add_google_calendar_sync`, `20261027000000_add_client_numero_contribuable` et `20261027010000_add_client_import_ledger`, correspondent à Neon avec leur copie CRLF mais pas à la version LF de l'index Git). Dans les 5 cas, seules les fins de ligne diffèrent. Non bloquant ; la nouvelle migration est en LF strict comme les deux précédentes.
3. **Aucun reçu n'est encore associé à une facture** : la règle d'héritage est prête et testée mais sans circuit (décision §2). Un futur reçu de règlement devra appeler `receiptDisplayFromInvoice` dans sa transaction d'émission, sinon le reçu serait en FCFA seul.
4. **PDF** : le contenu des PDF est compressé ; la correction d'espacement est prouvée par le module de formatage (aucun caractère hors WinAnsi, aucun U+202F), par le HTML et par la génération réussie des PDF. Un contrôle visuel du PDF reste à faire à la recette.
5. **Migration sur Neon** : ~~non appliquée~~ → **appliquée le 2026-12-01 après autorisation et sauvegarde** (§10).
6. **Ordre de mise en service** : migration d'abord, puis build backend, puis front. Le front seul reste compatible avec l'ancien backend (champs d'affichage facultatifs), mais l'enregistrement d'une devise de reçu exige le nouveau backend.

## 9. GO / NO GO pour la mise en service

**GO technique** : tous les contrôles demandés sont conformes (héritage, reçus indépendants, paiements partiels, corrections ultérieures, documents, permissions, non-régression financière), les builds passent et les montants, soldes et agrégats sont prouvés inchangés.

Conditions de mise en service au moment de la rédaction de ce rapport (levées par DEV-04.7, §10, sauf la recette) :
1. ~~commit des deux dépôts~~ : fait (`a323c67`, `39bf147`) ;
2. ~~application de `20261201030000` sur Neon avec sauvegarde et référence avant/après~~ : fait ;
3. **recette navigateur** (facture imprimée, reçu PDF et impression, formulaires de provision et de dossier) : reste à faire.

DEV-02 et DEV-05 ne sont pas commencés.

## 10. DEV-04.7 — Mise en service

Exécution le 2026-12-01, sur autorisation explicite. Une seule écriture sur Neon : la migration elle-même, sans aucune donnée métier ni donnée de test. Aucun `.env` modifié, aucun push, pas de Jest, aucun retour arrière automatique.

### 10.1 Commits locaux (sans push)

| Dépôt | SHA | Message | Fichiers |
|---|---|---|---|
| API | `a323c674a98521c80660e7a08a6adb4049d6dc57` | `feat(finance): freeze indicative display currency on receipts` | 18 |
| Front | `39bf147892ba917cc5b80e954ec2771316efc628` | `feat(finance): show indicative display currency on receipts and printed invoices` | 15 |

Diffs vérifiés avant commit : aucun secret (seule adresse : le faux courriel `secret@example.test` d'un test, qui prouve qu'un courriel n'est jamais exposé) ; les 34 migrations historiques sont inchangées ; fichiers ajoutés un par un.

### 10.2 Protocole sur Neon

| Étape | Résultat |
|---|---|
| Arrêt des services | Front puis backend, processus du projet vérifiés avant arrêt ; ports 3000 et 2026 libres. |
| Cible | Connexion directe (`ep-rough-tree-••••`, sans pooler), timeline `6e41abf9`, base `neondb`, PostgreSQL 18.7. |
| Référence avant migration | 22:46:53 UTC, lecture seule (`REPEATABLE READ READ ONLY`, annulée) : 34 migrations, 43 tables, 645 lignes, empreinte par table (`RecuEncaissement` hors ses 4 futures colonnes), 13 soldes, agrégats. SHA-256 du fichier de référence : `94eafa31b72bb184251888c4751139d324c6cdc95a02bc37c383b5949de1ecee`. |
| Écart expliqué avant la référence | Depuis la migration DEV-04.4 : 1 facture (`FACT-2026-023`, 2 360 000,00 TTC, EUR à 655,975, sans paiement), 1 ligne et 1 entrée de journal, créées par l'application à 17:19 UTC lors de la recette navigateur. Soldes, paiements, mouvements, provisions et reçus identiques. |
| Fraîcheur | Contrôles à 22:58:39 et 23:01:43 UTC : **aucun écart** avec la référence. La base est restée inchangée depuis 17:19 UTC : toute branche créée après cet instant en contient l'état exact. |
| Sauvegarde | Branche Neon de `production` créée par l'utilisateur après l'arrêt des services (confirmée par écrit). **Nom, branche parente et date de création déclarés par l'utilisateur et non vérifiés** : la capture annoncée n'a pas été transmise et aucun accès à l'API Neon n'est disponible depuis l'environnement de travail. La fraîcheur des données est établie par les contrôles ci-dessus ; la branche parente reste à vérifier dans la console. |
| Empreinte de la migration | `c745df608b07774e859e1ed83a3d1ec2b63af17ec02ff4d2834c19da5cf1b446`, identique au fichier et au commit `a323c67`. |
| Application | `prisma migrate deploy` par la connexion directe : « All migrations have been successfully applied ». `migrate status` : « Database schema is up to date », 35 migrations. |

### 10.3 Contrôle post-migration (lecture seule) : 25/25 conformes

| Groupe | Résultat |
|---|---|
| Cible | Même timeline et même hôte direct ; transaction en lecture seule. |
| Migrations | 35 appliquées ; `20261201030000` terminée, non annulée, checksum enregistré = SHA-256 validé ; aucune en échec, annulée ou en attente ; les 34 lignes historiques inchangées ; écarts de checksum limités aux migrations anciennes connues (fins de ligne) et jamais sur la nouvelle. |
| Données | Les 43 tables existantes ont les mêmes lignes et les mêmes empreintes ; aucune table ajoutée ni supprimée. |
| Finance | 13 comptes XOF (12 actifs), contrainte XOF validée, 13 soldes individuels et solde global **4 378 271,00** identiques ; agrégats identiques (23 factures, 12 paiements, 17 provisions, 3 imputations, 37 mouvements, 5 annulations, 15 frais, 13 reçus) ; mouvements par type, reçus par type et factures par statut identiques ; factures avec devise d'affichage (1) et corrections (0) inchangées. |
| Structure | 4 colonnes ajoutées à `RecuEncaissement`, aucune retirée ; enum `SourceTauxAffichage` = FACTURE, MANUEL ; contrainte `recu_affichage_coherence_check` et clé étrangère RESTRICT, validées ; 2 index ; trigger `RecuEncaissement_affichage_immutable` (ROW, BEFORE UPDATE) actif ; fonction `recu_affichage_immutable` ; objets existants inchangés. |
| Reçus | Les **13 anciens reçus** (7 frais d'ouverture, 6 provisions) sont tous en **FCFA seul** (4 colonnes NULL), aucun avec devise. |

Les scripts de référence et de contrôle avaient d'abord été validés sur une base locale jetable réellement migrée (25/25), puis lancés à blanc.

### 10.4 Build et services

- `prisma generate` (Prisma 7.8.0) puis `nest build` : sans erreur ; nouveaux modules présents dans `dist`.
- Backend sur 2026 : démarré sans erreur, avec `GET /api/factures/taux-affichage/derniers` et `POST /api/factures/:id/taux-affichage`.
- Front `next dev` sur 3000 : prêt en 11 s, sans erreur.
- Disponibilité : `GET /api/factures/taux-affichage/derniers`, `/api/factures`, `/api/recus` et `/api/provisions` répondent **401** sans session (routes présentes, authentification active) ; une route inexistante répond 404 ; `/`, `/honoraires/nouvelle`, `/recus/:id` et `/dossiers/nouveau` redirigent vers `/auth/login`, qui répond 200.

### 10.5 Décision

**GO pour la recette navigateur finale.** Reste à faire : la recette (facture imprimée, reçu PDF et impression, formulaires de provision et de dossier) et la vérification dans la console Neon de la branche parente de la sauvegarde. DEV-02 et DEV-05 ne sont pas commencés.
