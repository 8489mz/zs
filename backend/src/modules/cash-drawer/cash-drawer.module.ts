import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module';
import { AuthFoundationModule } from '../../core/auth/auth.module';
import { AccountingModule } from '../accounting/accounting.module';
import { SettingsModule } from '../settings/settings.module';
import { CashDrawerController } from './cash-drawer.controller';
import { CashDrawerService } from './cash-drawer.service';
import { CashDrawerCounterpartService } from './cash-drawer-counterpart.service';
import { CashDrawerBalancePort } from '../../common/utils/cash-drawer-balance.port';

// @Global() so Purchases, Treasury, and Returns resolve CashDrawerBalancePort
// without importing CashDrawerModule directly (keeps module-boundary graph acyclic).
@Global()
@Module({
  imports: [DatabaseModule, AuthFoundationModule, AccountingModule, SettingsModule],
  controllers: [CashDrawerController],
  providers: [
    CashDrawerService,
    CashDrawerCounterpartService,
    { provide: CashDrawerBalancePort, useExisting: CashDrawerService },
  ],
  exports: [CashDrawerService, CashDrawerBalancePort],
})
export class CashDrawerModule {}
