import { Transform, Type } from 'class-transformer';

import {
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { DeviseAffichage } from '../../../../generated/prisma/client';
import { DISPLAY_CURRENCIES, DISPLAY_RATE_FORMAT, DISPLAY_RATE_MESSAGE } from '../facture-display-currency';

export class LigneFactureDto {
  @IsNotEmpty()
  @IsString()
  description: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  quantite: number;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  prixUnitaire: number;
}

export class CreateFactureDto {
  @IsNotEmpty()
  @IsString()
  dossierId: string;

  @IsDateString()
  dateEcheance: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => LigneFactureDto)
  lignes: LigneFactureDto[];

  // DEV-04.4 — optional INDICATIVE display currency. Both absent → XOF only (unchanged behaviour).
  // Currency and rate go together (checked by displaySetting); XOF stays the only accounting currency.
  @IsOptional()
  @IsIn(DISPLAY_CURRENCIES)
  deviseAffichage?: DeviseAffichage;

  /** Number of XOF for 1 EUR / USD, decimal text (or JSON number), > 0, at most 6 decimal places. */
  @IsOptional()
  @Transform(({ value }) => displayRateText(value))
  @IsString()
  @Matches(DISPLAY_RATE_FORMAT, { message: DISPLAY_RATE_MESSAGE })
  tauxAffichage?: string;
}

/**
 * DEV-04.4 — rate correction, addition or withdrawal on an existing invoice.
 * `deviseAffichage: null` withdraws the display currency (then no rate); the key is REQUIRED so that
 * "absent" can never be mistaken for a withdrawal.
 */
export class CorrectionTauxAffichageDto {
  @ValidateIf((_, value) => value !== null)
  @IsIn(DISPLAY_CURRENCIES)
  deviseAffichage: DeviseAffichage | null;

  @IsOptional()
  @Transform(({ value }) => displayRateText(value))
  @IsString()
  @Matches(DISPLAY_RATE_FORMAT, { message: DISPLAY_RATE_MESSAGE })
  tauxAffichage?: string;

  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(5, 500)
  motif: string;
}

/** JSON numbers are accepted as their exact decimal text; anything else is left to the validators. */
export function displayRateText(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' ? value.trim() : value;
}
