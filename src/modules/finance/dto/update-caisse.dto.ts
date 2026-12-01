import {
    IsArray,
    IsBoolean,
    IsEnum,
    IsNumber,
    IsOptional,
    IsString,
    Matches,
    Min,
} from 'class-validator';

import {
    Type,
} from 'class-transformer';

import {
    MoyenOperationCompte,
    TypeCaisse,
} from '../../../../generated/prisma/client';

export class UpdateCaisseDto {

    @IsOptional()
    @IsString()
    nom?: string;

    @IsOptional()
    @IsEnum(TypeCaisse)
    type?: TypeCaisse;

    // DEV-04.3 — XOF only (displayed « FCFA »); the currency of an account is never changed to another one.
    @IsOptional()
    @IsString()
    @Matches(/^\s*xof\s*$/i, { message: 'Les comptes financiers sont exclusivement en XOF (franc CFA, affiché FCFA).' })
    devise?: string;

    @IsOptional()
    @Type(() => Number)
    @IsNumber()
    @Min(0)
    soldeInitial?: number;

    @IsOptional()
    @IsString()
    institution?: string;

    @IsOptional()
    @IsString()
    identifiant?: string;

    @IsOptional()
    @IsString()
    titulaire?: string;

    @IsOptional()
    @IsArray()
    @IsEnum(
        MoyenOperationCompte,
        {
            each: true,
        },
    )
    moyensOperation?: MoyenOperationCompte[];

    @IsOptional()
    @IsBoolean()
    active?: boolean;
}