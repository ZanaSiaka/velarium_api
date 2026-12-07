// DASH-01 — pure rules of the monthly entries/exits. Run: node --import tsx --test test/dashboard-treasury-flows.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '../generated/prisma/client';
import { businessMonth, monthlyTreasuryFlows, parseFlowYear, splitTreasuryFlows, TreasuryFlowRow } from '../src/common/finance/treasury-flows';

const row = (type: string, montant: string, date: string, source = 'AUTRE') =>
  ({ type, source, montant: new Prisma.Decimal(montant), date: new Date(date) }) as TreasuryFlowRow;

test('transferts exclus ; contre-passations en négatif du flux annulé', () => {
  const { entrees, sorties } = splitTreasuryFlows([
    row('ENTREE', '100', '2026-01-05T00:00:00Z'),
    row('SORTIE', '100', '2026-02-05T00:00:00Z', 'CONTRE_PASSATION'),
    row('SORTIE', '40', '2026-01-05T00:00:00Z'),
    row('ENTREE', '40', '2026-03-05T00:00:00Z', 'CONTRE_PASSATION'),
    row('TRANSFERT', '999', '2026-01-05T00:00:00Z', 'TRANSFERT'),
    row('TRANSFERT', '999', '2026-01-06T00:00:00Z', 'CONTRE_PASSATION'),
  ]);
  assert.deepEqual(entrees.map(f => f.montant.toFixed(0)), ['100', '-100']);
  assert.deepEqual(sorties.map(f => f.montant.toFixed(0)), ['40', '-40']);
});

test('12 mois toujours présents, montants exacts, bornes d’année à Abidjan', () => {
  const result = monthlyTreasuryFlows(2026, [
    row('ENTREE', '0.10', '2026-01-01T00:00:00.000Z'),
    row('ENTREE', '0.20', '2026-01-31T23:59:59.999Z'),
    row('ENTREE', '5', '2025-12-31T23:59:59.999Z'),
    row('SORTIE', '7', '2027-01-01T00:00:00.000Z'),
    row('SORTIE', '3.05', '2026-12-31T23:59:59.999Z'),
  ]);
  assert.equal(result.mois.length, 12);
  assert.deepEqual(result.mois[0], { mois: 1, entreesExact: '0.30', sortiesExact: '0.00' });
  assert.deepEqual(result.mois[5], { mois: 6, entreesExact: '0.00', sortiesExact: '0.00' });
  assert.deepEqual(result.mois[11], { mois: 12, entreesExact: '0.00', sortiesExact: '3.05' });
  assert.deepEqual([result.totalEntreesExact, result.totalSortiesExact], ['0.30', '3.05']);
  assert.deepEqual(businessMonth(new Date('2026-12-31T23:59:59.999Z')), { year: 2026, month: 12 });
});

test('devise non confirmée : aucun montant, jamais zéro', () => {
  const result = monthlyTreasuryFlows(2026, [row('ENTREE', '1', '2026-01-01T00:00:00Z')], false);
  assert.ok(result.mois.every(m => m.entreesExact === null && m.sortiesExact === null));
  assert.deepEqual([result.totalEntreesExact, result.totalSortiesExact], [null, null]);
});

test('année : courante par défaut, valeurs invalides refusées', () => {
  assert.equal(parseFlowYear(undefined, new Date('2026-12-04T10:00:00Z')), 2026);
  assert.equal(parseFlowYear('2024'), 2024);
  for (const value of ['', 'x', '1999', '2101', '20260', ['2026']]) assert.equal(parseFlowYear(value), null, String(value));
});
