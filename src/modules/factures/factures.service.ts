import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { FactureStatut, MoyenOperationCompte, Prisma, TypeLigneFacture } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { CABINET_INFO } from '../../config/cabinet.config';
import { invoiceFilename, renderInvoicePdf, type InvoicePdfInput } from './facture-pdf';
import { CorrectionTauxAffichageDto, CreateFactureDto } from './dto/create-facture.dto';
import { DisplaySetting, displayEquivalent, displaySetting, sameDisplay } from './facture-display-currency';
import { CreatePaiementDto } from './dto/create-paiement.dto';
import { financeReadTransaction, lockTreasuryAccounts, treasuryTransaction } from '../../common/finance/treasury';
import { readWithdrawnImputations, serializeImputationHistory } from '../../common/finance/imputation-history';
import { readInvoiceTree, readInvoiceTrees } from '../../common/finance/billing-tree-read';
import { allocateBillingNumber, billingAmount, lockBillingRows, openingFeeSettlement, openingFeeSettlementLog, readInvoiceBalance, resolveInvoiceStatus, serializeBillingInvoice } from '../../common/finance/billing';
import { assertPaymentMethodAllowed } from '../../common/finance/payment-methods';
import { receiptDisplayFromInvoice } from '../../common/finance/receipt-display';
import { AuthorizationService } from '../../common/authorization/authorization.service';
import { PERMISSIONS, Permission } from '../../common/authorization/permissions';
import { assertSameRequest, idempotentId, normalizedText, requireIdempotencyKey, sameMoney, sameOptionalDate } from '../../common/finance/idempotency';

@Injectable()
export class FacturesService {
  /** PERM-03.4 — central authorization is MANDATORY (fail-closed): no optional injection, no role-based fallback. */
  constructor(private readonly prisma: PrismaService, private readonly activityLog: ActivityLogService,
    private readonly authorization: AuthorizationService) {}

  /**
   * PERM-03.3 — the actor (from the database) and the invoice right on the dossier. Invoices of a dossier the lawyer is not
   * assigned to are never revealed (404 "Facture introuvable").
   */
  private async authorizeInvoice(db: Prisma.TransactionClient | PrismaService, userId: string | undefined, permission: Permission, dossierId: string | null | undefined, hideAsInvoice = true) {
    const actor = await this.authorization.actor(userId, db);
    try { await this.authorization.assertFinanceOnDossier(actor, permission, dossierId, db); }
    catch (error) { if (hideAsInvoice && error instanceof NotFoundException) throw new NotFoundException('Facture introuvable.'); throw error; }
  }

  // FINANCE F04.7.2c — the same BILLING_INVOICE_INCLUDE trees, read in ONE statement (billing-tree-read.ts)
  // instead of one Prisma statement per relation level; serialisation and rules unchanged.
  async findAll(dossierId?: string, userId?: string) {
    let rows = await readInvoiceTrees(this.prisma, dossierId);
    // PERM-03.3 — principal / accountant: every invoice; ordinary lawyer: the invoices of his assigned dossiers only.
    const actor = await this.authorization.actor(userId);
    if (!this.authorization.holds(actor, PERMISSIONS.INVOICE_READ)) throw new ForbiddenException('Action non autorisée.');
    const allowed = await this.authorization.financeDossierIds(actor, PERMISSIONS.INVOICE_READ);
    if (allowed) { const set = new Set(allowed); rows = rows.filter(row => !!row.dossierId && set.has(row.dossierId)); }
    return rows.map(serializeBillingInvoice);
  }

  async findOne(id: string, userId?: string) {
    // FINANCE F04.7.2d — the invoice tree (active imputations included) and the history of the withdrawn
    // imputations come from ONE RepeatableRead snapshot, read sequentially on its transaction client.
    return financeReadTransaction(this.prisma, async tx => {
      const detail = await this.readDetailed(tx, id);
      await this.authorizeInvoice(tx, userId, PERMISSIONS.INVOICE_READ, detail.dossierId);
      return detail;
    });
  }

  /** DEV-07 — the PDF is built from the recorded invoice (same read as the sheet); one document for download and print. */
  async generatePdf(id: string, userId?: string): Promise<{ buffer: Buffer; filename: string }> {
    const invoice = await this.findOne(id, userId);
    const buffer = await renderInvoicePdf(invoice as unknown as InvoicePdfInput);
    return { buffer, filename: invoiceFilename(invoice.numero) };
  }

  /** Detailed invoice (findOne shape), read sequentially on one transaction client. */
  private async readDetailed(tx: Prisma.TransactionClient, id: string) {
    const tree = await readInvoiceTree(tx, id);
    if (!tree) throw new NotFoundException('Facture introuvable.');
    // FINANCE F04.5d — withdrawn imputations: history read separately, never part of the amounts.
    const history = await readWithdrawnImputations(tx, { factureIds: [id] });
    return { ...serializeBillingInvoice(tree), imputationsProvisionRetirees: history.map(serializeImputationHistory),
      correctionsTauxAffichage: await readDisplayRateCorrections(tx, id) };
  }

  private async calculate(tx: Prisma.TransactionClient, dto: CreateFactureDto) {
    const due = new Date(dto.dateEcheance);
    if (!Number.isFinite(due.getTime()) || !dto.lignes?.length) throw new BadRequestException('Échéance et lignes de facture valides requises.');
    const dossier = await tx.dossier.findUnique({ where: { id: dto.dossierId }, include: { fraisOuverture: true } });
    if (!dossier) throw new NotFoundException('Dossier introuvable.');
    const fee = dossier.fraisOuverture;
    const includeFee = !!fee && !fee.factureId && (fee.statut === 'A_PAYER' || fee.statut === 'A_FACTURER');
    if (fee && ((includeFee && fee.mouvementFinanceId) || (fee.statut === 'FACTURE' && !fee.factureId))) {
      throw new BadRequestException('Les frais d’ouverture présentent un rattachement ou un encaissement historique ambigu. Vérifiez-les avant facturation.');
    }
    const lines = dto.lignes.map(line => {
      const quantity = billingAmount(line.quantite);
      if (quantity.greaterThan('99999999.99') || !line.description?.trim()) throw new BadRequestException('Quantité ou description de ligne invalide.');
      const price = billingAmount(line.prixUnitaire, true);
      // Match the existing two-decimal storage of each line; sum those persisted amounts.
      const amount = quantity.times(price).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      if (amount.greaterThan('999999999999.99')) throw new BadRequestException('Montant de ligne hors capacité.');
      return { type: TypeLigneFacture.HONORAIRES as TypeLigneFacture, description: line.description.trim(), quantite: quantity, prixUnitaire: price, montant: amount };
    });
    const honoraires = lines.reduce((total, row) => total.plus(row.montant), new Prisma.Decimal(0));
    const feeAmount = includeFee && fee ? fee.montant : new Prisma.Decimal(0);
    if (!feeAmount.isFinite() || feeAmount.isNegative()) throw new BadRequestException('Montant des frais historiques invalide.');
    if (includeFee) lines.push({ type: TypeLigneFacture.FRAIS_OUVERTURE_DOSSIER, description: "Frais d'ouverture du dossier " + dossier.reference, quantite: new Prisma.Decimal(1), prixUnitaire: feeAmount, montant: feeAmount });
    // Existing positive-amount TVA rule: cent precision, half up; fees remain untaxed.
    const tax = honoraires.times(CABINET_INFO.tauxTVA).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const ht = honoraires.plus(feeAmount), ttc = ht.plus(tax);
    if ([ht, tax, ttc].some(amount => amount.greaterThan('999999999999.99'))) throw new BadRequestException('Total de facture hors capacité.');
    return { dossier, fee, includeFee, due, lines, ht, tax, ttc };
  }

  async preview(dto: CreateFactureDto, userId?: string) {
    const display = displaySetting(dto.deviseAffichage, dto.tauxAffichage);
    return this.prisma.$transaction(async tx => {
      await this.authorizeInvoice(tx, userId, PERMISSIONS.INVOICE_CREATE, dto.dossierId, false);
      const result = await this.calculate(tx, dto);
      return { affichage: display && { indicatif: true, devise: display.devise, taux: display.taux.toFixed(6), montantTTCEquivalent: displayEquivalent(result.ttc, display.taux) },
        montantHT: result.ht.toFixed(2), montantTVA: result.tax.toFixed(2), montantTTC: result.ttc.toFixed(2), tauxTVA: String(CABINET_INFO.tauxTVA),
        fraisOuverture: result.includeFee ? result.fee!.montant.toFixed(2) : '0.00',
        lignes: result.lines.map(row => ({ type: row.type, description: row.description, quantite: row.quantite.toFixed(2), prixUnitaire: row.prixUnitaire.toFixed(2), montant: row.montant.toFixed(2) })) };
    }, { isolationLevel: 'RepeatableRead' });
  }

  /**
   * FINANCE F03 — the invoice id is `invoice-<key>`. A replay returns the invoice (current state)
   * without allocating a number; the author is the one recorded by the FACTURE_CREEE audit entry.
   */
  async create(dto: CreateFactureDto, userId: string, rawKey?: unknown) {
    const id = idempotentId('invoice', requireIdempotencyKey(rawKey));
    const display = displaySetting(dto.deviseAffichage, dto.tauxAffichage);
    return treasuryTransaction(this.prisma, async tx => {
      // PERM-03.3 — decided inside the transaction, before the replay: principal, accountant, or the RESPONSIBLE lawyer of the dossier.
      await this.authorizeInvoice(tx, userId, PERMISSIONS.INVOICE_CREATE, dto.dossierId, false);
      const existing = await tx.facture.findUnique({ where: { id }, include: { lignes: true } });
      if (existing) {
        const author = await tx.activityLog.findFirst({ where: { entityType: 'Facture', entityId: id, action: 'FACTURE_CREEE' }, select: { userId: true, metadata: true } });
        const lines = existing.lignes.filter(line => line.type === TypeLigneFacture.HONORAIRES);
        const requested = dto.lignes ?? [];
        assertSameRequest([
          author?.userId === userId, existing.dossierId === dto.dossierId, existing.note === normalizedText(dto.note),
          sameOptionalDate(existing.dateEcheance, dto.dateEcheance), lines.length === requested.length,
          // Lines are created in request order; compare as multisets to stay independent of read order.
          sameLines(lines, requested),
          // DEV-04.4 — compared with the setting AT CREATION (audit entry), not the current one: a later
          // correction must not turn the replay of the original request into a conflict.
          sameDisplay(creationDisplay(author?.metadata), display),
        ]);
        return serializeBillingInvoice(await this.invoiceTree(tx, id));
      }
      const numero = await allocateBillingNumber(tx, 'FACT', new Date().getUTCFullYear());
      await lockBillingRows(tx, 'dossier', [dto.dossierId]);
      const result = await this.calculate(tx, dto);
      const created = await tx.facture.create({ data: {
        id, numero, statut: result.ttc.greaterThan(0) ? resolveInvoiceStatus('0.00', result.ttc.toFixed(2), result.due) : FactureStatut.ENVOYEE,
        dossierId: result.dossier.id, clientId: result.dossier.clientId, source: 'DOSSIER', sourceLibelle: 'Facture du dossier ' + result.dossier.reference,
        dateEcheance: result.due, montantHT: result.ht, montantTVA: result.tax, montantTTC: result.ttc, tauxTVA: CABINET_INFO.tauxTVA,
        note: dto.note?.trim() || null,
        ...(display && { deviseAffichage: display.devise, tauxAffichage: display.taux, tauxAffichageAt: new Date(), tauxAffichageParId: userId }),
        lignes: { create: result.lines },
      } });
      if (result.includeFee && result.fee) await tx.fraisOuvertureDossier.update({ where: { id: result.fee.id }, data: { statut: 'FACTURE', factureId: created.id } });
      await this.activityLog.log({ userId, action: 'FACTURE_CREEE', entityType: 'Facture', entityId: created.id, dossierId: created.dossierId,
        metadata: { numero, montantHTExact: result.ht.toFixed(2), montantTVAExact: result.tax.toFixed(2), montantTTCExact: result.ttc.toFixed(2), devise: 'XOF',
          montantHT: result.ht.toNumber(), montantTVA: result.tax.toNumber(), montantTTC: result.ttc.toNumber(),
          fraisOuvertureInclus: result.includeFee, montantFraisOuverture: result.includeFee ? result.fee!.montant.toNumber() : 0,
          deviseAffichage: display?.devise ?? null, tauxAffichage: display?.taux.toFixed(6) ?? null } }, tx);
      return serializeBillingInvoice(await this.invoiceTree(tx, created.id));
    }, true);
  }

  /**
   * FINANCE F03 — payment id and cash-movement id are `invoice-payment-<key>`. The replay check runs
   * before the balance check: a retry after success must not be refused as "exceeds the balance".
   */
  async addPaiement(id: string, dto: CreatePaiementDto, userId: string, rawKey?: unknown) {
    const paymentId = idempotentId('invoice-payment', requireIdempotencyKey(rawKey));
    const amount = billingAmount(dto.montant);
    const date = dto.datePaiement ? new Date(dto.datePaiement) : new Date();
    if (!Number.isFinite(date.getTime()) || !dto.moyenPaiement || dto.moyenPaiement === 'CARTE' || dto.moyenPaiement === 'MOBILE_MONEY') throw new BadRequestException('Date ou moyen de paiement invalide.');
    return treasuryTransaction(this.prisma, async tx => {
      // PERM-03.3 — payment on an invoice: principal, accountant, or a lawyer ASSIGNED to the invoice's dossier (inside the transaction).
      const target = await tx.facture.findUnique({ where: { id }, select: { dossierId: true } });
      if (!target) throw new NotFoundException('Facture introuvable.');
      await this.authorizeInvoice(tx, userId, PERMISSIONS.INVOICE_PAYMENT_CREATE, target.dossierId);
      const existing = await tx.paiement.findUnique({ where: { id: paymentId }, include: { mouvementFinance: true } });
      if (existing) {
        assertSameRequest([
          existing.mouvementFinance?.userId === userId, existing.factureId === id, sameMoney(existing.montant, dto.montant),
          existing.mouvementFinance?.caisseId === dto.caisseId, existing.moyenPaiement === dto.moyenPaiement,
          existing.note === normalizedText(dto.note), existing.mouvementFinance?.reference === normalizedText(dto.reference),
          sameOptionalDate(existing.datePaiement, dto.datePaiement),
        ]);
        return serializeBillingInvoice(await this.invoiceTree(tx, id));
      }
      // Global order: accounts, invoices, provisions. Payments never lock a provision after reading another invoice.
      await lockTreasuryAccounts(tx, [dto.caisseId]);
      await lockBillingRows(tx, 'facture', [id]);
      // FINANCE F04.7.2e.1 — the same tree, read after the locks in ONE statement on the transaction client.
      const invoice = await readInvoiceTree(tx, id);
      if (!invoice) throw new NotFoundException('Facture introuvable.');
      const balance = readInvoiceBalance(invoice);
      if (!balance.reglementAutorise || balance.solde === null) throw new BadRequestException('Cette facture ne peut pas recevoir de règlement : brouillon, solde nul ou lecture historique à vérifier.');
      if (amount.greaterThan(balance.solde)) throw new BadRequestException('Le paiement dépasse le reste à payer de la facture.');
      const account = await tx.caisse.findUnique({ where: { id: dto.caisseId } });
      if (!account) throw new NotFoundException('Compte d’encaissement introuvable.');
      if (!account.active || account.devise !== 'XOF') throw new BadRequestException('Le compte doit être actif et en XOF.');
      const method = dto.moyenPaiement as MoyenOperationCompte;
      assertPaymentMethodAllowed(account, method);
      const movement = await tx.mouvementFinance.create({ data: {
        id: paymentId, type: 'ENTREE', montant: amount, categorie: 'PAIEMENT_FACTURE', source: 'PAIEMENT_FACTURE',
        sourceLibelle: 'Paiement de la facture ' + invoice.numero, sourceReference: invoice.numero, tiers: invoice.client.nom,
        description: dto.note?.trim() || 'Paiement de la facture ' + invoice.numero, reference: dto.reference?.trim() || null,
        date, caisseId: account.id, moyenPaiement: method, userId, dossierId: invoice.dossierId,
      } });
      const payment = await tx.paiement.create({ data: { id: paymentId, factureId: id, montant: amount, datePaiement: date, moyenPaiement: method, note: dto.note?.trim() || null, mouvementFinanceId: movement.id } });
      // DEV-05 — one payment = one receipt, in THIS transaction (payment, movement, receipt and log commit together
      // or not at all). Idempotence: the replay returns above; the movement id is deterministic and the receipt's
      // mouvementFinanceId is unique. The display rate is inherited from the invoice (DEV-04.6 rule, invoice locked
      // above) and frozen: the equivalent applies to the amount encashed, never to the invoice total.
      const numeroRecu = await allocateBillingNumber(tx, 'REC', date.getUTCFullYear());
      const receipt = await tx.recuEncaissement.create({ data: {
        numero: numeroRecu, type: 'PAIEMENT_FACTURE', montant: amount, dateEmission: date, recuDe: invoice.client.nom,
        compteLibelle: account.institution ? account.nom + ' - ' + account.institution : account.nom, moyenPaiement: method,
        referencePaiement: dto.reference?.trim() || null, objet: 'Règlement de la facture ' + invoice.numero, note: dto.note?.trim() || null,
        dossierId: invoice.dossierId, mouvementFinanceId: movement.id, createdById: userId, ...(await receiptDisplayFromInvoice(tx, id)),
      } });
      const settled = new Prisma.Decimal(balance.totalRegle!).plus(amount);
      const status = resolveInvoiceStatus(settled.toFixed(2), invoice.montantTTC.toFixed(2), invoice.dateEcheance);
      await tx.facture.update({ where: { id }, data: { statut: status } });
      // FINANCE F04.6.1 (A1) — shared rule: an integrated fee is settled by THIS invoice only with proof; a fee
      // encashed independently (or already paid) is never modified and its date is never overwritten.
      const feeRule = openingFeeSettlement(invoice, { statut: status, totalRegle: settled.toFixed(2) });
      if (feeRule.kind === 'SETTLE') await tx.fraisOuvertureDossier.update({ where: { id: feeRule.id }, data: { statut: 'PAYE', datePaiement: date } });
      await this.activityLog.log({ userId, action: 'PAIEMENT_ENREGISTRE', entityType: 'Facture', entityId: id, dossierId: invoice.dossierId,
        metadata: { numero: invoice.numero, montant: amount.toNumber(), montantExact: amount.toFixed(2), devise: account.devise, dateMetier: date.toISOString(), caisseId: account.id, moyenPaiement: method,
          paiementId: payment.id, mouvementFinanceId: movement.id, recuId: receipt.id, numeroRecu, reference: dto.reference ?? null,
          totalPaiements: new Prisma.Decimal(balance.totalPaiements!).plus(amount).toNumber(),
          totalImputationsProvision: Number(balance.totalImputationsProvision), totalProvisionsLegacy: Number(balance.totalProvisionsLegacy),
          totalProvisions: Number(balance.totalProvisions), totalRegle: settled.toNumber(), solde: invoice.montantTTC.minus(settled).toNumber(),
          fraisOuverture: openingFeeSettlementLog(feeRule) } }, tx);
      return serializeBillingInvoice(await this.invoiceTree(tx, id));
    }, true);
  }

  /**
   * DEV-04.4 — last rate FIXED in the cabinet per display currency (creation or correction, any author),
   * PROPOSED to the user, never imposed. Every rate ever fixed is either a correction's new rate, the current
   * rate of an uncorrected invoice, or the creation rate recorded as "ancien" by the FIRST correction of an
   * invoice (dated at the invoice creation) — so a later withdrawal or replacement never hides it.
   * DEV-04.6 — plus the rate frozen on each receipt at its issue (dated at the receipt creation).
   */
  async derniersTauxAffichage(userId?: string) {
    const actor = await this.authorization.actor(userId);
    if (!this.authorization.holds(actor, PERMISSIONS.INVOICE_CREATE) && !this.authorization.holds(actor, PERMISSIONS.INVOICE_PAYMENT_CREATE)) throw new ForbiddenException('Action non autorisée.');
    const rows = await this.prisma.$queryRaw<{ devise: string; taux: Prisma.Decimal; fixeLe: Date }[]>`
      SELECT DISTINCT ON (t.devise) t.devise, t.taux, t."fixeLe"
      FROM (
        SELECT f."deviseAffichage"::text AS devise, f."tauxAffichage" AS taux, f."tauxAffichageAt" AS "fixeLe", f."id" AS ref
        FROM "Facture" f WHERE f."deviseAffichage" IS NOT NULL
        UNION ALL
        SELECT c."nouvelleDevise"::text, c."nouveauTaux", c."createdAt", c."id"
        FROM "FactureCorrectionTauxAffichage" c WHERE c."nouvelleDevise" IS NOT NULL
        UNION ALL
        -- DEV-04.6 — rates frozen on receipts at issue (manual or inherited) are rates used by the cabinet too.
        SELECT r."deviseAffichage"::text, r."tauxAffichage", r."createdAt", r."id"
        FROM "RecuEncaissement" r WHERE r."deviseAffichage" IS NOT NULL
        UNION ALL
        SELECT c."ancienneDevise"::text, c."ancienTaux", f."createdAt", f."id"
        FROM "FactureCorrectionTauxAffichage" c JOIN "Facture" f ON f."id" = c."factureId"
        WHERE c."ancienneDevise" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM "FactureCorrectionTauxAffichage" p
            WHERE p."factureId" = c."factureId" AND (p."createdAt", p."id") < (c."createdAt", c."id"))
      ) t
      ORDER BY t.devise, t."fixeLe" DESC, t.ref DESC`;
    const latest = (devise: string) => {
      const row = rows.find(item => item.devise === devise);
      return row ? { taux: new Prisma.Decimal(row.taux).toFixed(6), fixeLe: row.fixeLe } : null;
    };
    return { indicatif: true, deviseComptable: 'XOF', EUR: latest('EUR'), USD: latest('USD') };
  }

  /**
   * DEV-04.4 — corrects, adds or withdraws the indicative display currency of an invoice. Atomic: the
   * append-only correction (old / new value, reason, author, date) and the invoice update are written in the
   * same Serializable transaction, after the invoice lock. Id `display-rate-correction-<key>`: a replay returns
   * the invoice without a second correction. No amount, payment, provision, balance or status is touched.
   */
  async corrigerTauxAffichage(id: string, dto: CorrectionTauxAffichageDto, userId: string, rawKey?: unknown) {
    const correctionId = idempotentId('display-rate-correction', requireIdempotencyKey(rawKey));
    if (dto?.deviseAffichage === undefined) throw new BadRequestException('Devise d’affichage requise : EUR, USD, ou null pour la retirer.');
    if (dto.deviseAffichage === null && dto.tauxAffichage !== undefined && dto.tauxAffichage !== null)
      throw new BadRequestException('Le retrait de la devise d’affichage ne comporte pas de taux.');
    const requested: DisplaySetting = dto.deviseAffichage === null ? null : displaySetting(dto.deviseAffichage, dto.tauxAffichage);
    const motif = typeof dto.motif === 'string' ? dto.motif.trim() : '';
    if (motif.length < 5 || motif.length > 500) throw new BadRequestException('Motif de correction requis (5 à 500 caractères).');
    return treasuryTransaction(this.prisma, async tx => {
      const permission = { allowed: this.authorization.can(await this.authorization.actor(userId, tx), PERMISSIONS.FINANCE_RATE_CORRECT) };
      if (!permission.allowed) throw new ForbiddenException('Correction du taux d’affichage réservée au rôle COMPTABLE et au responsable principal.');
      const existing = await tx.factureCorrectionTauxAffichage.findUnique({ where: { id: correctionId } });
      if (existing) {
        assertSameRequest([existing.auteurId === userId, existing.factureId === id, existing.motif === motif,
          sameDisplay({ deviseAffichage: existing.nouvelleDevise, tauxAffichage: existing.nouveauTaux }, requested)]);
        return this.correctionResult(tx, id, correctionId);
      }
      await lockBillingRows(tx, 'facture', [id]);
      const invoice = await tx.facture.findUnique({ where: { id }, select: { id: true, numero: true, dossierId: true, deviseAffichage: true, tauxAffichage: true } });
      if (!invoice) throw new NotFoundException('Facture introuvable.');
      if (sameDisplay(invoice, requested)) throw new BadRequestException('Correction sans effet : la facture a déjà cette devise et ce taux d’affichage.');
      const now = new Date();
      await tx.factureCorrectionTauxAffichage.create({ data: {
        id: correctionId, factureId: id, ancienneDevise: invoice.deviseAffichage, ancienTaux: invoice.tauxAffichage,
        nouvelleDevise: requested?.devise ?? null, nouveauTaux: requested?.taux ?? null, motif, auteurId: userId, createdAt: now,
      } });
      await tx.facture.update({ where: { id }, data: requested
        ? { deviseAffichage: requested.devise, tauxAffichage: requested.taux, tauxAffichageAt: now, tauxAffichageParId: userId }
        : { deviseAffichage: null, tauxAffichage: null, tauxAffichageAt: null, tauxAffichageParId: null } });
      await this.activityLog.log({ userId, action: 'FACTURE_TAUX_AFFICHAGE_CORRIGE', entityType: 'Facture', entityId: id, dossierId: invoice.dossierId,
        metadata: { numero: invoice.numero, correctionId, operation: !invoice.deviseAffichage ? 'AJOUT' : requested ? 'CORRECTION' : 'RETRAIT',
          ancienneDevise: invoice.deviseAffichage, ancienTaux: invoice.tauxAffichage?.toFixed(6) ?? null,
          nouvelleDevise: requested?.devise ?? null, nouveauTaux: requested?.taux.toFixed(6) ?? null } }, tx);
      return this.correctionResult(tx, id, correctionId);
    }, true);
  }

  /**
   * DEV-04.4a — response of a correction and of its replay: the invoice in its CURRENT state (as every Finance
   * replay) plus `correctionTauxAffichage`, the correction identified by the key, so the original call and a replay
   * made after a later correction both describe the same correction unambiguously.
   */
  private async correctionResult(tx: Prisma.TransactionClient, id: string, correctionId: string) {
    const detail = await this.readDetailed(tx, id);
    const correction = detail.correctionsTauxAffichage.find(item => item.id === correctionId);
    if (!correction) throw new NotFoundException('Correction de taux introuvable.');
    return { ...detail, correctionTauxAffichage: correction };
  }

  /**
   * FINANCE F04.7.2e.1 — BILLING_INVOICE_INCLUDE tree of an invoice that exists in this transaction, read in ONE
   * statement on its client (it sees the transaction's own writes); `findUniqueOrThrow({ include })` loaded the
   * sibling relations concurrently on that connection. Same shape (proven identical in F04.7.2c).
   */
  private async invoiceTree(tx: Prisma.TransactionClient, id: string) {
    const tree = await readInvoiceTree(tx, id);
    if (!tree) throw new NotFoundException('Facture introuvable.');
    return tree;
  }
}

/**
 * DEV-04.4 — append-only history of the display-rate corrections of ONE invoice, in ONE statement
 * (author reduced to id and name). Rates as exact text with 6 decimal places.
 */
async function readDisplayRateCorrections(tx: Prisma.TransactionClient, factureId: string) {
  const rows = await tx.$queryRaw<{ id: string; ancienneDevise: string | null; ancienTaux: Prisma.Decimal | null; nouvelleDevise: string | null;
    nouveauTaux: Prisma.Decimal | null; motif: string; createdAt: Date; auteurId: string; auteurName: string }[]>`
    SELECT c."id", c."ancienneDevise"::text AS "ancienneDevise", c."ancienTaux", c."nouvelleDevise"::text AS "nouvelleDevise", c."nouveauTaux",
      c."motif", c."createdAt", u."id" AS "auteurId", u."name" AS "auteurName"
    FROM "FactureCorrectionTauxAffichage" c JOIN "User" u ON u."id" = c."auteurId"
    WHERE c."factureId" = ${factureId}
    ORDER BY c."createdAt", c."id"`;
  const rate = (value: Prisma.Decimal | null) => value === null ? null : new Prisma.Decimal(value).toFixed(6);
  return rows.map(row => ({ id: row.id, ancienneDevise: row.ancienneDevise, ancienTaux: rate(row.ancienTaux), nouvelleDevise: row.nouvelleDevise,
    nouveauTaux: rate(row.nouveauTaux), motif: row.motif, createdAt: row.createdAt, auteur: { id: row.auteurId, name: row.auteurName } }));
}

/** DEV-04.4 — display setting recorded by the FACTURE_CREEE audit entry (absent before DEV-04.4 → XOF only). */
function creationDisplay(metadata: Prisma.JsonValue | undefined): Parameters<typeof sameDisplay>[0] {
  const value = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  const devise = value.deviseAffichage, taux = value.tauxAffichage;
  return { deviseAffichage: devise === 'EUR' || devise === 'USD' ? devise : null,
    tauxAffichage: typeof taux === 'string' ? new Prisma.Decimal(taux) : null };
}

/** Requested lines (as validated by the DTO) against stored HONORAIRES lines, order-independent. */
function sameLines(stored: readonly { description: string; quantite: Prisma.Decimal; prixUnitaire: Prisma.Decimal }[],
  requested: readonly { description: string; quantite: number; prixUnitaire: number }[]): boolean {
  const key = (description: string, quantity: string, price: string) => JSON.stringify([description, quantity, price]);
  const left = stored.map(line => key(line.description, new Prisma.Decimal(line.quantite).toFixed(2), new Prisma.Decimal(line.prixUnitaire).toFixed(2))).sort();
  let right: string[];
  try { right = requested.map(line => key(String(line.description ?? '').trim(), new Prisma.Decimal(String(line.quantite)).toFixed(2), new Prisma.Decimal(String(line.prixUnitaire)).toFixed(2))).sort(); }
  catch { return false; }
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
