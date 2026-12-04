import { escapeHtml, singleLine } from '../../../common/mail/email-text';
import { PASSWORD_RESET_POLICY } from './password-reset-policy';

/**
 * RESET-02 — the two password e-mails (reset link, change notice), HTML + plain text, in the colours of the
 * login verification e-mail. Institutional TEXT header: no image, no remote resource, no tracking pixel, no
 * data about dossiers, clients or finances. Every dynamic value is escaped in HTML and stripped of control
 * characters. The reset e-mail contains the secret link: hand it to the transport only, never log or persist it.
 */
export const PASSWORD_EMAIL = Object.freeze({
  senderName: 'Cabinet Bah-Leroux',
  firmName: 'Cabinet Bah-Leroux',
  reset: Object.freeze({ subject: 'Réinitialisation de votre mot de passe', title: 'Réinitialisation du mot de passe', tag: 'velarium-password-reset' }),
  changed: Object.freeze({ subject: 'Votre mot de passe a été modifié', title: 'Mot de passe modifié', tag: 'velarium-password-changed' }),
});

const COLORS = Object.freeze({ primary: '#051B6D', accent: '#ED9724', background: '#F4F6FB', card: '#FFFFFF', text: '#0F172A', muted: '#475569', border: '#E2E8F0' });
const FONT = "Arial, 'Helvetica Neue', Helvetica, sans-serif";
const AUTOMATIC = 'Message automatique de sécurité. Merci de ne pas répondre à cet e-mail.';

export type RenderedPasswordEmail = Readonly<{ subject: string; htmlContent: string; textContent: string }>;

const greetingFor = (recipientName: string) => {
  const name = singleLine(recipientName ?? '').slice(0, 100);
  return name ? `Bonjour ${name},` : 'Bonjour,';
};

type Block = Readonly<{ text: string; muted?: boolean }> | Readonly<{ link: string; label: string }>;

function render(subject: string, title: string, preheader: string, greeting: string, blocks: readonly Block[]): RenderedPasswordEmail {
  const textContent = [
    PASSWORD_EMAIL.firmName, title, '', greeting, '',
    ...blocks.flatMap(block => ('link' in block ? [`${block.label} :`, block.link, ''] : [block.text, ''])),
    'Cordialement,', '', PASSWORD_EMAIL.firmName, '', '—', AUTOMATIC, '',
  ].join('\n');

  const p = (html: string, color: string = COLORS.text) =>
    `<p style="margin:0 0 16px 0;font-family:${FONT};font-size:15px;line-height:24px;color:${color};">${html}</p>`;
  const body = blocks.map(block => {
    if (!('link' in block)) return p(escapeHtml(block.text), block.muted ? COLORS.muted : COLORS.text);
    const href = escapeHtml(block.link);
    return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 20px 0;">
<tr><td bgcolor="${COLORS.primary}" style="background-color:${COLORS.primary};border-radius:6px;">
<a href="${href}" style="display:inline-block;padding:14px 26px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:bold;color:#FFFFFF;text-decoration:none;">${escapeHtml(block.label)}</a>
</td></tr>
</table>
${p('Si le bouton ne fonctionne pas, copiez cette adresse dans votre navigateur :', COLORS.muted)}
<p style="margin:0 0 20px 0;font-family:${FONT};font-size:12px;line-height:18px;color:${COLORS.primary};word-break:break-all;">${href}</p>`;
  }).join('\n');

  const htmlContent = `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:${COLORS.background};">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${COLORS.background};">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${COLORS.background}" style="background-color:${COLORS.background};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;">
<tr><td bgcolor="${COLORS.primary}" style="background-color:${COLORS.primary};padding:20px 28px;border-radius:8px 8px 0 0;">
<p style="margin:0;font-family:${FONT};font-size:18px;line-height:24px;font-weight:bold;color:#FFFFFF;letter-spacing:0.5px;">${escapeHtml(PASSWORD_EMAIL.firmName)}</p>
</td></tr>
<tr><td bgcolor="${COLORS.accent}" style="background-color:${COLORS.accent};height:4px;line-height:4px;font-size:4px;">&nbsp;</td></tr>
<tr><td bgcolor="${COLORS.card}" style="background-color:${COLORS.card};padding:32px 28px 8px 28px;border-left:1px solid ${COLORS.border};border-right:1px solid ${COLORS.border};">
<h1 style="margin:0 0 20px 0;font-family:${FONT};font-size:22px;line-height:30px;font-weight:bold;color:${COLORS.primary};">${escapeHtml(title)}</h1>
${p(escapeHtml(greeting))}
${body}
${p(`Cordialement,<br>${escapeHtml(PASSWORD_EMAIL.firmName)}`)}
</td></tr>
<tr><td bgcolor="${COLORS.card}" style="background-color:${COLORS.card};padding:8px 28px 24px 28px;border:1px solid ${COLORS.border};border-top:0;border-radius:0 0 8px 8px;">
<p style="margin:0;padding-top:16px;border-top:1px solid ${COLORS.border};font-family:${FONT};font-size:12px;line-height:18px;color:${COLORS.muted};">${escapeHtml(AUTOMATIC)}</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  return { subject, htmlContent, textContent };
}

export function renderPasswordResetEmail(input: Readonly<{ recipientName: string; link: string }>): RenderedPasswordEmail {
  const minutes = Math.round(PASSWORD_RESET_POLICY.tokenTtlMs / 60_000);
  return render(PASSWORD_EMAIL.reset.subject, PASSWORD_EMAIL.reset.title, `Lien de réinitialisation — valable ${minutes} minutes.`, greetingFor(input.recipientName), [
    { text: 'Une réinitialisation du mot de passe de votre espace professionnel a été demandée.' },
    { link: input.link, label: 'Choisir un nouveau mot de passe' },
    { text: `Ce lien est valable ${minutes} minutes et ne peut être utilisé qu’une seule fois. Une nouvelle demande annule les liens précédents.`, muted: true },
    { text: 'Ne transférez cet e-mail à personne, y compris aux administrateurs de l’application.' },
    { text: 'Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail : votre mot de passe reste inchangé.' },
  ]);
}

export function renderPasswordChangedEmail(input: Readonly<{ recipientName: string; changedAt: Date; timeZone: string }>): RenderedPasswordEmail {
  const when = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone: input.timeZone }).format(input.changedAt);
  return render(PASSWORD_EMAIL.changed.subject, PASSWORD_EMAIL.changed.title, 'Le mot de passe de votre espace professionnel a été modifié.', greetingFor(input.recipientName), [
    { text: `Le mot de passe de votre espace professionnel a été réinitialisé le ${when} (${input.timeZone}).` },
    { text: 'Toutes vos sessions ouvertes ont été fermées. Votre prochaine connexion demandera, comme d’habitude, un code de vérification.' },
    { text: 'Si vous n’êtes pas à l’origine de cette modification, contactez immédiatement le responsable habilité du cabinet.' },
  ]);
}
