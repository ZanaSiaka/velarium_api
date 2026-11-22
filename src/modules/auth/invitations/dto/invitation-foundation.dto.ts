import { ArrayMaxSize, ArrayNotEmpty, ArrayUnique, IsArray, IsEmail, IsEnum, IsNotEmpty, IsNotIn, IsString, MaxLength } from 'class-validator';
import { Role } from '../../../../../generated/prisma/client';

/** Future inputs: actor, authority/version, hashes and status are never client-controlled. */
export class InvitationDraftDto {
  @IsString()
  @IsEmail()
  @MaxLength(254)
  email: string;

  @IsEnum(Role)
  role: Role;
}

export class GrantInvitationDelegationDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  delegateUserId: string;

  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @ArrayMaxSize(Object.values(Role).length - 1)
  @IsEnum(Role, { each: true })
  @IsNotIn([Role.AVOCAT], { each: true })
  assignableRoles: Role[];
}
