import { Module } from '@nestjs/common';
import { AuditModule } from '../../core/audit/audit.module';
import { HealthModule } from '../../core/health/health.module';
import { DeliveryRepsController } from './delivery-reps.controller';
import { DriverPortalController } from './driver-portal.controller';
import { VanSalesController } from './van-sales.controller';
import { VanSalesAdminController } from './van-sales-admin.controller';
import { VanDiscountOtpController } from './controllers/van-discount-otp.controller';
import { DeliveryRepsService } from './delivery-reps.service';
import { VanSalesService } from './van-sales.service';
import { VanFleetService } from './services/van-fleet.service';
import { VanRequisitionsService } from './services/van-requisitions.service';
import { VanLoadReversalService } from './services/van-load-reversal.service';
import { VanPaymentReversalService } from './services/van-payment-reversal.service';
import { VanLateDiscountService } from './services/van-late-discount.service';
import { VanVehicleStockAdminService } from './services/van-vehicle-stock-admin.service';
import { VanReturnsService } from './services/van-returns.service';
import { VanTargetsService } from './services/van-targets.service';
import { VanTransfersService } from './services/van-transfers.service';
import { VanRoutesService } from './services/van-routes.service';
import { VanPreSalesService } from './services/van-pre-sales.service';
import { VanFraudRadarService } from './services/van-fraud-radar.service';
import { VanPromotionsService } from './services/van-promotions.service';
import { VanFieldExecutionService } from './services/van-field-execution.service';
import { VanOfflineQuarantineAlertService } from './services/van-offline-quarantine-alert.service';
import { VanDiscountApprovalOtpService } from './services/van-discount-approval-otp.service';
import { VanTransferReviewService } from './services/van-transfer-review.service';
import { VanShortageCaseService } from './services/van-rep-financial-ledger/van-shortage-case.service';
import { VanShortageCorrectionService } from './services/van-rep-financial-ledger/van-shortage-correction.service';
import { VanReportsController } from './van-reports/van-reports.controller';
import { VanReportsOverviewService } from './van-reports/van-reports-overview.service';
import { VanReportsTabsService } from './van-reports/van-reports-tabs.service';

import { DatabaseModule } from '../../database/database.module';
import { AccountingModule } from '../accounting/accounting.module';
import { SalesModule } from '../sales/sales.module';
import { SettingsModule } from '../settings/settings.module';

@Module({
  imports: [AuditModule, DatabaseModule, HealthModule, AccountingModule, SalesModule, SettingsModule],
  controllers: [
    DeliveryRepsController,
    DriverPortalController,
    VanSalesController,
    VanSalesAdminController,
    VanDiscountOtpController,
    VanReportsController,
  ],
  providers: [
    DeliveryRepsService,
    VanSalesService,
    VanFleetService,
    VanRequisitionsService,
    VanLoadReversalService,
    VanPaymentReversalService,
    VanLateDiscountService,
    VanVehicleStockAdminService,
    VanReturnsService,
    VanTargetsService,
    VanTransfersService,
    VanRoutesService,
    VanPreSalesService,
    VanFraudRadarService,
    VanPromotionsService,
    VanFieldExecutionService,
    VanOfflineQuarantineAlertService,
    VanDiscountApprovalOtpService,
    VanTransferReviewService,
    VanShortageCaseService,
    VanShortageCorrectionService,
    VanReportsOverviewService,
    VanReportsTabsService,
  ],
  exports: [
    DeliveryRepsService,
    VanSalesService,
    VanFleetService,
    VanRequisitionsService,
    VanReturnsService,
    VanTargetsService,
    VanTransfersService,
    VanRoutesService,
    VanPreSalesService,
    VanFraudRadarService,
    VanPromotionsService,
    VanFieldExecutionService,
    VanOfflineQuarantineAlertService,
    VanDiscountApprovalOtpService,
  ],
})
export class DeliveryRepsModule {}
