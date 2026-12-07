// DEPLOY-02 — Vercel compatibility: hosting configuration, scheduled endpoints, direct-upload storage guards, workers.
// node:test, no database, no network, no real R2. Run: node --import tsx --test test/deploy02-hosting.test.ts
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { allowedCorsOrigins, databasePoolMax, isHosted, isVercel, swaggerEnabled, webOrigin } from '../src/config/hosting';
import { CronSecretGuard } from '../src/modules/internal/cron-secret.guard';
import { InternalCronController } from '../src/modules/internal/internal-cron.controller';
import { IS_PUBLIC_KEY } from '../src/common/decorators/public.decorator';
import { S3Service } from '../src/common/s3/s3.service';
import { SANCTION_MAX_FILE, SanctionsStorageService } from '../src/modules/sanctions/sanctions-storage.service';
import { SanctionsService } from '../src/modules/sanctions/sanctions.service';
import { NotificationEmailService } from '../src/modules/notifications/notification-email.service';
import { NotificationEmailSweeper } from '../src/modules/notifications/notification-email.sweeper';
import { renderInvoicePdf } from '../src/modules/factures/facture-pdf';

const read = (file: string) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const SECRET = 'cron-secret-for-tests-0123456789-0123456789';
const withEnv = async <T>(values: Record<string, string | undefined>, work: () => T | Promise<T>): Promise<T> => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  try { return await work(); } finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
};
const status = async (promise: Promise<unknown> | (() => unknown)) => { try { await (typeof promise === 'function' ? promise() : promise); return 'ok'; } catch (e: any) { return e?.getStatus?.() ?? String(e); } };

// ------------------------------------------------------------------------------------------------ configuration
test('hébergement : Vercel détecté, origine web issue de WEB_URL seulement, CORS strict, Swagger fermé, pool de 3 connexions', () => {
  assert.equal(isVercel({ VERCEL: '1' } as any), true);
  assert.equal(isVercel({} as any), false);
  assert.equal(isVercel({ VERCEL: '0' } as any), false);
  assert.equal(isHosted({ HOSTED: 'true' } as any), true);
  // WEB_URL: https origin only (http tolerated for localhost); never a path, credentials, query or another scheme.
  assert.equal(webOrigin({ WEB_URL: 'https://cabinet.example.com' } as any), 'https://cabinet.example.com');
  assert.equal(webOrigin({ WEB_URL: 'https://cabinet.example.com/accueil/' } as any), 'https://cabinet.example.com', 'seule l’origine est retenue');
  assert.equal(webOrigin({ WEB_URL: 'http://localhost:3000' } as any), 'http://localhost:3000');
  for (const bad of ['', undefined, 'http://cabinet.example.com', 'ftp://x', 'https://user:pw@x.com', 'https://x.com/?a=1', 'https://x.com/#f', 'pas une url']) assert.equal(webOrigin({ WEB_URL: bad } as any), null, String(bad));
  // CORS: the web origin only when hosted; local origins are added OUTSIDE hosted environments.
  assert.deepEqual(allowedCorsOrigins({ VERCEL: '1', WEB_URL: 'https://cabinet.example.com' } as any), ['https://cabinet.example.com']);
  assert.deepEqual(allowedCorsOrigins({ VERCEL: '1' } as any), [], 'sans WEB_URL : aucune origine (jamais un domaine codé en dur)');
  assert.deepEqual(allowedCorsOrigins({ WEB_URL: 'https://cabinet.example.com' } as any), ['https://cabinet.example.com', 'http://localhost:3000', 'http://127.0.0.1:3000']);
  assert.equal(swaggerEnabled({ VERCEL: '1' } as any), false);
  assert.equal(swaggerEnabled({ HOSTED: 'true', SWAGGER_ENABLED: 'true' } as any), false, 'jamais sur un environnement hébergé');
  assert.equal(swaggerEnabled({} as any), true);
  assert.equal(databasePoolMax({ VERCEL: '1' } as any), 3);
  assert.equal(databasePoolMax({} as any), 10);
  assert.equal(databasePoolMax({ VERCEL: '1', DATABASE_POOL_MAX: '5' } as any), 5);
  for (const bad of ['0', '21', 'abc', '2.5', '-1']) assert.equal(databasePoolMax({ VERCEL: '1', DATABASE_POOL_MAX: bad } as any), 3, bad);
});

test('fichiers de configuration : Node 22, région iad1, start:prod correct, aucun migrate au build, ressources PDF incluses, crons préparés mais inactifs, aucun domaine codé en dur', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.engines.node, '22.x');
  assert.equal(pkg.scripts['start:prod'], 'node dist/src/main');
  assert.ok(existsSync('src/main.ts'));
  for (const script of ['build', 'postinstall']) assert.ok(!/migrate/.test(pkg.scripts[script]), `${script} : aucune migration`);
  assert.equal(pkg.scripts.build, 'prisma generate && nest build');
  const vercel = JSON.parse(read('vercel.json'));
  assert.deepEqual(vercel.regions, ['iad1']);
  assert.ok(!('crons' in vercel), 'les crons ne sont pas activés');
  assert.ok(!/migrate/.test(JSON.stringify(vercel)), 'aucun migrate dans la configuration Vercel');
  assert.match(vercel.functions['src/main.ts'].includeFiles, /node_modules\/pdfkit\/js\/data\/\*\*/);
  assert.match(vercel.functions['src/main.ts'].includeFiles, /src\/assets\/\*\*/);
  assert.ok(existsSync('node_modules/pdfkit/js/data/Helvetica.afm'), 'les polices PDFKit utilisées existent');
  assert.ok(existsSync('src/assets/brand/logo-fond-sombre.png'));
  const crons = JSON.parse(read('deploy/vercel.crons.json'));
  assert.deepEqual(crons.crons.map((c: any) => c.path), ['/api/internal/cron/notifications', '/api/internal/cron/invitations', '/api/internal/cron/maintenance']);
  const main = read('src/main.ts');
  assert.ok(!/velaruim|vercel\.app|localhost/.test(main), 'main.ts : aucun domaine codé en dur');
  assert.ok(main.includes('allowedCorsOrigins()') && main.includes('swaggerEnabled()'));
  const google = read('src/modules/google-calendar/google-calendar.controller.ts');
  assert.ok(!/velaruim|vercel\.app/.test(google) && google.includes('webOrigin()'));
  assert.ok(read('src/prisma/prisma.service.ts').includes('max: databasePoolMax()'));
  assert.ok(!/velaruim|vercel\.app/.test(read('src/modules/auth/invitations/invitation-settings.ts')));
});

// ------------------------------------------------------------------------------------------------ cron endpoints
const context = (authorization?: string) => ({ switchToHttp: () => ({ getRequest: () => ({ headers: authorization === undefined ? {} : { authorization } }) }) }) as any;

test('CRON_SECRET : jamais ouvert par défaut (503), refus sans indice (401), comparaison à temps constant, secret jamais renvoyé', async () => {
  const guard = new CronSecretGuard();
  await withEnv({ CRON_SECRET: undefined }, () => assert.throws(() => guard.canActivate(context(`Bearer ${SECRET}`)), ServiceUnavailableException));
  await withEnv({ CRON_SECRET: 'trop-court' }, () => assert.throws(() => guard.canActivate(context('Bearer trop-court')), ServiceUnavailableException));
  await withEnv({ CRON_SECRET: SECRET }, () => {
    assert.equal(guard.canActivate(context(`Bearer ${SECRET}`)), true);
    for (const header of [undefined, '', 'Bearer', 'Bearer ', SECRET, `Basic ${SECRET}`, `Bearer ${SECRET}x`, `Bearer x${SECRET}`, `bearer ${SECRET}`, `Bearer ${SECRET} extra`, 'Bearer a b']) {
      assert.throws(() => guard.canActivate(context(header)), UnauthorizedException, String(header));
    }
    try { guard.canActivate(context('Bearer faux')); } catch (e: any) { assert.ok(!JSON.stringify(e.getResponse()).includes(SECRET)); }
  });
  assert.ok(read('src/modules/internal/cron-secret.guard.ts').includes('timingSafeEqual'));
});

function cronHarness() {
  const calls = { notifications: 0, invitations: [] as any[], contracts: 0, sanctions: 0 };
  let release: (() => void) | undefined;
  const controller = new InternalCronController(
    { processDue: async () => { calls.notifications += 1; if (release === undefined) return 3; await new Promise<void>((resolve) => { release = resolve; }); return 0; } } as any,
    { run: async (signal: AbortSignal, options: any) => { calls.invitations.push({ aborted: signal.aborted, options }); } } as any,
    { purgeExpiredUserContractUploads: async (age: number) => { calls.contracts += 1; assert.equal(age, 3_600_000); return 2; },
      purgeAbandonedUserPieces: async (age: number) => { assert.equal(age, 24 * 3_600_000); return 4; } } as any,
    { purgeExpiredUploads: async (age: number) => { calls.sanctions += 1; assert.equal(age, 3_600_000); return 1; } } as any,
    {} as any,
  );
  return { controller, calls, hold: () => { release = () => undefined; }, getRelease: () => release };
}

test('endpoints planifiés : publics pour le JWT mais protégés par CRON_SECRET, une seule passe bornée, invitations désactivées sauf activation explicite', async () => {
  const meta = new Reflector();
  assert.equal(meta.get(IS_PUBLIC_KEY, InternalCronController), true);
  assert.deepEqual(Reflect.getMetadata('__guards__', InternalCronController), [CronSecretGuard]);
  assert.equal(Reflect.getMetadata('path', InternalCronController), 'internal/cron');
  const { controller, calls } = cronHarness();
  assert.deepEqual(await controller.notificationsPass(), { processed: 3 });
  assert.equal(calls.notifications, 1, 'une seule passe');
  assert.deepEqual(await controller.maintenancePass(), { contrats: 2, sanctions: 1, pieces: 4 });
  await withEnv({ INVITATION_DELIVERY_WORKER_ENABLED: undefined }, () => assert.throws(() => controller.invitationsPass(), ServiceUnavailableException));
  assert.equal(calls.invitations.length, 0, 'aucune invitation traitée sans activation');
  await withEnv({ INVITATION_DELIVERY_WORKER_ENABLED: 'true' }, async () => {
    assert.deepEqual(await controller.invitationsPass(), { ran: true });
  });
  assert.equal(calls.invitations.length, 1);
  assert.equal(calls.invitations[0].options.once, true);
  const budget = calls.invitations[0].options.deadline - Date.now();
  assert.ok(budget > 0 && budget <= 40_000, `budget borné (${budget} ms)`);
  // Routes: GET (Vercel Cron) and POST (manual), no-store.
  for (const method of ['notificationsPass', 'invitationsPass', 'maintenancePass']) {
    const handler = (InternalCronController.prototype as any)[method];
    assert.deepEqual(Reflect.getMetadata('__headers__', handler)?.map((h: any) => h.name), ['Cache-Control']);
  }
  // Overlap in the same instance is refused (rows are also claimed with leases: another instance cannot take the same ones).
  let resolve!: () => void;
  const slow = new InternalCronController({ processDue: () => new Promise<number>((done) => { resolve = () => done(1); }) } as any, {} as any, {} as any, {} as any, {} as any);
  const first = slow.notificationsPass();
  assert.deepEqual(await slow.notificationsPass(), { skipped: true });
  resolve();
  assert.deepEqual(await first, { processed: 1 });
});

// ------------------------------------------------------------------------------------------------ storage guards
test('zone temporaire privée : jamais signée ni lue ni supprimée par les circuits génériques ; purge bornée aux objets temporaires expirés', async () => {
  const s3 = new S3Service();
  const tmpKey = 'user-contracts-tmp/v1/abc123/00000000-0000-4000-8000-000000000000.pdf';
  for (const call of [() => s3.getUploadUrl(tmpKey, 'application/pdf'), () => s3.getDownloadUrl(tmpKey), () => s3.getViewUrl(tmpKey), () => s3.getDocumentUploadUrl(tmpKey, 'application/pdf', 10), () => s3.getDocumentReadUrl(tmpKey, 'application/pdf', 'a.pdf', true)])
    assert.throws(call, ForbiddenException);
  await assert.rejects(s3.getDocumentObjectInfo(tmpKey), ForbiddenException);
  await assert.rejects(s3.deleteObject(tmpKey), ForbiddenException);
  // The dedicated methods accept only the strict temporary / marker / confirmed key shapes.
  await assert.rejects(s3.readUserContractTmp('user-contracts/v1/abc/00000000-0000-4000-8000-000000000000.pdf', 10), ForbiddenException);
  await assert.rejects(s3.readUserContractTmp('documents/x.pdf', 10), ForbiddenException);
  assert.throws(() => s3.getUserContractUploadUrl('user-contracts/v1/abc/00000000-0000-4000-8000-000000000000.pdf', 100), ForbiddenException);
  await assert.rejects(s3.claimUserContractMarker('user-contracts-tmp/v1/abc/x.pdf'), ForbiddenException);
  await assert.rejects(s3.copyUserContractFromTmp(tmpKey, 'user-contracts-tmp/v1/abc123/11111111-1111-4111-8111-111111111111.pdf'), ForbiddenException);
  // Purge: only expired temporary objects and markers; fresh ones, confirmed contracts and foreign keys are untouched.
  const now = Date.UTC(2026, 11, 2, 12);
  const old = new Date(now - 2 * 3_600_000), fresh = new Date(now - 10 * 60_000);
  const deleted: string[] = [];
  (s3 as any).client = { send: async (command: any) => {
    if (command.constructor.name === 'ListObjectsV2Command') return { Contents: [
      { Key: tmpKey, LastModified: old },
      { Key: 'user-contracts-tmp/v1/abc123/22222222-2222-4222-8222-222222222222.pdf', LastModified: fresh },
      { Key: 'user-contracts-tmp/v1/done/33333333-3333-4333-8333-333333333333', LastModified: old },
      { Key: 'user-contracts/v1/abc123/44444444-4444-4444-8444-444444444444.pdf', LastModified: old },
      { Key: 'user-contracts-tmp/v1/abc123/not-a-uuid.pdf', LastModified: old },
    ], IsTruncated: false };
    deleted.push(command.input.Key); return {};
  } };
  assert.equal(await s3.purgeExpiredUserContractUploads(3_600_000, now), 2);
  assert.deepEqual(deleted.sort(), [tmpKey, 'user-contracts-tmp/v1/done/33333333-3333-4333-8333-333333333333'].sort());
  assert.ok(!deleted.some((key) => key.startsWith('user-contracts/v1/')), 'jamais un contrat confirmé');
});

// ------------------------------------------------------------------------------------------------ sanctions direct upload
const UUID_RE = /[0-9a-f-]{36}$/;
function sanctionsHarness() {
  process.env.JWT_SECRET ??= 'deploy02-test-secret-0123456789-0123456789-0123456789';
  const objects = new Map<string, { bytes: Buffer; mime?: string }>();
  const markers = new Set<string>();
  const presigned: { key: string; mime: string; size: number }[] = [];
  const copies: string[] = [];
  const notFound = () => Object.assign(new Error('nf'), { $metadata: { httpStatusCode: 404 }, name: 'NotFound' });
  const storage: any = {
    async presignUpload(key: string, mime: string, size: number) { presigned.push({ key, mime, size }); return `https://sanctions-upload.test/${key}`; },
    async readTmp(key: string) { const o = objects.get(key); if (!o) throw notFound(); if (o.bytes.length > SANCTION_MAX_FILE) throw new RangeError('big'); return { buffer: o.bytes, size: o.bytes.length, mimeType: o.mime }; },
    async copyFromTmp(tmp: string, final: string) { const o = objects.get(tmp); if (!o) throw notFound(); objects.set(final, { ...o }); copies.push(final); },
    async removeTmp(key: string) { objects.delete(key); },
    async claimMarker(marker: string) { if (markers.has(marker)) return false; markers.add(marker); return true; },
    async read(key: string) { const o = objects.get(key); if (!o) throw new Error('missing'); return o.bytes; },
    async remove(key: string) { objects.delete(key); },
  };
  const recorded: any[] = [];
  const db: any = { user: { findUnique: async () => ({ id: 'avocat', role: 'AVOCAT', active: true }) } };
  // PERM-03.2 — authorization double: principal-like actor (this suite is about the upload flow, not the scoping).
  const authorization = { actor: async () => ({ id: 'avocat', role: 'AVOCAT', isPrincipal: true }), hasGlobal: () => true, holds: () => true, can: () => true, assert: () => undefined } as any;
  const service = new SanctionsService(db, storage, authorization) as any;
  service.signal = async () => ({ id: 'sig1', version: 3, personneId: 'p1' });
  service.save = async () => ({ version: 4 });
  service.history = async () => undefined;
  service.transaction = async (_user: string, work: any) => work({ sanctionPiece: { create: async ({ data }: any) => { const row = { id: 'piece' + (recorded.length + 1), ...data }; recorded.push(row); return row; } } });
  const put = (url: string, bytes: Buffer, mime = 'application/pdf') => {
    const key = url.replace('https://sanctions-upload.test/', '');
    const grant = presigned.find((p) => p.key === key); assert.ok(grant && key.startsWith('sanctions-private/tmp/v1/'));
    if (bytes.length !== grant.size || mime !== grant.mime) throw new Error('refused by the signed PUT');
    if (objects.has(key)) throw new Error('If-None-Match');
    objects.set(key, { bytes, mime });
  };
  return { service, objects, markers, presigned, recorded, copies, put };
}
const sanctionPdf = (extra = '') => Buffer.from(`%PDF-1.7\njustificatif ${extra}\n%%EOF\n`);
const business = { version: 3, motif: 'Dépôt du justificatif officiel', referenceSource: 'Décision DEC-01', mimeType: 'application/pdf' };

test('sanctions : envoi direct — annonce validée, confirmation avec lecture, format réel, usage unique, refus sans enregistrement', async () => {
  const h = sanctionsHarness();
  const bytes = sanctionPdf('a');
  const prepared = await h.service.prepareUpload('avocat', 'sig1', { ...business, taille: bytes.length });
  assert.ok(h.presigned.every((p) => p.key.startsWith('sanctions-private/tmp/v1/') && !p.key.startsWith('sanctions-private/v1/')), 'seule la zone temporaire est écrivable');
  assert.deepEqual(prepared.headers, { 'Content-Type': 'application/pdf', 'If-None-Match': '*' });
  assert.equal(h.recorded.length, 0, 'annonce : rien d’enregistré');
  h.put(prepared.uploadUrl, bytes);
  const result = await h.service.confirmUpload('avocat', 'sig1', { uploadToken: prepared.uploadToken });
  assert.equal(result.version, 4);
  assert.equal(h.recorded.length, 1);
  assert.match(h.recorded[0].storageKey, new RegExp('^sanctions-private/v1/' + UUID_RE.source));
  assert.equal(h.recorded[0].mimeType, 'application/pdf');
  assert.equal(h.recorded[0].taille, bytes.length);
  assert.equal(h.recorded[0].sha256.length, 64);
  assert.equal([...h.objects.keys()].filter((k) => k.includes('/tmp/')).length, 0, 'zone temporaire vidée');
  // Replayed token / reused upload URL: the marker is spent, nothing more is recorded.
  const key = prepared.uploadUrl.replace('https://sanctions-upload.test/', '');
  h.put(prepared.uploadUrl, sanctionPdf('b'.repeat(0)).length === bytes.length ? Buffer.from(bytes.toString().replace('a', 'z')) : bytes);
  assert.equal(await status(h.service.confirmUpload('avocat', 'sig1', { uploadToken: prepared.uploadToken })), 409);
  assert.equal(h.recorded.length, 1);
  assert.equal(h.copies.length, 1);
  h.objects.delete(key);
  // Invalid announcements.
  for (const bad of [{ ...business, taille: 4 }, { ...business, taille: SANCTION_MAX_FILE + 1 }, { ...business, mimeType: 'text/html', taille: 100 }, { ...business, mimeType: 'application/zip', taille: 100 }, { ...business, motif: 'court', taille: 100 }, { ...business, taille: 100, extra: 'x' }])
    assert.equal(await status(h.service.prepareUpload('avocat', 'sig1', bad)), 400, JSON.stringify(bad));
  assert.equal(await status(h.service.prepareUpload('avocat', 'sig1', { ...business, version: 2, taille: 100 })), 409, 'version périmée');
  // Real format: an executable announced as a PDF is refused and removed.
  const exe = Buffer.from('MZ' + 'x'.repeat(200));
  const p2 = await h.service.prepareUpload('avocat', 'sig1', { ...business, taille: exe.length });
  h.put(p2.uploadUrl, exe);
  assert.equal(await status(h.service.confirmUpload('avocat', 'sig1', { uploadToken: p2.uploadToken })), 400);
  assert.equal([...h.objects.keys()].filter((k) => k.includes('/tmp/')).length, 0);
  assert.equal(h.recorded.length, 1);
  // Not uploaded; announced mime different from the stored type; size changed behind the signed PUT.
  const p3 = await h.service.prepareUpload('avocat', 'sig1', { ...business, taille: bytes.length });
  assert.equal(await status(h.service.confirmUpload('avocat', 'sig1', { uploadToken: p3.uploadToken })), 404);
  const p4 = await h.service.prepareUpload('avocat', 'sig1', { ...business, taille: bytes.length });
  h.objects.set(p4.uploadUrl.replace('https://sanctions-upload.test/', ''), { bytes, mime: 'image/png' });
  assert.equal(await status(h.service.confirmUpload('avocat', 'sig1', { uploadToken: p4.uploadToken })), 400, 'type stocké ≠ type annoncé');
  const p5 = await h.service.prepareUpload('avocat', 'sig1', { ...business, taille: bytes.length });
  h.objects.set(p5.uploadUrl.replace('https://sanctions-upload.test/', ''), { bytes: Buffer.concat([bytes, Buffer.from('x')]), mime: 'application/pdf' });
  assert.equal(await status(h.service.confirmUpload('avocat', 'sig1', { uploadToken: p5.uploadToken })), 400, 'taille ≠ annonce');
  // Token bound to the signalement, the actor and the usage.
  const p6 = await h.service.prepareUpload('avocat', 'sig1', { ...business, taille: bytes.length });
  assert.equal(await status(h.service.confirmUpload('avocat', 'sig-autre', { uploadToken: p6.uploadToken })), 403);
  assert.equal(await status(h.service.confirmUpload('avocat', 'sig1', { uploadToken: p6.uploadToken.slice(0, -2) + 'AA' })), 400);
  assert.equal(h.recorded.length, 1, 'aucun refus n’enregistre une pièce');
  assert.equal([...h.objects.keys()].filter((k) => k.startsWith('sanctions-private/v1/')).length, 1);
});

test('sanctions : accès réservé aux avocats actifs pour l’annonce et la confirmation, avant toute signature ou lecture', async () => {
  const h = sanctionsHarness();
  (h.service as any).prisma.user.findUnique = async () => ({ id: 'x', role: 'JURISTE', active: true });
  assert.equal(await status(h.service.prepareUpload('x', 'sig1', { ...business, taille: 100 })), 403);
  assert.equal(await status(h.service.confirmUpload('x', 'sig1', { uploadToken: 'a.b' })), 403);
  assert.equal(await status(h.service.prepareUpload(undefined, 'sig1', { ...business, taille: 100 })), 401);
  assert.equal(h.presigned.length, 0);
  const controller = read('src/modules/sanctions/sanctions.controller.ts');
  assert.ok(!controller.includes('FileInterceptor') && !controller.includes('UploadedFile'), 'plus de dépôt multipart par la fonction');
  assert.ok(controller.includes("':id/pieces/envoi'") && controller.includes("':id/pieces/confirmation'"));
});

test('sanctions : purge des envois abandonnés bornée à la zone temporaire expirée', async () => {
  process.env.SANCTIONS_S3_BUCKET = 'sanctions-test';
  const storage = new SanctionsStorageService();
  const now = Date.UTC(2026, 11, 2, 12), old = new Date(now - 2 * 3_600_000), fresh = new Date(now - 60_000);
  const deleted: string[] = [];
  (storage as any).client = { send: async (command: any) => {
    if (command.constructor.name === 'ListObjectsV2Command') return { Contents: [
      { Key: 'sanctions-private/tmp/v1/00000000-0000-4000-8000-000000000000', LastModified: old },
      { Key: 'sanctions-private/tmp/v1/11111111-1111-4111-8111-111111111111', LastModified: fresh },
      { Key: 'sanctions-private/tmp/v1/done/22222222-2222-4222-8222-222222222222', LastModified: old },
      { Key: 'sanctions-private/v1/33333333-3333-4333-8333-333333333333', LastModified: old },
    ], IsTruncated: false };
    deleted.push(command.input.Key); return {};
  } };
  assert.equal(await storage.purgeExpiredUploads(3_600_000, now), 2);
  assert.ok(!deleted.some((key) => key.startsWith('sanctions-private/v1/')), 'jamais un justificatif confirmé');
  await assert.rejects(storage.readTmp('sanctions-private/v1/33333333-3333-4333-8333-333333333333'), ServiceUnavailableException);
  await assert.rejects((storage as any).presignUpload('sanctions-private/v1/33333333-3333-4333-8333-333333333333', 'application/pdf', 100), ServiceUnavailableException);
});

// ------------------------------------------------------------------------------------------------ workers
test('notifications : après validation, l’envoi est attendu par waitUntil sur Vercel (sinon fire-and-forget local) ; aucun minuteur permanent hébergé', async () => {
  const delivered: string[][] = [];
  const service = Object.create(NotificationEmailService.prototype) as any;
  service.inFlight = new Set();
  service.deliver = async (ids: string[]) => { delivered.push([...ids]); return ids.length; };
  for (const env of [{ VERCEL: undefined, HOSTED: undefined }, { VERCEL: '1', HOSTED: undefined }]) {
    await withEnv(env, async () => {
      delivered.length = 0;
      service.schedule(['n1', 'n2', 'n1']);
      await service.idle();
      assert.deepEqual(delivered, [['n1', 'n2']], `exécutée une fois (${JSON.stringify(env)})`);
    });
  }
  const source = read('src/modules/notifications/notification-email.service.ts');
  assert.ok(source.includes("from '@vercel/functions'") && source.includes('waitUntil(Promise.resolve().then(start))'));
  // The permanent timers of the sweeper are never started on a hosted environment.
  const sweeper = new NotificationEmailSweeper({ processDue: async () => 0 } as any);
  await withEnv({ VERCEL: '1', NOTIFICATIONS_EMAIL_SWEEPER: undefined, NODE_ENV: 'production' }, () => {
    sweeper.onModuleInit();
    assert.equal((sweeper as any).timer, null);
    assert.equal((sweeper as any).first, null);
  });
  await withEnv({ VERCEL: undefined, HOSTED: undefined, NOTIFICATIONS_EMAIL_SWEEPER: undefined, NODE_ENV: 'production' }, () => {
    sweeper.onModuleInit();
    assert.ok((sweeper as any).timer, 'fonctionnement local inchangé');
    sweeper.onModuleDestroy();
  });
  // The invitation worker is never part of the hosted request path: one bounded pass behind the cron secret only.
  const worker = read('src/modules/auth/invitations/invitation-delivery.worker.ts');
  assert.ok(worker.includes('options.deadline === undefined || Date.now() < options.deadline'));
  assert.ok(read('src/modules/auth/invitations/invitation-delivery-worker.main.ts').includes('INVITATION_DELIVERY_WORKER_ENABLED'), 'processus local conservé');
});

test('téléchargements et PDF : une facture de 500 lignes reste très en dessous de la limite de réponse de 4,5 Mo ; contrats par lien signé (aucun octet via la fonction)', async () => {
  const lignes = Array.from({ length: 500 }, (_, i) => ({ description: `Prestation ${i + 1} — analyse détaillée du dossier et rédaction des actes associés`, quantite: 1 + (i % 3), prixUnitaire: 10000 + i, montantExact: ((1 + (i % 3)) * (10000 + i)).toFixed(2) }));
  const pdf = await renderInvoicePdf({
    numero: 'FACT-2026-0001', statut: 'ENVOYEE', dateEmission: new Date(), dateEcheance: new Date(), tauxTVA: 18,
    montantHTExact: '1000.00', montantTVAExact: '180.00', montantTTCExact: '1180.00', lignes, client: { nom: 'Client' }, dossier: { reference: 'D-1' },
  } as any);
  assert.ok(pdf.length < 1_000_000, `PDF de ${pdf.length} octets (limite de réponse : 4,5 Mo)`);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  const contracts = read('src/modules/users/user-contracts.controller.ts');
  assert.ok(!contracts.includes('FileInterceptor') && !contracts.includes('UploadedFile'), 'plus de dépôt multipart par la fonction');
  assert.ok(contracts.includes("':id/contrats/envoi'") && contracts.includes("':id/contrats/confirmation'") && contracts.includes("':id/contrats/:contratId/acces'"));
  const front = read('../velarium_front/src/app/api/utilisateurs/[id]/contrats/[contratId]/route.ts');
  assert.match(front, /status: 302/, 'lecture et téléchargement : redirection vers le lien signé (aucun octet de contrat via la fonction)');
});

test('inventaire : toute variable lue par le code est documentée dans docs/deploy/vercel-environment.md', () => {
  const doc = read('docs/deploy/vercel-environment.md');
  const names = new Set<string>();
  const walk = (dir: string): string[] => {
    const { readdirSync, statSync } = require('node:fs');
    return readdirSync(dir).flatMap((entry: string) => { const full = `${dir}/${entry}`; return statSync(full).isDirectory() ? walk(full) : full.endsWith('.ts') && !full.endsWith('.spec.ts') ? [full] : []; });
  };
  for (const file of walk('src')) {
    const source = read(file);
    for (const match of source.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|env\.([A-Z][A-Z0-9_]{3,})|(?:integer|process\.env)\(?\[?['"]([A-Z][A-Z0-9_]{3,})['"]/g)) names.add(match[1] ?? match[2] ?? match[3]);
    for (const match of source.matchAll(/this\.integer\('([A-Z0-9_]+)'/g)) names.add(match[1]);
    for (const match of source.matchAll(/(?:keyring|activeVersion): '([A-Z0-9_]+)'/g)) names.add(match[1]);
  }
  for (const ignored of ['NODE_ENV', 'PORT', 'VERCEL', 'HOSTED']) names.delete(ignored);
  const missing = [...names].filter((name) => !doc.includes('`' + name + '`'));
  assert.deepEqual(missing, [], `variables non documentées : ${missing.join(', ')}`);
  for (const required of ['AUTH_OTP_KEYRING', 'AUTH_OTP_ACTIVE_KEY_VERSION', 'CRON_SECRET', 'DATABASE_POOL_MAX', 'WEB_URL', 'INVITATION_DELIVERY_KEYRING']) assert.ok(doc.includes('`' + required + '`'), required);
  assert.ok(!/(sk-|xkeysib-|postgres(ql)?:\/\/[^\s`]*@)/i.test(doc), 'aucun secret dans la documentation');
  void BadRequestException; void ConflictException;
});
