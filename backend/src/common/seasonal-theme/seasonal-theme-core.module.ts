import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module';
import { AuditModule } from '../../core/audit/audit.module';
import { SeasonalThemeConfigService } from './seasonal-theme-config.service';

@Module({
  imports: [DatabaseModule, AuditModule],
  providers: [SeasonalThemeConfigService],
  exports: [SeasonalThemeConfigService],
})
export class SeasonalThemeCoreModule {}
