import 'dotenv/config';
import { PrismaClient, ClientType, DossierStatut } from '../generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import bcrypt from 'bcryptjs';
import { assertLocalSeedTarget, requireSeedEmail, requireSeedSecret, requireSeedValue, SeedRefusedError } from './seed-guard';

// AUTH-02.3.4 — LOCAL DEVELOPMENT ONLY (see seed-guard.ts). No password in the source: the
// development AVOCAT is configured by SEED_USER_NAME / SEED_USER_EMAIL / SEED_USER_PASSWORD.
// An existing account with the same canonical identity is REUSED READ-ONLY (never updated,
// never reactivated, password untouched). Nothing secret is printed.
const adapter = new PrismaPg({ connectionString: assertLocalSeedTarget() });
const prisma = new PrismaClient({ adapter });

async function developmentAvocat() {
  const email = requireSeedEmail('SEED_USER_EMAIL');
  const existing = await prisma.$queryRaw<{ id: string; active: boolean }[]>`SELECT "id", "active" FROM "User" WHERE lower(btrim("email")) = ${email} LIMIT 2`;
  if (existing.length > 1) throw new SeedRefusedError('plusieurs comptes partagent cette identité canonique');
  if (existing.length === 1) {
    if (!existing[0].active) throw new SeedRefusedError('le compte existant est désactivé (aucune réactivation par seed)');
    return { id: existing[0].id, created: false };
  }
  const passwordHash = await bcrypt.hash(requireSeedSecret('SEED_USER_PASSWORD'), 10);
  const user = await prisma.user.create({
    data: { name: requireSeedValue('SEED_USER_NAME'), email, passwordHash, role: 'AVOCAT', active: true },
    select: { id: true },
  });
  return { id: user.id, created: true };
}

async function main() {
  const avocat = await developmentAvocat();

  const client1 = await prisma.client.upsert({
    where: { id: 'seed-client-kouassi' },
    update: {},
    create: {
      id: 'seed-client-kouassi',
      type: ClientType.PARTICULIER,
      nom: 'Kouassi Yao',
      email: 'kouassi.yao@example.ci',
      telephone: '+225 07 00 00 00 00',
      adresse: 'Cocody, Abidjan',
    },
  });

  const client2 = await prisma.client.upsert({
    where: { id: 'seed-client-ivoire-trading' },
    update: {},
    create: {
      id: 'seed-client-ivoire-trading',
      type: ClientType.ENTREPRISE,
      nom: 'Sté Ivoire Trading',
      email: 'contact@ivoiretrading.ci',
      telephone: '+225 27 22 00 00 00',
      adresse: 'Plateau, Abidjan',
    },
  });

  await prisma.dossier.upsert({
    where: { reference: '2026-001' },
    update: {},
    create: {
      reference: '2026-001',
      // type: 'Recouvrement',
      natureAffaire: 'Recouvrement',
      typeDossier: 'Contentieux',
      statut: DossierStatut.EN_COURS,
      clientId: client1.id,
      avocatResponsableId: avocat.id,
      juridiction: "Tribunal de commerce d'Abidjan",
      partieAdverse: 'Sté Ivoire Trading',
    },
  });

  await prisma.dossier.upsert({
    where: { reference: '2026-002' },
    update: {},
    create: {
      reference: '2026-002',
      natureAffaire: 'Droit des affaires / OHADA',
      typeDossier: 'Conseil',
      statut: DossierStatut.EN_ATTENTE,
      clientId: client2.id,
      avocatResponsableId: avocat.id,
      juridiction: "Tribunal de commerce d'Abidjan",
    },
  });

  console.log(`Seed terminé (compte de développement ${avocat.created ? 'créé' : 'existant réutilisé sans modification'}).`);
}

main()
  .catch((e: unknown) => {
    console.error(e instanceof SeedRefusedError ? e.message : 'Seed interrompu.');
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
