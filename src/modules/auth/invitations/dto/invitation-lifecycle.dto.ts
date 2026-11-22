import { Type } from 'class-transformer';
import { IsEmail, IsEnum, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { UserInvitationStatus } from '../../../../../generated/prisma/client';
import { BcryptPassword } from '../../dto/auth-password.validator';

export class InvitationListQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1_000_000)
  page = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit = 20;

  @IsOptional() @IsEnum(UserInvitationStatus)
  status?: UserInvitationStatus;
}
export class ValidateInvitationActivationDto {
  @IsString() @Matches(/^[a-f0-9]{64}$/)
  token: string;

  @IsString() @IsEmail() @MaxLength(254)
  email: string;

  @IsString() @MinLength(1) @MaxLength(128)
  provisionalPassword: string;
}
export class ActivateInvitationDto extends ValidateInvitationActivationDto {
  // Required by the existing User model; never infer a person's name from email.
  @IsString() @MinLength(1) @MaxLength(255) @Matches(/\S/)
  name: string;

  @IsString() @MinLength(8) @BcryptPassword()
  newPassword: string;

  @IsString() @MinLength(8) @BcryptPassword()
  confirmPassword: string;
}
