import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../../common/s3/s3.service';
import { DOSSIER_REFERENCE_SELECT } from '../../common/dossier-projections';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { Actor, PERMISSIONS, Permission } from '../../common/authorization/permissions';
import { PresignUploadDto } from './dto/presign-upload.dto';
import { CreateDocumentDto } from './dto/create-document.dto';

const DOCUMENT_SELECT = {
  id: true, nom: true, dossierId: true, storageKey: true, taille: true, type: true, visibilite: true,
  uploadedById: true, createdAt: true, deletedAt: true,
  dossier: { select: DOSSIER_REFERENCE_SELECT },
  uploadedBy: { select: { id: true, name: true } },
} satisfies Prisma.DocumentSelect;
type UploadClaim = { userId: string; dossierId: string; key: string; nom: string; type: string; taille: number; expires: number };

@Injectable()
export class DocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly s3: S3Service,
    private readonly activityLog: ActivityLogService,
    private readonly authorization: AuthorizationService,
  ) {}

  /** PERM-03.2 — account, role and principal read from the database; access is decided per dossier (assignment). */
  private actor(userId?: string) { return this.authorization.actor(userId); }

  /** 404 when the dossier does not exist or is outside the actor's scope; 403 when `permission` is not granted on it. */
  private async dossier(actor: Actor, permission: Permission, id: string) {
    return this.authorization.assertOnVisibleDossier(actor, permission, id);
  }

  private validKey(key: string, dossierId: string) {
    const prefix = 'dossiers/' + dossierId + '/';
    if (!key.startsWith(prefix) || !key.slice(prefix.length) || /[\\\u0000-\u001f\u007f]/.test(key) ||
        key.split('/').some(part => part === '.' || part === '..') || key.slice(prefix.length).includes('/')) {
      throw new ForbiddenException('Clé de stockage hors du dossier autorisé.');
    }
  }

  private filename(name: string) {
    if (!name?.trim() || /[/\\\u0000-\u001f\u007f]/.test(name) || name === '.' || name === '..') throw new BadRequestException('Nom de fichier invalide.');
    return name.trim();
  }

  private size(size: number) {
    if (!Number.isSafeInteger(size) || size <= 0) throw new BadRequestException('Taille de fichier invalide.');
    const configured = process.env.DOCUMENT_MAX_FILE_BYTES;
    if (configured) {
      const maximum = Number(configured);
      if (!Number.isSafeInteger(maximum) || maximum <= 0) throw new ServiceUnavailableException('Configuration documentaire indisponible.');
      if (size > maximum) throw new BadRequestException('Le fichier dépasse la limite documentaire configurée.');
    }
  }

  private secret() {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new ServiceUnavailableException('Confirmation d’upload indisponible.');
    return secret;
  }
  private mac(payload: string) { return createHmac('sha256', this.secret()).update('document-upload-v1.' + payload).digest(); }
  private sign(claim: UploadClaim) {
    const payload = Buffer.from(JSON.stringify(claim)).toString('base64url');
    return payload + '.' + this.mac(payload).toString('base64url');
  }
  private claim(token: string): UploadClaim {
    try {
      const [payload, signature, extra] = token.split('.');
      if (!payload || !signature || extra !== undefined) throw new Error();
      const received = Buffer.from(signature, 'base64url'), expected = this.mac(payload);
      if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw new Error();
      const claim = JSON.parse(Buffer.from(payload, 'base64url').toString()) as UploadClaim;
      if (!Number.isFinite(claim.expires) || claim.expires < Date.now()) throw new Error();
      return claim;
    } catch { throw new BadRequestException('Confirmation d’upload invalide ou expirée.'); }
  }

  private async object(key: string) {
    try { return await this.s3.getDocumentObjectInfo(key); }
    catch (error) {
      const status = error && typeof error === 'object' && '$metadata' in error
        ? (error.$metadata as { httpStatusCode?: number }).httpStatusCode : undefined;
      if (status === 404) throw new NotFoundException('Fichier non présent dans le stockage.');
      throw new ServiceUnavailableException('Stockage documentaire momentanément indisponible.');
    }
  }

  async presignUpload(dto: PresignUploadDto, userId?: string) {
    const user = await this.actor(userId); await this.dossier(user, PERMISSIONS.DOCUMENT_UPLOAD, dto.dossierId);
    const nom = this.filename(dto.filename), type = dto.contentType?.trim().toLowerCase();
    this.size(dto.taille);
    if (!type || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(type)) throw new BadRequestException('Type MIME invalide.');
    const storageKey = 'dossiers/' + dto.dossierId + '/' + randomUUID();
    this.validKey(storageKey, dto.dossierId);
    const uploadToken = this.sign({ userId: user.id, dossierId: dto.dossierId, key: storageKey, nom, type, taille: dto.taille, expires: Date.now() + 300_000 });
    return { uploadUrl: await this.s3.getDocumentUploadUrl(storageKey, type, dto.taille), storageKey, uploadToken,
      headers: { 'Content-Type': type, 'If-None-Match': '*' } };
  }

  async findAll(dossierId: string | undefined, userId?: string) {
    const user = await this.actor(userId);
    if (dossierId) await this.dossier(user, PERMISSIONS.DOCUMENT_READ, dossierId);
    const documents = await this.prisma.document.findMany({
      where: {
        ...(dossierId ? { dossierId } : {}), deletedAt: null, NOT: { storageKey: { startsWith: 'sanctions-private/' } },
        dossier: this.authorization.dossierScopeWhere(user, PERMISSIONS.DOCUMENT_READ),
      },
      orderBy: { createdAt: 'desc' }, select: DOCUMENT_SELECT,
    });
    // PERM-05.1 — one query for every dossier of the page; the decision is the registry's, never rebuilt by the client.
    const contexts = await this.authorization.dossierContexts(documents.map(document => document.dossierId));
    return documents.map(document => {
      let canRead = true;
      // Keep legacy metadata visible; never sign an out-of-scope key automatically.
      try { this.validKey(document.storageKey, document.dossierId); } catch { canRead = false; }
      const { storageKey, ...safe } = document;
      const capabilities = this.authorization.documentCapabilities(user, contexts.get(document.dossierId));
      return { ...safe, canRead, canDelete: canRead && capabilities.delete, capabilities: { ...capabilities, download: canRead && capabilities.download } };
    });
  }

  /** A live (not deleted) document the actor may act on with `permission`; anything else is a 404. */
  private async accessible(id: string, userId: string | undefined, permission: Permission, includeDeleted = false) {
    const user = await this.actor(userId);
    const document = await this.prisma.document.findUnique({ where: { id } });
    if (!document || (!includeDeleted && document.deletedAt) || (includeDeleted && !document.deletedAt)) throw new NotFoundException('Document introuvable.');
    // The permission is checked against the CURRENT assignment of the document's dossier, before any signed URL.
    await this.dossier(user, permission, document.dossierId);
    this.validKey(document.storageKey, document.dossierId);
    return { document, user };
  }

  async create(dto: CreateDocumentDto, userId?: string) {
    const user = await this.actor(userId); await this.dossier(user, PERMISSIONS.DOCUMENT_UPLOAD, dto.dossierId);
    const claim = this.claim(dto.uploadToken);
    this.validKey(dto.storageKey, dto.dossierId);
    if (claim.userId !== user.id || claim.dossierId !== dto.dossierId || claim.key !== dto.storageKey ||
        this.filename(dto.nom) !== claim.nom || (dto.taille !== undefined && dto.taille !== claim.taille) ||
        (dto.type !== undefined && dto.type.trim().toLowerCase() !== claim.type)) {
      throw new ForbiddenException('Confirmation ne correspondant pas à cet upload.');
    }
    const object = await this.object(dto.storageKey);
    this.size(claim.taille);
    if (object.taille !== claim.taille || object.type !== claim.type) throw new BadRequestException('Les métadonnées ne correspondent pas au fichier stocké.');
    let document;
    try {
      document = await this.prisma.$transaction(async tx => {
        if (await tx.document.findFirst({ where: { storageKey: dto.storageKey }, select: { id: true } })) throw new ConflictException('Cet upload est déjà enregistré.');
        return tx.document.create({ data: { nom: claim.nom, dossierId: claim.dossierId, storageKey: claim.key,
          taille: object.taille, type: object.type, visibilite: 'INTERNE', uploadedById: user.id }, select: DOCUMENT_SELECT });
      }, { isolationLevel: 'Serializable' });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'P2034') throw new ConflictException('Confirmation simultanée. Rechargez la liste des documents.');
      throw error;
    }
    await this.activityLog.log({ userId: user.id, action: 'DOCUMENT_DEPOSE', entityType: 'Document', entityId: document.id, dossierId: document.dossierId });
    const { storageKey, ...safe } = document;
    return { ...safe, canRead: true, canDelete: true };
  }

  private async readUrl(id: string, userId: string, preview: boolean) {
    const { document, user } = await this.accessible(id, userId, preview ? PERMISSIONS.DOCUMENT_READ : PERMISSIONS.DOCUMENT_DOWNLOAD);
    const object = await this.object(document.storageKey);
    const url = await this.s3.getDocumentReadUrl(document.storageKey, object.type || 'application/octet-stream', this.filename(document.nom), preview);
    await this.prisma.documentConsultation.create({ data: { documentId: id, userId } });
    await this.activityLog.log({ userId: user.id, action: preview ? 'DOCUMENT_CONSULTE' : 'DOCUMENT_TELECHARGE', entityType: 'Document', entityId: id, dossierId: document.dossierId });
    return { url };
  }
  getDownloadUrl(id: string, userId: string) { return this.readUrl(id, userId, false); }
  getViewUrl(id: string, userId: string) { return this.readUrl(id, userId, true); }

  /** Logical deletion (trash): principal or responsible lawyer. The record and the stored object are KEPT. */
  async remove(id: string, userId?: string) {
    const { document, user } = await this.accessible(id, userId, PERMISSIONS.DOCUMENT_DELETE);
    const updated = await this.prisma.document.updateMany({ where: { id, deletedAt: null }, data: { deletedAt: new Date(), deletedById: user.id } });
    if (!updated.count) throw new NotFoundException('Document introuvable.');
    await this.activityLog.log({ userId: user.id, action: 'DOCUMENT_MIS_A_LA_CORBEILLE', entityType: 'Document', entityId: id, dossierId: document.dossierId });
    return { success: true };
  }

  async restore(id: string, userId?: string) {
    const { document, user } = await this.accessible(id, userId, PERMISSIONS.DOCUMENT_RESTORE, true);
    const updated = await this.prisma.document.updateMany({ where: { id, NOT: { deletedAt: null } }, data: { deletedAt: null, deletedById: null } });
    if (!updated.count) throw new NotFoundException('Document introuvable.');
    await this.activityLog.log({ userId: user.id, action: 'DOCUMENT_RESTAURE', entityType: 'Document', entityId: id, dossierId: document.dossierId });
    return { success: true };
  }

  /** Trash listing: principal (all) and responsible lawyers (their dossiers). */
  async findTrash(dossierId: string | undefined, userId?: string) {
    const user = await this.actor(userId);
    if (!this.authorization.holds(user, PERMISSIONS.DOCUMENT_TRASH_READ)) throw new ForbiddenException('Action non autorisée.');
    if (dossierId) await this.dossier(user, PERMISSIONS.DOCUMENT_TRASH_READ, dossierId);
    const documents = await this.prisma.document.findMany({
      where: {
        ...(dossierId ? { dossierId } : {}), NOT: [{ deletedAt: null }, { storageKey: { startsWith: 'sanctions-private/' } }],
        dossier: this.authorization.dossierScopeWhere(user, PERMISSIONS.DOCUMENT_TRASH_READ),
      },
      orderBy: { deletedAt: 'desc' }, select: { ...DOCUMENT_SELECT, deletedById: true },
    });
    const contexts = await this.authorization.dossierContexts(documents.map(document => document.dossierId));
    return documents.map(({ storageKey, ...safe }) => ({ ...safe, capabilities: this.authorization.documentCapabilities(user, contexts.get(safe.dossierId)) }));
  }

  async findFolders(userId?: string) {
    const user = await this.actor(userId);
    const live = { deletedAt: null, NOT: { storageKey: { startsWith: 'sanctions-private/' } } };
    const dossiers = await this.prisma.dossier.findMany({
      where: { AND: [this.authorization.dossierScopeWhere(user, PERMISSIONS.DOCUMENT_READ)], documents: { some: live } },
      select: { ...DOSSIER_REFERENCE_SELECT, _count: { select: { documents: { where: live } } } },
    });
    return dossiers.map(dossier => ({ id: dossier.id, reference: dossier.reference, natureAffaire: dossier.natureAffaire,
      typeDossier: dossier.typeDossier, documentCount: dossier._count.documents }));
  }
}
