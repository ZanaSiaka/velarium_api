import { IsString, MaxLength } from 'class-validator';

/** FINANCE F04.5d.2 — body of POST /provisions/:id/imputations/:imputationId/retrait. */
export class WithdrawImputationDto {
  // Length rule (10–500 once trimmed) is enforced by the service and by a database CHECK.
  @IsString()
  @MaxLength(1000)
  motif: string;
}
