import { IsOptional, IsString, MaxLength } from 'class-validator';

export class ReverseCashMovementDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
