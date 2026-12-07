import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { PrismaService } from '../../../prisma/prisma.service';
import { InvitationDeliveryWorkerModule } from './invitation-delivery-worker.module';
import { InvitationDeliveryWorker } from './invitation-delivery.worker';

/**
 * AUTH-02.3.2 — explicit, SEPARATE entry point of the invitation delivery worker.
 * Not imported by main.ts/AppModule: the HTTP server never starts it. It refuses to start (exit code 2) unless
 * INVITATION_DELIVERY_WORKER_ENABLED=true is set for THIS process. Every pass SENDS the due deliveries.
 * After `npm run build` (see docs/deploy/invitation-worker.md):
 *   npm run worker:invitations        permanent worker
 *   npm run worker:invitations:once   one pass: up to INVITATION_DELIVERY_WORKER_BATCH_SIZE due deliveries
 *   (node dist/src/modules/auth/invitations/invitation-delivery-worker.main.js [--once])
 * SIGINT/SIGTERM: finishes the current delivery, then closes the Nest context and Prisma.
 */
async function main() {
  if (process.env.INVITATION_DELIVERY_WORKER_ENABLED !== 'true') {
    process.stderr.write('Invitation delivery worker disabled (INVITATION_DELIVERY_WORKER_ENABLED is not "true").\n');
    process.exitCode = 2;
    return;
  }
  const app = await NestFactory.createApplicationContext(InvitationDeliveryWorkerModule, { logger: ['log', 'warn', 'error'] });
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort());
  try {
    await app.get(InvitationDeliveryWorker).run(stop.signal, { once: process.argv.includes('--once') });
  } finally {
    await app.get(PrismaService).$disconnect();
    await app.close();
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`Invitation delivery worker failed (${error instanceof Error ? error.name : 'unknown'}).\n`);
    process.exitCode = 1;
  });
}
