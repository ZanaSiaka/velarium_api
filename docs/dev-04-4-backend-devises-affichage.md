# DEV-04.4 — Backend des devises d'affichage (EUR / USD indicatifs)

Date : 2026-12-01 — Branche : `BahLeroux5` — Base de départ : `a64d9c7`
Périmètre : backend uniquement. Frontend et reçus **non commencés**.
Validation : PostgreSQL local jetable uniquement. Aucune écriture Neon, aucun `.env` modifié, aucun commit, aucun push, pas de Jest.

## 1. Règles appliquées

| Règle | Mise en œuvre |
|---|---|
| XOF seule devise comptable | Aucun montant, paiement, provision, solde, impayé ou agrégat n'est converti ni stocké en EUR/USD. La contrainte `caisse_devise_xof_check` (DEV-04.3) est inchangée. |
| EUR / USD indicatifs, facultatifs | `Facture.deviseAffichage` (enum `DeviseAffichage` : EUR, USD) nullable. Sans devise = comportement antérieur (XOF seul). |
| Taux manuel | 1 EUR/USD = N XOF, `Decimal(18,6)`, strictement positif, 6 décimales au plus, sans signe ni exposant. |
| Équivalent | `TTC ÷ taux` en `Decimal`, arrondi HALF UP à 2 décimales, **calculé à la lecture, jamais stocké**. |
| Dernier taux | Proposé, jamais imposé : le plus récemment fixé dans le cabinet (création ou correction), quel que soit l'auteur. |
| Correction | Taux, ajout ou retrait. Motif obligatoire, auteur, date, ancienne et nouvelle valeur, dans une transaction atomique. |
| Droit de correction | Identique aux annulations financières : COMPTABLE ou AVOCAT responsable principal (AUTH-02). Avocat ordinaire, délégué, juriste → 403. |
| Reçus futurs | Ils devront **copier** devise et taux dans leurs propres colonnes à l'émission, sans jamais référencer le taux courant de la facture. Une correction ultérieure ne peut donc pas modifier un reçu émis. Rien n'est implémenté ici. |

## 2. Schéma et migration

Migration additive `20261201020000_add_invoice_display_currency` (LF strict, 4 231 octets, 82 lignes, sans BOM, SHA-256 `593456bbff995e61461568211c358ad25ba9f275994fd826249b10219e26305f`, après l'ajout DEV-04.4a de la protection TRUNCATE). SQL généré par `prisma migrate diff` depuis une base jetable à 33 migrations, complété à la main par les contraintes et le trigger.

- `CREATE TYPE "DeviseAffichage" AS ENUM ('EUR','USD')`.
- `Facture` : 4 colonnes **nullables**, donc aucune réécriture des factures existantes :
  - `deviseAffichage` ;
  - `tauxAffichage NUMERIC(18,6)` ;
  - `tauxAffichageAt` ;
  - `tauxAffichageParId` (clé étrangère vers `User`, ON DELETE RESTRICT).
- Index `Facture(deviseAffichage, tauxAffichageAt)`.
- Contrainte `facture_affichage_coherence_check` : les 4 colonnes sont toutes NULL, ou toutes renseignées avec `tauxAffichage > 0`.
- Table `FactureCorrectionTauxAffichage` :
  - colonnes `id`, `factureId`, `ancienneDevise`, `ancienTaux`, `nouvelleDevise`, `nouveauTaux`, `motif VARCHAR(500)`, `auteurId`, `createdAt` ;
  - clés étrangères `factureId` et `auteurId` en RESTRICT ;
  - index `(factureId, createdAt)`, `(nouvelleDevise, createdAt)` et `(auteurId)`.
- Contrainte `facture_correction_taux_coherence_check` :
  - chaque couple (devise, taux) est soit entièrement NULL, soit renseigné avec un taux > 0 ;
  - le motif compte au moins 5 caractères après `btrim` ;
  - l'ancienne valeur doit différer de la nouvelle (`IS DISTINCT FROM`), ce qui interdit une correction sans effet.
- Triggers d'historique en ajout seul, avec une même fonction `facture_correction_taux_append_only()` :
  - `FactureCorrectionTauxAffichage_append_only` (BEFORE UPDATE OR DELETE, FOR EACH ROW) ;
  - `FactureCorrectionTauxAffichage_no_truncate` (BEFORE TRUNCATE, FOR EACH STATEMENT ; ajouté en DEV-04.4a). Il couvre aussi les `TRUNCATE … CASCADE` venant de `Facture` ou `User`, car un trigger ligne par ligne ne se déclenche pas sur TRUNCATE.
- Prisma :
  - `User` reçoit deux relations inverses virtuelles, sans colonne ajoutée ;
  - le diff final schéma ↔ migrations du runner ne relève **aucune dérive**.

Rétrocompatibilité : les factures existantes gardent leurs 4 colonnes à NULL et sont lues en « XOF seul ». Un rejeu d'idempotence d'une facture antérieure à DEV-04.4 est traité comme « XOF seul », ce qui est testé.

## 3. Routes

Toutes les routes restent sous `FinancialDataGuard`, comme le reste de `/factures`.

| Méthode | Route | Effet |
|---|---|---|
| `POST` | `/api/factures` | Champs facultatifs `deviseAffichage` (`EUR`/`USD`) et `tauxAffichage` (texte décimal, ou nombre JSON). Enregistre la date et l'auteur. `Idempotency-Key` inchangé. |
| `POST` | `/api/factures/preview` | Renvoie en plus `affichage { indicatif, devise, taux, montantTTCEquivalent }`, ou `null`. |
| `GET` | `/api/factures`, `/api/factures/:id` | Renvoient `tauxAffichage` (6 décimales) et le bloc `affichage` (`indicatif`, `devise`, `taux`, `fixeLe`, `fixeParId`, `montantTTCEquivalent`, `mention`), ou `null`. `:id` ajoute `correctionsTauxAffichage[]`, dont l'auteur est limité à `{id, name}`. Cet historique est lu en **une seule instruction SQL** (jointure sur `User`), dans le même instantané RepeatableRead que l'arbre. |
| `GET` | `/api/factures/taux-affichage/derniers` | `{ indicatif, deviseComptable: 'XOF', EUR: {taux, fixeLe} \| null, USD: … }`. La route est déclarée avant `:id`. |
| `POST` | `/api/factures/:id/taux-affichage` | Corps `{ deviseAffichage: 'EUR'\|'USD'\|null, tauxAffichage?, motif }`. `null` retire la devise. `Idempotency-Key` est **obligatoire**. Renvoie, en plus de `correctionTauxAffichage` (la correction désignée par la clé, identique au premier appel et au rejeu), la facture détaillée. |

Codes d'erreur :
- **400** : clé absente, couple incohérent, taux nul, négatif ou de plus de 6 décimales, devise XOF, retrait accompagné d'un taux, retrait sur une facture XOF seule, correction sans effet, motif hors de 5 à 500 caractères.
- **403** : utilisateur non habilité.
- **404** : facture inconnue.
- **409** :
  - `CLE_IDEMPOTENCE_REUTILISEE` : même clé avec d'autres données ;
  - `CONFLIT_CONCURRENCE` : conflit Serializable persistant après 3 tentatives, sans aucune écriture. Le client rejoue alors avec la même clé, contrat déjà en vigueur.

## 4. Fonctionnement

- **Création.** Les champs d'affichage sont validés avant la transaction (`displaySetting`). Ils sont écrits avec la facture : date = maintenant, auteur = créateur. Le journal `FACTURE_CREEE` conserve `devise: 'XOF'` et ajoute `deviseAffichage` et `tauxAffichage`.
- **Rejeu de création.** Il compare la devise et le taux **de la création**, lus dans le journal, et non l'état courant. Une correction ultérieure ne transforme donc pas le rejeu légitime en conflit.
- **Correction.** Elle passe par `treasuryTransaction` (Serializable, 3 tentatives), dans cet ordre :
  1. contrôle de permission (`FinanceCancellationPermissionService.evaluate`, dans la transaction) ;
  2. contrôle de rejeu (`display-rate-correction-<clé>`) ;
  3. verrou `lockBillingRows('facture')` ;
  4. refus d'une correction sans effet ;
  5. insertion de l'historique, mise à jour des 4 colonnes et journal `FACTURE_TAUX_AFFICHAGE_CORRIGE` (opération AJOUT, CORRECTION ou RETRAIT, ancienne et nouvelle valeur, identifiant de la correction). Le motif reste dans l'historique et n'est pas recopié dans le journal.
- **Montants.** Aucun montant, statut, paiement, provision ni mouvement n'est lu pour décision ou écrit.
- **Dernier taux.** Une seule requête SQL `DISTINCT ON (devise)` porte sur l'union de trois sources :
  - les taux courants des factures ;
  - les nouveaux taux des corrections ;
  - le taux de création d'une facture corrigée par la suite (« ancien » de sa première correction, daté de la création).

  Un taux fixé puis retiré ou remplacé reste donc pris en compte.
- **Permission.** `FacturesService` reçoit le service de permission en 3ᵉ paramètre `@Optional()`. S'il est absent, toute correction est refusée (403), jamais autorisée par défaut. `FacturesModule` importe `InvitationAuthorityCoreModule` et fournit `FinanceCancellationPermissionService`, comme `ProvisionsModule`.

## 5. Fichiers

| Fichier | Nature |
|---|---|
| `prisma/schema.prisma` | Enum, 4 champs `Facture`, modèle de correction, relations inverses `User`. |
| `prisma/migrations/20261201020000_add_invoice_display_currency/migration.sql` | Nouveau. |
| `src/modules/factures/facture-display-currency.ts` | Nouveau : analyse du taux, couple devise/taux, équivalent, comparaison, sérialisation. |
| `src/modules/factures/dto/create-facture.dto.ts` | Champs facultatifs de création et `CorrectionTauxAffichageDto`. |
| `src/modules/factures/factures.service.ts` | Création, prévisualisation, lecture détaillée, `derniersTauxAffichage`, `corrigerTauxAffichage`. |
| `src/modules/factures/factures.controller.ts` | 2 routes. |
| `src/modules/factures/factures.module.ts` | Câblage de la permission. |
| `src/common/finance/idempotency.ts` | Scope `display-rate-correction`. |
| `src/common/finance/billing-tree-read.ts` | `tauxAffichage` (décimal) et `tauxAffichageAt` (date) dans `TREE_MODELS.Facture`. |
| `src/common/finance/billing.ts` | `serializeBillingInvoice` : `tauxAffichage` et `affichage`. |
| `test/finance-dev04-4-display-currency.test.ts` | Nouveau : 7 tests unitaires. |
| `test/finance-dev04-4-display-currency.pg.ts` | Nouveau : 17 tests PostgreSQL (13 + 4 DEV-04.4a). |
| `test/finance-f04-7-2a-integration.pg.ts` | Correction **TECH-07** (DEV-04.4a, §9). |
| `test/finance-f04-7-2c-integration.pg.ts` | Extension minimale de l'oracle figé avant DEV-04.4 : il ajoute `correctionsTauxAffichage`, relu indépendamment, et compte exactement **une** instruction d'historique des taux pour `findOne`, **zéro** pour `findAll` et les livres client et dossier. Le reste du budget de requêtes est inchangé. |
| `generated/prisma` | Client régénéré (hors suivi Git). |

## 6. Tests

### 6.1 Unitaires — `node --import tsx --test test/finance-dev04-4-display-currency.test.ts` : 7/7

Couverture :
- format des taux (0, négatif, 7 décimales, exposant, virgule, `+`, `.5`, `5.`, capacité maximale) ;
- couple devise/taux et refus de XOF ;
- arrondis HALF UP (`2.01 ÷ 2 → 1.01`, `1000.10 ÷ 400 → 2.50`, `1000 ÷ 3 → 333.33`, capacité maximale sans perte) ;
- comparaison exacte et sérialisation ;
- DTO de création et de correction (champ inconnu refusé) ;
- contrôles du service avant tout accès à la base.

### 6.2 PostgreSQL jetable — `test/finance-dev04-4-display-currency.pg.ts` : 13/13, puis 17/17 avec DEV-04.4a (§9)

| Test | Vérifie |
|---|---|
| Dernier taux initial | `EUR` et `USD` à `null`. |
| XOF seul | Colonnes NULL, `affichage: null`, historique vide, journal. |
| EUR / USD | Stockage exact, date et auteur, équivalents `1.80` et `1.97` recalculés indépendamment ; HT, TVA, TTC, statut et `montants` identiques à une facture XOF seule ; prévisualisation. |
| Dernier taux en vigueur | Création, correction par un autre auteur, retrait sans retour à un ancien taux, proposition non imposée. |
| Invalides | Refus côté service ; contraintes SQL directes (taux 0 ou négatif, devise sans taux, taux sans devise, XOF). |
| Idempotence création | Rejeu sans doublon ; 409 si taux, devise ou absence de devise diffèrent ; rejeu accepté après correction ; facture antérieure à DEV-04.4. |
| Corrections | Taux, changement EUR→USD, retrait, rétablissement, ajout sur facture XOF ; historique chaîné ancienne → nouvelle valeur, motif, auteur `{id, name}`, dates ; journal ; facture partiellement payée et solde du compte **inchangés**. |
| Refus | Correction sans effet, retrait sur facture XOF, motif court, taux 0 ou négatif, retrait avec taux, facture absente (404), clé absente ; aucune ligne écrite. |
| Permissions | COMPTABLE et principal autorisés ; avocat, délégué, juriste, compte inactif et service sans permission → 403 sans écriture. |
| Idempotence correction | Rejeu sans doublon ; 409 pour un autre taux, motif, facture, auteur ou un retrait ; 8 rejeux parallèles de la même clé → une seule ligne. |
| Concurrence | 8 corrections parallèles. Premier passage : chaque requête réussit ou reçoit `CONFLIT_CONCURRENCE` **sans écriture** (exécution type : 3 succès, 5 conflits), puis les rejeux avec la même clé réussissent. Historique chaîné sans trou, état final = dernière correction. 8 corrections identiques avec des clés différentes → une seule appliquée, les autres en 400. Correction concurrente d'un paiement → montants conformes aux seuls paiements. |
| Append-only | UPDATE et DELETE refusés par le trigger ; lignes incohérentes refusées par la contrainte ; clés étrangères vérifiées en RESTRICT dans `pg_constraint`. |
| Intégrité globale | Tableau de bord Finance, tableau de bord général, solde du compte, nombre de mouvements, paiements et provisions, somme des TTC : **identiques** avant et après 3 corrections. |

### 6.3 Non-régression

- Toutes les suites unitaires `node:test` (`test/*.test.ts`) : **162/162**.
- Suites PostgreSQL de facturation, voir §6.4.
- `tsc --noEmit` : aucune nouvelle erreur. Seule reste l'erreur historique `src/modules/sanctions/sanctions-storage.spec.ts(33,54)`, fichier Jest.

### 6.4 Suites PostgreSQL existantes

Exécution séquentielle, un cluster jetable par suite, chacun supprimé ensuite. Le runner contrôle le schéma de chaque suite : « No difference detected ».

| Suite | Résultat | Commentaire |
|---|---|---|
| `finance-dev04-4-display-currency` | **13/13** | Nouvelle suite ; **17/17** après DEV-04.4a. |
| `finance-f03-integration` | 7/7 | |
| `finance-f04-2-integration` | 18/18 | |
| `finance-f04-3-integration` | 12/12 | |
| `finance-f04-4-integration` | 15/15 | |
| `finance-f04-4b2-latency` | 5/5 | |
| `finance-f04-5-integration` | 13/13 | |
| `finance-f04-5d-1-integration` | 10/10 | |
| `finance-f04-5d-2-integration` | 8/9 | **TECH-04**, préexistant : échéance figée au 2026-11-28, `EN_RETARD` au lieu de `PARTIELLEMENT_PAYEE`. Même assertion que dans les rapports DEV-01.6d.2 et 6d.3b. Test non modifié. |
| `finance-f04-5d-2-latency` | 3/3 | |
| `finance-f04-6-1-integration` | 6/6 | |
| `finance-f04-7-1c-1-integration` | 9/9 | |
| `finance-f04-7-2a-integration` | 6/7 | **TECH-07**, préexistant (voir §7) ; **7/7** après correction en DEV-04.4a. |
| `finance-f04-7-2b-integration` | 7/7 | |
| `finance-f04-7-2c-integration` | **9/9** | Après extension de l'oracle (§5). Avant : 7/9, uniquement à cause de la nouvelle clé et de la nouvelle instruction de `findOne`. L'arbre lu reste identique à l'oracle, nouvelles colonnes comprises. |
| `finance-f04-7-2d-concurrency` | 17/17 | |
| `finance-f04-7-2d-instrumentation` | 5/5 | |
| `finance-f04-7-2e1-integration` | 11/11 | |
| `auth-dev01-2-integration` | 31/31 | |
| `auth-dev01-3-delivery` | 17/17 | |
| `auth-dev01-4-http` | 23/23 | Application complète, `FacturesModule` compris : l'injection de dépendances est résolue. |
| `auth-dev01-5-bff-http` | 3/3 + 1/1 | |
| `auth-dev01-6d2-http` | 6/6 | Avec `VELARIUM_HEAD_SRC` et `VELARIUM_HEAD_DEPS` pointant vers l'espace isolé de HEAD `11a6e02`. Sans ces variables, le test de compatibilité refuse de s'exécuter, comme prévu. |

### 6.5 Contrôles statiques

- `tsc --noEmit` : seule l'erreur historique `sanctions-storage.spec.ts(33,54)` subsiste.
- Build Nest sur une copie isolée de l'arbre de travail (`%TEMP%`, sans `.env`, `node_modules` relié par jonction) : **OK**. Le `dist/` du dépôt, utilisé par le backend en cours d'exécution, n'a pas été touché.
- ESLint, limité aux lignes modifiées :
  - `src` : aucun constat de fond ; seuls restent des écarts `prettier` de mise en forme, conformes au style des fichiers existants ;
  - tests : les constats `no-unsafe-*` et `no-floating-promises` sont ceux des suites existantes (`any`, `test()` sans `await`).
- `git diff --check` : OK. Migration en LF. Les autres fichiers gardent la fin de ligne de leur copie de travail ; l'index est en LF.

## 7. Risques et points d'attention

1. **Migration sur Neon.** ~~Non appliquée~~ → **appliquée avec succès le 2026-12-01** sur `production`, après sauvegarde et selon le protocole habituel (§10). Elle est additive : ajout d'un type et de colonnes nullables, sans réécriture de table.
2. **Concurrence.** Sous forte contention sur une même facture, une partie des requêtes reçoit `CONFLIT_CONCURRENCE` sans écriture. C'est le contrat existant de `treasuryTransaction`, que le frontend devra respecter en rejouant avec la même clé.
3. **Rejeu de création.** La comparaison avec la devise d'origine s'appuie sur le journal `FACTURE_CREEE`, déjà utilisé pour l'auteur. Un journal altéré à la main ferait refuser un rejeu en 409, ce qui est sûr : jamais de doublon.
4. **Dernier taux.** Le calcul est global au cabinet, comme décidé. Il ne filtre ni par client ni par dossier.
5. **Statut des factures.** Une correction reste possible quel que soit le statut, y compris PAYEE, car la devise est purement indicative. Les futurs reçus devront copier le taux à leur émission.
6. **TECH-07 (préexistant ; corrigé en DEV-04.4a, §9).** `finance-f04-7-2a-integration.pg.ts` crée des comptes de test en `FCFA` et en `EUR` (fixture « devises historiques »), ce que la contrainte `caisse_devise_xof_check` de DEV-04.3 interdit désormais (23514).
   - Reproduit **à l'identique sur HEAD `a64d9c7`**, sans DEV-04.4 : `git archive` dans `%TEMP%`, client Prisma de HEAD, cluster jetable, 6/7, même erreur.
   - Numéro TECH-07, car TECH-05 était déjà attribué.
7. **TECH-04** (préexistant) : toujours ouvert.
8. **`billing.ts`** (couche commune) importe le module de sérialisation de `modules/factures`. Il n'y a pas de dépendance circulaire, car ce module ne dépend que de NestJS et de Prisma.
9. **Lisibilité des données.** `fixeParId` est exposé dans les listes, comme les autres identifiants d'utilisateur. Le nom de l'auteur n'apparaît que dans l'historique de `GET /factures/:id`.

## 8. Décision

**GO pour le backend DEV-04.4**, sous les réserves ci-dessous.

- Tous les critères demandés sont couverts par des tests réels sur PostgreSQL : EUR/USD, XOF seul, dernier taux, arrondis, corrections (taux, ajout, retrait), permissions, concurrence, idempotence et intégrité financière.
- Les comptes, montants, paiements, provisions, soldes, impayés et tableaux de bord sont **prouvés inchangés**.
- Les deux échecs alors constatés (TECH-04, TECH-07) étaient préexistants et reproduits sans DEV-04.4. TECH-07 est corrigé en DEV-04.4a.

Réserves avant production :
1. ~~Autorisation explicite pour appliquer la migration `20261201020000` sur Neon, avec sauvegarde préalable.~~ Levée : migration appliquée le 2026-12-01 (§10).
2. ~~Commit, avec la liste exacte des fichiers, sur autorisation.~~ Levée : commit `cf57249` (DEV-04.4b).
3. Traitement de TECH-04 dans un lot dédié.

Les reçus ne sont pas commencés. Le frontend est traité dans le lot DEV-04.5.

## 9. DEV-04.4a — Validation ciblée avant commit

Exécution le 2026-12-01, uniquement sur PostgreSQL local jetable. Seules les suites directement concernées ont été lancées, l'une après l'autre. Les suites complètes et le build, déjà validés, n'ont pas été relancés. TECH-04 et les autres anomalies historiques ne sont pas corrigés.

### 9.1 TECH-07 — `finance-f04-7-2a` rendu compatible avec la contrainte XOF

- **Cause.** Le scénario « devise FCFA / EUR » de l'oracle crée un compte non XOF avec `prisma.caisse.create`, ce que `caisse_devise_xof_check` (DEV-04.3) refuse depuis `a64d9c7`.
- **Objectif préservé.** Prouver que l'analyse d'annulation bloque sur une donnée **historique** non XOF (`DEVISE_HISTORIQUE` pour FCFA, `DEVISES_DIFFERENTES` pour EUR), avec l'oracle « ancienne lecture arborescente = lecture ciblée ». Les assertions de ces 17 situations sont **inchangées**.
- **Correction, limitée au test.** `legacyAccount()` recrée la ligne comme une donnée antérieure à DEV-04.3. Dans **une** transaction :
  1. la définition exacte de la contrainte est relue dans `pg_constraint` ;
  2. la contrainte est retirée et la ligne insérée ;
  3. la contrainte est rétablie avec **cette même définition**, en `NOT VALID` : elle continue de s'appliquer à toute nouvelle écriture et ne tolère que la ligne préexistante.
- **Couverture de sécurité ajoutée.** Après les scénarios, le test vérifie :
  - que la définition rétablie est identique à celle de DEV-04.3 (plus `NOT VALID`) ;
  - que la création d'un compte FCFA ou EUR est **refusée** ;
  - que le passage en FCFA d'un compte XOF existant est **refusé**.
- **Périmètre.** Aucun code de production modifié ; aucun changement de la contrainte réelle ni de la migration DEV-04.3.
- **Résultat.** `finance-f04-7-2a-integration` : **7/7** (contre 6/7 sur HEAD comme sur l'arbre DEV-04.4). Le runner ne relève aucune dérive de schéma.

### 9.2 Aucun montant comptable modifié par une correction

Nouveau test : une **empreinte SQL** (md5 de chaque ligne, triée par `id`) est calculée sur toutes les tables financières, avant et après 4 corrections (changement EUR→USD, retrait, ajout, correction par le principal) portant sur une facture partiellement payée, une facture XOF et une facture **PAYEE**. Les tables couvertes sont :
- `Facture`, sans ses 4 colonnes d'affichage ni `updatedAt` ;
- `LigneFacture`, `Paiement`, `MouvementFinance`, `Provision`, `ImputationProvision`, `Caisse`, `FraisOuvertureDossier`, `AnnulationFinanciere`.

Résultat : **identique**. HT, TVA, TTC, taux de TVA et statut des factures sont identiques ; la facture PAYEE le reste. Ce test complète les contrôles déjà en place (tableaux de bord, soldes, comptages, somme des TTC).

Seul effet de bord : `Facture.updatedAt` est mis à jour par Prisma lors d'une correction. C'est un horodatage technique, utilisé par aucun calcul ni aucune règle Finance (vérifié dans `common/finance`, `factures` et `dashboard`).

### 9.3 Historique protégé contre UPDATE, DELETE et TRUNCATE

- **Constat.** La version initiale protégeait l'historique contre UPDATE et DELETE seulement : un trigger ligne par ligne ne se déclenche pas sur TRUNCATE.
- **Correction de la migration.** Elle n'est ni commitée ni appliquée nulle part, donc aucune migration historique n'est touchée. Un trigger **BEFORE TRUNCATE FOR EACH STATEMENT** est ajouté, sur le modèle de `ImputationProvision` (F04.5d.1), de `LoginChallenge` et de `SanctionHistorique`.
- **Preuves PostgreSQL** (`ERRCODE check_violation`) :
  - UPDATE ciblé et global : refusés ;
  - DELETE ciblé et global : refusés ;
  - `TRUNCATE "FactureCorrectionTauxAffichage"` : refusé ;
  - `TRUNCATE "Facture" CASCADE` et `TRUNCATE "User" CASCADE` : refusés ;
  - **ce trigger suffit à lui seul** : dans une transaction toujours annulée où tous les **autres** triggers TRUNCATE de la base sont désactivés, les deux cascades sont encore refusées, avec le message de l'historique des taux. Après l'annulation, tous les triggers TRUNCATE sont vérifiés de nouveau actifs ;
  - catalogue : triggers ROW UPDATE et DELETE, plus trigger STATEMENT TRUNCATE actif (`pg_trigger.tgtype`) ;
  - le nombre de lignes et la facture sont intacts.
- Les clés étrangères restent en RESTRICT (déjà prouvé).

### 9.4 Compatibilité des anciennes preuves d'idempotence

- **Facture antérieure à DEV-04.4.** Son journal `FACTURE_CREEE` ne contient pas de champ d'affichage. Après **l'ajout** d'une devise par correction, le rejeu de la requête d'origine (sans devise) renvoie **la même facture** (même `id` et même numéro, état courant), sans écriture. Le même rejeu **avec** une devise donne 409.
- **Journal sans aucune métadonnée** (`metadata = NULL`) : lu comme « XOF seul », rejeu accepté, aucune facture créée.
- **Espaces de clés disjoints.** Une même clé UUID sert à une facture, un paiement et une correction, qui reçoivent trois identifiants distincts (`invoice-…`, `invoice-payment-…`, `display-rate-correction-…`). Les preuves antérieures de la facture et du paiement se rejouent à l'identique **après** la correction, sans second paiement.
- Les règles d'idempotence de tous les autres scopes sont inchangées : un seul scope a été ajouté.

### 9.5 Cohérence des réponses au rejeu d'une correction après une correction ultérieure

- **Comportement.** Comme tout rejeu Finance, le rejeu renvoie la facture dans son **état courant**. Pour lever toute ambiguïté, la réponse contient désormais `correctionTauxAffichage` : la correction désignée par la clé, lue dans l'historique.
- **Prouvé.** Scénario : correction A, puis B (autre auteur, EUR→USD), puis C (retrait), puis rejeu de A :
  - `correctionTauxAffichage` du rejeu est **identique** à celle de la réponse d'origine de A ;
  - `affichage` vaut `null`, soit l'état courant après C ; l'ancienne valeur n'est jamais réappliquée ;
  - l'historique complet est identique à la réponse de C ;
  - les montants, le statut et `montants` sont identiques ;
  - ni correction ni journal supplémentaire : 3 corrections et 3 journaux.
- **Refus du rejeu de A** avec d'autres données, par un autre auteur ou sur une autre facture : 409, sans écriture.

### 9.6 Migration

| Contrôle | Résultat |
|---|---|
| SHA-256 complet | `593456bbff995e61461568211c358ad25ba9f275994fd826249b10219e26305f` |
| Taille | 4 231 octets, 82 lignes |
| Fins de ligne | LF uniquement : 0 CRLF, 0 CR isolé, dernière ligne terminée par LF, sans BOM |
| Attributs Git | `text: set`, `eol: lf` (`.gitattributes`) |
| Diff schéma ↔ migrations (runner) | « No difference detected » |
| Historique | Les 33 migrations existantes ne sont pas touchées. |

### 9.7 Tests exécutés (séquentiellement)

| Exécution | Résultat |
|---|---|
| `node --import tsx --test test/finance-dev04-4-display-currency.test.ts` | 7/7 |
| PostgreSQL jetable `finance-dev04-4-display-currency.pg.ts` | **17/17** (13 + 4 DEV-04.4a) |
| PostgreSQL jetable `finance-f04-7-2a-integration.pg.ts` | **7/7** |
| `tsc --noEmit` | Seule l'erreur historique `sanctions-storage.spec.ts(33,54)` |
| `git diff --check` | OK |

### 9.8 Fichiers modifiés par DEV-04.4a

- `prisma/migrations/20261201020000_add_invoice_display_currency/migration.sql` : trigger TRUNCATE.
- `src/modules/factures/factures.service.ts` : `correctionTauxAffichage` dans la réponse d'une correction et de son rejeu.
- `test/finance-dev04-4-display-currency.pg.ts` : 4 tests.
- `test/finance-f04-7-2a-integration.pg.ts` : TECH-07.
- Ce rapport.

### 9.9 GO / NO GO pour le commit

**GO pour le commit** du lot DEV-04.4 / DEV-04.4a, soit les 15 fichiers listés par `git status` : 10 modifiés et 5 nouveaux, dont le dossier de la migration.

Conditions :
- ajout fichier par fichier, sans `git add .` ni `-A` ;
- aucun push ;
- l'application de la migration sur Neon reste soumise à une autorisation distincte, avec sauvegarde préalable.

TECH-04 reste ouvert. Le frontend n'est pas commencé.

## 10. DEV-04.4c — Application sur Neon production

Exécution le 2026-12-01, sur autorisation explicite. Une seule écriture sur Neon : la migration elle-même, sans aucune donnée métier ni donnée de test. Aucun `.env` modifié, aucun push.

### 10.1 Protocole

| Étape | Résultat |
|---|---|
| Arrêt des services | Front (`next dev`, port 3000) puis backend (port 2026), après vérification que les processus appartenaient au projet ; ports libres. |
| Cible | Connexion directe (`ep-rough-tree-••••`, sans pooler), timeline `6e41abf9` identique par le pooler, base `neondb`, PostgreSQL 18.7. |
| Migrations avant | 33 appliquées, aucune en échec ; une seule en attente, `20261201020000_add_invoice_display_currency`. |
| Empreinte | SHA-256 `593456bbff995e61461568211c358ad25ba9f275994fd826249b10219e26305f`, identique au commit `cf57249` ; arbre de travail propre. |
| Référence avant migration | Instantané en lecture seule (`REPEATABLE READ READ ONLY`, transaction annulée) : 42 tables, 642 lignes, empreinte par table, catalogue, 13 soldes, agrégats. Identique à celui de DEV-04.4c.1 : aucune écriture entre les deux. |
| Sauvegarde | Branche Neon de `production` créée par l'utilisateur dans la console juste avant la migration (nom proposé : `backup-before-dev-04-4-display-currency`), services arrêtés. |
| Application | `prisma migrate deploy` par la connexion directe : « All migrations have been successfully applied ». `prisma migrate status` : « Database schema is up to date », 34 migrations. |
| Client et build | `prisma generate` (Prisma 7.8.0) puis `nest build`, sans erreur ; les deux nouvelles routes figurent dans `dist`. |
| Redémarrage | Backend sur 2026, démarré sans erreur, avec les routes `GET /api/factures/taux-affichage/derniers` et `POST /api/factures/:id/taux-affichage`. Front `next dev` sur 3000. |

### 10.2 Contrôle post-migration (lecture seule) : 26/26 conformes

| Groupe | Contrôles |
|---|---|
| Cible | Même timeline et même hôte direct que la référence ; transaction en lecture seule. |
| Migrations | 34 appliquées ; `20261201020000` terminée et non annulée ; checksum enregistré = SHA-256 validé ; aucune en échec ni en attente ; les 33 lignes historiques sont inchangées, checksums compris. |
| Données | Les 42 tables historiques ont les mêmes lignes et les mêmes empreintes (`Facture` hors ses 4 colonnes d'affichage) ; seule nouvelle table : `FactureCorrectionTauxAffichage`, **vide** ; aucune table supprimée. |
| Finance | 13 comptes, tous XOF (12 actifs) ; contrainte `caisse_devise_xof_check` présente et validée ; 13 soldes individuels identiques ; solde global **4 378 271,00** ; agrégats identiques (22 factures, 17 535 256,98 TTC ; 12 paiements, 5 074 909,00 ; 17 provisions, 2 616 001,00 ; 3 imputations ; 37 mouvements ; 5 annulations ; 15 frais d'ouverture) ; mouvements par type et factures par statut identiques. |
| Structure | 4 colonnes ajoutées à `Facture` et la table d'historique, aucune colonne retirée ; enum `DeviseAffichage` = EUR, USD ; contraintes uniquement ajoutées, toutes validées, clés étrangères en RESTRICT ; 5 index ajoutés ; triggers `FactureCorrectionTauxAffichage_append_only` (ROW, BEFORE UPDATE/DELETE) et `FactureCorrectionTauxAffichage_no_truncate` (STATEMENT, BEFORE TRUNCATE) actifs ; fonction `facture_correction_taux_append_only` ajoutée ; fonctions, triggers et enums existants inchangés. |
| Factures | Les **22 factures existantes** sont toutes sans devise d'affichage (« FCFA uniquement »). |

Les scripts de référence et de contrôle avaient d'abord été validés sur une base locale jetable réellement migrée (26/26), puis lancés à blanc sur Neon avant la migration : données identiques, et seuls les 13 contrôles qui dépendent de la migration en échec, comme attendu.

### 10.3 Disponibilité après redémarrage

- `GET /api/factures/taux-affichage/derniers` et `GET /api/factures` : **401** sans session (routes présentes, authentification active) ; une route inexistante répond 404.
- Front : `/` et `/login` redirigent vers `/auth/login`, qui répond 200.

### 10.4 Anomalie préexistante (non bloquante, non corrigée)

Pour 5 anciennes migrations (`20260713021625_init`, `20260713102259_add_user_active`, `20260928105808_add_google_calendar_sync`, `20261027000000_add_client_numero_contribuable`, `20261027010000_add_client_import_ledger`), le checksum enregistré par Neon diffère du fichier de la copie de travail **uniquement par les fins de ligne** : 2 ont été appliquées depuis des fichiers en LF, 3 depuis des fichiers en CRLF. Le contenu SQL est identique. Prisma ne signale aucune alerte, et les déploiements DEV-01, DEV-04.3 et DEV-04.4 sont passés dans ces conditions. Toute correction exigerait une écriture dans `_prisma_migrations` : à traiter, si besoin, dans un lot dédié.

### 10.5 Décision

**GO** : le backend des devises d'affichage est en production. Le frontend est traité dans le lot DEV-04.5.
