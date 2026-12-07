import { TypeNotification } from '../../../generated/prisma/client';
import { escapeHtml, singleLine } from '../../common/mail/email-text';
import { NotificationEmailVariables } from './notification.contracts';

/**
 * DEV-02 — e-mail templates of the notifications, one per TypeNotification (DEV-03 adds its own).
 * Confidentiality rules (enforced by construction): a template only receives the whitelisted,
 * non-confidential variables stored with the notification — NEVER a dossier reference, a client name,
 * a nature of case or a task title. Every dynamic value is stripped of control characters and escaped.
 * Identity: Cabinet Bah-Leroux (same palette and structure as the login e-mail), institutional TEXT
 * header, no remote image, no tracking pixel.
 */
const COLORS = Object.freeze({ primary: '#051B6D', accent: '#ED9724', background: '#F4F6FB', card: '#FFFFFF', text: '#0F172A', muted: '#475569', border: '#E2E8F0' });
const FONT = "Arial, 'Helvetica Neue', Helvetica, sans-serif";

export type NotificationEmailContext = Readonly<{
  firmName: string;
  recipientName: string;
  /** Absolute application URL of the target page, or null when the application origin is unavailable. */
  linkUrl: string | null;
  timeZone: string;
}>;
export type RenderedNotificationEmail = Readonly<{ subject: string; htmlContent: string; textContent: string; tag: string }>;

const PRIORITY_LABELS: Readonly<Record<string, string>> = Object.freeze({ BASSE: 'Basse', NORMALE: 'Normale', HAUTE: 'Haute', URGENTE: 'Urgente' });

const text = (value: unknown, max: number) => (typeof value === 'string' ? singleLine(value).slice(0, max) : '');

function formatDay(value: unknown, timeZone: string): string | null {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone }).format(date);
}

type Layout = Readonly<{ title: string; preheader: string; paragraphs: readonly string[]; details: readonly (readonly [string, string])[]; cta: string | null }>;

/** Shared brand layout: header bar, accent line, title, paragraphs, optional facts and button. */
function layout(context: NotificationEmailContext, content: Layout): { html: string; text: string } {
  const greeting = context.recipientName ? `Bonjour ${context.recipientName},` : 'Bonjour,';
  const closing = 'Cordialement,';
  const automatic = 'Message automatique. Merci de ne pas répondre à cet e-mail.';
  const p = (value: string, extra = '') => `<p style="margin:0 0 16px 0;font-family:${FONT};font-size:15px;line-height:24px;color:${COLORS.text};${extra}">${value}</p>`;
  const facts = content.details.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px 0;border-left:4px solid ${COLORS.accent};background-color:#EEF1F8;">${
      content.details.map(([label, value]) => `<tr><td style="padding:8px 14px;font-family:${FONT};font-size:14px;line-height:22px;color:${COLORS.muted};width:38%;">${escapeHtml(label)}</td><td style="padding:8px 14px;font-family:${FONT};font-size:14px;line-height:22px;color:${COLORS.text};font-weight:bold;">${escapeHtml(value)}</td></tr>`).join('')
    }</table>`
    : '';
  const button = context.linkUrl && content.cta
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px 0;"><tr><td bgcolor="${COLORS.primary}" style="background-color:${COLORS.primary};border-radius:6px;"><a href="${escapeHtml(context.linkUrl)}" style="display:inline-block;padding:12px 22px;font-family:${FONT};font-size:15px;font-weight:bold;color:#FFFFFF;text-decoration:none;">${escapeHtml(content.cta)}</a></td></tr></table>`
    : '';
  const html = `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no">
<title>${escapeHtml(content.title)}</title>
</head>
<body style="margin:0;padding:0;background-color:${COLORS.background};">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${COLORS.background};">${escapeHtml(content.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${COLORS.background}" style="background-color:${COLORS.background};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;">
<tr><td bgcolor="${COLORS.primary}" style="background-color:${COLORS.primary};padding:20px 28px;border-radius:8px 8px 0 0;">
<p style="margin:0;font-family:${FONT};font-size:18px;line-height:24px;font-weight:bold;color:#FFFFFF;letter-spacing:0.5px;">${escapeHtml(context.firmName)}</p>
</td></tr>
<tr><td bgcolor="${COLORS.accent}" style="background-color:${COLORS.accent};height:4px;line-height:4px;font-size:4px;">&nbsp;</td></tr>
<tr><td bgcolor="${COLORS.card}" style="background-color:${COLORS.card};padding:32px 28px 8px 28px;border-left:1px solid ${COLORS.border};border-right:1px solid ${COLORS.border};">
<h1 style="margin:0 0 20px 0;font-family:${FONT};font-size:22px;line-height:30px;font-weight:bold;color:${COLORS.primary};">${escapeHtml(content.title)}</h1>
${p(escapeHtml(greeting))}
${content.paragraphs.map(paragraph => p(escapeHtml(paragraph))).join('\n')}
${facts}
${button}
${p(`${escapeHtml(closing)}<br>${escapeHtml(context.firmName)}`)}
</td></tr>
<tr><td bgcolor="${COLORS.card}" style="background-color:${COLORS.card};padding:8px 28px 24px 28px;border:1px solid ${COLORS.border};border-top:0;border-radius:0 0 8px 8px;">
<p style="margin:0;padding-top:16px;border-top:1px solid ${COLORS.border};font-family:${FONT};font-size:12px;line-height:18px;color:${COLORS.muted};">${escapeHtml(automatic)}</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  const plain = [
    context.firmName, content.title, '', greeting, '', ...content.paragraphs.flatMap(paragraph => [paragraph, '']),
    ...content.details.map(([label, value]) => `${label} : ${value}`), ...(content.details.length ? [''] : []),
    ...(context.linkUrl && content.cta ? [`${content.cta} : ${context.linkUrl}`, ''] : []),
    closing, '', context.firmName, '', '—', automatic, '',
  ].join('\n');
  return { html, text: plain };
}

/** TACHE_ASSIGNEE — variables: assigneurNom, priorite, dateEcheance (ISO or null), reassignation. */
function renderTaskAssigned(variables: NotificationEmailVariables, context: NotificationEmailContext): RenderedNotificationEmail {
  const author = text(variables.assigneurNom, 100) || 'Un collaborateur du cabinet';
  const reassigned = variables.reassignation === true;
  const title = reassigned ? 'Tâche réassignée' : 'Nouvelle tâche assignée';
  const details: [string, string][] = [];
  const priority = PRIORITY_LABELS[text(variables.priorite, 20)];
  if (priority) details.push(['Priorité', priority]);
  const due = formatDay(variables.dateEcheance, context.timeZone);
  if (due) details.push(['Échéance', due]);
  const built = layout(context, {
    title,
    preheader: `${author} vous a ${reassigned ? 'réassigné' : 'assigné'} une tâche.`,
    paragraphs: [
      `${author} vous a ${reassigned ? 'réassigné' : 'assigné'} une ${reassigned ? 'tâche' : 'nouvelle tâche'}.`,
      'Pour des raisons de confidentialité, le détail de la tâche n’est pas repris dans cet e-mail : consultez-le dans votre espace.',
    ],
    details,
    cta: 'Consulter la tâche',
  });
  return { subject: title, htmlContent: built.html, textContent: built.text, tag: 'velarium-notification-tache' };
}

/**
 * DOSSIER_ASSIGNE — variables: assigneurNom, role ('RESPONSABLE' | 'COLLABORATEUR'). Nothing else: no reference,
 * no client, no nature of case, no court (the dossier is only reachable through the authenticated link).
 */
function renderDossierAssigned(variables: NotificationEmailVariables, context: NotificationEmailContext): RenderedNotificationEmail {
  const author = text(variables.assigneurNom, 100) || 'Un collaborateur du cabinet';
  const lead = variables.role === 'RESPONSABLE';
  const title = 'Nouveau dossier assigné';
  const built = layout(context, {
    title,
    preheader: `${author} vous a désigné ${lead ? 'avocat responsable' : 'collaborateur'} d’un dossier.`,
    paragraphs: [
      `${author} vous a désigné ${lead ? 'avocat responsable' : 'collaborateur'} d’un dossier.`,
      'Pour des raisons de confidentialité, le détail du dossier n’est pas repris dans cet e-mail : consultez-le dans votre espace.',
    ],
    details: [['Votre rôle', lead ? 'Avocat responsable' : 'Collaborateur']],
    cta: 'Consulter le dossier',
  });
  return { subject: title, htmlContent: built.html, textContent: built.text, tag: 'velarium-notification-dossier' };
}

const RENDERERS: Readonly<Record<TypeNotification, (variables: NotificationEmailVariables, context: NotificationEmailContext) => RenderedNotificationEmail>> = {
  TACHE_ASSIGNEE: renderTaskAssigned,
  DOSSIER_ASSIGNE: renderDossierAssigned,
  // PERM-03.4 — in-app only: this notification is created WITHOUT an e-mail payload, so this renderer is never reached.
  TACHE_REAFFECTATION_REQUISE: () => { throw new TypeError('This notification type has no e-mail.'); },
};

export function renderNotificationEmail(type: TypeNotification, variables: NotificationEmailVariables, context: NotificationEmailContext): RenderedNotificationEmail {
  const render = RENDERERS[type];
  if (!render) throw new TypeError('No e-mail template for this notification type.');
  return render(variables, { ...context, recipientName: singleLine(context.recipientName ?? '').slice(0, 100) });
}
