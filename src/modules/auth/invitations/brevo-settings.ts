// DEV-01.3 — moved unchanged to src/common/mail/brevo-settings.ts (shared by invitations and login OTP).
// Re-exported here so that existing imports keep working.
export { BREVO_SEND_ENDPOINT, BrevoConfigurationError, BrevoSettings, isSimpleEmail } from '../../../common/mail/brevo-settings';
export type { BrevoConfig } from '../../../common/mail/brevo-settings';
