import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import {
  InventoryAdjustmentPostingPort,
  type InventoryAdjustmentPostingResult,
} from '../../common/utils/inventory-adjustment-posting.port';
import { AccountingPostingService, type DbOrTx } from './accounting-posting.service';
import { tenantBaseCurrency } from './accounting-currency';
import { currencyMoneyDigits } from './engines/money-minor-units.engine';

/**
 * Accounting-side implementation of InventoryAdjustmentPostingPort.
 * A separate adapter (not inheritance on AccountingPostingService,
 * which sits exactly at the 1000-line cap) so settings can reverse
 * inventory value through the accounting gate via the core port
 * without a settings -> accounting import edge.
 */
@Injectable()
export class InventoryAdjustmentPostingAdapter extends InventoryAdjustmentPostingPort {
  constructor(private readonly accountingPosting: AccountingPostingService) {
    super();
  }

  async postInventoryAdjustment(
    queryable: DbOrTx,
    movementId: number,
    auth: AuthContext,
  ): Promise<InventoryAdjustmentPostingResult> {
    return this.accountingPosting.postInventoryAdjustment(queryable, movementId, auth);
  }

  /** Book digits via the shared tenant currency resolver. */
  async tenantMoneyDigits(queryable: DbOrTx, tenantId: string): Promise<2 | 3> {
    return currencyMoneyDigits(await tenantBaseCurrency(queryable, tenantId));
  }
}
