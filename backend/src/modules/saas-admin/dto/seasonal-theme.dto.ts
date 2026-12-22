import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  ALLOWED_REMOTE_SEASONAL_THEMES,
  type RemoteSeasonalThemeValue,
} from '../../../common/seasonal-theme/seasonal-theme.types';

export class UpdateSeasonalThemeDto {
  @IsString()
  @IsIn(ALLOWED_REMOTE_SEASONAL_THEMES)
  activeTheme!: RemoteSeasonalThemeValue;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  startsAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  endsAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(140)
  customGreetingAr?: string;

  @IsOptional()
  @IsString()
  @MaxLength(140)
  customGreetingEn?: string;
}
