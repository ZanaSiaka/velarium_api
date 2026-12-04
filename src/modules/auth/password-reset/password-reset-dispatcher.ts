import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { waitUntil } from '@vercel/functions';
import { isVercel } from '../../../config/hosting';
import { PASSWORD_RESET_POLICY } from './password-reset-policy';

/**
 * RESET-02 — bounded in-process queue of the password e-mails, for a long-running NestJS process: the HTTP
 * response never waits for the account lookup, the database writes or Brevo (identical response time whatever
 * the account). Bounded in size and parallelism; one attempt per job, no retry. The queue is NOT persisted:
 * a job lost by a crash or a restart is recovered by a new request of the user. Failures are logged by name
 * only (never an address, a token, a link or an error message).
 */
@Injectable()
export class PasswordResetDispatcher implements OnModuleDestroy {
  private readonly logger = new Logger('PasswordReset');
  private readonly waiting: (() => Promise<void>)[] = [];
  private running = 0;
  private closed = false;
  private idleResolvers: (() => void)[] = [];

  /** False when the job is refused (queue full or shutting down). Never throws. */
  enqueue(job: () => Promise<void>): boolean {
    if (this.closed || this.waiting.length + this.running >= PASSWORD_RESET_POLICY.queueCapacity) {
      this.logger.warn('E-mail queue unavailable: job refused.');
      return false;
    }
    this.waiting.push(job);
    // Started after the current request has been handled.
    setImmediate(() => this.pump());
    // Serverless host only: keep the function alive until the queue is empty.
    if (isVercel()) { try { waitUntil(this.idle()); } catch { /* no request context */ } }
    return true;
  }

  private pump(): void {
    while (this.running < PASSWORD_RESET_POLICY.queueConcurrency && this.waiting.length) {
      const job = this.waiting.shift()!;
      this.running++;
      void Promise.resolve().then(job)
        .catch((error: unknown) => this.logger.error(`E-mail job failed (${error instanceof Error ? error.name : 'unknown'})`))
        .finally(() => {
          this.running--;
          if (this.waiting.length) this.pump();
          else if (!this.running) for (const resolve of this.idleResolvers.splice(0)) resolve();
        });
    }
  }

  /** Resolves when nothing is waiting nor running (shutdown and tests). */
  idle(): Promise<void> {
    if (!this.waiting.length && !this.running) return Promise.resolve();
    return new Promise(resolve => this.idleResolvers.push(resolve));
  }

  /** Graceful shutdown: no new job, the accepted ones are given a bounded time to finish. */
  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.idle(), new Promise<void>(resolve => { timer = setTimeout(resolve, PASSWORD_RESET_POLICY.drainTimeoutMs); })]);
    clearTimeout(timer);
  }
}
