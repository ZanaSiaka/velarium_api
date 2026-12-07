// DEV-10 — numéros de téléphone : validation et enregistrement E.164 côté backend (node:test, aucune base).
// Run: node --import tsx --test test/phone-dev10.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BadRequestException } from '@nestjs/common';
import { normalizePhoneForWrite, phoneForUpdate, toE164 } from '../src/common/phone/phone';
import { ClientsService } from '../src/modules/clients/clients.service';
import { ClientImportService } from '../src/modules/clients/import/client-import.service';

const bad = (fn: () => unknown) => assert.throws(fn, BadRequestException);

test('numéros ivoiriens : international, national, préfixe 00, espaces et tirets → E.164', () => {
  for (const input of ['+225 07 08 09 10 11', '+2250708091011', '0708091011', '07 08 09 10 11', '07-08-09-10-11', '00225 07 08 09 10 11', '+225 0708091011'])
    assert.equal(toE164(input), '+2250708091011', input);
  assert.equal(toE164('+225 27 21 24 00 00'), '+2252721240000', 'fixe ivoirien');
  assert.equal(toE164('+225 05 44 55 66 77'), '+2250544556677');
  assert.equal(normalizePhoneForWrite('  07 08 09 10 11  '), '+2250708091011');
  assert.equal(normalizePhoneForWrite('   '), null);
  assert.equal(normalizePhoneForWrite(null), null);
  assert.equal(normalizePhoneForWrite(undefined), null);
});

test('numéros internationaux reconnus : France, États-Unis, Sénégal, territoires', () => {
  assert.equal(toE164('+33 6 12 34 56 78'), '+33612345678');
  assert.equal(toE164('0033 6 12 34 56 78'), '+33612345678');
  assert.equal(toE164('+1 202 555 0123'), '+12025550123');
  assert.equal(toE164('+221 77 123 45 67'), '+221771234567');
  assert.equal(toE164('+590 690 12 34 56'), '+590690123456', 'Guadeloupe (territoire)');
  assert.equal(toE164('+44 7911 123456'), '+447911123456');
});

test('numéros invalides refusés à l’écriture (400) et jamais enregistrés tronqués', () => {
  for (const input of ['abc', '0708091', '+225 07 08', '+999 123 456', '12345', '+33 1', '07 08 09 10 11 12 13', 'tel: 07080910']) {
    assert.equal(toE164(input), null, input);
    bad(() => normalizePhoneForWrite(input));
  }
});

test('modification : un numéro historique inchangé n’est ni réécrit ni bloqué ; effacer, changer ou corriger reste possible', () => {
  // Historical, non-conforming stored values.
  for (const legacy of ['123', '07 08 09 10', 'poste 42', '+225 01', '0708091011']) {
    assert.equal(phoneForUpdate(legacy, legacy), undefined, `inchangé : ${legacy}`);
    assert.equal(phoneForUpdate(`  ${legacy}  `, legacy), undefined, 'inchangé malgré les espaces');
  }
  assert.equal(phoneForUpdate(undefined, '123'), undefined, 'champ absent : intact');
  assert.equal(phoneForUpdate('', '123'), null, 'effacement volontaire');
  assert.equal(phoneForUpdate(null, '123'), null);
  assert.equal(phoneForUpdate('', null), undefined);
  assert.equal(phoneForUpdate('+225 07 08 09 10 11', '123'), '+2250708091011', 'correction : standardisé');
  assert.equal(phoneForUpdate('0708091011', '0708091011'), undefined, 'valide mais non standardisé : conservé tant qu’on n’y touche pas');
  bad(() => phoneForUpdate('456', '123'));
  bad(() => phoneForUpdate('+225 07 08', '+2250708091011'));
});

function clientFake(stored: Record<string, unknown>) {
  const written: { create?: any; update?: any } = {};
  const prisma = {
    client: {
      findUnique: async () => ({ ...stored, dossiers: [] }),
      findUniqueOrThrow: async () => ({ ...stored, dossiers: [] }),
      create: async ({ data }: any) => { written.create = data; return { id: 'c-new', ...data }; },
      update: async ({ data }: any) => { written.update = data; return { ...stored, ...data }; },
    },
  };
  // PERM-03.2 — authorization double: a principal-like actor (these tests are about phone numbers, not rights).
  const authorization = { actor: async (id: string) => ({ id, role: 'AVOCAT', isPrincipal: true }), assert: () => undefined, holds: () => true, assertClient: async () => undefined } as any;
  const service = new ClientsService(prisma as any, { log: async () => undefined } as any, authorization);
  return { service, written };
}

test('clients : création en E.164, refus d’un numéro invalide ; modification sans rapport avec un numéro historique non bloquée', async () => {
  const { service, written } = clientFake({ id: 'c1', type: 'PARTICULIER', nom: 'Ancien', email: null, telephone: 'tel 07 08', adresse: null, notes: null, numeroContribuable: null });
  await service.create({ type: 'PARTICULIER', nom: 'Nouveau', telephone: '07 08 09 10 11' } as any, 'u1');
  assert.equal(written.create.telephone, '+2250708091011');
  await service.create({ type: 'PARTICULIER', nom: 'Étranger', telephone: '+33 6 12 34 56 78' } as any, 'u1');
  assert.equal(written.create.telephone, '+33612345678');
  await service.create({ type: 'PARTICULIER', nom: 'Sans numéro', telephone: '' } as any, 'u1');
  assert.equal(written.create.telephone, null);
  const before = written.create;
  await assert.rejects(service.create({ type: 'PARTICULIER', nom: 'Invalide', telephone: '12 34' } as any, 'u1'), BadRequestException);
  assert.equal(written.create, before, 'rien d’écrit pour un numéro invalide');

  // Unrelated edit (name) re-sending the unchanged historical number: allowed, number untouched.
  await service.update('c1', { nom: 'Ancien renommé', telephone: 'tel 07 08' } as any, 'u1');
  assert.equal(written.update.nom, 'Ancien renommé');
  assert.equal(written.update.telephone, undefined, 'le numéro historique n’est pas réécrit');
  // Not sent at all: also untouched.
  await service.update('c1', { nom: 'Autre nom' } as any, 'u1');
  assert.equal(written.update.telephone, undefined);
  // Deliberate changes.
  await service.update('c1', { telephone: '+225 05 44 55 66 77' } as any, 'u1');
  assert.equal(written.update.telephone, '+2250544556677');
  await service.update('c1', { telephone: '' } as any, 'u1');
  assert.equal(written.update.telephone, null);
  written.update = undefined;
  await assert.rejects(service.update('c1', { telephone: '999' } as any, 'u1'), BadRequestException);
  assert.equal(written.update, undefined);
});

test('import : numéro valide normalisé en E.164 (national ou international), numéro invalide = ligne rejetée, ligne sans numéro acceptée', async () => {
  const service = new ClientImportService({} as any, { actor: async () => ({ id: 'u1', role: 'SECRETARIAT', isPrincipal: false }), hasGlobal: () => true } as any);
  const db = { $queryRaw: async () => [], clientImportIdentity: { findMany: async () => [] } };
  const raw = (line: number, telephone: string) => ({ line, issues: [] as string[], cells: { type: 'PARTICULIER', nom: `Client ${line}`, telephone } });
  const rows = await (service as any).classify([raw(2, '07 08 09 10 11'), raw(3, '+33 6 12 34 56 78'), raw(4, '00123456'), raw(5, '')], db, 'u1');
  assert.deepEqual(rows.map((row: any) => [row.status, row.data.telephone]), [['valid', '+2250708091011'], ['valid', '+33612345678'], ['invalid', '00123456'], ['valid', null]]);
  assert.match(rows[2].errors.join(' '), /Numéro de téléphone invalide/);
});

test('dossiers : le téléphone de l’avocat du client suit la même règle, création et modification', () => {
  const source = readFileSync('src/modules/dossiers/dossiers.service.ts', 'utf8').replace(/\r\n/g, '\n');
  assert.ok(source.includes('avocatClientTelephone:\n                  normalizePhoneForWrite(dto.avocatClientTelephone)'));
  assert.ok(source.includes('phoneForUpdate(dto.avocatClientTelephone, current.avocatClientTelephone)'));
  assert.ok(/avocatClientTelephone: true, avocatResponsableId: true/.test(source), 'valeur actuelle lue dans la transaction de modification');
});

test('aucun autre champ téléphonique métier : le schéma ne contient que Client.telephone et Dossier.avocatClientTelephone', () => {
  const schema = readFileSync('prisma/schema.prisma', 'utf8');
  const fields = [...schema.matchAll(/^\s+([A-Za-z]*(?:[Tt]elephone|[Pp]hone)[A-Za-z]*)\s/gm)].map((hit) => hit[1]).sort();
  assert.deepEqual(fields, ['avocatClientTelephone', 'telephone']);
});
