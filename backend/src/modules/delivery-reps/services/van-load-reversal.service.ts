import { Inject, Injectable } from '@nestjs/common';
import { Kysely } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { allocateVehicleReturnToPermits } from './van-load-return-allocation.helper';

/**
 * INV-VAN-LOAD-REVERSAL-DOCUMENT: vehicle returns live in ONE place
 * (مخزن السيارة والجرد) and auto-allocate LIFO to the latest load
 * permits. This provider only exposes that allocation; the old
 * per-permit return door is removed.
 */
@Injectable()
export class VanLoadReversalService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  allocate(tenantId: string, repId: number, lines: { productId: number; qty: number }[]) {
    return allocateVehicleReturnToPermits(this.db, tenantId, repId, lines);
  }
}
