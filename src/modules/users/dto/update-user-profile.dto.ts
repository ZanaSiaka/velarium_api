import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

/**
 * AUTH-02.3.4 — profile fields only. With the global ValidationPipe (whitelist +
 * forbidNonWhitelisted), any other property (role, active, password, email…) is rejected with 400.
 */
export class UpdateUserProfileDto {
  @IsString() @MinLength(1) @MaxLength(255) @Matches(/\S/)
  name: string;
}
