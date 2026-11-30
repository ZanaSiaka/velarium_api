import { escapeHtml, singleLine } from '../../../common/mail/email-text';
import { LOGIN_OTP_POLICY } from './login-otp-policy';

/**
 * DEV-01.3 (D-14) — login verification e-mail, HTML + plain text.
 *
 * Content rules: the 6-digit code only (no link, no button, no image, no remote resource, no tracking
 * pixel, no data about dossiers, clients or finances). Institutional TEXT header: no logo is embedded,
 * because no public, reliable logo URL reachable by mail clients exists today (WEB_URL is the
 * application origin, local in development) and inline data-URI images are blocked by Gmail.
 * Every dynamic value is escaped in HTML and stripped of control characters.
 * The rendered content contains the code: hand it to the transport only, never log or persist it.
 */
export const LOGIN_OTP_EMAIL = Object.freeze({
  senderName: 'Cabinet Bah-Leroux',
  firmName: 'Cabinet Bah-Leroux',
  subject: 'Votre code de vérification de connexion',
  title: 'Vérification de sécurité',
  tag: 'velarium-login-otp',
});

const COLORS = Object.freeze({ primary: '#051B6D', accent: '#ED9724', background: '#F4F6FB', card: '#FFFFFF', text: '#0F172A', muted: '#475569', border: '#E2E8F0', codeBackground: '#EEF1F8' });
const FONT = "Arial, 'Helvetica Neue', Helvetica, sans-serif";

export type LoginOtpEmailInput = Readonly<{
  recipientName: string;
  code: string;
  codeExpiresAt: Date;
  now: Date;
  timeZone: string;
}>;
export type RenderedLoginOtpEmail = Readonly<{ subject: string; htmlContent: string; textContent: string; validityMinutes: number }>;

/** Real remaining validity in whole minutes (rounded up, at least 1), never above the policy. */
export function remainingValidityMinutes(codeExpiresAt: Date, now: Date): number {
  const maxMinutes = Math.round(LOGIN_OTP_POLICY.codeTtlMs / 60_000);
  const minutes = Math.ceil((codeExpiresAt.getTime() - now.getTime()) / 60_000);
  return Math.min(maxMinutes, Math.max(1, minutes));
}

const formatTime = (date: Date, timeZone: string) =>
  new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone, timeZoneName: 'short' }).format(date);

export function renderLoginOtpEmail(input: LoginOtpEmailInput): RenderedLoginOtpEmail {
  if (!/^\d{6}$/.test(input.code)) throw new TypeError('Invalid OTP format.');
  const name = singleLine(input.recipientName ?? '').slice(0, 100);
  const minutes = remainingValidityMinutes(input.codeExpiresAt, input.now);
  const until = formatTime(input.codeExpiresAt, input.timeZone);
  const full = minutes * 60_000 >= LOGIN_OTP_POLICY.codeTtlMs;
  const unit = minutes > 1 ? 'minutes' : 'minute';
  const greeting = name ? `Bonjour ${name},` : 'Bonjour,';
  const validity = full
    ? `Ce code est valable pendant ${minutes} ${unit} (jusqu’à ${until}), dans la limite de la durée restante du challenge.`
    : `Ce code est valable pendant ${minutes} ${unit} (jusqu’à ${until}) : il s’agit de la durée restante de votre demande de connexion.`;
  const lines = Object.freeze({
    request: 'Une demande de connexion à votre espace professionnel a été effectuée.',
    instruction: 'Veuillez utiliser le code ci-dessous pour confirmer votre connexion.',
    secrecy: 'Pour votre sécurité, ne communiquez ce code à personne, y compris aux administrateurs de l’application.',
    notYou: 'Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail et contactez le responsable habilité du cabinet.',
    closing: 'Cordialement,',
    automatic: 'Message automatique de sécurité. Merci de ne pas répondre à cet e-mail.',
  });

  const textContent = [
    LOGIN_OTP_EMAIL.firmName,
    LOGIN_OTP_EMAIL.title,
    '',
    greeting,
    '',
    lines.request,
    '',
    lines.instruction,
    '',
    `    ${input.code}`,
    '',
    validity,
    '',
    lines.secrecy,
    '',
    lines.notYou,
    '',
    lines.closing,
    '',
    LOGIN_OTP_EMAIL.firmName,
    '',
    '—',
    lines.automatic,
    '',
  ].join('\n');

  const e = {
    greeting: escapeHtml(greeting), validity: escapeHtml(validity), code: escapeHtml(input.code),
    firm: escapeHtml(LOGIN_OTP_EMAIL.firmName), title: escapeHtml(LOGIN_OTP_EMAIL.title),
    preheader: escapeHtml(`Code de vérification de connexion — valable ${minutes} ${unit}.`),
  };
  const p = (text: string, extra = '') =>
    `<p style="margin:0 0 16px 0;font-family:${FONT};font-size:15px;line-height:24px;color:${COLORS.text};${extra}">${text}</p>`;

  const htmlContent = `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no">
<title>${e.title}</title>
</head>
<body style="margin:0;padding:0;background-color:${COLORS.background};">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${COLORS.background};">${e.preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${COLORS.background}" style="background-color:${COLORS.background};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;">
<tr><td bgcolor="${COLORS.primary}" style="background-color:${COLORS.primary};padding:20px 28px;border-radius:8px 8px 0 0;">
<p style="margin:0;font-family:${FONT};font-size:18px;line-height:24px;font-weight:bold;color:#FFFFFF;letter-spacing:0.5px;">${e.firm}</p>
</td></tr>
<tr><td bgcolor="${COLORS.accent}" style="background-color:${COLORS.accent};height:4px;line-height:4px;font-size:4px;">&nbsp;</td></tr>
<tr><td bgcolor="${COLORS.card}" style="background-color:${COLORS.card};padding:32px 28px 8px 28px;border-left:1px solid ${COLORS.border};border-right:1px solid ${COLORS.border};">
<h1 style="margin:0 0 20px 0;font-family:${FONT};font-size:22px;line-height:30px;font-weight:bold;color:${COLORS.primary};">${e.title}</h1>
${p(e.greeting)}
${p(escapeHtml(lines.request))}
${p(escapeHtml(lines.instruction))}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px 0;">
<tr><td align="center" bgcolor="${COLORS.codeBackground}" style="background-color:${COLORS.codeBackground};border:1px solid ${COLORS.border};border-left:4px solid ${COLORS.accent};border-radius:6px;padding:18px 12px;">
<p style="margin:0;font-family:'Courier New', Courier, monospace;font-size:34px;line-height:40px;font-weight:bold;letter-spacing:8px;color:${COLORS.primary};-webkit-user-select:all;user-select:all;">${e.code}</p>
</td></tr>
</table>
${p(e.validity, `color:${COLORS.muted};`)}
${p(escapeHtml(lines.secrecy))}
${p(escapeHtml(lines.notYou))}
${p(`${escapeHtml(lines.closing)}<br>${e.firm}`)}
</td></tr>
<tr><td bgcolor="${COLORS.card}" style="background-color:${COLORS.card};padding:8px 28px 24px 28px;border:1px solid ${COLORS.border};border-top:0;border-radius:0 0 8px 8px;">
<p style="margin:0;padding-top:16px;border-top:1px solid ${COLORS.border};font-family:${FONT};font-size:12px;line-height:18px;color:${COLORS.muted};">${escapeHtml(lines.automatic)}</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  return { subject: LOGIN_OTP_EMAIL.subject, htmlContent, textContent, validityMinutes: minutes };
}
