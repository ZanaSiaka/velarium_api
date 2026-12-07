import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '../../../../test/helpers/spec';
import { specAuthorization } from '../../../../test/helpers/spec-authorization';
import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { ClientImportController } from './client-import.controller';
import { ClientImportService } from './client-import.service';
import { upload } from './client-import.fixtures';
import { IMPORT_LIMITS } from './client-workbook';


describe('client import HTTP contracts and role guard', () => {
  let app: INestApplication;
  const preview = jest.fn(), confirm = jest.fn();
  // Real permission check of the import service (profile read from the database), driven by the test header.
  let role = 'AVOCAT';
  const db: any = { user: { findUnique: async () => ({ id: 'owner', role, active: true }) } };
  const permissions = new ClientImportService(db, specAuthorization(db));
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ClientImportController],
      providers: [
        { provide: ClientImportService, useValue: { preview, confirm } },
        { provide: APP_GUARD, useValue: { canActivate(context) {
          const req = context.switchToHttp().getRequest();
          if (!req.headers['x-test-role']) throw new UnauthorizedException();
          role = req.headers['x-test-role']; req.user = { id: 'owner', role }; return true;
        } } },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  beforeEach(() => { preview.mockReset().mockResolvedValue({ totals: { valid: 1 } }); confirm.mockReset().mockResolvedValue({ totals: { created: 1 } }); });
  afterAll(async () => { await app.close(); });
  it.each(['preview', 'confirm'])('rejects unauthenticated %s', async (phase) => {
    await request(app.getHttpServer()).post('/api/clients/import/' + phase).expect(401);
    expect(preview).not.toHaveBeenCalled(); expect(confirm).not.toHaveBeenCalled();
  });
  // PERM-03.2 — the profile decision moved from a controller role list to the permission registry, in the service.
  it.each(['JURISTE', 'ARCHIVISTE', 'AVOCAT_STAGIAIRE', 'COLLABORATEUR_ASSOCIE'])('refuses the import permission to %s', async (profile) => {
    preview.mockImplementation(async (_file: unknown, userId: string) => { await permissions.assertPermission(db, userId); return {}; });
    await request(app.getHttpServer()).post('/api/clients/import/preview').set('x-test-role', profile).expect(403);
  });
  it.each(['AVOCAT', 'COMPTABLE', 'SECRETARIAT'])('grants the import permission to %s', async (profile) => {
    preview.mockImplementation(async (_file: unknown, userId: string) => { await permissions.assertPermission(db, userId); return { totals: {} }; });
    await request(app.getHttpServer()).post('/api/clients/import/preview').set('x-test-role', profile).expect(201);
  });
  it('accepts a multipart preview for a lawyer', async () => {
    await request(app.getHttpServer()).post('/api/clients/import/preview').set('x-test-role', 'AVOCAT').attach('file', upload([['PARTICULIER', 'Alice']]).buffer, 'clients.xlsx').expect(201);
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ originalname: 'clients.xlsx' }), 'owner');
  });
  it('rejects oversized uploads at the interceptor', async () => {
    await request(app.getHttpServer()).post('/api/clients/import/preview').set('x-test-role', 'AVOCAT').attach('file', Buffer.alloc(IMPORT_LIMITS.bytes + 1), 'clients.xlsx').expect(413);
    expect(preview).not.toHaveBeenCalled();
  });
  it('validates explicit confirmation and rejects client-supplied row overrides', async () => {
    await request(app.getHttpServer()).post('/api/clients/import/confirm').set('x-test-role', 'AVOCAT').field('token', 'x'.repeat(30)).field('confirmed', 'false').expect(400);
    await request(app.getHttpServer()).post('/api/clients/import/confirm').set('x-test-role', 'AVOCAT').field('token', 'x'.repeat(30)).field('confirmed', 'true').field('rows', '[]').expect(400);
    expect(confirm).not.toHaveBeenCalled();
  });
  it('accepts only token, explicit confirmation and original workbook', async () => {
    await request(app.getHttpServer()).post('/api/clients/import/confirm').set('x-test-role', 'AVOCAT').field('token', 'x'.repeat(30)).field('confirmed', 'true').attach('file', upload([['PARTICULIER', 'Alice']]).buffer, 'clients.xlsx').expect(201);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ originalname: 'clients.xlsx' }), 'owner', 'x'.repeat(30), 'true');
  });
});
