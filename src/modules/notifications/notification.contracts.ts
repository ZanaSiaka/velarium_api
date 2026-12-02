import { createHash } from 'crypto';
import { TypeNotification } from '../../../generated/prisma/client';

/**
 * DEV-02 — reusable notification mechanism (DEV-03 plugs in without changing it):
 *  - a business operation calls `NotificationsService.createInTransaction(tx, …)` INSIDE its own
 *    transaction: the notification exists if and only if the operation is committed;
 *  - the e-mail is an OUTBOX row (same table): sent AFTER the commit by `NotificationEmailService`
 *    (immediate attempt + periodic sweeper), with lease, backoff, retry limit and a deterministic
 *    Brevo idempotency key; a Brevo failure never touches the business operation;
 *  - a new event = one new `TypeNotification` value + one e-mail template in notification-email.templates.ts.
 */

/** Retry policy of the e-mail outbox (minutes after the failed attempt n; attempt 1 is immediate). */
export const NOTIFICATION_EMAIL_POLICY = Object.freeze({
  maxAttempts: 6,
  backoffMinutes: Object.freeze([1, 2, 5, 15, 60, 240]),
  /** Lease of a claimed row: longer than the HTTP timeout cap, so a crashed sender is taken over safely. */
  leaseSeconds: 90,
  /** Brevo ignores a re-used idempotency key for 30 min only (developers.brevo.com, batch e-mails). */
  brevoKeyTtlMinutes: 30,
  /**
   * After an UNCERTAIN result (the request may have been processed), a retry is only safe while the key is still
   * remembered by Brevo: every send happens within this window (5 min margin under the TTL), otherwise ECHEC.
   */
  uncertainRetryWindowMinutes: 25,
  /** Lowers (never raises) BREVO_HTTP_TIMEOUT_MS for notification e-mails. */
  timeoutCapMs: 8000,
  sweepIntervalMs: 60_000,
  firstSweepDelayMs: 15_000,
  batchSize: 20,
});

/** Non-confidential values a template may use (strings, numbers, booleans only). */
export type NotificationEmailVariables = Readonly<Record<string, string | number | boolean | null>>;

export type NewNotification = Readonly<{
  destinataireId: string;
  /** Who triggered the event (null for a system event). */
  auteurId: string | null;
  type: TypeNotification;
  titre: string;
  message: string;
  /** Relative application path ("/tasks?tache=…"), never an absolute URL. */
  lien: string | null;
  entiteType: string | null;
  entiteId: string | null;
  /** One business event = one key: the unique index guarantees "no duplicate", whatever the retries. */
  dedupeKey: string;
  /** Present: an e-mail is queued (variables are stored and rendered at send time). Absent: in-app only. */
  email?: Readonly<{ variables: NotificationEmailVariables }> | null;
}>;

/** What the in-app list returns: only the recipient's own data, never e-mail tracking internals. */
export type NotificationView = Readonly<{
  id: string;
  type: TypeNotification;
  titre: string;
  message: string;
  lien: string | null;
  entiteType: string | null;
  entiteId: string | null;
  luLe: Date | null;
  createdAt: Date;
  auteur: Readonly<{ id: string; name: string }> | null;
}>;

/** Deterministic UUID-shaped Brevo idempotency key: one key per notification, reused by every retry. */
export function notificationDeliveryKey(notificationId: string): string {
  const h = createHash('sha256').update(JSON.stringify(['velarium.notification.delivery.v1', notificationId])).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Deduplication key of an event (stable for the same event, distinct for the next one). */
export function dedupeKeyOf(type: TypeNotification, ...parts: readonly (string | number)[]): string {
  return [type, ...parts].join(':');
}

/** Delay before the next attempt once attempt `attempts` (1-based) has failed. */
export function nextAttemptDelayMinutes(attempts: number): number {
  const table = NOTIFICATION_EMAIL_POLICY.backoffMinutes;
  return table[Math.min(Math.max(attempts, 1), table.length) - 1];
}
