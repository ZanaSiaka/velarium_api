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
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { CreateClientDto } from './dto/create-client.dto';
import { UpdateClientDto } from './dto/update-client.dto';

@Injectable()
export class ClientsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activityLog: ActivityLogService,
  ) { }

  findAll() {
    return this.prisma.client.findMany({
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { dossiers: true } } },
    });
  }

  async findOne(id: string) {
    const client = await this.prisma.client.findUnique({
      where: { id },
      include: {
        dossiers: {
          orderBy: { createdAt: 'desc' },
          select: { ...DOSSIER_PUBLIC_SELECT, avocatResponsable: { select: { id: true, name: true } } },
        },
      },
    });

    if (!client) {
      throw new NotFoundException('Client introuvable.');
    }

    return client;
  }

  async getLivrePaiements(id: string, rawQuery: LedgerQuery = {}) {
    const query = parseLedgerQuery(rawQuery);
    // FINANCE F04.7.2c — ONE targeted statement (billing-tree-read.ts): exactly the inputs of
    // readDossierFinance and of the operations below, for every dossier of the client (same orders).
    // DEV-08 — the ledger and the withdrawn-imputation history come from ONE snapshot.
    const { ledger, withdrawn } = await financeReadTransaction(this.prisma, async tx => {
      const read = await readClientLedger(tx, id);
      if (!read) throw new NotFoundException('Client introuvable.');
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

  async update(id: string, dto: UpdateClientDto) {
    const errors = validateSync(Object.assign(new UpdateClientDto(), dto));
    if (errors.length > 0) {
      throw new BadRequestException(errors);
    }
    const current = await this.findOne(id);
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
