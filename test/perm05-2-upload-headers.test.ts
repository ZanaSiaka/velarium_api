// PERM-05.2 — every header covered by an upload signature is one the browser is told to send. Signing is local: no network,
// fake credentials, no real bucket.
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S3Service } from '../src/common/s3/s3.service';
import { UserPiecesService } from '../src/modules/users/user-pieces.service';

Object.assign(process.env, { S3_ENDPOINT: 'https://storage.invalid', S3_REGION: 'auto', S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test', S3_BUCKET: 'test' });

test('pièce administrative : les en-têtes signés sont ceux renvoyés au navigateur', async () => {
  const prisma = { user: { findUnique: async () => ({ id: 'u1' }) } };
  const authorization = { actor: async () => ({ id: 'u1' }), assert() {} };
  const pieces = new UserPiecesService(prisma as never, new S3Service(), {} as never, authorization as never);
  const { uploadUrl, headers } = await pieces.presignUpload('u1', 'u1', { filename: 'a.pdf', contentType: 'application/pdf', taille: 10 });
  const query = new URL(uploadUrl).searchParams;
  // host and content-length are set by the browser itself.
  const signed = query.get('X-Amz-SignedHeaders')!.split(';').filter(name => name !== 'host' && name !== 'content-length');
  assert.deepEqual(signed.sort(), Object.keys(headers).map(name => name.toLowerCase()).sort());
  assert.equal(headers['If-None-Match'], '*');
  assert.ok(!query.has('x-amz-checksum-crc32'), 'pas de somme de contrôle d’un corps vide');
});
