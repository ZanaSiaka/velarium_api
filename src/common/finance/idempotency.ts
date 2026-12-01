import { BadRequestException, ConflictException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { Prisma } from '../../../generated/prisma/client';

/**
 * FINANCE F03 — idempotency of financial creations.
 *
 * Mechanism (generalisation of the dossier-expense pattern, unchanged since AUTH/F01):
 * the client sends `Idempotency-Key: <UUID v4>`; the key becomes part of the PRIMARY KEY of the
 * business row created by the request (`<scope>-<key>`). Consequences:
 * - uniqueness is enforced by PostgreSQL itself (primary key), not by memory or by the browser;
 * - concurrent requests: the loser gets a unique violation (P2002) or a serialization failure, its
 *   whole transaction is rolled back (no movement, receipt or number consumed), it is retried and
 *   then finds the committed row (replay);
 * - the key is recorded only if the business transaction commits: a refused request (validation,
 *   permission, balance…) leaves nothing behind;
 * - it survives restarts (it is data, not a cache).
 *
 * Retention and reuse policy: a key is bound for the lifetime of the record it created, i.e.
 * permanently (financial records have no deletion route). It is never reusable for another
 * operation: same key + same request → the original resource is returned without any new write;
 * same key + different request or different author → 409. An old key can therefore never create
 * a second financial operation. There is no expiry window to configure and nothing to purge.
 */
export const IDEMPOTENCY_HEADER = 'idempotency-key';

export type IdempotencyScope =
  | 'manual-movement'
  | 'provision'
  | 'invoice-payment'
  | 'invoice'
  | 'opening-fee'
  // FINANCE F04.2 — AnnulationFinanciere.id
  | 'cancellation'
  // FINANCE F04.5d.2 — ImputationProvision.id (creation) and ImputationProvision.retraitId (withdrawal)
  | 'imputation-creation'
  | 'imputation-withdrawal'
  // FINANCE F04.7.1c.1 — Caisse.id of a financial account created with a key
  | 'account'
  // DEV-04.4 — FactureCorrectionTauxAffichage.id (display-rate correction, addition or withdrawal)
  | 'display-rate-correction';

export const IDEMPOTENCY_KEY_REQUIRED_MESSAGE =
  'Identifiant de demande (en-tête Idempotency-Key, UUID v4) requis pour cette opération financière.';
export const IDEMPOTENCY_CONFLICT_MESSAGE =
  'Cette demande a déjà été utilisée avec d’autres données. Vérifiez les opérations enregistrées avant de saisir une nouvelle opération.';
/**
 * FINANCE F04.4b.1 — machine-readable 409 codes (messages unchanged), so clients can tell a key
 * bound to another request (new key after checking) from a transient concurrency conflict (same key).
 */
export const IDEMPOTENCY_CONFLICT_CODE = 'CLE_IDEMPOTENCE_REUTILISEE';
export const CONCURRENCY_CONFLICT_CODE = 'CONFLIT_CONCURRENCE';

/** Validates the header; HTTP 400 when absent or not a UUID v4. */
export function requireIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !isUUID(raw.trim(), '4'))
    throw new BadRequestException(IDEMPOTENCY_KEY_REQUIRED_MESSAGE);
  return raw.trim().toLowerCase();
}

/** Deterministic identifier of the row created by this request. */
export function idempotentId(scope: IdempotencyScope, key: string): string {
  return `${scope}-${key}`;
}

/** Text normalisation identical to the one used when writing (trim, empty → null). */
export function normalizedText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function sameMoney(
  stored: Prisma.Decimal | string | number,
  requested: number | string | Prisma.Decimal,
): boolean {
  try {
    return new Prisma.Decimal(stored).equals(
      new Prisma.Decimal(requested.toString()),
    );
  } catch {
    return false;
  }
}

/** A date omitted by the client was set by the server at the first attempt: it is not compared. */
export function sameOptionalDate(
  stored: Date | null | undefined,
  requested: string | undefined | null,
): boolean {
  if (requested === undefined || requested === null || requested === '')
    return true;
  const date = new Date(requested);
  return (
    Number.isFinite(date.getTime()) &&
    !!stored &&
    stored.getTime() === date.getTime()
  );
}

/**
 * Throws 409 unless every comparison holds. `checks` are evaluated by the caller; the message never
 * says which field differs (no oracle on another author's operation).
 */
export function assertSameRequest(checks: readonly boolean[]): void {
  if (checks.some((ok) => !ok))
    throw new ConflictException({ message: IDEMPOTENCY_CONFLICT_MESSAGE, code: IDEMPOTENCY_CONFLICT_CODE });
}
