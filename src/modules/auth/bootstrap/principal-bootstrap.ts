import * as bcrypt from 'bcryptjs';
import {
  IsEmail,
  IsNotEmpty,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  validate,
} from 'class-validator';
import {
  Prisma,
  PrismaClient,
  Role,
} from '../../../../generated/prisma/client';
import { BcryptPassword } from '../dto/auth-password.validator';
import {
  canonicalInvitationEmail,
  INVITATION_AUTHORITY_ID,
} from '../invitations/invitation-policy';
import { existingCanonicalUser } from '../invitations/invitation-transactions';

// BOOTSTRAP-01 — first principal lawyer of an EMPTY database. Reachable from the CLI only (never a route).
// Nothing is ever updated or deleted: any pre-existing account, authority or invitation data makes it refuse.

/** Same rules as the account activation DTOs: identity (RegisterDto) and bcrypt-safe personal password. */
class PrincipalInput {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  @Matches(/\S/)
  @Matches(/^\P{Cc}*$/u)
  name: string;

  @IsString()
  @IsEmail()
  @MaxLength(254)
  email: string;

  @IsString()
  @MinLength(8)
  @BcryptPassword()
  password: string;
}

export type PrincipalFields = { name: string; email: string; password: string };

const FIELD_ERRORS: Record<keyof PrincipalFields, string> = {
  name: 'Nom invalide (obligatoire, 255 caractères au maximum).',
  email: 'Adresse e-mail invalide.',
  password:
    'Mot de passe invalide (8 caractères minimum, 72 octets au maximum).',
};

/** A refusal carries a message that is safe to display: no value typed by the operator, no database detail. */
export class BootstrapRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BootstrapRefusedError';
  }
}

/** Normalised values; `field` limits the check to one prompt. */
export async function validatePrincipalFields(
  fields: Partial<PrincipalFields>,
  field?: keyof PrincipalFields,
): Promise<PrincipalFields> {
  const input = Object.assign(new PrincipalInput(), {
    name: (fields.name ?? '').trim(),
    email: canonicalInvitationEmail(fields.email ?? ''),
    password: fields.password ?? '',
  });
  const invalid = (await validate(input))
    .map((error) => error.property as keyof PrincipalFields)
    .filter((property) => !field || property === field);
  if (invalid.length) throw new BootstrapRefusedError(FIELD_ERRORS[invalid[0]]);
  return { name: input.name, email: input.email, password: input.password };
}

/**
 * Refuses every state other than "no authority, no account, no invitation data".
 * `email` (canonical) only refines the message when the address is already used.
 */
export async function assertPristine(
  db: Prisma.TransactionClient,
  email?: string,
): Promise<void> {
  const authority = await db.invitationAuthority.findFirst({
    select: { principal: { select: { active: true, role: true } } },
  });
  if (authority) {
    const usable =
      authority.principal.active && authority.principal.role === Role.AVOCAT;
    throw new BootstrapRefusedError(
      usable
        ? 'Un responsable principal est déjà désigné.'
        : 'État incohérent : le responsable principal désigné est inactif ou n’est plus avocat. Suivre la procédure de reprise (docs/auth-02-5-principal-governance.md, §4).',
    );
  }
  if (email && (await existingCanonicalUser(db, email))) {
    throw new BootstrapRefusedError(
      'Un compte utilise déjà cette adresse e-mail. Il n’est ni modifié ni promu.',
    );
  }
  if (await db.user.count()) {
    throw new BootstrapRefusedError(
      'État incohérent : des comptes existent sans responsable principal. Désigner un compte existant avec docs/sql/auth-02-5/04-designate-principal.psql.',
    );
  }
  if (
    (await db.invitationDelegation.count()) ||
    (await db.userInvitation.count()) ||
    (await db.invitationSecurityEvent.count())
  ) {
    throw new BootstrapRefusedError(
      'État incohérent : des données d’invitation existent sans responsable principal. Analyse requise.',
    );
  }
}

/**
 * Creates the account, the authority and the security event in ONE transaction.
 * The table lock (same as the designation script) serialises concurrent runs: the loser re-reads after the
 * winner's commit and refuses. The singleton primary key remains the last guarantee.
 */
export async function bootstrapPrincipal(
  prisma: PrismaClient,
  fields: PrincipalFields,
  reference: string,
): Promise<{ userId: string }> {
  const { name, email, password } = await validatePrincipalFields(fields);
  const designationReference = reference.trim();
  if (!designationReference || designationReference.length > 128) {
    throw new BootstrapRefusedError(
      'Référence de décision invalide (1 à 128 caractères).',
    );
  }
  const passwordHash = await bcrypt.hash(password, 10);
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`;
      await tx.$executeRaw`LOCK TABLE "InvitationAuthority" IN SHARE ROW EXCLUSIVE MODE`;
      await assertPristine(tx, email);
      const user = await tx.user.create({
        data: { name, email, passwordHash, role: Role.AVOCAT, active: true },
        select: { id: true },
      });
      await tx.invitationAuthority.create({
        data: {
          id: INVITATION_AUTHORITY_ID,
          principalUserId: user.id,
          designationReference,
        },
      });
      await tx.invitationSecurityEvent.create({
        data: {
          action: 'PRINCIPAL_DESIGNATED',
          subjectUserId: user.id,
          adminOperationReference: designationReference,
          authorityVersion: 1,
        },
      });
      return { userId: user.id };
    },
    { maxWait: 10000, timeout: 30000 },
  );
}
