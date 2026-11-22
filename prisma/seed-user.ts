import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { assertLocalSeedTarget, requireSeedEmail, requireSeedSecret, requireSeedValue, SeedRefusedError } from './seed-guard';

// AUTH-02.3.4 — LOCAL DEVELOPMENT ONLY. Creates one AVOCAT account from explicit configuration:
//   SEED_ENVIRONMENT=local, SEED_TARGET_DATABASE=<local db name>,
//   SEED_USER_NAME, SEED_USER_EMAIL, SEED_USER_PASSWORD (no default, never printed).
// Never updates or reactivates an existing account: if the canonical identity exists, it stops.
// Production accounts are created only through the invitation flow.
async function main() {
    const databaseUrl = assertLocalSeedTarget();
    const name = requireSeedValue('SEED_USER_NAME');
    const email = requireSeedEmail('SEED_USER_EMAIL');
    const password = requireSeedSecret('SEED_USER_PASSWORD');

    const prisma = new PrismaClient({
        adapter: new PrismaPg({ connectionString: databaseUrl }),
    });

    try {
        const existing = await prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM "User" WHERE lower(btrim("email")) = ${email} LIMIT 2`;
        if (existing.length > 0) {
            throw new SeedRefusedError('un compte existe déjà pour cette identité (aucune mise à jour ni réactivation)');
        }
        const passwordHash = await bcrypt.hash(password, 10);
        const user = await prisma.user.create({
            data: { name, email, passwordHash, role: 'AVOCAT', active: true },
            select: { id: true },
        });
        console.log(`Utilisateur de développement créé (id ${user.id}).`);
    } finally {
        await prisma.$disconnect();
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof SeedRefusedError ? error.message : 'Seed utilisateur interrompu.');
    process.exitCode = 1;
});
