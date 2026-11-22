import { Role } from '../../../../generated/prisma/client';
import { InvitationEmailPayload } from './invitation-contracts';

/** French labels; Record<Role, …> forces an explicit label for every current and future role. */
export const INVITATION_ROLE_LABELS: Readonly<Record<Role, string>> = Object.freeze({
  AVOCAT: 'Avocat', COLLABORATEUR_ASSOCIE: 'Collaborateur associé', AVOCAT_STAGIAIRE: 'Avocat stagiaire',
  JURISTE: 'Juriste', ARCHIVISTE: 'Archiviste', SECRETARIAT: 'Secrétariat', COMPTABLE: 'Comptable',
});

export type RenderedInvitationEmail = Readonly<{ subject: string; htmlContent: string; textContent: string }>;

/** Escapes every dynamic value inserted in HTML text or in a DOUBLE-QUOTED attribute. */
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Strips control characters (incl. CR/LF) from single-line values such as the subject. */
const singleLine = (value: string) => value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

/**
 * AUTH-02.6.6 — no clickable element carries the activation token: the HTML contains no <a>, so the
 * provider's click tracking has nothing to rewrite. The recipient copies the link into the address bar.
 */
export const ACTIVATION_COPY_INSTRUCTION = 'Copiez ce lien et collez-le dans la barre d’adresse de votre navigateur pour activer votre compte.';

const formatDate =(date: Date, timeZone: string) => new Intl.DateTimeFormat('fr-FR', {
  weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone, timeZoneName: 'short',
}).format(date);

/**
 * Builds the single invitation email (link + provisional password in the same message, as decided
 * in AUTH-02.1). No remote image, no tracking content, no link element, no JWT, no permanent password.
 * The returned content contains secrets: hand it to the transport only, never log it.
 */
export function renderInvitationEmail(payload: InvitationEmailPayload, options: Readonly<{ firmName: string; timeZone: string }>): RenderedInvitationEmail {
  const firm = singleLine(options.firmName).slice(0, 120) || 'votre cabinet d’avocats';
  const role = INVITATION_ROLE_LABELS[payload.role];
  if (!role) throw new Error('Unknown invitation role.');
  const linkExpiry = formatDate(payload.expiresAt, options.timeZone);
  const passwordExpiry = formatDate(payload.provisionalExpiresAt, options.timeZone);
  const subject = singleLine(`Invitation à rejoindre l’espace de travail Velarium — ${firm}`);

  const e = {
    firm: escapeHtml(firm), email: escapeHtml(payload.recipientEmail), role: escapeHtml(role),
    url: escapeHtml(payload.activationUrl), password: escapeHtml(payload.provisionalPassword),
    linkExpiry: escapeHtml(linkExpiry), passwordExpiry: escapeHtml(passwordExpiry),
  };

  const textContent = [
    'Velarium',
    '',
    'Bonjour,',
    '',
    `${firm} vous invite à rejoindre son espace de travail sur Velarium, la plateforme de gestion du cabinet.`,
    '',
    `Adresse email professionnelle (identifiant permanent) : ${payload.recipientEmail}`,
    `Rôle attribué : ${role}`,
    '',
    'Lien d’activation :',
    ACTIVATION_COPY_INSTRUCTION,
    payload.activationUrl,
    '',
    `Mot de passe provisoire : ${payload.provisionalPassword}`,
    '',
    `Le lien d’activation expire le ${linkExpiry}.`,
    `Le mot de passe provisoire expire le ${passwordExpiry}.`,
    'Seuls le lien et le mot de passe sont provisoires : votre adresse email professionnelle restera votre identifiant.',
    'Lors de l’activation, vous choisirez votre mot de passe personnel. Le mot de passe provisoire ne permet pas de se connecter.',
    '',
    'Sécurité : si vous n’êtes pas à l’origine de cette demande ou ne connaissez pas ce cabinet, n’utilisez pas ce lien, ne communiquez pas ce mot de passe et supprimez ce message. Velarium ne vous demandera jamais ce mot de passe par téléphone ou par email.',
    '',
    'Cet email a été envoyé automatiquement, merci de ne pas y répondre.',
  ].join('\n');

  const htmlContent = `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1f2933;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f5f7;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:#ffffff;border:1px solid #e1e4e8;border-radius:6px;">
<tr><td style="padding:24px 28px 8px 28px;font-size:20px;font-weight:bold;letter-spacing:0.5px;color:#14213d;">Velarium</td></tr>
<tr><td style="padding:8px 28px 0 28px;font-size:15px;line-height:1.6;">
<p style="margin:0 0 12px 0;">Bonjour,</p>
<p style="margin:0 0 16px 0;"><strong>${e.firm}</strong> vous invite à rejoindre son espace de travail sur Velarium, la plateforme de gestion du cabinet.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px 0;font-size:14px;">
<tr><td style="padding:4px 0;color:#52606d;">Adresse email professionnelle (identifiant permanent)</td></tr>
<tr><td style="padding:0 0 8px 0;font-weight:bold;word-break:break-all;">${e.email}</td></tr>
<tr><td style="padding:4px 0;color:#52606d;">Rôle attribué</td></tr>
<tr><td style="padding:0 0 8px 0;font-weight:bold;">${e.role}</td></tr>
</table>
</td></tr>
<tr><td style="padding:8px 28px 16px 28px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #c9ced6;border-radius:4px;">
<tr><td style="padding:12px 16px 4px 16px;font-size:14px;font-weight:bold;color:#14213d;">Lien d’activation</td></tr>
<tr><td style="padding:0 16px 8px 16px;font-size:13px;line-height:1.5;color:#52606d;">${ACTIVATION_COPY_INSTRUCTION}</td></tr>
<tr><td style="padding:0 16px 12px 16px;font-family:'Courier New',Courier,monospace;font-size:13px;line-height:1.5;word-break:break-all;color:#1f2933;">${e.url}</td></tr>
</table>
</td></tr>
<tr><td style="padding:0 28px 16px 28px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f5f7;border-radius:4px;">
<tr><td style="padding:12px 16px;font-size:14px;color:#52606d;">Mot de passe provisoire</td></tr>
<tr><td style="padding:0 16px 12px 16px;font-family:'Courier New',Courier,monospace;font-size:17px;font-weight:bold;letter-spacing:1px;word-break:break-all;color:#1f2933;">${e.password}</td></tr>
</table>
</td></tr>
<tr><td style="padding:0 28px 16px 28px;font-size:14px;line-height:1.6;">
<p style="margin:0 0 8px 0;">Le lien d’activation expire le <strong>${e.linkExpiry}</strong>.<br>Le mot de passe provisoire expire le <strong>${e.passwordExpiry}</strong>.</p>
<p style="margin:0 0 8px 0;">Seuls le lien et le mot de passe sont provisoires : votre adresse email professionnelle restera votre identifiant. Lors de l’activation, vous choisirez votre mot de passe personnel. Le mot de passe provisoire ne permet pas de se connecter.</p>
</td></tr>
<tr><td style="padding:0 28px 24px 28px;">
<p style="margin:0;padding:12px 16px;border-left:3px solid #b54708;background-color:#fffaeb;font-size:13px;line-height:1.5;color:#1f2933;"><strong>Sécurité :</strong> si vous n’êtes pas à l’origine de cette demande ou ne connaissez pas ce cabinet, n’utilisez pas ce lien, ne communiquez pas ce mot de passe et supprimez ce message. Velarium ne vous demandera jamais ce mot de passe par téléphone ou par email.</p>
</td></tr>
</table>
<p style="max-width:560px;margin:12px auto 0 auto;font-size:12px;color:#7b8794;">Cet email a été envoyé automatiquement, merci de ne pas y répondre.</p>
</td></tr>
</table>
</body>
</html>`;
  return { subject, htmlContent, textContent };
}
