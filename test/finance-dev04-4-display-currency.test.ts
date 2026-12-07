// DEV-04.4 — indicative display currency: pure rules and DTO validation (no database).
// Run: node --import tsx --test test/finance-dev04-4-display-currency.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Prisma } from '../generated/prisma/client';
import { displayEquivalent, displaySetting, parseDisplayRate, sameDisplay, serializeDisplay } from '../src/modules/factures/facture-display-currency';
import { CorrectionTauxAffichageDto, CreateFactureDto } from '../src/modules/factures/dto/create-facture.dto';
import { FacturesService } from '../src/modules/factures/factures.service';
import { authzFor } from './helpers/authz';

const bad = (fn: () => unknown) => assert.throws(fn, BadRequestException);
const D = (v: string) => new Prisma.Decimal(v);

test('taux — décimal exact, > 0, 6 décimales au plus, sans signe ni exposant', () => {
  assert.equal(parseDisplayRate('655.957').toFixed(6), '655.957000');
  assert.equal(parseDisplayRate(' 600.123456 ').toFixed(6), '600.123456');
  assert.equal(parseDisplayRate(655.957).toFixed(6), '655.957000');
  assert.equal(parseDisplayRate('0.000001').toFixed(6), '0.000001');
  assert.equal(parseDisplayRate('999999999999.999999').toFixed(6), '999999999999.999999');
  for (const value of ['0', '0.000000', '-655', '655.1234567', '1e3', '', ' ', 'abc', '1000000000000', '1,5', '+5', '.5', '5.', null, undefined, {}, Infinity, NaN, -1, 0])
    bad(() => parseDisplayRate(value));
});

test('couple devise / taux — les deux ou aucun ; EUR ou USD uniquement', () => {
  assert.equal(displaySetting(undefined, undefined), null);
  assert.equal(displaySetting(null, ''), null);
  const eur = displaySetting('EUR', '655.957')!;
  assert.deepEqual([eur.devise, eur.taux.toFixed(6)], ['EUR', '655.957000']);
  assert.equal(displaySetting('USD', 600.5)!.taux.toFixed(6), '600.500000');
  bad(() => displaySetting('EUR', undefined));
  bad(() => displaySetting(undefined, '655.957'));
  for (const devise of ['XOF', 'FCFA', 'eur', 'GBP', 1]) bad(() => displaySetting(devise, '655.957'));
  bad(() => displaySetting('EUR', '0'));
  bad(() => displaySetting('USD', '-600'));
});

test('équivalent TTC — Decimal, arrondi HALF UP à 2 décimales, jamais en flottant', () => {
  assert.equal(displayEquivalent('1180.00', '655.957'), '1.80');
  assert.equal(displayEquivalent('1000.00', '3'), '333.33');
  assert.equal(displayEquivalent('2000.00', '3'), '666.67');
  assert.equal(displayEquivalent('2.01', '2'), '1.01', 'demi exact arrondi vers le haut (1.005 → 1.01)');
  assert.equal(displayEquivalent('1000.10', '400'), '2.50', '2.50025 → 2.50');
  assert.equal(displayEquivalent('0.00', '655.957'), '0.00');
  assert.equal(displayEquivalent('999999999999.99', '0.000001'), '999999999999990000.00', 'capacité maximale sans perte');
  assert.equal(displayEquivalent('655957.00', '655.957'), '1000.00');
  // 0.1 + 0.2 style traps: the result is computed on exact decimal text.
  assert.equal(displayEquivalent('0.30', '0.1'), '3.00');
});

test('comparaison idempotente et lecture — taux exact, XOF seul = null', () => {
  assert.equal(sameDisplay({ deviseAffichage: null, tauxAffichage: null }, null), true);
  assert.equal(sameDisplay({ deviseAffichage: 'EUR', tauxAffichage: D('655.957') }, displaySetting('EUR', '655.957000')), true);
  assert.equal(sameDisplay({ deviseAffichage: 'EUR', tauxAffichage: D('655.957') }, displaySetting('EUR', '655.958')), false);
  assert.equal(sameDisplay({ deviseAffichage: 'EUR', tauxAffichage: D('655.957') }, displaySetting('USD', '655.957')), false);
  assert.equal(sameDisplay({ deviseAffichage: 'EUR', tauxAffichage: D('655.957') }, null), false);
  assert.equal(sameDisplay({ deviseAffichage: null, tauxAffichage: null }, displaySetting('USD', '600')), false);
  const at = new Date('2026-12-01T10:00:00Z');
  assert.equal(serializeDisplay({ montantTTC: D('1180'), deviseAffichage: null, tauxAffichage: null, tauxAffichageAt: null, tauxAffichageParId: null }), null);
  const block = serializeDisplay({ montantTTC: D('1180'), deviseAffichage: 'USD', tauxAffichage: D('600.123456'), tauxAffichageAt: at, tauxAffichageParId: 'u1' })!;
  assert.deepEqual([block.indicatif, block.devise, block.taux, block.montantTTCEquivalent, block.fixeLe, block.fixeParId], [true, 'USD', '600.123456', '1.97', at, 'u1']);
  // DEV-04.6 — exact mandatory mention; minimal author identity when read with the invoice.
  assert.equal(block.mention, 'Conversion indicative. Seul le montant en FCFA fait foi.');
  assert.equal(block.fixePar, null);
  const withAuthor = serializeDisplay({ montantTTC: D('1180'), deviseAffichage: 'EUR', tauxAffichage: D('655.957'), tauxAffichageAt: at, tauxAffichageParId: 'u1',
    tauxAffichagePar: { id: 'u1', name: 'Me Comptable', email: 'secret@example.test' } as any })!;
  assert.deepEqual(withAuthor.fixePar, { id: 'u1', name: 'Me Comptable' }, 'id and name only, never more');
});

const dtoErrors = async (cls: any, body: object) => (await validate(plainToInstance(cls, body) as object, { whitelist: true, forbidNonWhitelisted: true })).map(e => e.property);
const base = { dossierId: 'd', dateEcheance: '2999-12-31', lignes: [{ description: 'Conseil', quantite: 1, prixUnitaire: 1000 }] };

test('DTO de création — rétrocompatible sans devise ; devise et taux validés', async () => {
  assert.deepEqual(await dtoErrors(CreateFactureDto, base), []);
  assert.deepEqual(await dtoErrors(CreateFactureDto, { ...base, deviseAffichage: 'EUR', tauxAffichage: '655.957' }), []);
  assert.deepEqual(await dtoErrors(CreateFactureDto, { ...base, deviseAffichage: 'USD', tauxAffichage: 600.25 }), []);
  assert.deepEqual(await dtoErrors(CreateFactureDto, { ...base, deviseAffichage: 'XOF', tauxAffichage: '1' }), ['deviseAffichage']);
  assert.deepEqual(await dtoErrors(CreateFactureDto, { ...base, deviseAffichage: 'EUR', tauxAffichage: '-1' }), ['tauxAffichage']);
  assert.deepEqual(await dtoErrors(CreateFactureDto, { ...base, deviseAffichage: 'EUR', tauxAffichage: '1.1234567' }), ['tauxAffichage']);
  assert.deepEqual(await dtoErrors(CreateFactureDto, { ...base, deviseAffichage: 'EUR', tauxAffichage: '1e3' }), ['tauxAffichage']);
  assert.deepEqual(await dtoErrors(CreateFactureDto, { ...base, devise: 'EUR' }), ['devise'], 'champ inconnu refusé');
});

test('DTO de correction — devise obligatoire (null = retrait), motif 5 à 500 caractères', async () => {
  assert.deepEqual(await dtoErrors(CorrectionTauxAffichageDto, { deviseAffichage: 'EUR', tauxAffichage: '656', motif: 'Taux BCEAO du jour' }), []);
  assert.deepEqual(await dtoErrors(CorrectionTauxAffichageDto, { deviseAffichage: null, motif: 'Client réglant en XOF' }), []);
  assert.deepEqual(await dtoErrors(CorrectionTauxAffichageDto, { tauxAffichage: '656', motif: 'Taux BCEAO du jour' }), ['deviseAffichage']);
  assert.deepEqual(await dtoErrors(CorrectionTauxAffichageDto, { deviseAffichage: 'EUR', tauxAffichage: '656', motif: '  ab  ' }), ['motif']);
  assert.deepEqual(await dtoErrors(CorrectionTauxAffichageDto, { deviseAffichage: 'EUR', tauxAffichage: '656', motif: 'x'.repeat(501) }), ['motif']);
  assert.deepEqual(await dtoErrors(CorrectionTauxAffichageDto, { deviseAffichage: 'EUR', tauxAffichage: '-1', motif: 'Taux BCEAO du jour' }), ['tauxAffichage']);
  // '0' has the decimal FORMAT: zero is refused (400) by displaySetting in the service — see the last test.
  assert.deepEqual(await dtoErrors(CorrectionTauxAffichageDto, { deviseAffichage: 'EUR', tauxAffichage: '0', motif: 'Taux BCEAO du jour' }), []);
});

test('service — contrôles avant toute écriture : clé, couple, retrait sans taux, motif, permission absente', async () => {
  let touched = 0;
  const prisma = new Proxy({}, { get: () => { touched++; throw new Error('database must not be reached'); } }) as any;
  const service = new FacturesService(prisma, { log: async () => undefined } as any, authzFor(prisma));
  const key = '9b2f0c1e-3a4d-4b5c-8d6e-7f8091a2b3c4';
  const ok = { deviseAffichage: 'EUR', tauxAffichage: '656', motif: 'Taux BCEAO du jour' } as any;
  await assert.rejects(service.corrigerTauxAffichage('f', ok, 'u', undefined), BadRequestException, 'clé obligatoire');
  await assert.rejects(service.corrigerTauxAffichage('f', { ...ok, deviseAffichage: undefined }, 'u', key), BadRequestException);
  await assert.rejects(service.corrigerTauxAffichage('f', { ...ok, deviseAffichage: null }, 'u', key), BadRequestException, 'retrait avec taux');
  await assert.rejects(service.corrigerTauxAffichage('f', { ...ok, tauxAffichage: undefined }, 'u', key), BadRequestException);
  await assert.rejects(service.corrigerTauxAffichage('f', { ...ok, tauxAffichage: '0' }, 'u', key), BadRequestException);
  await assert.rejects(service.corrigerTauxAffichage('f', { ...ok, motif: '   abc  ' }, 'u', key), BadRequestException);
  await assert.rejects(service.create({ ...base, deviseAffichage: 'EUR' } as any, 'u', key), BadRequestException, 'devise sans taux');
  await assert.rejects(service.preview({ ...base, tauxAffichage: '655' } as any), BadRequestException, 'taux sans devise');
  assert.equal(touched, 0);
});
