// BOOTSTRAP-01 — first principal on a DISPOSABLE PostgreSQL database.
// Run: PG_BIN=... node test/finance-f03-integration.run.cjs test/auth-bootstrap01-principal.pg.ts
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { PassThrough } from 'node:stream';
import * as bcrypt from 'bcryptjs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { findAccountByEmail } from '../src/modules/auth/account-lookup';
import {
  BootstrapRefusedError,
  bootstrapPrincipal,
} from '../src/modules/auth/bootstrap/principal-bootstrap';
import { runPrincipalBootstrap } from '../src/modules/auth/bootstrap/principal-bootstrap.cli';
import { InvitationAuthorizationService } from '../src/modules/auth/invitations/invitation-authorization.service';

const url = process.env.DATABASE_URL ?? '';
if (!/^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/velarium_f03_test$/.test(url))
  throw new Error('Disposable local database required');
const connect = () =>
  new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
const db = connect();

const PASSWORD = 'mot-de-passe-de-test-é';
const fields = {
  name: ' Maître Test ',
  email: ' Principal@Example.TEST ',
  password: PASSWORD,
};
const refused = (pattern: RegExp) => (error: unknown) =>
  error instanceof BootstrapRefusedError && pattern.test(error.message);

const counts = async () => ({
  users: await db.user.count(),
  authority: await db.invitationAuthority.count(),
  events: await db.invitationSecurityEvent.count(),
  sessions: await db.authSession.count(),
  challenges: await db.loginChallenge.count(),
});
const EMPTY = { users: 0, authority: 0, events: 0, sessions: 0, challenges: 0 };
const DONE = { users: 1, authority: 1, events: 1, sessions: 0, challenges: 0 };

// Targeted deletes: the append-only activity journal forbids TRUNCATE "User" CASCADE (and nothing here writes to it).
const wipe = async () => {
  await db.invitationSecurityEvent.deleteMany();
  await db.invitationAuthority.deleteMany();
  await db.user.deleteMany();
};
const insertUser = (
  email: string,
  role: 'AVOCAT' | 'JURISTE' = 'AVOCAT',
  active = true,
) =>
  db.user.create({
    data: { name: 'Existant', email, passwordHash: 'x', role, active },
  });
const userSnapshot = () => db.user.findMany({ orderBy: { id: 'asc' } });

function terminal(answers: string[], isTTY = true) {
  const input = Object.assign(new PassThrough(), {
    isTTY,
    raw: [] as boolean[],
    setRawMode(mode: boolean) {
      this.raw.push(mode);
    },
  });
  let text = '';
  input.write(answers.map((answer) => answer + '\r').join(''));
  return {
    input,
    output: {
      write: (chunk: string) => {
        text += chunk;
      },
    },
    text: () => text,
  };
}
const run = (io: ReturnType<typeof terminal>, args: string[] = []) =>
  runPrincipalBootstrap({
    args,
    databaseUrl: url,
    connect,
    input: io.input,
    output: io.output,
  });

describe('BOOTSTRAP-01 — initialisation du responsable principal', () => {
  beforeEach(async () => {
    await db.$executeRawUnsafe(
      'DROP TRIGGER IF EXISTS bootstrap01_failure ON "InvitationSecurityEvent"',
    );
    await wipe();
  });
  after(() => db.$disconnect());

  it('première initialisation : avocat actif, autorité principale, trace, mot de passe compatible, aucune session', async () => {
    const { userId } = await bootstrapPrincipal(db, fields, ' PV-TEST-1 ');
    assert.deepEqual(await counts(), DONE);
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
    assert.equal(user.name, 'Maître Test');
    assert.equal(user.email, 'principal@example.test');
    assert.equal(user.role, 'AVOCAT');
    assert.equal(user.active, true);
    assert.notEqual(user.passwordHash, PASSWORD);
    assert.equal(bcrypt.getRounds(user.passwordHash), 10);
    // Same lookup and comparison as the first login step (the OTP step then applies to every account).
    const found = await findAccountByEmail(db, 'PRINCIPAL@example.test');
    assert.ok(found && (await bcrypt.compare(PASSWORD, found.passwordHash)));
    const authority = await db.invitationAuthority.findUniqueOrThrow({
      where: { id: 'cabinet' },
    });
    assert.equal(authority.principalUserId, userId);
    assert.equal(authority.version, 1);
    assert.equal(authority.designationReference, 'PV-TEST-1');
    const event = await db.invitationSecurityEvent.findFirstOrThrow();
    assert.deepEqual(
      [
        event.action,
        event.actorUserId,
        event.subjectUserId,
        event.adminOperationReference,
      ],
      ['PRINCIPAL_DESIGNATED', null, userId, 'PV-TEST-1'],
    );
    const capabilities = await db.$transaction((tx) =>
      new InvitationAuthorizationService(db as never).assertPrincipal(
        userId,
        tx,
      ),
    );
    assert.equal(capabilities.kind, 'PRINCIPAL');
  });

  it('deuxième tentative : refus, rien n’est modifié', async () => {
    await bootstrapPrincipal(db, fields, 'PV-1');
    const before = await userSnapshot();
    await assert.rejects(
      bootstrapPrincipal(
        db,
        { ...fields, email: 'autre@example.test' },
        'PV-2',
      ),
      refused(/déjà désigné/),
    );
    await assert.rejects(
      bootstrapPrincipal(db, fields, 'PV-3'),
      refused(/déjà désigné/),
    );
    assert.deepEqual(await userSnapshot(), before);
    assert.deepEqual(await counts(), DONE);
  });

  it('concurrence : quatre exécutions simultanées, une seule réussit', async () => {
    const clients = [connect(), connect(), connect(), connect()];
    try {
      const results = await Promise.allSettled(
        clients.map((client, index) =>
          bootstrapPrincipal(
            client,
            { ...fields, email: `p${index}@example.test` },
            'PV',
          ),
        ),
      );
      assert.equal(
        results.filter((result) => result.status === 'fulfilled').length,
        1,
      );
      for (const result of results)
        if (result.status === 'rejected')
          assert.ok(
            refused(/déjà désigné/)(result.reason),
            String(result.reason),
          );
      assert.deepEqual(await counts(), DONE);
    } finally {
      await Promise.all(clients.map((client) => client.$disconnect()));
    }
  });

  it('rollback : un échec sur la dernière écriture ne laisse ni compte ni autorité, puis l’initialisation reste possible', async () => {
    await db.$executeRawUnsafe(
      `CREATE OR REPLACE FUNCTION bootstrap01_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'panne simulée'; END $$`,
    );
    await db.$executeRawUnsafe(
      'CREATE TRIGGER bootstrap01_failure BEFORE INSERT ON "InvitationSecurityEvent" FOR EACH ROW EXECUTE FUNCTION bootstrap01_fail()',
    );
    await assert.rejects(bootstrapPrincipal(db, fields, 'PV'));
    assert.deepEqual(await counts(), EMPTY);
    await db.$executeRawUnsafe(
      'DROP TRIGGER bootstrap01_failure ON "InvitationSecurityEvent"',
    );
    await bootstrapPrincipal(db, fields, 'PV');
    assert.deepEqual(await counts(), DONE);
  });

  it('e-mail déjà utilisé (quelle que soit la casse) : refus, compte ni modifié ni promu', async () => {
    await insertUser('Principal@example.test', 'JURISTE', false);
    const before = await userSnapshot();
    await assert.rejects(
      bootstrapPrincipal(db, fields, 'PV'),
      refused(/déjà cette adresse/),
    );
    assert.deepEqual(await userSnapshot(), before);
    assert.deepEqual(await counts(), { ...EMPTY, users: 1 });
  });

  it('états incohérents : comptes sans autorité, trace orpheline, principal inactif ou non avocat', async () => {
    await insertUser('autre@example.test');
    await assert.rejects(
      bootstrapPrincipal(db, fields, 'PV'),
      refused(/comptes existent sans responsable/),
    );
    assert.deepEqual(await counts(), { ...EMPTY, users: 1 });

    await wipe();
    await db.invitationSecurityEvent.create({
      data: {
        action: 'PRINCIPAL_DESIGNATED',
        adminOperationReference: 'ancienne',
        authorityVersion: 1,
      },
    });
    await assert.rejects(
      bootstrapPrincipal(db, fields, 'PV'),
      refused(/données d’invitation/),
    );
    assert.deepEqual(await counts(), { ...EMPTY, events: 1 });

    for (const [role, active] of [
      ['AVOCAT', false],
      ['JURISTE', true],
    ] as const) {
      await wipe();
      const holder = await insertUser(
        'principal-defaillant@example.test',
        role,
        active,
      );
      await db.invitationAuthority.create({
        data: {
          id: 'cabinet',
          principalUserId: holder.id,
          designationReference: 'PV',
        },
      });
      const before = await userSnapshot();
      await assert.rejects(
        bootstrapPrincipal(db, fields, 'PV'),
        refused(/inactif ou n’est plus avocat/),
      );
      assert.deepEqual(await userSnapshot(), before);
      assert.equal(await db.invitationAuthority.count(), 1);
    }
  });

  it('validations : nom, e-mail, mot de passe et référence', async () => {
    await assert.rejects(
      bootstrapPrincipal(db, { ...fields, name: '   ' }, 'PV'),
      refused(/Nom invalide/),
    );
    await assert.rejects(
      bootstrapPrincipal(db, { ...fields, email: 'sans-arobase' }, 'PV'),
      refused(/e-mail invalide/),
    );
    await assert.rejects(
      bootstrapPrincipal(db, { ...fields, password: '1234567' }, 'PV'),
      refused(/Mot de passe invalide/),
    );
    await assert.rejects(
      bootstrapPrincipal(db, { ...fields, password: 'é'.repeat(37) }, 'PV'),
      refused(/72 octets/),
    );
    await assert.rejects(
      bootstrapPrincipal(db, fields, 'x'.repeat(129)),
      refused(/Référence/),
    );
    assert.deepEqual(await counts(), EMPTY);
  });

  it('saisie interactive : mot de passe masqué, correction au clavier, terminal restauré', async () => {
    // "\u007f" is the Backspace key: the stray character typed in the password is removed.
    const io = terminal([
      'velarium_f03_test',
      'Maître Test',
      'principal@example.test',
      PASSWORD + 'z\u007f',
      PASSWORD,
    ]);
    await run(io, ['--reference=PV-CLI']);
    assert.deepEqual(await counts(), DONE);
    assert.ok(
      !io.text().includes(PASSWORD) &&
        !io.text().includes('principal@example.test/'),
    );
    assert.match(io.text(), /Mot de passe : \*+/);
    assert.match(io.text(), /Responsable principal initialisé/);
    assert.deepEqual(io.input.raw, [true, false]);
    const user = await db.user.findFirstOrThrow();
    assert.ok(await bcrypt.compare(PASSWORD, user.passwordHash));
  });

  it('saisie interactive : refus sans écriture (confirmation, base, annulation, terminal absent, argument)', async () => {
    const mismatch = terminal([
      'velarium_f03_test',
      'Test',
      'a@example.test',
      PASSWORD,
      PASSWORD + 'x',
    ]);
    await assert.rejects(run(mismatch), refused(/diffèrent/));
    assert.deepEqual(mismatch.input.raw, [true, false]);
    await assert.rejects(
      run(terminal(['autre_base'])),
      refused(/nom de la base/),
    );
    await assert.rejects(
      run(terminal(['velarium_f03_test', 'Te\u0003'])),
      refused(/annulée/),
    );
    await assert.rejects(
      run(terminal([], false)),
      refused(/terminal interactif/),
    );
    await assert.rejects(
      run(terminal([]), ['--password=interdit']),
      refused(/Argument non reconnu/),
    );
    assert.deepEqual(await counts(), EMPTY);
  });
});
