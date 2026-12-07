import { Type } from 'class-transformer';
import {
    IsInt,
    IsNotEmpty,
    Max,
    Min,
    IsString,
    MaxLength,
} from 'class-validator';

export class PresignUserPieceDto {
    @IsNotEmpty()
    @IsString()
    @MaxLength(255)
    filename: string;

    @IsNotEmpty()
    @IsString()
    @MaxLength(150)
    contentType: string;

    // PERM-05.1 — size announced by the browser (bytes): MANDATORY, checked BEFORE signing and signed into the upload URL;
    // the stored object size is always verified again when the piece is registered (the authoritative control).
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @Max(10 * 1024 * 1024)
    taille: number;
}
