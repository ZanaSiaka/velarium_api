// DEV-04.6 — receipts: frozen indicative display currency and exact document formatting (no database).
// Run: node --import tsx --test test/finance-dev04-6-receipt-display.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Prisma } from '../generated/prisma/client';
import {
  DISPLAY_MENTION, displaySetting, inheritedReceiptDisplay, manualReceiptDisplay, NO_RECEIPT_DISPLAY, sameReceiptDisplay, serializeReceiptDisplay,
} from '../src/modules/factures/facture-display-currency';
import { equivalentLine, formatFcfa, formatForeign, formatRate, groupedAmount, HTML_GROUP, PDF_GROUP } from '../src/modules/recus/receipt-format';
import { CreateProvisionDto } from '../src/modules/provisions/dto/create-provision.dto';
import { CreateDossierDto } from '../src/modules/dossiers/dto/create-dossier.dto';

const D = (v: string) => new Prisma.Decimal(v);

test('Mention obligatoire exacte', () => {
  assert.equal(DISPLAY_MENTION, 'Conversion indicative. Seul le montant en FCFA fait foi.');
});

test('Reçu indépendant : taux manuel (source MANUEL) ou FCFA uniquement ; jamais de facture référencée', () => {
  assert.deepEqual(manualReceiptDisplay(null), NO_RECEIPT_DISPLAY);
  const manual = manualReceiptDisplay(displaySetting('EUR', '655.957'));
  assert.deepEqual([manual.deviseAffichage, manual.tauxAffichage!.toFixed(6), manual.tauxAffichageSource, manual.tauxAffichageFactureId], ['EUR', '655.957000', 'MANUEL', null]);
});

test('Reçu associé : héritage du taux APPLICABLE de la facture (copie), FCFA si la facture n’en a pas', () => {
  const inherited = inheritedReceiptDisplay({ id: 'fac-1', deviseAffichage: 'USD', tauxAffichage: D('600.123456') });
  assert.deepEqual([inherited.deviseAffichage, inherited.tauxAffichage!.toFixed(6), inherited.tauxAffichageSource, inherited.tauxAffichageFactureId], ['USD', '600.123456', 'FACTURE', 'fac-1']);
  assert.deepEqual(inheritedReceiptDisplay({ id: 'fac-2', deviseAffichage: null, tauxAffichage: null }), NO_RECEIPT_DISPLAY);
  // A copy: mutating the source value afterwards cannot change the receipt data.
  const source = { id: 'fac-3', deviseAffichage: 'EUR' as const, tauxAffichage: D('655.957') };
  const copy = inheritedReceiptDisplay(source);
  source.tauxAffichage = D('700');
  assert.equal(copy.tauxAffichage!.toFixed(6), '655.957000');
});

test('Équivalent du reçu : montant RÉELLEMENT encaissé ÷ taux, Decimal, HALF UP, 2 décimales ; FCFA seul → null', () => {
  const row = (montant: string, taux: string | null, devise: 'EUR' | 'USD' | null = 'EUR') => serializeReceiptDisplay({ montant: D(montant), deviseAffichage: devise, tauxAffichage: taux === null ? null : D(taux), tauxAffichageSource: 'MANUEL', tauxAffichageFactureId: null });
  assert.equal(row('250000', '655.957')!.montantEquivalent, '381.12');
  assert.equal(row('500.00', '655.957')!.montantEquivalent, '0.76', 'partial payment: 500, not the TTC');
  assert.equal(row('2.01', '2')!.montantEquivalent, '1.01', 'half up');
  assert.equal(row('1000.10', '400')!.montantEquivalent, '2.50');
  assert.equal(row('999999999999.99', '0.000001')!.montantEquivalent, '999999999999990000.00');
  const block = row('655957', '655.957', 'USD')!;
  assert.deepEqual([block.devise, block.taux, block.montantEquivalent, block.source, block.factureId, block.mention, block.indicatif], ['USD', '655.957000', '1000.00', 'MANUEL', null, DISPLAY_MENTION, true]);
  assert.equal(row('1000', null, null), null);
  assert.equal(serializeReceiptDisplay({ montant: '1000.00' }), null, 'old receipt (no display fields)');
});

test('Rejeu : devise et taux figés comparés exactement ; ancien reçu (sans champs) = FCFA uniquement', () => {
  assert.equal(sameReceiptDisplay(null, null), true);
  assert.equal(sameReceiptDisplay({ deviseAffichage: null, tauxAffichage: null }, null), true);
  assert.equal(sameReceiptDisplay({ deviseAffichage: 'EUR', tauxAffichage: D('655.957') }, displaySetting('EUR', '655.957000')), true);
  assert.equal(sameReceiptDisplay({ deviseAffichage: 'EUR', tauxAffichage: D('655.957') }, displaySetting('EUR', '656')), false);
  assert.equal(sameReceiptDisplay({ deviseAffichage: 'EUR', tauxAffichage: D('655.957') }, null), false);
  assert.equal(sameReceiptDisplay(undefined, displaySetting('USD', '600')), false);
});

test('Format des documents : montants exacts, jamais U+202F (anomalie d’espacement), centimes toujours affichés', () => {
  assert.equal(formatFcfa('1180.00', PDF_GROUP), '1 180,00 FCFA');
  assert.equal(formatFcfa('1180.5', PDF_GROUP), '1 180,50 FCFA', 'never « 1 180,5 »');
  assert.equal(formatFcfa('4378271.00', HTML_GROUP), '4\u00a0378\u00a0271,00\u00a0FCFA');
  assert.equal(formatFcfa('999999999999.99', PDF_GROUP), '999 999 999 999,99 FCFA');
  assert.equal(formatFcfa('12.30', PDF_GROUP), '12,30 FCFA');
  assert.equal(formatFcfa(null, PDF_GROUP), 'Montant indisponible');
  assert.equal(formatFcfa('1e3', PDF_GROUP), 'Montant indisponible');
  for (const text of [formatFcfa('1234567.89', PDF_GROUP), formatFcfa('1234567.89', HTML_GROUP), formatForeign('1234.56', 'EUR', PDF_GROUP), formatRate('1000.5', PDF_GROUP)])
    assert.ok(!/\u202f/.test(text), text);
  assert.ok(!/[^\x20-\x7e\u00a0-ÿ]/.test(formatFcfa('1234567.89', PDF_GROUP)), 'PDF text encodable in WinAnsi');
  assert.equal(groupedAmount('-1500.00', PDF_GROUP), '-1 500,00');
  assert.equal(formatRate('655.957000', PDF_GROUP), '655,957');
  assert.equal(formatRate('1000.000000', PDF_GROUP), '1 000');
  assert.equal(formatForeign('381.12', 'EUR', PDF_GROUP), '381,12 EUR');
  assert.equal(equivalentLine({ devise: 'EUR', taux: '655.957000', montantEquivalent: '381.12', mention: DISPLAY_MENTION }, PDF_GROUP), 'Équivalent indicatif : 381,12 EUR (1 EUR = 655,957 FCFA)');
  assert.equal(equivalentLine(null, PDF_GROUP), null);
});

const dto = async (cls: any, body: object) => (await validate(plainToInstance(cls, body) as object, { whitelist: true, forbidNonWhitelisted: true })).map(e => e.property);

test('DTO : provision et dossier acceptent une devise facultative EUR/USD et un taux exact ; rétrocompatibles sans devise', async () => {
  const provision = { dossierId: 'd', montant: 250000, caisseId: 'k', moyenPaiement: 'VIREMENT' };
  assert.deepEqual(await dto(CreateProvisionDto, provision), []);
  assert.deepEqual(await dto(CreateProvisionDto, { ...provision, deviseAffichage: 'EUR', tauxAffichage: '655.957' }), []);
  assert.deepEqual(await dto(CreateProvisionDto, { ...provision, deviseAffichage: 'XOF', tauxAffichage: '1' }), ['deviseAffichage']);
  assert.deepEqual(await dto(CreateProvisionDto, { ...provision, deviseAffichage: 'EUR', tauxAffichage: '1.1234567' }), ['tauxAffichage']);
  assert.deepEqual(await dto(CreateProvisionDto, { ...provision, deviseAffichage: 'EUR', tauxAffichage: '-1' }), ['tauxAffichage']);
  const dossier = { natureAffaire: 'Conseil', typeDossier: 'CIVIL', clientId: 'c', avocatResponsableId: 'a', montantFraisOuverture: 50000, fraisOuvertureRegles: true, caisseIdFraisOuverture: 'k', moyenPaiementFraisOuverture: 'VIREMENT' };
  const base = await dto(CreateDossierDto, dossier);
  assert.deepEqual(await dto(CreateDossierDto, { ...dossier, deviseAffichageFraisOuverture: 'USD', tauxAffichageFraisOuverture: 600.5 }), base);
  assert.deepEqual((await dto(CreateDossierDto, { ...dossier, deviseAffichageFraisOuverture: 'GBP', tauxAffichageFraisOuverture: '1' })).filter(p => !base.includes(p)), ['deviseAffichageFraisOuverture']);
  assert.deepEqual((await dto(CreateDossierDto, { ...dossier, deviseAffichageFraisOuverture: 'EUR', tauxAffichageFraisOuverture: '0,5' })).filter(p => !base.includes(p)), ['tauxAffichageFraisOuverture']);
});
