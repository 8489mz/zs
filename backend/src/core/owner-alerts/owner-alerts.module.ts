import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module';
import { AuditModule } from '../../core/audit/audit.module';
import { AuthFoundationModule } from '../../core/auth/auth.module';
import { OwnerAlertPort } from '../../common/utils/owner-alert.port';
import { CloudSaasOnlyGuard, OwnerAlertsAdminOnlyGuard } from './guards/cloud-saas-only.guard';
import { OwnerAlertSettingsCacheService } from './services/owner-alert-settings-cache.service';
import { OwnerAlertVelocityService } from './services/owner-alert-velocity.service';
import { OwnerAlertTelegramClientService } from './services/owner-alert-telegram-client.service';
import { OwnerAlertOutboxWorkerService } from './services/owner-alert-outbox-worker.service';
import { OwnerAlertEmitterService } from './services/owner-alert-emitter.service';
import { OwnerAlertManagementService } from './services/owner-alert-management.service';
import { OwnerAlertPresetService } from './services/owner-alert-preset.service';
import { OwnerAlertWebhookService } from './services/owner-alert-webhook.service';
import { OwnerAlertQueryCacheService } from './services/owner-alert-query-cache.service';
import { OwnerAlertQueriesService } from './services/owner-alert-queries.service';
import { OwnerAlertReportQueriesService } from './services/owner-alert-report-queries.service';
import { OwnerAlertStockQueriesService } from './services/owner-alert-stock-queries.service';
import { OwnerAlertSchedulerService } from './services/owner-alert-scheduler.service';
import { OwnerAlertsController } from './controllers/owner-alerts.controller';
import { OwnerAlertsWebhookController } from './controllers/owner-alerts-webhook.controller';

@Global()
@Module({
  imports: [DatabaseModule, AuditModule, AuthFoundationModule],
  controllers: [OwnerAlertsController, OwnerAlertsWebhookController],
  providers: [
    CloudSaasOnlyGuard,
    OwnerAlertsAdminOnlyGuard,
    OwnerAlertSettingsCacheService,
    OwnerAlertVelocityService,
    OwnerAlertTelegramClientService,
    OwnerAlertOutboxWorkerService,
    OwnerAlertEmitterService,
    OwnerAlertManagementService,
    OwnerAlertPresetService,
    OwnerAlertQueryCacheService,
    OwnerAlertQueriesService,
    OwnerAlertReportQueriesService,
    OwnerAlertStockQueriesService,
    OwnerAlertSchedulerService,
    OwnerAlertWebhookService,
    { provide: OwnerAlertPort, useExisting: OwnerAlertEmitterService },
  ],
  exports: [
    OwnerAlertPort,
    OwnerAlertSettingsCacheService,
    OwnerAlertVelocityService,
    OwnerAlertOutboxWorkerService,
    OwnerAlertQueryCacheService,
    OwnerAlertStockQueriesService,
    OwnerAlertSchedulerService,
  ],
})
export class OwnerAlertsModule {}
