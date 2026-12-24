import { IsIn, IsNotEmpty, IsString } from 'class-validator';
import { INDUSTRY_PROFILES } from '../../../core/tenant/industry-profiles';

/**
 * The activity switch accepts only real profile keys. Onboarding
 * preset ids (retail, wholesale, maritime, fashion, electronics,
 * custom) are mapped to profile keys by the frontend before this
 * call, so an unknown string is a wiring bug, not an alias to
 * normalize into a silent retail_general switch.
 */
export class UpdateActivityProfileDto {
  @IsString()
  @IsNotEmpty()
  @IsIn(Object.keys(INDUSTRY_PROFILES))
  activityType!: string;
}
