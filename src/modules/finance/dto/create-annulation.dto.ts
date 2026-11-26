import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** FINANCE F04.2 — targets supported by this lot. Later lots extend the list (and CibleAnnulation). */
// FINANCE F04.4 — PAIEMENT: cibleId is the invoice payment id (Paiement.id).
export const SUPPORTED_CANCELLATION_TARGETS = [
  'MOUVEMENT',
  'PAIEMENT',
  // FINANCE F04.5 — PROVISION: cibleId is the provision id (Provision.id).
  'PROVISION',
] as const;
export type SupportedCancellationTarget =
  (typeof SUPPORTED_CANCELLATION_TARGETS)[number];

export class CreateAnnulationDto {
  @IsIn(SUPPORTED_CANCELLATION_TARGETS)
  cible: SupportedCancellationTarget;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  cibleId: string;

  // Length rule (10–500 once trimmed) is enforced by the service and by a database CHECK.
  @IsString()
  @MaxLength(1000)
  motif: string;
}
