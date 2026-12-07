import {
    IsDateString,
    IsEnum,
    IsNotEmpty,
    IsOptional,
    IsString,
    MaxLength,
} from 'class-validator';

import { TypePieceUtilisateur } from '../../../../generated/prisma/client';

export class CreateUserPieceDto {
    @IsEnum(TypePieceUtilisateur)
    type: TypePieceUtilisateur;

    @IsNotEmpty()
    @IsString()
    @MaxLength(255)
    nom: string;

    @IsNotEmpty()
    @IsString()
    @MaxLength(600)
    url: string;

    @IsOptional()
    @IsDateString()
    dateExpiration?: string;

    @IsOptional()
    @IsString()
    contratId?: string;
}