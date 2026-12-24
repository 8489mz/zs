/*
 * Collections + damaged swaps (van-sales split-3 out of VanSalesService).
 * Pure move: the 9 field-collection / damaged-swap / rep-scope methods,
 * unchanged, behind the VanSalesService delegating facade. The facade owns
 * the injected services; this service receives them bound via
 * VanCollectionsAndSwapsDeps, so the moved bodies are byte-identical to
 * the originals. recordFieldCollection itself STAYS in the facade: specs
 * monkey-patch recordFieldCollectionInternal on the facade instance and
 * read the static dedup maps off VanSalesService, so the outer wrapper
 * and its statics are the seam and must not move.
 */
import { Kysely } from '../../../database/kysely';
import type { RepRouteGateResult } from '../../../common/utils/rep-route-gate';
import { AuditService } from '../../../core/audit/audit.service';
import { Database } from '../../../database/database.types';
import { AccountingPostingService } from '../../accounting/accounting-posting.service';
import { VanFraudRadarService } from './van-fraud-radar.service';
import { RecordFieldCollectionSlice } from './van-collections-and-swaps/record-field-collection.slice';
import { SubmitDamagedSwapSlice } from './van-collections-and-swaps/execute-damaged-swap.slice';
import { ApproveDamagedSwapSlice } from './van-collections-and-swaps/approve-damaged-swap.slice';
import { RepScopedReadsSlice } from './van-collections-and-swaps/rep-scoped-reads.slice';
import type { VanCollectionsAndSwapsDeps } from './van-collections-and-swaps/van-collections-and-swaps.types';

export class VanCollectionsAndSwapsService {
  private readonly db: Kysely<Database>;
  private readonly audit: AuditService;
  private readonly accountingPosting: AccountingPostingService;
  private readonly vanFraudRadarService: VanFraudRadarService;
  private readonly generateDailySequenceNumber: VanCollectionsAndSwapsDeps['generateDailySequenceNumber'];
  private readonly recordSuspicionEvent: VanCollectionsAndSwapsDeps['recordSuspicionEvent'];
  private readonly resolveSystemAuthContext: VanCollectionsAndSwapsDeps['resolveSystemAuthContext'];
  private readonly verifySupervisorPin: VanCollectionsAndSwapsDeps['verifySupervisorPin'];
  private readonly moveVanStock: VanCollectionsAndSwapsDeps['moveVanStock'];

  constructor(deps: VanCollectionsAndSwapsDeps) {
    this.db = deps.db;
    this.audit = deps.audit;
    this.accountingPosting = deps.accountingPosting;
    this.vanFraudRadarService = deps.vanFraudRadarService;
    this.generateDailySequenceNumber = deps.generateDailySequenceNumber;
    this.recordSuspicionEvent = deps.recordSuspicionEvent;
    this.resolveSystemAuthContext = deps.resolveSystemAuthContext;
    this.verifySupervisorPin = deps.verifySupervisorPin;
    this.moveVanStock = deps.moveVanStock;
  }

  private get anyDb(): any {
    return this.db;
  }

  private get collectionsDeps(): VanCollectionsAndSwapsDeps {
    return {
      db: this.db,
      audit: this.audit,
      accountingPosting: this.accountingPosting,
      vanFraudRadarService: this.vanFraudRadarService,
      generateDailySequenceNumber: this.generateDailySequenceNumber,
      recordSuspicionEvent: this.recordSuspicionEvent,
      resolveSystemAuthContext: this.resolveSystemAuthContext,
      verifySupervisorPin: this.verifySupervisorPin,
      moveVanStock: this.moveVanStock,
    };
  }

  private recordFieldCollectionSliceInstance?: RecordFieldCollectionSlice;
  private get recordFieldCollectionSlice(): RecordFieldCollectionSlice {
    return (this.recordFieldCollectionSliceInstance ??= new RecordFieldCollectionSlice(this.collectionsDeps));
  }

  private submitDamagedSwapSliceInstance?: SubmitDamagedSwapSlice;
  private get submitDamagedSwapSlice(): SubmitDamagedSwapSlice {
    return (this.submitDamagedSwapSliceInstance ??= new SubmitDamagedSwapSlice(this.collectionsDeps));
  }

  private approveDamagedSwapSliceInstance?: ApproveDamagedSwapSlice;
  private get approveDamagedSwapSlice(): ApproveDamagedSwapSlice {
    return (this.approveDamagedSwapSliceInstance ??= new ApproveDamagedSwapSlice(this.collectionsDeps));
  }

  private repScopedReadsSliceInstance?: RepScopedReadsSlice;
  private get repScopedReadsSlice(): RepScopedReadsSlice {
    return (this.repScopedReadsSliceInstance ??= new RepScopedReadsSlice(this.collectionsDeps));
  }

  async recordFieldCollectionInternal(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: {
      tripId: number;
      customerId: number;
      amount: number;
      paymentMethod?: 'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer';
      transferReference?: string;
      transferReceiptUrl?: string;
      supervisorOverridePin?: string;
      notes?: string;
      gpsLat?: number;
      gpsLng?: number;
      clientTxId?: string;
      offlineCreatedAt?: string;
    },
  ) {
    return this.recordFieldCollectionSlice.recordFieldCollectionInternal(repId, tenantId, accountId, payload);
  }

  // INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL: the driver endpoint only
  // submits a pending swap request; nothing moves until a supervisor
  // approves it (approveDamagedSwap) or refuses it (rejectDamagedSwap).
  async submitDamagedSwap(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: {
      tripId: number;
      customerId: number;
      saleId: number;
      damagedProductId: number;
      damagedQty: number;
      damageReason?: string;
      replacementProductId: number;
      replacementQty: number;
      notes?: string;
      clientTxId?: string;
    },
  ): Promise<{
    ok: boolean;
    swapId: number;
    status: 'pending_approval' | 'approved' | 'rejected';
    damagedProductName: string;
    replacementProductName: string;
    damagedQty: number;
    replacementQty: number;
    priceDifference: number;
    messageAr: string;
  }> {
    return this.submitDamagedSwapSlice.submitDamagedSwap(repId, tenantId, accountId, payload);
  }

  async approveDamagedSwap(
    tenantId: string,
    accountId: string,
    swapId: number,
    approvedByUserId: number,
  ): Promise<{
    ok: boolean;
    swapId: number;
    status: 'pending_approval' | 'approved' | 'rejected';
    damagedProductName: string;
    replacementProductName: string;
    damagedQty: number;
    replacementQty: number;
    priceDifference: number;
    messageAr: string;
  }> {
    return this.approveDamagedSwapSlice.approveDamagedSwap(tenantId, accountId, swapId, approvedByUserId);
  }

  async rejectDamagedSwap(
    tenantId: string,
    swapId: number,
    rejectionReason: string,
    rejectedByUserId: number,
  ): Promise<{ ok: boolean; swapId: number; status: 'rejected' }> {
    return this.approveDamagedSwapSlice.rejectDamagedSwap(tenantId, swapId, rejectionReason, rejectedByUserId);
  }

  async listDamagedSwaps(
    tenantId: string,
    filters: { status?: string; repId?: number; tripId?: number; customerId?: number } = {},
  ) {
    let query = this.anyDb
      .selectFrom('van_damaged_swaps as vds')
      .leftJoin('products as dp', (join: any) =>
        join.onRef('dp.id', '=', 'vds.damaged_product_id').onRef('dp.tenant_id', '=', 'vds.tenant_id'),
      )
      .leftJoin('products as rp', (join: any) =>
        join.onRef('rp.id', '=', 'vds.replacement_product_id').onRef('rp.tenant_id', '=', 'vds.tenant_id'),
      )
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 'vds.customer_id').onRef('c.tenant_id', '=', 'vds.tenant_id'),
      )
      .leftJoin('delivery_representatives as dr', (join: any) =>
        join.onRef('dr.id', '=', 'vds.rep_id').onRef('dr.tenant_id', '=', 'vds.tenant_id'),
      )
      .select([
        'vds.id',
        'vds.trip_id as tripId',
        'vds.rep_id as repId',
        'dr.name as repName',
        'vds.customer_id as customerId',
        'c.name as customerName',
        'vds.damaged_product_id as damagedProductId',
        'dp.name as damagedProductName',
        'vds.damaged_qty as damagedQty',
        'vds.damage_reason as damageReason',
        'vds.replacement_product_id as replacementProductId',
        'rp.name as replacementProductName',
        'vds.replacement_qty as replacementQty',
        'vds.price_difference as priceDifference',
        'vds.status',
        'vds.approved_by_user_id as approvedByUserId',
        'vds.approved_at as approvedAt',
        'vds.rejected_reason as rejectedReason',
        'vds.notes',
        'vds.created_at as createdAt',
      ])
      .where('vds.tenant_id', '=', tenantId)
      .orderBy('vds.id', 'desc');
    if (filters.status) query = query.where('vds.status', '=', filters.status);
    if (filters.repId != null) query = query.where('vds.rep_id', '=', filters.repId);
    if (filters.tripId != null) query = query.where('vds.trip_id', '=', filters.tripId);
    if (filters.customerId != null) query = query.where('vds.customer_id', '=', filters.customerId);
    return query.execute();
  }

  async assertTripOwnedByRep(tenantId: string, tripId: number, repId: number): Promise<void> {
    return this.repScopedReadsSlice.assertTripOwnedByRep(tenantId, tripId, repId);
  }

  async listRepServedCustomerIds(tenantId: string, repId: number): Promise<Set<number>> {
    return this.repScopedReadsSlice.listRepServedCustomerIds(tenantId, repId);
  }

  async assertRepServedCustomer(tenantId: string, repId: number, customerId: number): Promise<void> {
    return this.repScopedReadsSlice.assertRepServedCustomer(tenantId, repId, customerId);
  }

  async listCustomerServingRepIds(tenantId: string, customerId: number): Promise<Set<number>> {
    return this.repScopedReadsSlice.listCustomerServingRepIds(tenantId, customerId);
  }

  async assertRepRouteForSale(tenantId: string, repId: number, customerId: number): Promise<RepRouteGateResult> {
    return this.repScopedReadsSlice.assertRepRouteForSale(tenantId, repId, customerId);
  }

  async listTripDamagedSwaps(tenantId: string, tripId: number, repId?: number) {
    return this.repScopedReadsSlice.listTripDamagedSwaps(tenantId, tripId, repId);
  }
}
