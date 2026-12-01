# DEV-04.3a — Préparation de la normalisation XOF des comptes financiers

| | |
|---|---|
| Date | 1er décembre 2026 |
| Backend | `BahLeroux5` @ `3327a3a` (+ modifications non commitées ci-dessous) |
| Frontend | `BahLeroux6` @ `25bb41c` (+ modifications non commitées) |
| Neon | **Aucune écriture, aucune migration appliquée** (lecture seule en DEV-04.2 uniquement) |
| Référence | `docs/dev-04-2-audit-devises-historiques.md` (10 comptes XOF, 3 comptes FCFA) |

## 1. Fichiers modifiés

| Dépôt | Fichier | Modification |
|---|---|---|
| API | `prisma/migrations/20261201010000_normalize_caisse_devise_xof/migration.sql` | **Nouvelle migration** (LF, SHA-256 `ad50e4616ab7e7b664ee802330eaa7e2483f6042dafbb70d6f24ee8a35560bd5`, couverte par `.gitattributes`) |
| API | `src/common/finance/treasury.ts` | `ACCOUNTING_CURRENCY = 'XOF'` ; `treasuryCurrency()` n'accepte plus que XOF (casse et espaces normalisés) |
| API | `src/modules/finance/dto/create-caisse.dto.ts`, `update-caisse.dto.ts` | `devise` facultative, XOF uniquement (`@Matches(/^\s*xof\s*$/i)`) |
| API | `src/modules/finance/finance.service.ts` | Commentaire seulement (la logique de mise à jour reste inchangée et passe par `treasuryCurrency`) |
| API | `test/finance-f04-7-1c-1-accounts.test.ts` | Le cas « 7. devise différente » devient : toute devise autre que XOF → **400 sans écriture**, même avec une clé déjà utilisée ; `xof` en minuscules accepté |
| API | `test/finance-f04-2-integration.pg.ts`, `f04-3-integration.pg.ts`, `f04-4-integration.pg.ts` | Les comptes FCFA ou EUR créés comme données de test sont **désormais refusés par la base**. Les scénarios vérifient ce refus (`caisse_devise_xof_check`) ; les garde-fous applicatifs `DEVISE_HISTORIQUE` et `DEVISES_DIFFERENTES` restent couverts par les tests unitaires existants (`f04-2-cancellation`, `f04-3-transfers`, `f04-4-payments`, `f04-5-provisions`) |
| Front | `src/app/(layout-pages)/finance/EditCaisseDialog.tsx` | La devise n'est plus ni stockée, ni validée, ni envoyée ; affichage **en lecture seule** « FCFA — devise comptable unique du cabinet » |
| Front | `src/app/(layout-pages)/finance/actions.ts` | Schéma : `devise` facultative, XOF uniquement |
| Front | `src/app/(layout-pages)/finance/caisses/[id]/CaisseDetail.tsx` | Libellé « Devise » via `currencyLabel()` : **FCFA** (au lieu de « XOF ») |

La création de compte côté front n'envoyait déjà aucune devise (XOF par défaut), elle n'est donc pas modifiée. Aucun autre fichier, aucune migration historique, aucun `.env` n'a été touché.

## 2. Migration

```sql
DO $$
DECLARE unexpected text; crossed integer;
BEGIN
  SELECT string_agg(DISTINCT quote_literal("devise"), ', ') INTO unexpected
    FROM "Caisse" WHERE "devise" NOT IN ('XOF', 'FCFA');
  IF unexpected IS NOT NULL THEN RAISE EXCEPTION 'DEV-04.3: unexpected account currency value(s): %. …', unexpected; END IF;
  SELECT count(*) INTO crossed FROM "MouvementFinance" m
    JOIN "Caisse" s ON s."id" = m."caisseId" JOIN "Caisse" d ON d."id" = m."caisseDestinationId"
   WHERE s."devise" <> d."devise";
  IF crossed > 0 THEN RAISE EXCEPTION 'DEV-04.3: % transfer(s) between accounts of different currencies. …', crossed; END IF;
END $$;
UPDATE "Caisse" SET "devise" = 'XOF' WHERE "devise" = 'FCFA';
ALTER TABLE "Caisse" ADD CONSTRAINT "caisse_devise_xof_check" CHECK ("devise" = 'XOF');
```

- **Aucune conversion de montant.** Seul le libellé `FCFA` devient `XOF`. Identifiants, soldes, mouvements, dates (`updatedAt` n'est pas touché, car il est géré par Prisma et non par SQL) et journaux sont préservés.
- **Aucune attribution artificielle** à un utilisateur : rien n'est inséré dans `ActivityLog`.
- Fonctionne sur une **base neuve** (aucun compte FCFA : la mise à jour ne touche rien) comme sur une **base historique**.
- Le nombre de comptes attendu (**3 sur Neon**) n'est **pas** codé en dur : il fait partie du protocole de déploiement (§6).
- Prisma exécute le fichier dans **une seule transaction** : vérifié, en cas d'échec rien n'est modifié (§4).
- `prisma/schema.prisma` n'est pas modifié, car Prisma ne modélise pas les contraintes `CHECK`. Il n'y a donc **aucune dérive** (vérifié).

## 3. Idempotence des créations de compte

- Les preuves stockées (`ActivityLog.metadata.idempotence`) contiennent `devise = XOF` ou aucune devise. Aucune n'est en FCFA (audit DEV-04.2).
- Une requête rejouée est normalisée en `XOF`, donc **compatible**.
- Vérifié sur base historique : un compte créé par le service avec une clé **avant** la migration, rejoué **après** avec la même clé, renvoie le même compte, sans création.
- Une devise autre que XOF est refusée en 400 avant toute comparaison, ce qui change le comportement du cas 7 (§1).

## 4. Validation sur PostgreSQL isolé

Banc de test dans `%TEMP%` (cluster jetable `127.0.0.1:54371`, supprimé à la fin ; aucun `.env` ; jamais Neon).

| Scénario | Résultat |
|---|---|
| **A. Base neuve** (33 migrations) | 33 appliquées ; `migrate diff` : code 0, « No difference detected. » ; contrainte `CHECK ((devise = 'XOF'::text))` présente ; insertion FCFA → **23514 `caisse_devise_xof_check`** ; insertion sans devise → acceptée (défaut XOF) |
| **B. Base historique** (32 migrations + jeu reproduisant Neon) | 3 comptes FCFA (dont 1 inactif), 11 XOF ; transferts FCFA→FCFA ; 1 mouvement FCFA rattaché à un dossier ; journal `CAISSE_MODIFIEE` mentionnant FCFA ; compte créé par le service avec preuve d'idempotence |
| **Échec : devise inattendue** (`EUR`) | Migration refusée (P3018 / P0001) ; **données inchangées** ; contrainte absente ; migration marquée non terminée |
| **Échec : espace parasite** (`' XOF'`) | Même résultat : refus, aucune modification |
| **Échec : transfert FCFA→XOF** | Même résultat : refus, aucune modification |
| **C. Migration sur base historique** | « Applying migration `20261201010000_normalize_caisse_devise_xof` » → succès ; `migrate status` : 33, à jour ; dérive : aucune |

## 5. Intégrité (base historique, avant/après)

| Contrôle | Résultat |
|---|---|
| Migrations | 32 → 33 ; les 32 historiques identiques ; 0 échec |
| Catalogue | **Seul ajout** : la contrainte `caisse_devise_xof_check` ; aucune colonne, aucun index ni trigger modifié |
| Données | **42/42 tables identiques** (empreintes ; seule la colonne `Caisse.devise` est exclue) |
| Comptes | 14 → 14, identifiants identiques ; **3 comptes modifiés** (FCFA → XOF), et uniquement eux |
| Montants | Somme des mouvements 630 000,00 et soldes initiaux 602 000,00 : identiques ; soldes SQL par compte identiques |
| Soldes par compte (service `findCaisse`) | Identiques avant et après pour les 14 comptes |
| Journaux | Le journal historique mentionnant FCFA est **conservé** (1 → 1) |
| Contraintes après migration | Insertion FCFA → 23514 ; mise à jour vers EUR → 23514 ; service `createCaisse` en EUR → 400 |
| **Agrégats Finance** | Avant : `totauxParDevise` séparés (FCFA 120 000 ; XOF 642 000), `deviseGlobale` et `soldeGlobal` indisponibles, tableau de bord avec devise de solde et de flux indéterminées. **Après** : un seul total XOF de **762 000,00** (= 120 000 + 642 000), `deviseGlobale` = XOF, tableau de bord `deviseSolde` = `deviseFlux` = XOF |

## 6. Tests et contrôles exécutés (ciblés)

| Contrôle | Résultat |
|---|---|
| `finance-f04-2-integration.pg.ts` | 18/18 |
| `finance-f04-3-integration.pg.ts` | 12/12 |
| `finance-f04-4-integration.pg.ts` | 15/15 |
| `finance-f04-7-1c-1-integration.pg.ts` (comptes) | 9/9 |
| Ces 4 suites | Sur cluster neuf avec 33 migrations et contrôle de dérive « No difference detected » |
| Tests unitaires Finance (backend, `node:test`) | 112/112 |
| Tests front Finance, comptes, UI-01.3 et création de dossier | 283/283 |
| TypeScript backend | Seule l'erreur historique de `sanctions-storage.spec.ts` (Jest, hors périmètre) |
| TypeScript front | 0 erreur |
| Build backend isolé (`tsc -p tsconfig.build.json`, sortie temporaire ; le `dist/` en service n'est pas touché) | OK |
| ESLint (lignes modifiées) | Front : 0 ; backend `src` : 9 écarts Prettier (dette existante) ; tests : style existant |
| `git diff --check` | Propre (deux dépôts) |

Aucun Jest, aucune suite complète relancée, aucun build front (types vérifiés par `tsc`).

## 7. Protocole proposé pour l'application sur Neon (DEV-04.3b)

1. Nouvelle **sauvegarde Neon** de `production` (`nv_branche` expire), puis confirmation de la cible (endpoint `ep-rough-tree-…`, timeline `6e41abf9…`).
2. Commit du lot, puis génération et compilation du backend (le client Prisma est inchangé : aucune modification du schéma Prisma).
3. **Contrôle préalable en lecture seule** :
   - exactement **3** comptes `FCFA` et 10 `XOF`, aucune autre valeur ;
   - aucun transfert entre devises ;
   - relevé des empreintes et des soldes (méthode du §5).

   **Arrêt** si l'écart est différent de 3.
4. Arrêt contrôlé des processus applicatifs (écritures suspendues), vérification du SHA-256 de la migration (`ad50e461…`).
5. `prisma migrate deploy --config prisma.config.ts` sur la connexion directe (URL en mémoire, `.env` inchangé).
6. Contrôles :
   - 33 migrations, aucune dérive ;
   - contrainte présente ;
   - 13 comptes XOF ; seuls les 3 comptes attendus sont modifiés ;
   - empreintes et soldes identiques, somme des mouvements inchangée ;
   - agrégats unifiés.
7. Redémarrage du backend (nouvelle règle XOF) et du front ; contrôles ciblés ; information des utilisateurs : le total global passe à un seul montant FCFA.

En cas d'échec à l'étape 5, la transaction est annulée et les données restent intactes, mais la migration reste notée « en échec » dans `_prisma_migrations`. Il faut alors un diagnostic, puis `migrate resolve --rolled-back` (avec autorisation), **sans** autre nouvelle tentative.

## 8. Risques

| Risque | Gravité | Maîtrise |
|---|---|---|
| Les totaux visibles changent : les 120 000 FCFA rejoignent les totaux XOF | Moyenne (perception) | Prévenir le cabinet ; c'était déjà de la monnaie XOF |
| Ancien backend encore actif après la migration : il accepterait encore un code à 3 lettres, mais la base refuse | Faible | Refus explicite (23514), aucune corruption |
| Ligne « en échec » dans `_prisma_migrations` en cas d'échec | Faible | Procédure du §7 |
| Comptes inactifs FCFA normalisés | Faible | Voulu (même devise) |
| Garde-fous applicatifs `DEVISE_HISTORIQUE` / `DEVISES_DIFFERENTES` devenus défensifs (états impossibles en base) | Information | Conservés et testés unitairement ; leur retrait relève d'un lot ultérieur |

## 9. Conclusion

**GO pour l'application sur Neon (DEV-04.3b)**, selon le protocole du §7 et après une nouvelle sauvegarde.

La migration est générique, transactionnelle, sans conversion, refuse toute situation inattendue et a été prouvée sur base neuve, base historique et trois scénarios d'échec. Aucune donnée autre que le libellé de devise des comptes FCFA n'est modifiée.

Aucune migration appliquée sur Neon, aucun commit, aucun push.
