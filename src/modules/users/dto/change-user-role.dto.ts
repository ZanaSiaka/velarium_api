import { IsEnum } from 'class-validator';
import { Role } from '../../../../generated/prisma/client';

/** AUTH-02.3.4 — target role only; actor, authority and previous role are always read server-side. */
export class ChangeUserRoleDto {
  @IsEnum(Role)
  role: Role;
}
