import {
  IsDateString,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Min,
} from 'class-validator';

import { Transform, Type } from 'class-transformer';

import {
  MoyenOperationCompte,
} from '../../../../generated/prisma/client';
import type { DeviseAffichage } from '../../../../generated/prisma/client';
import { DISPLAY_CURRENCIES, DISPLAY_RATE_FORMAT, DISPLAY_RATE_MESSAGE } from '../../factures/facture-display-currency';
import { displayRateText } from '../../factures/dto/create-facture.dto';

export class CreateProvisionDto {
  // ============================================================
  // DOSSIER
  // ============================================================

  @IsNotEmpty()
  @IsString()
  dossierId: string;

  // ============================================================
  // MONTANT
  // ============================================================

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  montant: number;

  // ============================================================
  // COMPTE D'ENCAISSEMENT
  // ============================================================

  @IsNotEmpty()
  @IsString()
  caisseId: string;

  // ============================================================
  // MOYEN DE PAIEMENT
  // ============================================================

  @IsNotEmpty()
  @IsEnum(MoyenOperationCompte)
  moyenPaiement: MoyenOperationCompte;

  // ============================================================
  // DATE
  // ============================================================

  @IsOptional()
  @IsDateString()
  datePaiement?: string;

  // ============================================================
  // REFERENCE DU PAIEMENT
  // ============================================================

  @IsOptional()
  @IsString()
  reference?: string;

  // ============================================================
  // NOTE
  // ============================================================

  @IsOptional()
  @IsString()
  note?: string;

  // ============================================================
  // DEV-04.6 — DEVISE D'AFFICHAGE DU REÇU (facultative, indicative)
  // Absente : reçu en FCFA uniquement (comportement antérieur). Figée sur le reçu à l'émission.
  // ============================================================

  @IsOptional()
  @IsIn(DISPLAY_CURRENCIES)
  deviseAffichage?: DeviseAffichage;

  /** Nombre de FCFA pour 1 EUR / USD, texte décimal exact, > 0, 6 décimales au plus. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => displayRateText(value))
  @IsString()
  @Matches(DISPLAY_RATE_FORMAT, { message: DISPLAY_RATE_MESSAGE })
  tauxAffichage?: string;
}
