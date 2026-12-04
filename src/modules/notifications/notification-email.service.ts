import { Inject, Injectable } from '@nestjs/common';
import { waitUntil } from '@vercel/functions';
import { isVercel } from '../../config/hosting';
import { Prisma, TypeNotification } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { BrevoSettings, isSimpleEmail } from '../../common/mail/brevo-settings';
import { BrevoSendOutcome, BrevoTransactionalMessage } from '../../common/mail/brevo-transactional.client';
import { CABINET_INFO } from '../../config/cabinet.config';
import { NOTIFICATION_EMAIL_POLICY, NotificationEmailVariables, nextAttemptDelayMinutes, notificationDeliveryKey } from './notification.contracts';
import { renderNotificationEmail } from './notification-email.templates';

/** Transport boundary (production: the shared BrevoTransactionalClient; tests: a simulated transport). */
export interface NotificationEmailTransport {
  send(message: BrevoTransactionalMessage, options: Readonly<{ timeoutCapMs?: number }>): Promise<BrevoSendOutcome>;
}
export const NOTIFICATION_EMAIL_TRANSPORT = Symbol('NOTIFICATION_EMAIL_TRANSPORT');
export type Clock = () => Date;

type Claimed = Readonly<{
  id: string; destinataireId: string; type: TypeNotification; lien: string | null;
  emailVariables: NotificationEmailVariables | null; emailTentatives: number;
  emailDernierCode: string | null; precedentVerrou: Date | null;
}>;

/** Marker kept in "emailDernierCode": `U<epoch seconds>:<code>` = first moment a send may have reached Brevo. */
const UNCERTAIN_MARKER = /^U(\d{9,11}):/;

/**
 * Earliest moment at which an earlier attempt may have been processed by Brevo without us knowing (uncertain
 * result recorded, or lease abandoned = crash during the send). null: no earlier attempt can have been accepted.
 */
function uncertainSince(row: Claimed): Date | null {
  const dates: number[] = [];
  const marker = UNCERTAIN_MARKER.exec(row.emailDernierCode ?? '');
  if (marker) dates.push(Number(marker[1]) * 1000);
  if (row.precedentVerrou) dates.push(row.precedentVerrou.getTime() - NOTIFICATION_EMAIL_POLICY.leaseSeconds * 1000);
  return dates.length ? new Date(Math.min(...dates)) : null;
}

/** Public origin of the application (e-mail links): http(s) origin only, never a path or credentials. */
export function applicationOrigin(raw = process.env.WEB_URL): string | null {
  try {
    const url = new URL(raw ?? '');
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}

/**
 * DEV-02 — e-mail outbox of the notifications (Brevo), executed AFTER the business commit.
 * Guarantees:
 *  - reliable: the row is already persisted (EN_ATTENTE) when the operation commits; an immediate attempt
 *    is triggered after the commit and a periodic sweeper retries anything pending (crash, outage, restart);
 *  - exactly-once intent: a row is CLAIMED with a lease under `FOR UPDATE SKIP LOCKED` (no two senders at
 *    once, takeover after the lease), and every retry reuses the same deterministic Brevo idempotency key;
 *  - bounded retries with backoff, then ECHEC (the in-app notification stays);
 *  - a Brevo failure (or any error here) is contained: it never reaches the business operation;
 *  - the provider body is never read, stored or logged: only a technical error code is kept.
 */
@Injectable()
export class NotificationEmailService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: BrevoSettings,
    @Inject(NOTIFICATION_EMAIL_TRANSPORT) private readonly transport: NotificationEmailTransport,
  ) {}

  /** Replaceable clock (tests move time to exercise leases and backoff). */
  clock: Clock = () => new Date();

  private readonly inFlight = new Set<Promise<unknown>>();

  /**
   * After the commit: never throws, never delays the HTTP response.
   * Local / long-running host: fire-and-forget (setImmediate). Vercel: the delivery is handed to waitUntil, so the platform
   * keeps the function alive until it finishes (a frozen function would lose a bare promise). Either way the outbox row is
   * already persisted: if this attempt is lost, the scheduled pass (/internal/cron/notifications) takes it over.
   */
  schedule(ids: readonly string[]): void {
    const unique = [...new Set(ids)];
    const start = (): Promise<unknown> => {
      const task: Promise<unknown> = this.deliver(unique).catch(() => undefined).finally(() => this.inFlight.delete(task));
      this.inFlight.add(task);
      return task;
    };
    if (isVercel()) {
      try { waitUntil(Promise.resolve().then(start)); return; } catch { /* no request context: fall through */ }
    }
    const run = setImmediate(start);
    run.unref?.();
  }

  /** Resolves when every post-commit delivery started so far has finished (tests and graceful shutdown). */
  async idle(): Promise<void> {
    await new Promise(resolve => setImmediate(resolve));
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  /** Attempts the given notifications now (only those that are due and not held by another sender). */
  async deliver(ids: readonly string[]): Promise<number> {
    const rows = await this.claim(this.clock(), ids.length, [...ids]);
    for (const row of rows) await this.processOne(row);
    return rows.length;
  }

  /** Sweeper entry point: takes over anything due (pending retries, expired leases). */
  async processDue(limit: number = NOTIFICATION_EMAIL_POLICY.batchSize): Promise<number> {
    const rows = await this.claim(this.clock(), limit, null);
    for (const row of rows) await this.processOne(row);
    return rows.length;
  }

  /** Reserves due rows (lease + attempt counter) atomically; the same row is never given to two senders. */
  private async claim(now: Date, limit: number, ids: string[] | null): Promise<Claimed[]> {
    const lease = NOTIFICATION_EMAIL_POLICY.leaseSeconds;
    const idFilter = ids ? Prisma.sql`AND "id" = ANY(${ids}::text[])` : Prisma.empty;
    return this.prisma.$queryRaw<Claimed[]>`
      WITH due AS (
        SELECT "id", "emailVerrouJusqu" AS "precedentVerrou" FROM "Notification"
        WHERE "emailStatut" = 'EN_ATTENTE' AND "emailProchaineTentativeLe" <= ${now}::timestamp
          AND ("emailVerrouJusqu" IS NULL OR "emailVerrouJusqu" < ${now}::timestamp) ${idFilter}
        ORDER BY "emailProchaineTentativeLe", "id" LIMIT ${Math.max(1, limit)} FOR UPDATE SKIP LOCKED)
      UPDATE "Notification" n
      SET "emailVerrouJusqu" = ${now}::timestamp + make_interval(secs => ${lease}::double precision),
          "emailTentatives" = n."emailTentatives" + 1
      FROM due WHERE n."id" = due."id"
      RETURNING n."id", n."destinataireId", n."type"::text AS "type", n."lien", n."emailVariables", n."emailTentatives",
                n."emailDernierCode", due."precedentVerrou"`;
  }

  private async processOne(row: Claimed): Promise<void> {
    let outcome: BrevoSendOutcome | { kind: 'LOCAL_FAILURE'; code: string; retryable: boolean };
    const since = uncertainSince(row);
    try {
      // An earlier attempt may have been accepted and Brevo no longer remembers the key: re-sending could
      // duplicate the e-mail. Fail closed (the in-app notification stays).
      if (since && this.clock().getTime() > since.getTime() + NOTIFICATION_EMAIL_POLICY.uncertainRetryWindowMinutes * 60_000) {
        outcome = { kind: 'LOCAL_FAILURE', code: 'RESULTAT_INCERTAIN', retryable: false };
      } else outcome = await this.send(row);
    } catch {
      // Anything unexpected before or during the send: acceptance cannot be ruled out → retried later.
      outcome = { kind: 'UNCERTAIN', code: 'AMBIGUOUS_RESPONSE' };
    }
    try { await this.record(row, outcome); } catch { /* the lease expires and the row is taken over: same key, no duplicate */ }
  }

  private async send(row: Claimed): Promise<BrevoSendOutcome | { kind: 'LOCAL_FAILURE'; code: string; retryable: boolean }> {
    const user = await this.prisma.user.findUnique({ where: { id: row.destinataireId }, select: { name: true, email: true, active: true } });
    // Definitive: nobody to write to. The in-app notification is unaffected.
    if (!user?.active || !isSimpleEmail(user.email)) return { kind: 'LOCAL_FAILURE', code: 'DESTINATAIRE_INDISPONIBLE', retryable: false };
    if (!row.emailVariables) return { kind: 'LOCAL_FAILURE', code: 'GABARIT_INDISPONIBLE', retryable: false };
    let message: BrevoTransactionalMessage;
    try {
      const config = this.settings.read();
      const origin = applicationOrigin();
      const email = renderNotificationEmail(row.type, row.emailVariables, {
        firmName: CABINET_INFO.nom, recipientName: user.name,
        linkUrl: origin && row.lien ? `${origin}${row.lien}` : null, timeZone: config.timezone,
      });
      message = {
        recipientEmail: user.email, subject: email.subject, htmlContent: email.htmlContent, textContent: email.textContent,
        tags: [email.tag], idempotencyKey: notificationDeliveryKey(row.id), senderName: CABINET_INFO.nom,
        correlation: `velarium-notification:${row.id}`,
      };
    } catch { return { kind: 'REJECTED', retryable: true, code: 'CONFIGURATION_UNAVAILABLE' }; }
    return this.transport.send(message, { timeoutCapMs: NOTIFICATION_EMAIL_POLICY.timeoutCapMs });
  }

  /** Records the outcome; only a row still EN_ATTENTE can be updated (a concurrent final state wins). */
  private async record(row: Claimed, outcome: BrevoSendOutcome | { kind: 'LOCAL_FAILURE'; code: string; retryable: boolean }): Promise<void> {
    const now = this.clock();
    const where = { id: row.id, emailStatut: 'EN_ATTENTE' as const };
    if (outcome.kind === 'ACCEPTED') {
      await this.prisma.notification.updateMany({ where, data: {
        emailStatut: 'ENVOYE', emailEnvoyeLe: outcome.acceptedAt, emailMessageId: outcome.messageId.slice(0, 300),
        emailVerrouJusqu: null, emailProchaineTentativeLe: null, emailDernierCode: null } });
      return;
    }
    // "duplicate_parameter": Brevo remembers this key = an earlier request was processed (the e-mail left).
    if (outcome.kind === 'UNCERTAIN' && outcome.code === 'DUPLICATE_SUBMISSION') {
      await this.prisma.notification.updateMany({ where, data: {
        emailStatut: 'ENVOYE', emailEnvoyeLe: now, emailVerrouJusqu: null, emailProchaineTentativeLe: null, emailDernierCode: 'DEDUPLIQUE_BREVO' } });
      return;
    }
    const retryable = outcome.kind === 'UNCERTAIN' ? true : outcome.retryable;
    const code = outcome.code.slice(0, 60);
    if (!retryable || row.emailTentatives >= NOTIFICATION_EMAIL_POLICY.maxAttempts) {
      await this.prisma.notification.updateMany({ where, data: { emailStatut: 'ECHEC', emailVerrouJusqu: null, emailProchaineTentativeLe: null, emailDernierCode: code } });
      return;
    }
    const next = new Date(now.getTime() + nextAttemptDelayMinutes(row.emailTentatives) * 60_000);
    // First moment the key may be known to Brevo: kept across retries; an UNCERTAIN result opens the window
    // (the request started at most the HTTP cap before now, hence the small back-off).
    const since = uncertainSince(row) ?? (outcome.kind === 'UNCERTAIN' ? new Date(now.getTime() - 15_000) : null);
    if (since && next.getTime() > since.getTime() + NOTIFICATION_EMAIL_POLICY.uncertainRetryWindowMinutes * 60_000) {
      // The next attempt would fall outside the 30 min deduplication window: no automatic re-send.
      await this.prisma.notification.updateMany({ where, data: { emailStatut: 'ECHEC', emailVerrouJusqu: null, emailProchaineTentativeLe: null, emailDernierCode: 'RESULTAT_INCERTAIN' } });
      return;
    }
    const stored = since ? `U${Math.floor(since.getTime() / 1000)}:${code}`.slice(0, 60) : code;
    await this.prisma.notification.updateMany({ where, data: { emailVerrouJusqu: null, emailProchaineTentativeLe: next, emailDernierCode: stored } });
  }
}
