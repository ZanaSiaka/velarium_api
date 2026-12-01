# DEV-04.2 — Audit des devises historiques sur Neon

| | |
|---|---|
| Date | 1er décembre 2026 |
| Nature | Audit **en lecture seule stricte** : transactions `READ ONLY` (`transaction_read_only = on`) annulées par `ROLLBACK` ; aucun INSERT, UPDATE, DELETE ni DDL |
| Cible | Neon `neondb`, timeline `6e41abf9…` (branche `production`, confirmée en DEV-01.6d.3c.2) ; **32 migrations**, 0 en échec, dernière `20261201000000_remove_legacy_totp_fields` |
| Backend | `BahLeroux5` @ `3327a3a` ; aucune modification de code |
| Confidentialité | Comptes désignés par un préfixe d'identifiant ; aucun nom, institution, identifiant bancaire ni donnée personnelle |

Décisions métier rappelées : XOF est l'unique devise comptable, affichée « FCFA » ; EUR et USD servent uniquement à l'affichage indicatif.

## 1. Données constatées

**Une seule colonne de devise dans tout le schéma** : `Caisse.devise` (`text`, `NOT NULL`, défaut `'XOF'`). Factures, paiements, provisions, reçus et mouvements n'ont pas de devise propre : ils héritent de celle du compte.

| Devise | Comptes | Actifs | Soldes initiaux | Mouvements |
|---|---|---|---|---|
| `XOF` | 10 | 10 | 501 000,00 | 30 |
| **`FCFA`** (4 caractères, non ISO) | **3** | 2 | 100 000,00 | **7** |

**Comptes `FCFA`**, créés le 10 septembre 2026, avant l'introduction de XOF (premier compte XOF le 18 septembre 2026) :

| Compte | Type | Actif | Solde initial | Solde calculé | Mouvements |
|---|---|---|---|---|---|
| `cmtvjdgb` | BANCAIRE | non | 0,00 | 0,00 | 5 |
| `cmtvjey4` | MOBILE_MONEY | oui | 0,00 | 90 000,00 | 2 |
| `cmtvjr2c` | MOBILE_MONEY | oui | 100 000,00 | 30 000,00 | 3 |

**Mouvements des comptes FCFA** (7, du 10 septembre au 13 novembre 2026) :
- entrée « AUTRE » : 150 000 ;
- sorties : ACHAT 10 000, AUTRE 20 000, REMBOURSEMENT 100 000 ;
- 3 transferts : 140 000, **tous de FCFA vers FCFA** ;
- 1 mouvement rattaché à un dossier ; 0 annulation ; 0 contre-passation.

**Relations des comptes FCFA** : 0 paiement, 0 provision, 0 reçu, 0 frais d'ouverture, 2 pièces jointes. **Aucun transfert entre devises différentes** (FCFA→FCFA : 3 ; XOF→XOF : 2).

**Compteurs de référence** :

| Élément | Valeur |
|---|---|
| Comptes | 13 |
| Mouvements | 37 (somme 6 876 271,00) |
| Paiements | 12 |
| Provisions | 17 |
| Reçus | 13 |
| Factures | 21 (TTC 14 585 256,98) |
| Imputations | 3 |
| Annulations | 5 |
| Frais d'ouverture | 15 |

Les soldes calculés des 13 comptes sont conservés dans l'extraction d'audit.

**Journaux** :
- `ActivityLog` `CAISSE_CREEE` : 4 preuves d'idempotence avec `devise = XOF`, 9 sans devise, **aucune en FCFA** ;
- 3 journaux `CAISSE_MODIFIEE` contiennent « FCFA » dans leurs métadonnées, comme historique.

## 2. Anomalies

| # | Constat | Bloque la normalisation ? |
|---|---|---|
| D-1 | 3 comptes en `FCFA`, code non ISO (4 lettres) que le code actuel ne permet plus de créer | Non : c'est l'objet de la normalisation |
| D-2 | Aucune contrainte SQL n'impose XOF ; le code accepte tout code à 3 lettres (`treasury.ts:106`, `create-caisse.dto.ts`, `update-caisse.dto.ts`) | Non : à corriger avec la contrainte |
| D-3 | Les agrégats (tableau de bord, finances du dossier) avertissent d'un mélange de devises, et les soldes FCFA (120 000) sont traités à part | Non : ces avertissements disparaîtront |
| D-4 | 8 paiements et 11 provisions historiques **sans mouvement** (antérieurs au grand livre) | Non (sans lien avec la devise) ; ces avertissements existants subsistent |
| D-5 | Les journaux `CAISSE_MODIFIEE` historiques contiennent « FCFA » | Non : historique à **ne pas réécrire** |

**Aucune anomalie bloquante.**

## 3. Contraintes et triggers pouvant interférer

| Objet | Constat |
|---|---|
| Contraintes sur `Caisse` | Clé primaire et `NOT NULL` uniquement ; aucune contrainte `CHECK` sur la devise |
| Triggers sur `Caisse` et `MouvementFinance` | **Aucun**. Les triggers existants (`AnnulationFinanciere_*`, `Provision_*`) ne portent pas sur la devise |
| Fonctions et vues mentionnant `devise` | Aucune |
| Clés étrangères vers `Caisse` | `MouvementFinance.caisseId` / `caisseDestinationId` (`ON UPDATE CASCADE`) : sans effet, puisque l'identifiant ne change pas |

## 4. Stratégie de normalisation proposée (DEV-04.3)

Une seule migration Prisma, **transactionnelle**, **sans conversion de montant** :

1. **Contrôles préalables** (bloc `DO`, échec franc sinon) :
   - ensemble des devises ⊆ {`XOF`, `FCFA`} ;
   - aucun transfert entre devises différentes.
2. `UPDATE "Caisse" SET "devise" = 'XOF' WHERE "devise" = 'FCFA';`, avec 3 lignes attendues : la migration échoue si le nombre diffère.
3. `ALTER TABLE "Caisse" ADD CONSTRAINT "Caisse_devise_xof_check" CHECK ("devise" = 'XOF');` (défaut `'XOF'` conservé).
4. Contrôles postérieurs dans la même transaction : 0 `FCFA` ; somme des mouvements et soldes initiaux inchangés.
5. Code :
   - créer et modifier un compte n'accepte que `XOF` (ou le champ est retiré) ;
   - `treasury.ts` exige l'égalité avec `XOF` ;
   - les avertissements de mélange sont simplifiés ;
   - le front retire le choix de devise des comptes et garde le libellé « FCFA ».
6. Validation sur PostgreSQL isolé, avec un jeu reproduisant les 3 comptes FCFA, des empreintes avant/après et les suites Finance. Puis application sur Neon avec sauvegarde, selon la procédure de DEV-01.6d.3c.

**Journaux historiques** et preuves d'idempotence : **non modifiés**.

## 5. Risques

| Risque | Gravité | Maîtrise |
|---|---|---|
| Les totaux affichés changent : les 120 000 des comptes FCFA entrent dans les agrégats XOF, et 1 mouvement de dossier est intégré | Moyenne (perception) | Prévenir les utilisateurs ; c'était déjà de la monnaie XOF |
| Écriture sur des données comptables | Moyenne | Transaction unique, comptes attendus vérifiés, sauvegarde Neon, recette isolée |
| Rejeu d'idempotence d'une création de compte | Faible | Aucune preuve en FCFA |
| Ancien client ou ancien code créant un compte non XOF après la contrainte | Faible | La contrainte le refuse explicitement |
| `updatedAt` des comptes (géré par Prisma, pas par SQL) inchangé par l'`UPDATE` | Faible | Décision ci-dessous |

## 6. Décisions nécessaires

1. Faut-il tracer la normalisation dans `ActivityLog` (ce qui suppose un utilisateur auteur, par exemple le responsable principal) ou seulement dans la migration et le rapport ?
2. Faut-il mettre à jour `updatedAt` des 3 comptes ?
3. Faut-il retirer le champ `devise` des formulaires de compte, ou le conserver en lecture seule ?
4. Le nom de la contrainte et le message d'erreur (« Les comptes sont exclusivement en XOF ») vous conviennent-ils ?
5. Faut-il une nouvelle sauvegarde Neon dédiée (la branche `nv_branche` expire) ?

## 7. Conclusion

**GO pour DEV-04.3.**

- La normalisation est simple, bornée (3 comptes, 7 mouvements, aucun paiement, provision ni reçu liés, aucun transfert entre devises) et sans conflit avec les triggers ou contraintes existants.
- Aucune conversion de montant n'est nécessaire.

La normalisation n'est pas commencée.
