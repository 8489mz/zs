import { Global, Module } from '@nestjs/common';
import { TelegramAlertsService } from './telegram-alerts.service';
import { SystemErrorIncidentService } from './system-error-incident.service';
import { SystemErrorDigestSchedulerService } from './system-error-digest-scheduler.service';

@Global()
@Module({
  providers: [TelegramAlertsService, SystemErrorIncidentService, SystemErrorDigestSchedulerService],
  exports: [TelegramAlertsService, SystemErrorIncidentService, SystemErrorDigestSchedulerService],
})
export class SystemAlertsModule {}
