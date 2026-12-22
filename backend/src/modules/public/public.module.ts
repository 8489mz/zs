import { Module } from '@nestjs/common';
import { InMemoryRateLimitService } from '../../common/security/in-memory-rate-limit.service';
import { SeasonalThemeCoreModule } from '../../common/seasonal-theme/seasonal-theme-core.module';
import { DatabaseModule } from '../../database/database.module';
import { SaasAdminModule } from '../saas-admin/saas-admin.module';
import { PublicController } from './public.controller';
import { PublicTrialSignupService } from './public-trial-signup.service';
import { TrialSignupMailService } from './trial-signup-mail.service';
import { PricingCatalogService } from '../tenant-subscription/pricing/pricing-catalog.service';

@Module({
  imports: [DatabaseModule, SaasAdminModule, SeasonalThemeCoreModule],
  controllers: [PublicController],
  providers: [InMemoryRateLimitService, PublicTrialSignupService, TrialSignupMailService, PricingCatalogService],
})
export class PublicModule {}
