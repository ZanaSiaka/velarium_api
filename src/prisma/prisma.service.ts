import { Injectable } from '@nestjs/common';
import { PrismaClient } from '../../generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { databasePoolMax } from '../config/hosting';

@Injectable()
export class PrismaService extends PrismaClient {
    constructor() {
        const adapter = new PrismaPg({
            connectionString: process.env.DATABASE_URL,
            // DEPLOY-02 — small pool per serverless instance (3 hosted, 10 locally; DATABASE_POOL_MAX overrides). The runtime URL
            // is the Neon POOLED endpoint; migrations use the direct URL, outside the build.
            max: databasePoolMax(),
            idleTimeoutMillis: 10_000,
            connectionTimeoutMillis: 10_000,
        })
        super({ adapter })
    }
}
