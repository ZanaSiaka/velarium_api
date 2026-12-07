import { readClientLedger } from '../../common/finance/billing-tree-read';
import { buildLedgerOperations, pageLedger, parseLedgerQuery, type LedgerQuery } from '../../common/finance/client-ledger';
import { readWithdrawnImputations } from '../../common/finance/imputation-history';
import { financeReadTransaction } from '../../common/finance/treasury';
import { sumMoney } from '../../common/finance/financial-read';
import { readDossierFinance } from '../dossiers/dossier-finance-read';
import { normalizePhoneForWrite, phoneForUpdate } from '../../common/phone/phone';
import { DOSSIER_PUBLIC_SELECT } from '../../common/dossier-projections';
import { ClientType } from '../../../generated/prisma/client';
import { validateSync } from 'class-validator';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { PERMISSIONS } from '../../common/authorization/permissions';
import { CreateClientDto } from './dto/create-client.dto';
import { UpdateClientDto } from './dto/update-client.dto';

@Injectable()
export class ClientsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activityLog: ActivityLogService,
    private readonly authorization: AuthorizationService,
  ) { }

  /** PERM-03.2 — rows: global profiles see every client; the others the clients of their assigned dossiers (+ lawyers: own unlinked). */
  async findAll(userId: string) {
    const actor = await this.authorization.actor(userId);
    if (!this.authorization.holds(actor, PERMISSIONS.CLIENT_READ)) throw new ForbiddenException('Action non autorisée.');
    const rows = await this.prisma.client.findMany({
      where: this.authorization.clientScopeWhere(actor, PERMISSIONS.CLIENT_READ),
      orderBy: { createdAt: 'desc' },
      // The count follows the same row scope as the relation below: it never reveals the existence of other dossiers.
      include: { _count: { select: { dossiers: { where: this.authorization.dossierScopeWhere(actor, PERMISSIONS.DOSSIER_READ) } } } },
    });
    // PERM-05.1 — contextual capabilities decided by the registry (two extra queries for the whole page, no N+1).
    const relations = await this.authorization.clientRelations(actor, rows.map(row => row.id));
    return rows.map(row => ({ ...row, capabilities: this.authorization.clientCapabilities(actor, row, relations.get(row.id)) }));
  }

  /** The client (404 when out of scope) with ONLY the dossiers the actor may read. */
  async findOne(id: string, userId: string) {
    const actor = await this.authorization.actor(userId);
    if (!this.authorization.holds(actor, PERMISSIONS.CLIENT_READ)) throw new ForbiddenException('Action non autorisée.');
    const client = await this.prisma.client.findFirst({
      where: { AND: [{ id }, this.authorization.clientScopeWhere(actor, PERMISSIONS.CLIENT_READ)] },
      include: {
        dossiers: {
          where: this.authorization.dossierScopeWhere(actor, PERMISSIONS.DOSSIER_READ),
          orderBy: { createdAt: 'desc' },
          select: { ...DOSSIER_PUBLIC_SELECT, avocatResponsable: { select: { id: true, name: true } } },
        },
      },
    });

    if (!client) {
      throw new NotFoundException('Client introuvable.');
    }

    const relation = (await this.authorization.clientRelations(actor, [client.id])).get(client.id);
    return { ...client, capabilities: this.authorization.clientCapabilities(actor, client, relation) };
  }

  async getLivrePaiements(id: string, rawQuery: LedgerQuery = {}, userId: string) {
    const query = parseLedgerQuery(rawQuery);
    // PERM-03.2 — principal and accountant: every dossier; lawyers: ONLY the dossiers they are assigned to (the totals
    // follow). Anyone else (secretariat included): refused. Finance reads stay otherwise untouched (PERM-03.3).
    const actor = await this.authorization.actor(userId);
    if (!this.authorization.holds(actor, PERMISSIONS.CLIENT_LEDGER_READ)) throw new ForbiddenException('Action non autorisée.');
    let allowedIds: Set<string> | null = null;
    if (!this.authorization.hasGlobal(actor, PERMISSIONS.CLIENT_LEDGER_READ)) {
      const assigned = await this.prisma.dossier.findMany({ where: { clientId: id, AND: [this.authorization.assignedDossierWhere(actor)] }, select: { id: true } });
      if (!assigned.length) throw new NotFoundException('Client introuvable.');
      allowedIds = new Set(assigned.map(row => row.id));
    }
    // FINANCE F04.7.2c — ONE targeted statement (billing-tree-read.ts): exactly the inputs of
    // readDossierFinance and of the operations below, for every dossier of the client (same orders).
    // DEV-08 — the ledger and the withdrawn-imputation history come from ONE snapshot.
    const { ledger, withdrawn } = await financeReadTransaction(this.prisma, async tx => {
      const full = await readClientLedger(tx, id);
      if (!full) throw new NotFoundException('Client introuvable.');
      const read = { ...full, dossiers: full.dossiers.filter(row => !allowedIds || allowedIds.has(row.id)) };
      return { ledger: read, withdrawn: await readWithdrawnImputations(tx, { dossierIds: read.dossiers.map(row => row.id).filter(dossierId => !query.dossierId || dossierId === query.dossierId) }) };
    });
    if (query.dossierId && !ledger.dossiers.some(row => row.id === query.dossierId)) throw new NotFoundException('Dossier introuvable pour ce client.');
    const client = { ...ledger.client, dossiers: ledger.dossiers };
    const ledgers = client.dossiers.map(dossier => readDossierFinance({ ...dossier, client: { id: client.id, nom: client.nom } }));
    const total = (key: keyof (typeof ledgers)[number]['montants']) => sumMoney(ledgers.map(row => row.montants[key]));
    const montants = { totalFacture: total('totalFacture'), totalPaiements: total('totalPaiements'),
      totalProvisions: total('totalProvisionsEncaissees'), totalProvisionsDisponibles: total('totalProvisionsDisponibles'),
      totalProvisionsImputees: total('totalProvisions'),
      totalEncaisse: total('totalEncaisse'), totalEncaisseGlobal: total('totalEncaisseGlobal'),
      solde: total('resteAPayer'), tropPercu: total('tropPercu'), totalBrouillons: total('totalBrouillons') };
    const numeric = (value: string | null) => value === null ? null : Number(value);
    // DEV-08 — consolidated history (all dossiers or the filtered one), paginated on the backend. The summary follows the
    // dossier filter only (never the period or the type): it describes the situation, not the page.
    const inScope = client.dossiers.map((dossier, index) => ({ dossier, consolidation: ledgers[index] })).filter(row => !query.dossierId || row.dossier.id === query.dossierId);
    const scopedTotal = (key: keyof (typeof ledgers)[number]['montants']) => sumMoney(inScope.map(row => row.consolidation.montants[key]));
    const everything = buildLedgerOperations(inScope, withdrawn);
    // DEV-08 — an unknown is never turned into zero. A dossier with no opening-fee record contributes its known encashments
    // only (payments, provisions) and is REPORTED as incomplete; an ambiguous fee makes the figure unavailable (null).
    const withoutFee = inScope.filter(row => row.consolidation.fraisOuverture === null);
    const netEncashment = (row: (typeof ledgers)[number]) => row.fraisOuverture === null ? row.montants.totalEncaisse : row.montants.totalEncaisseGlobal;
    const feeRows = inScope.filter(row => row.consolidation.fraisOuverture !== null);
    const synthese = {
      avertissements: [...new Set(inScope.flatMap(row => row.consolidation.avertissements))].filter(message => !message.startsWith('Frais d’ouverture non enregistrés')),
      portee: query.dossierId ? 'DOSSIER' : 'CLIENT', devise: 'XOF',
      totalFacture: scopedTotal('totalFacture'), totalEncaissementsNets: sumMoney(inScope.map(row => netEncashment(row.consolidation))), resteAPayer: scopedTotal('resteAPayer'),
      provisionsDisponibles: scopedTotal('totalProvisionsDisponibles'), totalPaiements: scopedTotal('totalPaiements'),
      totalProvisionsEncaissees: scopedTotal('totalProvisionsEncaissees'), totalFraisOuvertureEncaisse: feeRows.length === 0 ? null : sumMoney(feeRows.map(row => row.consolidation.montants.totalFraisOuvertureEncaisse)),
      historiqueIncomplet: {
        dossiersSansFraisEnregistres: withoutFee.length,
        operationsAVerifier: everything.filter(row => row.statut === 'A_VERIFIER').length,
        montantsIndisponibles: inScope.filter(row => netEncashment(row.consolidation) === null).length,
      },
      totalImputationsActives: scopedTotal('totalProvisionsImputees'), tropPercu: scopedTotal('tropPercu'),
      // Cancelled operations are listed but excluded from every total above; the amount is given for information.
      totalAnnule: sumMoney(everything.filter(row => row.statut === 'ANNULE').map(row => row.montant)),
    };
    const historique = { ...pageLedger(everything, query), filtres: { dossierId: query.dossierId, du: rawQuery.du || null, au: rawQuery.au || null, type: query.type } };
    return { client: { id: client.id, nom: client.nom, email: client.email, telephone: client.telephone },
      totalFacture: numeric(montants.totalFacture), totalPaiements: numeric(montants.totalPaiements),
      totalProvisions: numeric(montants.totalProvisions), totalEncaisse: numeric(montants.totalEncaisse), solde: numeric(montants.solde),
      tropPercu: numeric(montants.tropPercu), montants, synthese, historique,
      dossiers: client.dossiers.map(row => ({ id: row.id, reference: row.reference })),
      avertissements: [...new Set(ledgers.flatMap(row => row.avertissements))], perimetreFactures: 'HORS_BROUILLONS' };
  }

  async create(dto: CreateClientDto, userId: string) {
    const actor = await this.authorization.actor(userId);
    this.authorization.assert(actor, PERMISSIONS.CLIENT_CREATE);
    const errors = validateSync(Object.assign(new CreateClientDto(), dto));
    if (errors.length > 0) throw new BadRequestException(errors);
    // DEV-10 — new numbers are validated and stored in E.164.
    const telephone = normalizePhoneForWrite(dto.telephone);
    const numeroContribuable = dto.numeroContribuable?.trim() || null;
    if (numeroContribuable && dto.type !== ClientType.ENTREPRISE) {
      throw new BadRequestException('Le numéro contribuable est réservé aux entreprises.');
    }
    const client = await this.prisma.client.create({
      data: {
        type: dto.type,
        numeroContribuable,
        nom: dto.nom,
        email: dto.email || null,
        telephone,
        adresse: dto.adresse || null,
        notes: dto.notes || null,
        // PERM-03.2 — author kept for the "own unlinked client" rule; it grants nothing once a dossier is linked.
        createdById: actor.id,
      },
    });

    await this.activityLog.log({
      userId,
      action: 'CLIENT_CREE',
      entityType: 'Client',
      entityId: client.id,
      metadata: { nom: client.nom },
    });

    return client;
  }

  async update(id: string, dto: UpdateClientDto, userId: string) {
    const errors = validateSync(Object.assign(new UpdateClientDto(), dto));
    if (errors.length > 0) {
      throw new BadRequestException(errors);
    }
    const actor = await this.authorization.actor(userId);
    if (!this.authorization.holds(actor, PERMISSIONS.CLIENT_UPDATE)) throw new ForbiddenException('Action non autorisée.');
    await this.authorization.assertClient(actor, PERMISSIONS.CLIENT_UPDATE, id);
    const current = await this.prisma.client.findUniqueOrThrow({ where: { id } });
    const numeroContribuable = dto.numeroContribuable === undefined
      ? undefined : dto.numeroContribuable?.trim() || null;
    if ((dto.type !== undefined || numeroContribuable !== undefined) &&
        (dto.type ?? current.type) !== ClientType.ENTREPRISE &&
        (numeroContribuable === undefined ? current.numeroContribuable : numeroContribuable)) {
      throw new BadRequestException('Le numéro contribuable est réservé aux entreprises. Effacez-le explicitement pour changer de type.');
    }

    return this.prisma.client.update({
      where: { id },
      data: {
        type: dto.type,
        numeroContribuable,
        nom: dto.nom,
        email: dto.email === undefined ? undefined : dto.email || null,
        // DEV-10 — an unchanged (possibly historical, non-conforming) number is left exactly as stored.
        telephone: phoneForUpdate(dto.telephone, current.telephone),
        adresse: dto.adresse === undefined ? undefined : dto.adresse || null,
        notes: dto.notes === undefined ? undefined : dto.notes || null,
      },
    });
  }
}
