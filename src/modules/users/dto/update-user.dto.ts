import { IsBoolean, IsEnum, IsNotEmpty, IsOptional } from 'class-validator';
import { Role } from '../../../../generated/prisma/client';

/**
 * DEPRECATED (AUTH-02.3.4) — legacy PATCH /users/:id. Only `name` is still applied.
 * `role` and `active` stay declared ONLY so that they reach the service and are refused
 * explicitly (403) instead of producing a generic validation error or being silently ignored.
 */
export class UpdateUserDto {
  @IsOptional()
  @IsNotEmpty()
  name?: string;

  @IsOptional()
  @IsEnum(Role)
  role?: Role;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}
