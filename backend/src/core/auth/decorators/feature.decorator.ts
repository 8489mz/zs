import { SetMetadata } from '@nestjs/common';

export const REQUIRED_FEATURE_KEY = 'required_feature';
export const RequireFeature = (featureCode: string) => SetMetadata(REQUIRED_FEATURE_KEY, featureCode);

/** A second feature one handler needs on top of its controller's, for PermissionsGuard. */
export const ADDITIONAL_FEATURE_KEY = 'additional_feature';
export const RequireAdditionalFeature = (featureCode: string) => SetMetadata(ADDITIONAL_FEATURE_KEY, featureCode);
