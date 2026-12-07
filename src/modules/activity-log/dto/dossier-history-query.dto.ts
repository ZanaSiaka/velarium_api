import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

// DEV-12 — keyset pagination (limit 10 by default, cursor returned by the previous page). `limit` and `cursor`
// are validated by parsePageQuery (common/pagination/keyset.ts).
export class DossierHistoryQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(10)
  limit?: string;

  @IsOptional()
  @IsString()
  @MaxLength(400)
  cursor?: string;
}

export class ActivityLogQueryDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  dossierId?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  userId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  limit?: string;

  @IsOptional()
  @IsString()
  @MaxLength(400)
  cursor?: string;
}

export class ExportQueryDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  dossierId?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  userId?: string;
}
