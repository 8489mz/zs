import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Kysely, sql } from 'kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { assertTenantOwnsIds } from '../../../core/tenant/assert-tenant-owns-ids';
import { formatDailyDocumentNumber } from '../../../common/utils/document-number.util';
import { getTenantTimezone } from '../../../common/utils/tenant-timezone.util';
import { nextTenantSequence } from '../../../common/utils/daily-sequence.util';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { resolveBusinessDateKey } from '../../accounting/engines/accounting-date.engine';
import { currencyMoneyDigits } from '../../accounting/engines/money-minor-units.engine';
import { CreateCommercialSubscriptionDto, UpdateSubscriptionStatusDto } from '../dto/commercial-subscription.dto';
import { calculateSubscriptionTotals, calculateSubscriptionLineTotals } from '../engines/subscription-billing.engine';
import { resolveSaleTaxRate } from '../engines/sale-tax-rate.engine';
import { SalePostingPort } from '../../../common/utils/sale-posting.port';
import { assertSubscriptionApproval, assertSubscriptionCredit } from './commercial-subscription-gates.helper';
import { generateSubscriptionInvoice } from './commercial-subscription-invoice.helper';
import { SalesFinanceService } from './sales-finance.service';

@Injectable()
export class CommercialSubscriptionService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly finance: SalesFinanceService,
    @Inject(SalePostingPort) private readonly accountingPosting: SalePostingPort,
  ) {}

  private assertAccess(auth: AuthContext): void {
    if (
      auth.role === 'super_admin' ||
      auth.role === 'admin' ||
      auth.permissions.includes('sales') ||
      auth.permissions.includes('accounting')
    ) {
      return;
    }
    throw new ForbiddenException('Missing required permissions for subscription management');
  }

  /**
   * Reads the tenant's configured tax rate from settings, mirroring the
   * sales-write read (`taxRate` with the legacy `tax_rate` spelling as
   * fallback). Values are JSON-parsed like the sales settings map, so a
   * stored `14` and a stored `"14"` resolve identically. Returns
   * undefined when the tenant configured no rate; resolveSaleTaxRate
   * then treats the configured rate as 0 (exempt-only) per its contract.
   */
  private async resolveConfiguredTaxRate(tenantId: string): Promise<unknown> {
    const rows = await this.db
      .selectFrom('settings')
      .select(['key', 'value'])
      .where('tenant_id', '=', tenantId)
      .where('key', 'in', ['taxRate', 'tax_rate'])
      .execute();
    const map = new Map<string, any>();
    for (const row of rows as Array<{ key: string; value: unknown }>) {
      try {
        map.set(row.key, JSON.parse(String(row.value)));
      } catch {
        map.set(row.key, row.value);
      }
    }
    return map.get('taxRate') ?? map.get('tax_rate');
  }

  /**
   * Creates a new B2B commercial subscription contract
   */
  async createSubscription(auth: AuthContext, dto: CreateCommercialSubscriptionDto): Promise<any> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;
    await assertSubscriptionApproval(this.db, auth, dto.managerPin);

    // Verify customer exists
    const customer = await this.db
      .selectFrom('customers')
      .select(['id', 'name'])
      .where('id', '=', dto.customerId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    // Generate contract number if omitted
    let contractNumber = dto.contractNumber;
    if (!contractNumber) {
      const countRes = await this.db
        .selectFrom('commercial_subscriptions')
        .select(sql<number>`COUNT(*)`.as('count'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      const seq = await nextTenantSequence(
        this.db,
        tenantId,
        'commercial_subscriptions:SUB',
        Number(countRes?.count || 0),
      );
      contractNumber = formatDailyDocumentNumber('SUB', seq, new Date(), 4, await getTenantTimezone(this.db, tenantId));
    }

    // Calculate totals at the tenant's book precision (INV-SUBSCRIPTION-BILLING-DIGITS)
    const digits = currencyMoneyDigits(await tenantBaseCurrency(this.db, tenantId));
    // Tax F1 (same rule as createSale): a subscription line's tax rate is
    // the tenant's configured rate or 0 (exempt) — never whatever the
    // client sent. resolveSaleTaxRate throws SALE_TAX_RATE_MISMATCH
    // before any totals or rows are written, and the resolved rate is
    // what is stored and totalled, so the stored tax_rate and the
    // computed totals agree exactly. Applied per line: each line's
    // payload rate must equal the configured rate or 0.
    const configuredTaxRate = await this.resolveConfiguredTaxRate(tenantId);
    const resolvedLines = dto.lines.map((line) => ({
      ...line,
      taxRate: resolveSaleTaxRate(line.taxRate, configuredTaxRate),
    }));
    await assertTenantOwnsIds(this.db, tenantId, [
      { table: 'products', ids: resolvedLines.map((line) => line.productId) },
    ]);
    const totals = calculateSubscriptionTotals(resolvedLines, digits);
    await assertSubscriptionCredit(this.db, tenantId, dto.customerId, totals.grandTotal, digits);
    const subscriptionId = `sub_${randomUUID()}`;

    // Execute in transaction
    await this.db.transaction().execute(async (trx: any) => {
      await trx
        .insertInto('commercial_subscriptions')
        .values({
          id: subscriptionId,
          tenant_id: tenantId,
          contract_number: contractNumber,
          customer_id: dto.customerId,
          billing_period: dto.billingPeriod,
          next_billing_date: dto.startDate, // First invoice on start date
          auto_renew: dto.autoRenew !== false,
          recurring_amount: totals.grandTotal,
          status: 'active',
          payment_method: dto.paymentMethod || 'bank_transfer',
          start_date: dto.startDate,
          end_date: dto.endDate || null,
          notes: dto.notes || null,
          invoices_count: 0,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .execute();

      for (const line of resolvedLines) {
        const lineTotals = calculateSubscriptionLineTotals(line.quantity, line.unitPrice, line.taxRate || 0, digits);
        await trx
          .insertInto('commercial_subscription_lines')
          .values({
            id: `subl_${randomUUID()}`,
            tenant_id: tenantId,
            subscription_id: subscriptionId,
            product_id: line.productId || null,
            description: line.description,
            quantity: line.quantity,
            unit_price: line.unitPrice,
            tax_rate: line.taxRate || 0,
            total_price: lineTotals.totalAmount,
            created_at: new Date(),
          })
          .execute();
      }
    });

    return { success: true, subscriptionId, contractNumber };
  }

  /**
   * Retrieves subscriptions list with customer info
   */
  async getSubscriptions(auth: AuthContext, params?: { status?: string; search?: string }): Promise<any[]> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    let query = this.db
      .selectFrom('commercial_subscriptions as s')
      .innerJoin('customers as c', (join) =>
        join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
      )
      .select([
        's.id',
        's.contract_number',
        's.customer_id',
        'c.name as customer_name',
        'c.phone as customer_phone',
        's.billing_period',
        's.next_billing_date',
        's.auto_renew',
        's.recurring_amount',
        's.status',
        's.payment_method',
        's.start_date',
        's.end_date',
        's.notes',
        's.last_generated_at',
        's.invoices_count',
        's.created_at',
      ])
      .where('s.tenant_id', '=', tenantId);

    if (params?.status && params.status !== 'all') {
      query = query.where('s.status', '=', params.status);
    }
    if (params?.search && params.search.trim()) {
      const term = `%${params.search.trim()}%`;
      query = query.where((eb: any) =>
        eb.or([eb('s.contract_number', 'ilike', term), eb('c.name', 'ilike', term), eb('c.phone', 'ilike', term)]),
      );
    }

    return query.orderBy('s.created_at', 'desc').execute();
  }

  /**
   * Retrieves single subscription details including item lines
   */
  async getSubscriptionDetails(auth: AuthContext, id: string): Promise<any> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    const sub = await this.db
      .selectFrom('commercial_subscriptions as s')
      .innerJoin('customers as c', (join) =>
        join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
      )
      .select([
        's.id',
        's.contract_number',
        's.customer_id',
        'c.name as customer_name',
        'c.phone as customer_phone',
        'c.address as customer_address',
        's.billing_period',
        's.next_billing_date',
        's.auto_renew',
        's.recurring_amount',
        's.status',
        's.payment_method',
        's.start_date',
        's.end_date',
        's.notes',
        's.last_generated_invoice_id',
        's.last_generated_at',
        's.invoices_count',
        's.created_at',
      ])
      .where('s.id', '=', id)
      .where('s.tenant_id', '=', tenantId)
      .executeTakeFirst();

    if (!sub) {
      throw new NotFoundException('Subscription contract not found');
    }

    const lines = await this.db
      .selectFrom('commercial_subscription_lines as sl')
      .leftJoin('products as p', (join) =>
        join.onRef('p.id', '=', 'sl.product_id').onRef('p.tenant_id', '=', 'sl.tenant_id'),
      )
      .select([
        'sl.id',
        'sl.product_id',
        'p.name as product_name',
        'sl.description',
        'sl.quantity',
        'sl.unit_price',
        'sl.tax_rate',
        'sl.total_price',
      ])
      .where('sl.subscription_id', '=', id)
      .where('sl.tenant_id', '=', tenantId)
      .execute();

    return { subscription: sub, lines };
  }

  /**
   * Updates subscription contract status
   */
  async updateStatus(auth: AuthContext, id: string, dto: UpdateSubscriptionStatusDto): Promise<{ success: boolean }> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    if (dto.status === 'active') await assertSubscriptionApproval(this.db, auth, dto.managerPin);

    await this.db
      .updateTable('commercial_subscriptions')
      .set({
        status: dto.status,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .where('tenant_id', '=', scope.tenantId)
      .execute();

    return { success: true };
  }

  /**
   * Scheduled or manual engine run: Generates sales invoices for all due subscriptions.
   * One failing contract (credit limit, stock line, ...) never stops the others.
   */
  async generateDueInvoices(
    auth: AuthContext,
    managerPin?: string,
  ): Promise<{
    processedCount: number;
    generatedInvoices: string[];
    failures: Array<{ contractNumber: string; message: string }>;
  }> {
    this.assertAccess(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;
    await assertSubscriptionApproval(this.db, auth, managerPin);
    const now = new Date();
    // Billing-due is a business-day decision: compare the stored DATE
    // against the tenant-local day, not the UTC day.
    const todayKey = await resolveBusinessDateKey(this.db, tenantId, now);

    // Candidates only; each one is re-checked under its own row lock.
    const dueSubscriptions = await (this.db as any)
      .selectFrom('commercial_subscriptions as s')
      .select(['s.id', 's.contract_number'])
      .where('s.tenant_id', '=', tenantId)
      .where('s.status', '=', 'active')
      .where('s.next_billing_date', '<=', todayKey)
      .execute();

    const generatedInvoices: string[] = [];
    const failures: Array<{ contractNumber: string; message: string }> = [];
    const deps = { db: this.db, finance: this.finance, accountingPosting: this.accountingPosting };

    for (const sub of dueSubscriptions) {
      try {
        const invNumber = await generateSubscriptionInvoice(deps, auth, sub.id, todayKey, now);
        if (invNumber) generatedInvoices.push(invNumber);
      } catch (error) {
        failures.push({
          contractNumber: String(sub.contract_number || sub.id),
          message: error instanceof Error ? error.message : 'تعذر توليد الفاتورة',
        });
      }
    }

    return { processedCount: generatedInvoices.length, generatedInvoices, failures };
  }
}
