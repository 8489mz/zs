import { InstallmentInterestSchedulerService } from './services/installment-interest-scheduler.service';
import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module';
import { AuthFoundationModule } from '../../core/auth/auth.module';
import { HealthModule } from '../../core/health/health.module';
import { TenantAccountingFoundationPort } from '../../common/utils/tenant-accounting-foundation.port';
import { AccountingIntegrityPort } from '../../common/utils/accounting-integrity.port';
import { InventoryAdjustmentPostingPort } from '../../common/utils/inventory-adjustment-posting.port';
import { InventoryAdjustmentPostingAdapter } from './inventory-adjustment-posting.adapter';
import { SalePostingPort } from '../../common/utils/sale-posting.port';
import { SalePostingAdapter } from './sale-posting.adapter';
import { AccountingController } from './accounting.controller';
import { AccountingPostingService } from './accounting-posting.service';
import { AccountingService } from './accounting.service';
import { AccountingTenantFoundationService } from './accounting-tenant-foundation.service';
import { BalanceSheetService } from './services/balance-sheet.service';
import { TrialBalanceService } from './services/trial-balance.service';
import { AccountLedgerService } from './services/account-ledger.service';
import { CashFlowService } from './services/cash-flow.service';
import { AgedDebtsService } from './services/aged-debts.service';
import { PdcChequesService } from './services/pdc-cheques.service';
import { WithholdingTaxService } from './services/withholding-tax.service';
import { PaymentAllocationService } from './services/payment-allocation.service';
import { FiscalYearService } from './services/fiscal-year.service';
import { FixedAssetsSchedulerService } from './services/fixed-assets-scheduler.service';
import { AccountingRecoveryService } from './services/accounting-recovery.service';
import { CostCenterAllocationsService } from './services/cost-center-allocations.service';
import { ForexRevaluationService } from './services/forex-revaluation.service';
import { SaleEditRemediationService } from './services/sale-edit-remediation.service';
import { AccountingIntegrityService } from './services/accounting-integrity.service';
import { AccountingIntegritySchedulerService } from './services/accounting-integrity-scheduler.service';
import { ArCollectionsController } from './ar-collections.controller';
import { ArCollectionsService } from './services/ar-collections.service';

@Global()
@Module({
  imports: [DatabaseModule, AuthFoundationModule, HealthModule],
  controllers: [AccountingController, ArCollectionsController],
  providers: [
    InstallmentInterestSchedulerService,
    AccountingService,
    AccountingPostingService,
    InventoryAdjustmentPostingAdapter,
    { provide: InventoryAdjustmentPostingPort, useExisting: InventoryAdjustmentPostingAdapter },
    SalePostingAdapter,
    { provide: SalePostingPort, useExisting: SalePostingAdapter },
    AccountingTenantFoundationService,
    { provide: TenantAccountingFoundationPort, useExisting: AccountingTenantFoundationService },
    BalanceSheetService,
    TrialBalanceService,
    AccountLedgerService,
    CashFlowService,
    AgedDebtsService,
    PdcChequesService,
    WithholdingTaxService,
    PaymentAllocationService,
    FiscalYearService,
    FixedAssetsSchedulerService,
    AccountingRecoveryService,
    CostCenterAllocationsService,
    ForexRevaluationService,
    SaleEditRemediationService,
    AccountingIntegrityService,
    { provide: AccountingIntegrityPort, useExisting: AccountingIntegrityService },
    AccountingIntegritySchedulerService,
    ArCollectionsService,
  ],
  exports: [
    AccountingService,
    AccountingPostingService,
    InventoryAdjustmentPostingPort,
    SalePostingPort,
    AccountingTenantFoundationService,
    TenantAccountingFoundationPort,
    BalanceSheetService,
    TrialBalanceService,
    AccountLedgerService,
    CashFlowService,
    AgedDebtsService,
    PdcChequesService,
    WithholdingTaxService,
    PaymentAllocationService,
    FiscalYearService,
    FixedAssetsSchedulerService,
    AccountingRecoveryService,
    CostCenterAllocationsService,
    ForexRevaluationService,
    SaleEditRemediationService,
    AccountingIntegrityService,
    AccountingIntegrityPort,
    AccountingIntegritySchedulerService,
    ArCollectionsService,
  ],
})
export class AccountingModule {}
