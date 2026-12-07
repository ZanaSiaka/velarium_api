import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../../common/s3/s3.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { assertStoredSize, newUploadId, signUploadClaim, verifyUploadClaim } from '../../common/storage/direct-upload';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { Permission, PERMISSIONS } from '../../common/authorization/permissions';

// DEV-09 — contrats PDF des utilisateurs. Gestion réservée au responsable principal (vérifié en base, aucun accès
// implicite pour un autre rôle). Les fichiers vivent dans un espace de stockage privé réservé (jamais un Document
// ordinaire) ; l'accès se fait uniquement par lien signé temporaire. Ajout seulement : aucune suppression.

export const CONTRACT_MAX_BYTES = 10 * 1024 * 1024;
export const CONTRACT_MIN_BYTES = 64;
export const CONTRACT_TITLE_MIN = 3;
export const CONTRACT_TITLE_MAX = 150;

export type ContractUpload = { buffer: Buffer; size: number; mimetype?: string; originalname?: string };

/** The REAL format is checked on the bytes: PDF header near the start and end-of-file marker near the end. */
export function assertRealPdf(file: ContractUpload | undefined): asserts file is ContractUpload {
  if (!file?.buffer?.length) throw new BadRequestException('Aucun fichier reçu.');
  if (file.buffer.length > CONTRACT_MAX_BYTES) throw new BadRequestException('Le fichier dépasse la taille maximale de 10 Mo.');
  if (file.buffer.length < CONTRACT_MIN_BYTES) throw new BadRequestException('Le fichier est vide ou trop petit pour être un contrat PDF.');
  const head = file.buffer.subarray(0, 1024).toString('latin1');
  const tail = file.buffer.subarray(Math.max(0, file.buffer.length - 2048)).toString('latin1');
  if (!/%PDF-1\.\d|%PDF-2\.\d/.test(head) || head.indexOf('%PDF-') > 1023) throw new BadRequestException('Le fichier n’est pas un PDF valide.');
  if (!tail.includes('%%EOF')) throw new BadRequestException('Le fichier PDF est incomplet ou corrompu.');
}

export function cleanContractTitle(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestException('L’intitulé du contrat est obligatoire.');
  const title = value.normalize('NFC').replace(/\s+/g, ' ').trim();
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f<>]/.test(title)) throw new BadRequestException('L’intitulé contient des caractères non autorisés.');
  if (title.length < CONTRACT_TITLE_MIN || title.length > CONTRACT_TITLE_MAX) throw new BadRequestException(`L’intitulé doit contenir entre ${CONTRACT_TITLE_MIN} et ${CONTRACT_TITLE_MAX} caractères.`);
  return title;
}

/** Display name only (the storage key never contains it). */
export function displayFilename(title: string): string {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'contrat';
  return `${base}.pdf`;
}

const PUBLIC_SELECT = {
  id: true, intitule: true, nomFichier: true, taille: true, createdAt: true,
  createdBy: { select: { id: true, name: true } },
} satisfies Prisma.ContratUtilisateurDocumentSelect;

@Injectable()
export class UserContractsService {
  private readonly logger = new Logger(UserContractsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3: S3Service,
    private readonly activityLog: ActivityLogService,
    private readonly authorization: AuthorizationService,
  ) {}

  /**
   * PERM-03.4 — decision FIRST, from the database, before anything about the target is revealed. Reading (list, view,
   * download) belongs to the principal and to the person concerned (OWN); adding belongs to the principal only. Update and
   * delete are absolute prohibitions (no route, no permission: nobody holds them, the principal included). A refusal is
   * journalised without any confidential detail.
   */
  private async authorize(actorId: string | undefined, userId: string, permission: Permission = PERMISSIONS.USER_CONTRACT_READ, operation = 'lecture') {
    const actor = await this.authorization.actor(actorId);
    if (!this.authorization.can(actor, permission, { ownerId: userId })) {
      await this.activityLog.log({ userId: actor.id, action: 'ACCES_REFUSE', entityType: 'ContratUtilisateurDocument', entityId: userId, metadata: { operation } })
        .catch(() => this.logger.warn('Refus d’accès aux contrats non journalisé.'));
      throw new ForbiddenException('Action non autorisée.');
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new NotFoundException('Utilisateur introuvable.');
  }

  async list(actorId: string | undefined, userId: string) {
    await this.authorize(actorId, userId);
    return this.prisma.contratUtilisateurDocument.findMany({ where: { userId }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], select: PUBLIC_SELECT });
  }

  /** Buffered upload (local tools and tests). The hosted application uses prepareUpload / confirmUpload. */
  async upload(actorId: string | undefined, userId: string, input: { intitule?: unknown }, file: ContractUpload | undefined) {
    await this.authorize(actorId, userId, PERMISSIONS.USER_CONTRACT_CREATE, 'ajout');
    const intitule = cleanContractTitle(input?.intitule);
    assertRealPdf(file);
    const key = `user-contracts/v1/${userId}/${randomUUID()}.pdf`;
    return this.register(actorId!, userId, intitule, file.buffer, key, async () => {
      try { await this.s3.putUserContract(key, file.buffer); }
      catch { throw new ServiceUnavailableException('Stockage des contrats momentanément indisponible.'); }
    });
  }

  /**
   * DEPLOY-02 step 1 — the principal announces a contract (title, size). The server fixes everything that matters
   * (owner, title, size, temporary key, one-time marker) in a signed claim and returns a short signed PUT URL of the
   * TEMPORARY object only. Nothing is recorded yet.
   */
  async prepareUpload(actorId: string | undefined, userId: string, input: { intitule?: unknown; taille?: unknown }) {
    await this.authorize(actorId, userId, PERMISSIONS.USER_CONTRACT_CREATE, 'ajout');
    const intitule = cleanContractTitle(input?.intitule);
    const taille = input?.taille;
    if (typeof taille !== 'number' || !Number.isSafeInteger(taille) || taille < CONTRACT_MIN_BYTES || taille > CONTRACT_MAX_BYTES) {
      throw new BadRequestException(typeof taille === 'number' && taille > CONTRACT_MAX_BYTES ? 'Le fichier dépasse la taille maximale de 10 Mo.' : 'Taille de fichier invalide.');
    }
    const id = newUploadId();
    const key = `user-contracts-tmp/v1/${userId}/${id}.pdf`;
    const marker = `user-contracts-tmp/v1/done/${id}`;
    let uploadUrl: string;
    try { uploadUrl = await this.s3.getUserContractUploadUrl(key, taille); }
    catch { throw new ServiceUnavailableException('Stockage des contrats momentanément indisponible.'); }
    const uploadToken = signUploadClaim({ purpose: 'user-contract', actorId: actorId!, subjectId: userId, key, marker, mime: 'application/pdf', size: taille, data: { intitule } });
    return { uploadUrl, uploadToken, headers: { 'Content-Type': 'application/pdf', 'If-None-Match': '*' }, expiresIn: 300, tailleMax: CONTRACT_MAX_BYTES };
  }

  /**
   * DEPLOY-02 step 2 — the server reads the temporary object back (size, REAL PDF content, SHA-256, duplicate), consumes
   * the one-time marker, copies the object to its confirmed key and records it (append-only, journalised). An invalid,
   * abandoned or replayed upload never reaches a confirmed key.
   */
  async confirmUpload(actorId: string | undefined, userId: string, input: { uploadToken?: unknown }) {
    await this.authorize(actorId, userId, PERMISSIONS.USER_CONTRACT_CREATE, 'ajout');
    const claim = verifyUploadClaim(input?.uploadToken, { purpose: 'user-contract', actorId: actorId!, subjectId: userId });
    const discard = () => this.s3.deleteUserContractTmp(claim.key).catch(() => this.logger.warn(`Envoi temporaire de contrat à purger : ${claim.key}`));
    let stored: { buffer: Buffer; size: number };
    try { stored = await this.s3.readUserContractTmp(claim.key, CONTRACT_MAX_BYTES); }
    catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      if (error instanceof RangeError) { await discard(); throw new BadRequestException('Le fichier dépasse la taille maximale de 10 Mo.'); }
      if (status === 404 || (error as { name?: string })?.name === 'NotFound') throw new NotFoundException('Fichier non reçu : relancez l’envoi.');
      throw new ServiceUnavailableException('Stockage des contrats momentanément indisponible.');
    }
    const file: ContractUpload = { buffer: stored.buffer, size: stored.size };
    try { assertStoredSize(claim, stored.size); assertRealPdf(file); }
    catch (error) { await discard(); throw error; }
    const intitule = cleanContractTitle(claim.data.intitule);
    const hash = createHash('sha256').update(file.buffer).digest('hex');
    if (await this.prisma.contratUtilisateurDocument.findUnique({ where: { userId_empreinteSha256: { userId, empreinteSha256: hash } }, select: { id: true } })) {
      await discard();
      throw new ConflictException('Ce fichier a déjà été importé pour cet utilisateur.');
    }
    // Atomic and one-time: a second confirmation (replayed token, reused upload URL) can neither add nor replace anything.
    let first: boolean;
    try { first = await this.s3.claimUserContractMarker(claim.marker); }
    catch { throw new ServiceUnavailableException('Stockage des contrats momentanément indisponible.'); }
    // Consumed claim: nothing is confirmed. The temporary object is NOT deleted here (the winning confirmation may still be
    // copying it); anything written to the temporary key afterwards is purged by the maintenance cron.
    if (!first) throw new ConflictException('Cet envoi a déjà été confirmé.');
    const key = `user-contracts/v1/${userId}/${randomUUID()}.pdf`;
    try {
      return await this.register(actorId!, userId, intitule, file.buffer, key, async () => {
        try { await this.s3.copyUserContractFromTmp(claim.key, key); }
        catch { throw new ServiceUnavailableException('Stockage des contrats momentanément indisponible.'); }
      });
    } finally { await discard(); }
  }

  /** Records a stored contract (append-only) and journals it; removes the stored object if the recording fails. */
  private async register(actorId: string, userId: string, intitule: string, buffer: Buffer, key: string, place: () => Promise<void>) {
    const hash = createHash('sha256').update(buffer).digest('hex');
    if (await this.prisma.contratUtilisateurDocument.findUnique({ where: { userId_empreinteSha256: { userId, empreinteSha256: hash } }, select: { id: true } })) {
      throw new ConflictException('Ce fichier a déjà été importé pour cet utilisateur.');
    }
    await place();
    try {
      return await this.prisma.$transaction(async tx => {
        const row = await tx.contratUtilisateurDocument.create({
          data: { userId, intitule, nomFichier: displayFilename(intitule), cleStockage: key, taille: buffer.length, empreinteSha256: hash, createdById: actorId },
          select: PUBLIC_SELECT,
        });
        await this.activityLog.log({ userId: actorId, action: 'CONTRAT_UTILISATEUR_AJOUTE', entityType: 'User', entityId: userId,
          metadata: { contratId: row.id, intitule, taille: row.taille } }, tx);
        return row;
      });
    } catch (error) {
      // Never leave an unregistered private object behind; a contract that WAS recorded is never touched.
      await this.s3.discardUncommittedUserContract(key).catch(() => this.logger.warn(`Objet de contrat non enregistré à purger manuellement : ${key}`));
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ConflictException('Ce fichier a déjà été importé pour cet utilisateur.');
      throw error;
    }
  }

  /** Short-lived signed link (5 minutes) for viewing or downloading; the access is journalised. */
  async access(actorId: string | undefined, userId: string, contractId: string, mode: unknown) {
    await this.authorize(actorId, userId);
    if (mode !== 'view' && mode !== 'download') throw new BadRequestException('Mode d’accès invalide.');
    const row = await this.prisma.contratUtilisateurDocument.findFirst({ where: { id: contractId, userId }, select: { id: true, intitule: true, nomFichier: true, cleStockage: true } });
    if (!row) throw new NotFoundException('Contrat introuvable.');
    let url: string;
    try { url = await this.s3.getUserContractReadUrl(row.cleStockage, row.nomFichier, mode === 'view'); }
    catch { throw new ServiceUnavailableException('Contrat momentanément indisponible.'); }
    await this.activityLog.log({ userId: actorId!, action: mode === 'view' ? 'CONTRAT_UTILISATEUR_CONSULTE' : 'CONTRAT_UTILISATEUR_TELECHARGE', entityType: 'User', entityId: userId, metadata: { contratId: row.id } });
    return { url, expiresIn: 300 };
  }
}
