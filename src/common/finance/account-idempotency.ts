import {
  Prisma,
  MoyenOperationCompte,
  TypeCaisse,
} from '../../../generated/prisma/client';
import { assertSameRequest, sameMoney } from './idempotency';

/**
 * FINANCE F04.7.1c.1 — idempotency of the creation of a financial account (POST /finance/caisses).
 *
 * - The account id is `account-<key>` (idempotentId): uniqueness is enforced by the primary key.
 * - An account can be modified (name, means, and — while it has no history — opening balance, type and
 *   currency), deactivated, or deleted (no history, zero balance). Its CURRENT state is therefore never
 *   a proof of the original request: the normalised original request and the historical result are
 *   written in the CAISSE_CREEE ActivityLog row, in the same transaction as the account.
 * - A replay is recognised from that proof only. If the proof is missing or unreadable, the outcome is
 *   409 RESULTAT_HISTORIQUE_INDISPONIBLE: nothing is created, nothing is guessed from the current state.
 * Limit (F04.7.0 A09): ActivityLog has no immutability guarantee in the database.
 */

export const ACCOUNT_PROOF_VERSION = 1;

/** Normalised request (the effective values the account is / would be created with). */
export type AccountCreationRequest = {
  nom: string;
  type: TypeCaisse;
  devise: string;
  /** Exact decimal, two places (never a float). */
  soldeInitial: string;
  institution: string | null;
  identifiant: string | null;
  titulaire: string | null;
  /** Treated as a SET: order and duplicates are not significant (only membership is ever checked). */
  moyensOperation: MoyenOperationCompte[];
  active: boolean;
};

/** Proof stored in ActivityLog.metadata.idempotence of the CAISSE_CREEE row. */
export type AccountCreationProof = {
  version: number;
  requete: AccountCreationRequest;
  /** Serialised account as returned by the first, successful request. */
  resultat: Record<string, unknown>;
};

const MEANS = new Set<string>(Object.values(MoyenOperationCompte));
const TYPES = new Set<string>(Object.values(TypeCaisse));

/** Canonical set of operation means (sorted, unique). */
export function normalizedMeans(
  means: readonly MoyenOperationCompte[],
): MoyenOperationCompte[] {
  return [...new Set(means)].sort();
}

export function accountRequest(values: {
  nom: string;
  type: TypeCaisse;
  devise: string;
  soldeInitial: Prisma.Decimal;
  institution: string | null;
  identifiant: string | null;
  titulaire: string | null;
  moyensOperation: readonly MoyenOperationCompte[];
  active: boolean;
}): AccountCreationRequest {
  return {
    nom: values.nom,
    type: values.type,
    devise: values.devise,
    soldeInitial: values.soldeInitial.toFixed(2),
    institution: values.institution,
    identifiant: values.identifiant,
    titulaire: values.titulaire,
    moyensOperation: normalizedMeans(values.moyensOperation),
    active: values.active,
  };
}

const textOrNull = (value: unknown) =>
  value === null || typeof value === 'string';

/** Strict reading of the stored proof; null when absent, of another version or inconsistent. */
export function readAccountProof(
  metadata: unknown,
): AccountCreationProof | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
    return null;
  const proof = (metadata as { idempotence?: unknown }).idempotence;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return null;
  const { version, requete, resultat } = proof as Record<string, unknown>;
  if (
    version !== ACCOUNT_PROOF_VERSION ||
    !requete ||
    typeof requete !== 'object' ||
    !resultat ||
    typeof resultat !== 'object' ||
    Array.isArray(resultat)
  )
    return null;
  const r = requete as Record<string, unknown>;
  if (
    typeof r.nom !== 'string' ||
    typeof r.type !== 'string' ||
    !TYPES.has(r.type) ||
    typeof r.devise !== 'string' ||
    typeof r.active !== 'boolean'
  )
    return null;
  if (
    typeof r.soldeInitial !== 'string' ||
    !/^\d{1,13}\.\d{2}$/.test(r.soldeInitial)
  )
    return null;
  if (
    !textOrNull(r.institution) ||
    !textOrNull(r.identifiant) ||
    !textOrNull(r.titulaire)
  )
    return null;
  if (
    !Array.isArray(r.moyensOperation) ||
    r.moyensOperation.some((m) => typeof m !== 'string' || !MEANS.has(m))
  )
    return null;
  return {
    version: ACCOUNT_PROOF_VERSION,
    requete: r as unknown as AccountCreationRequest,
    resultat: resultat as Record<string, unknown>,
  };
}

/** 409 CLE_IDEMPOTENCE_REUTILISEE unless the replay is the same request of the same author. */
export function assertSameAccountRequest(
  proof: AccountCreationProof,
  authorId: string,
  actorId: string,
  requested: AccountCreationRequest,
): void {
  const stored = proof.requete;
  const storedMeans = normalizedMeans(stored.moyensOperation);
  assertSameRequest([
    authorId === actorId,
    stored.nom === requested.nom,
    stored.type === requested.type,
    stored.devise === requested.devise,
    sameMoney(stored.soldeInitial, requested.soldeInitial),
    stored.institution === requested.institution,
    stored.identifiant === requested.identifiant,
    stored.titulaire === requested.titulaire,
    storedMeans.length === requested.moyensOperation.length &&
      storedMeans.every(
        (means, index) => means === requested.moyensOperation[index],
      ),
    stored.active === requested.active,
  ]);
}
