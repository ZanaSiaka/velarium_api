import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import { CABINET_INFO } from '../../config/cabinet.config';
import { formatFcfa, formatForeign, formatRate, groupedAmount, PDF_GROUP } from '../recus/receipt-format';

// DEV-07 — native PDF of an invoice, built from the recorded (serialised) invoice only: no amount is
// recomputed here, and no firm / tax information is invented (only what the invoice or the firm
// configuration really holds; placeholder references are never printed).

const NAVY = '#051B6D';
const GOLD = '#B8860B';
const INK = '#111827';
const MUTED = '#4b5563';
const LINE = '#d1d5db';

const PAGE = { left: 45, right: 45, top: 40, bottom: 60 };
const WIDTH = 595.28 - PAGE.left - PAGE.right;
const HEADER_BAND = 82;

export type InvoicePdfInput = {
  numero: string;
  statut: string;
  dateEmission: Date | string;
  dateEcheance: Date | string;
  note?: string | null;
  mentionRCCM?: string | null;
  mentionNCC?: string | null;
  tauxTVA: number;
  montantHTExact: string;
  montantTVAExact: string;
  montantTTCExact: string;
  lignes: { description: string; quantite: number; prixUnitaire: number; montantExact: string }[];
  client?: { nom?: string | null; adresse?: string | null; email?: string | null; telephone?: string | null } | null;
  dossier?: { reference?: string | null; intitule?: string | null } | null;
  montants?: { totalRegle?: string | null; solde?: string | null } | null;
  affichage?: { devise: string; taux: string; montantTTCEquivalent: string; mention: string } | null;
};

const STATUS_LABELS: Record<string, string> = {
  BROUILLON: 'Brouillon', ENVOYEE: 'Émise', PARTIELLEMENT_PAYEE: 'Partiellement payée', PAYEE: 'Payée',
  EN_RETARD: 'En retard', ANNULEE: 'Annulée',
};

/** A reference whose serial number is only zeros (« …-B-00000 », « 0000000 A ») is a placeholder: never printed. */
export function isPrintableReference(value: string | null | undefined): value is string {
  const text = value?.trim();
  if (!text) return false;
  const groups = text.match(/\d+/g) ?? [];
  return groups.length > 0 && !groups.some((group) => group.length >= 4 && /^0+$/.test(group));
}

function day(value: Date | string): string {
  return new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Africa/Abidjan' }).format(new Date(value));
}

/** Quantity as « 2 » or « 1,5 » (never a float artefact). */
function quantity(value: number): string {
  return String(Number(value.toFixed(2))).replace('.', ',');
}

function logoBuffer(): Buffer | null {
  const candidates = [
    join(__dirname, '..', '..', 'assets', 'brand', 'logo-fond-sombre.png'),
    join(process.cwd(), 'src', 'assets', 'brand', 'logo-fond-sombre.png'),
    // DEPLOY-02 — bundled function: resources are included next to the working directory (vercel.json includeFiles).
    join(process.cwd(), 'dist', 'src', 'assets', 'brand', 'logo-fond-sombre.png'),
  ];
  const found = candidates.find((path) => existsSync(path));
  return found ? readFileSync(found) : null;
}

export function invoiceFilename(numero: string): string {
  return `Facture-${numero.replace(/[^A-Za-z0-9_-]+/g, '-')}.pdf`;
}

export function renderInvoicePdf(invoice: InvoicePdfInput): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4', bufferPages: true, margins: { top: PAGE.top, bottom: PAGE.bottom, left: PAGE.left, right: PAGE.right },
      info: { Title: `Facture ${invoice.numero}`, Author: CABINET_INFO.nom },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // DEPLOY-02 — the logo is embedded ONCE and referenced on every page (re-embedding it per page made a long invoice exceed
    // the 4.5 MB response limit of a serverless function).
    const logoBytes = logoBuffer();
    const logo = logoBytes ? ((doc as unknown as { openImage(source: Buffer): unknown }).openImage(logoBytes) as Buffer) : null;
    const bottomLimit = () => doc.page.height - PAGE.bottom;

    /** Navy band with the logo (or the firm name) and the invoice number: repeated on every page. */
    const drawHeader = () => {
      doc.save().rect(0, 0, doc.page.width, HEADER_BAND).fill(NAVY).restore();
      doc.save().rect(0, HEADER_BAND, doc.page.width, 3).fill(GOLD).restore();
      if (logo) doc.image(logo, PAGE.left, 12, { height: 58 });
      else doc.font('Helvetica-Bold').fontSize(14).fillColor('#ffffff').text(CABINET_INFO.nom, PAGE.left, 30, { width: 300 });
      doc.font('Helvetica-Bold').fontSize(20).fillColor('#ffffff').text('FACTURE', 300, 18, { width: WIDTH - 255 + PAGE.left, align: 'right' });
      doc.font('Helvetica').fontSize(11).fillColor('#ffffff').text(`N° ${invoice.numero}`, 300, 46, { width: WIDTH - 255 + PAGE.left, align: 'right' });
      doc.fillColor(INK);
      doc.x = PAGE.left;
      doc.y = HEADER_BAND + 22;
    };

    const tableColumns = [
      { key: 'description', label: 'Désignation', x: PAGE.left, w: 238, align: 'left' as const },
      { key: 'quantite', label: 'Qté', x: PAGE.left + 238, w: 48, align: 'right' as const },
      { key: 'prix', label: 'Prix unitaire', x: PAGE.left + 286, w: 104, align: 'right' as const },
      { key: 'montant', label: 'Montant', x: PAGE.left + 390, w: WIDTH - 390, align: 'right' as const },
    ];

    const drawTableHeader = () => {
      const y = doc.y;
      doc.save().rect(PAGE.left, y, WIDTH, 22).fill(NAVY).restore();
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#ffffff');
      for (const column of tableColumns) doc.text(column.label, column.x + 6, y + 7, { width: column.w - 12, align: column.align, lineBreak: false });
      doc.fillColor(INK);
      doc.x = PAGE.left;
      doc.y = y + 22;
    };

    // The header is drawn again on every page added (automatic or explicit).
    let onFirstPage = true;
    doc.on('pageAdded', () => {
      if (onFirstPage) return;
      drawHeader();
      if (inTable) drawTableHeader();
    });
    let inTable = false;
    drawHeader();
    onFirstPage = false;

    const ensure = (height: number) => {
      if (doc.y + height > bottomLimit()) doc.addPage();
    };

    // ---------------------------------------------------------------- firm / client / invoice blocks
    const top = doc.y;
    const colW = (WIDTH - 20) / 2;
    const label = (text: string, x: number, y: number) =>
      doc.font('Helvetica-Bold').fontSize(8).fillColor(GOLD).text(text.toUpperCase(), x, y, { width: colW, characterSpacing: 0.6 });

    label('Cabinet', PAGE.left, top);
    doc.font('Helvetica-Bold').fontSize(11).fillColor(NAVY).text(CABINET_INFO.nom, PAGE.left, top + 13, { width: colW });
    doc.font('Helvetica').fontSize(9).fillColor(MUTED);
    if (isPrintableReference(invoice.mentionRCCM)) doc.text(`RCCM : ${invoice.mentionRCCM}`, PAGE.left, doc.y + 2, { width: colW });
    if (isPrintableReference(invoice.mentionNCC)) doc.text(`NCC : ${invoice.mentionNCC}`, PAGE.left, doc.y + 2, { width: colW });
    const leftEnd = doc.y;

    const clientX = PAGE.left + colW + 20;
    label('Facturé à', clientX, top);
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(invoice.client?.nom ?? '—', clientX, top + 13, { width: colW });
    doc.font('Helvetica').fontSize(9).fillColor(MUTED);
    for (const value of [invoice.client?.adresse, invoice.client?.email, invoice.client?.telephone]) {
      if (value?.trim()) doc.text(value.trim(), clientX, doc.y + 2, { width: colW });
    }
    doc.y = Math.max(leftEnd, doc.y) + 16;

    // Reference band
    const metaY = doc.y;
    doc.save().roundedRect(PAGE.left, metaY, WIDTH, 44, 3).lineWidth(0.8).stroke(LINE).restore();
    const metas: [string, string][] = [
      ['Date d’émission', day(invoice.dateEmission)],
      ['Échéance', day(invoice.dateEcheance)],
      ['Dossier', invoice.dossier?.reference ?? '—'],
      ['Statut', STATUS_LABELS[invoice.statut] ?? invoice.statut],
    ];
    const metaW = WIDTH / metas.length;
    metas.forEach(([name, value], index) => {
      const x = PAGE.left + index * metaW + 10;
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(GOLD).text(name.toUpperCase(), x, metaY + 9, { width: metaW - 14, characterSpacing: 0.5 });
      doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(value, x, metaY + 22, { width: metaW - 14, lineBreak: false, ellipsis: true });
    });
    doc.x = PAGE.left;
    doc.y = metaY + 44 + 18;

    // ---------------------------------------------------------------- lines table (header repeated)
    inTable = true;
    drawTableHeader();
    invoice.lignes.forEach((line, index) => {
      doc.font('Helvetica').fontSize(9.5);
      const height = Math.max(doc.heightOfString(line.description, { width: tableColumns[0].w - 12 }), 11) + 12;
      if (doc.y + height > bottomLimit()) doc.addPage();
      const y = doc.y;
      if (index % 2 === 1) doc.save().rect(PAGE.left, y, WIDTH, height).fill('#f4f6fb').restore();
      doc.fillColor(INK).font('Helvetica').fontSize(9.5);
      doc.text(line.description, tableColumns[0].x + 6, y + 6, { width: tableColumns[0].w - 12 });
      doc.text(quantity(line.quantite), tableColumns[1].x + 6, y + 6, { width: tableColumns[1].w - 12, align: 'right', lineBreak: false });
      doc.text(groupedAmount(toFixed2(line.prixUnitaire), PDF_GROUP) ?? '—', tableColumns[2].x + 6, y + 6, { width: tableColumns[2].w - 12, align: 'right', lineBreak: false });
      doc.text(groupedAmount(line.montantExact, PDF_GROUP) ?? '—', tableColumns[3].x + 6, y + 6, { width: tableColumns[3].w - 12, align: 'right', lineBreak: false });
      doc.save().moveTo(PAGE.left, y + height).lineTo(PAGE.left + WIDTH, y + height).lineWidth(0.5).stroke(LINE).restore();
      doc.x = PAGE.left;
      doc.y = y + height;
    });
    inTable = false;

    // ---------------------------------------------------------------- totals (kept together)
    const totals: [string, string, boolean][] = [
      ['Total HT', formatFcfa(invoice.montantHTExact, PDF_GROUP), false],
      [`TVA (${quantity(invoice.tauxTVA)} %)`, formatFcfa(invoice.montantTVAExact, PDF_GROUP), false],
      ['Total TTC', formatFcfa(invoice.montantTTCExact, PDF_GROUP), true],
    ];
    const settled = invoice.montants?.totalRegle, balance = invoice.montants?.solde;
    const extra: [string, string][] = [];
    if (typeof settled === 'string' && typeof balance === 'string') {
      extra.push(['Déjà réglé', formatFcfa(settled, PDF_GROUP)], ['Solde à payer', formatFcfa(balance, PDF_GROUP)]);
    }
    const display = invoice.affichage;
    const totalsHeight = totals.length * 22 + extra.length * 18 + (display ? 52 : 0) + 30;
    doc.y += 14;
    ensure(totalsHeight);
    const boxX = PAGE.left + WIDTH - 250;
    for (const [name, value, strong] of totals) {
      const y = doc.y;
      if (strong) doc.save().rect(boxX, y - 3, 250, 24).fill(NAVY).restore();
      doc.font(strong ? 'Helvetica-Bold' : 'Helvetica').fontSize(strong ? 11 : 10).fillColor(strong ? '#ffffff' : INK);
      doc.text(name, boxX + 8, y + 2, { width: 110, lineBreak: false });
      doc.text(value, boxX + 110, y + 2, { width: 132, align: 'right', lineBreak: false });
      doc.x = PAGE.left;
      doc.y = y + 22;
    }
    doc.fillColor(INK);
    for (const [name, value] of extra) {
      const y = doc.y;
      doc.font('Helvetica').fontSize(9.5).fillColor(MUTED).text(name, boxX + 8, y + 2, { width: 110, lineBreak: false });
      doc.font('Helvetica-Bold').fillColor(INK).text(value, boxX + 110, y + 2, { width: 132, align: 'right', lineBreak: false });
      doc.x = PAGE.left;
      doc.y = y + 18;
    }

    // Indicative conversion (DEV-04): the FCFA amount is the only one that counts.
    if (display) {
      doc.y += 10;
      const y = doc.y;
      doc.save().roundedRect(boxX - 20, y, 270, 42, 3).lineWidth(0.8).stroke(GOLD).restore();
      doc.font('Helvetica').fontSize(9.5).fillColor(INK).text(
        `Équivalent indicatif : ${formatForeign(display.montantTTCEquivalent, display.devise, PDF_GROUP)} (1 ${display.devise} = ${formatRate(display.taux, PDF_GROUP)} FCFA)`,
        boxX - 12, y + 7, { width: 254, lineBreak: true });
      doc.font('Helvetica-Oblique').fontSize(8.5).fillColor(MUTED).text(display.mention, boxX - 12, y + 28, { width: 254, lineBreak: false });
      doc.fillColor(INK);
      doc.x = PAGE.left;
      doc.y = y + 42;
    }

    if (invoice.note?.trim()) {
      doc.y += 16;
      doc.font('Helvetica').fontSize(9.5);
      ensure(doc.heightOfString(invoice.note.trim(), { width: WIDTH }) + 24);
      doc.font('Helvetica-Bold').fontSize(8).fillColor(GOLD).text('NOTE', PAGE.left, doc.y, { characterSpacing: 0.6 });
      doc.font('Helvetica').fontSize(9.5).fillColor(INK).text(invoice.note.trim(), PAGE.left, doc.y + 3, { width: WIDTH });
    }

    // ---------------------------------------------------------------- footer + pagination on every page
    const range = doc.bufferedPageRange();
    for (let index = 0; index < range.count; index += 1) {
      doc.switchToPage(range.start + index);
      const y = doc.page.height - PAGE.bottom + 24;
      doc.save().moveTo(PAGE.left, y - 8).lineTo(PAGE.left + WIDTH, y - 8).lineWidth(0.6).stroke(GOLD).restore();
      doc.font('Helvetica').fontSize(8).fillColor(MUTED);
      // The bottom margin is disabled for these two lines so that pdfkit never adds a page for them.
      const margin = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.text(`${CABINET_INFO.nom} — Facture ${invoice.numero}`, PAGE.left, y, { width: WIDTH - 90, lineBreak: false });
      doc.text(`Page ${index + 1} / ${range.count}`, PAGE.left + WIDTH - 90, y, { width: 90, align: 'right', lineBreak: false });
      doc.page.margins.bottom = margin;
    }

    doc.end();
  });
}

function toFixed2(value: number): string {
  return value.toFixed(2);
}
