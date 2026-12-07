import { ArrayMaxSize, IsArray, IsDateString, IsEnum, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { EvenementType } from '../../../../generated/prisma/client';

export class CreateEvenementDto {
  @IsString()
  @IsNotEmpty()
  title: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsDateString({ strict: true })
  start: string;

  @IsOptional()
  @IsDateString({ strict: true })
  end?: string | null;

  @IsOptional()
  @IsString()
  color?: string | null;

  @IsEnum(EvenementType)
  eventType: EvenementType;

  @IsOptional()
  @IsString()
  location?: string | null;

  @IsOptional()
  @IsString()
  dossierId?: string | null;

  // PERM-03.2 — participants (general events only): the right to CONSULT. The creator is always added.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  participantIds?: string[];
}
