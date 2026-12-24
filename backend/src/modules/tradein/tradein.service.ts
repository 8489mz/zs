import { Inject, Injectable, Optional } from '@nestjs/common';
import { Kysely, sql } from '../../database/kysely';
import { AuditService } from '../../core/audit/audit.service';
import { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../core/auth/utils/tenant-boundary';
import { AppError } from '../../common/errors/app-error';
import { KYSELY_DB } from '../../database/database.constants';
import { Database } from '../../database/database.types';
import { TransactionHelper } from '../../database/helpers/transaction.helper';
import { recordStockMovement } from '../../common/utils/stock-movement-writer';
import {
  assertSerialLocationBalance,
  countActiveSerialsAtLocation,
  lockSerialLocationBalance,
  resolveSerialLocationId,
} from '../../common/utils/serial-location-balance.helper';

import { recordTreasuryTransaction } from '../../common/utils/treasury-transaction-writer';
import { resolveDrawerCashLink } from '../../common/utils/drawer-cash-link.util';
import { requireMainTreasuryAccountId } from '../../common/utils/main-treasury-account.util';
import { CashDrawerBalancePort } from '../../common/utils/cash-drawer-balance.port';
import { formatDailyDocumentNumber } from '../../common/utils/document-number.util';
import { getTenantTimezone } from '../../common/utils/tenant-timezone.util';
import { UpsertTradeInDto } from './dto/upsert-tradein.dto';
import { normalizeArabicSearch } from '../../common/utils/arabic-search.util';
import { valueStockReceipt } from '../accounting/inventory-valuation';
import { AccountingPostingService } from '../accounting/accounting-posting.service';
import { tenantBaseCurrency } from '../accounting/accounting-currency';
import { currencyMoneyDigits, toMinorUnits } from '../accounting/engines/money-minor-units.engine';

/**
 * Pure link check for an exchange trade-in (D-M3-P10-1): the linked
 * sale must exist (the service query is tenant-scoped, so a null row
 * also covers a sale of another tenant — never leak its existence)
 * and must be a posted sale. A draft or cancelled sale settles
 * nothing, so it cannot absorb a trade-in credit.
 */
export function assertExchangeSaleLink(sale: { status: string } | null | undefined): void {
  if (!sale) {
    throw new AppError('Linked sale for the exchange does not exist', 'TRADEIN_EXCHANGE_SALE_NOT_FOUND', 404);
  }
  if (sale.status !== 'posted') {
    throw new AppError('Linked sale for the exchange is not a posted sale', 'TRADEIN_EXCHANGE_SALE_NOT_POSTED', 422);
  }
}

@Injectable()
export class TradeInService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly tx: TransactionHelper,
    private readonly audit: AuditService,
    private readonly accountingPosting: AccountingPostingService,
    @Optional() private readonly cashDrawer?: CashDrawerBalancePort,
  ) {}

  async listTransactions(
    auth: AuthContext,
    filters?: {
      q?: string;
      page?: number;
      pageSize?: number;
    },
  ) {
    const scope = requireTenantScope(auth);
    let baseQuery = this.db.selectFrom('trade_in_transactions').where('tenant_id', '=', scope.tenantId);

    if (filters?.q && filters.q.trim()) {
      const term = `%${normalizeArabicSearch(filters.q)}%`;
      baseQuery = baseQuery.where(sql<boolean>`(
        lower(doc_no) like ${term}
        OR TRANSLATE(LOWER(COALESCE(seller_name, '')), 'أإآٱٲٳؤئىة', 'ااااااويهه') LIKE ${term}
        OR lower(seller_phone) like ${term}
        OR lower(seller_national_id) like ${term}
        OR lower(serial_number) like ${term}
        OR TRANSLATE(LOWER(COALESCE(device_model, '')), 'أإآٱٲٳؤئىة', 'ااااااويهه') LIKE ${term}
      )`);
    }

    const totalRes = await baseQuery.select((eb) => eb.fn.count('id').as('count')).executeTakeFirst();
    const total = Number(totalRes?.count || 0);

    const page = Math.max(1, Number(filters?.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(filters?.pageSize || 25)));
    const offset = (page - 1) * pageSize;

    const items = await baseQuery.selectAll().orderBy('id', 'desc').limit(pageSize).offset(offset).execute();

    return {
      // Prompt 9: the general list never carries the seller national id
      // or signature data — those live on the single-transaction read.
      transactions: items.map((t) => ({
        id: String(t.id),
        docNo: t.doc_no,
        sellerName: t.seller_name,
        sellerPhone: t.seller_phone,
        deviceBrand: t.device_brand,
        deviceModel: t.device_model,
        serialNumber: t.serial_number,
        imei2: t.imei_2,
        deviceConditionNotes: t.device_condition_notes,
        agreedPurchasePrice: Number(t.agreed_purchase_price),
        transactionType: t.transaction_type,
        createdProductId: t.created_product_id ? String(t.created_product_id) : null,
        saleId: t.sale_id ? String(t.sale_id) : null,
        paymentMethod: t.payment_method,
        branchId: t.branch_id ? String(t.branch_id) : null,
        locationId: t.location_id ? String(t.location_id) : null,
        notes: t.notes,
        createdAt: t.created_at,
      })),
      pagination: {
        page,
        pageSize,
        totalItems: total,
        totalPages: Math.ceil(total / pageSize),
      },
    };
  }

  async getTransaction(id: number, auth: AuthContext) {
    const scope = requireTenantScope(auth);
    const item = await this.db
      .selectFrom('trade_in_transactions')
      .selectAll()
      .where('tenant_id', '=', scope.tenantId)
      .where('id', '=', id)
      .executeTakeFirst();

    if (!item) {
      throw new AppError('عملية شراء المستعمل غير موجودة', 'TRADEIN_NOT_FOUND', 404);
    }

    return {
      transaction: {
        id: String(item.id),
        docNo: item.doc_no,
        sellerName: item.seller_name,
        sellerPhone: item.seller_phone,
        sellerNationalId: item.seller_national_id,
        deviceBrand: item.device_brand,
        deviceModel: item.device_model,
        serialNumber: item.serial_number,
        imei2: item.imei_2,
        deviceConditionNotes: item.device_condition_notes,
        agreedPurchasePrice: Number(item.agreed_purchase_price),
        transactionType: item.transaction_type,
        createdProductId: item.created_product_id ? String(item.created_product_id) : null,
        saleId: item.sale_id ? String(item.sale_id) : null,
        paymentMethod: item.payment_method,
        signatureData: item.signature_data,
        branchId: item.branch_id ? String(item.branch_id) : null,
        locationId: item.location_id ? String(item.location_id) : null,
        notes: item.notes,
        createdAt: item.created_at,
      },
    };
  }

  async createTransaction(payload: UpsertTradeInDto, auth: AuthContext) {
    const scope = requireTenantScope(auth);
    const result = await this.tx.runInTransaction(this.db, async (trx) => {
      // A lost HTTP response or two cashier clicks must not purchase and pay
      // for the same serial twice. Serialize the tenant+serial check across
      // connections before creating stock, serial and treasury rows.
      const serial = payload.serialNumber.trim();
      await sql`SELECT pg_advisory_xact_lock(hashtext(${scope.tenantId}), hashtext(${serial}))`.execute(trx);
      const existingIntake = await trx
        .selectFrom('trade_in_transactions')
        .select(['id', 'doc_no'])
        .where('tenant_id', '=', scope.tenantId)
        .where('serial_number', '=', serial)
        .orderBy('id', 'desc')
        .executeTakeFirst();
      if (existingIntake) {
        // If an intake exists, verify if the serial is still active in stock.
        // A serial currently in stock cannot be purchased again.
        // If the serial was sold or retired, a new trade-in cycle is permitted.
        const serialRow = await trx
          .selectFrom('product_serials')
          .select(['id', 'status'])
          .where('tenant_id', '=', scope.tenantId)
          .where('serial_number', '=', serial)
          .orderBy('id', 'desc')
          .executeTakeFirst();
        if (serialRow && serialRow.status === 'in_stock') {
          throw new AppError(
            `Device serial already has trade-in document ${existingIntake.doc_no}; reconcile the original before retrying`,
            'TRADEIN_DUPLICATE_SERIAL',
            409,
          );
        } else if (!serialRow) {
          throw new AppError(
            `Device serial already has trade-in document ${existingIntake.doc_no}; reconcile the original before retrying`,
            'TRADEIN_DUPLICATE_SERIAL',
            409,
          );
        }
      }
      const agreed = Number(payload.agreedPurchasePrice);
      if (!Number.isFinite(agreed) || agreed < 0) {
        throw new AppError('Trade-in acquisition value is invalid', 'TRADEIN_COST_INVALID', 400);
      }
      try {
        toMinorUnits(agreed, currencyMoneyDigits(await tenantBaseCurrency(trx, scope.tenantId)));
      } catch {
        throw new AppError(
          'Trade-in cost exceeds tenant currency minor-unit precision',
          'TRADEIN_CURRENCY_PRECISION_INVALID',
          422,
        );
      }
      const transactionType = payload.transactionType ?? 'cash_purchase';
      if (transactionType !== 'cash_purchase' && transactionType !== 'exchange_trade_in') {
        throw new AppError('Trade-in transaction type is not supported', 'TRADEIN_TYPE_UNSUPPORTED', 422);
      }
      const isExchange = transactionType === 'exchange_trade_in';
      let exchangeCustomerId: number | null = null;
      if (isExchange) {
        // An exchange settles the used device against the new-device
        // sale it links: the sale must exist, belong to this tenant
        // and be posted, or the link is meaningless.
        if (!payload.saleId || !Number.isSafeInteger(payload.saleId) || payload.saleId <= 0) {
          throw new AppError(
            'An exchange trade-in must link the new-device sale',
            'TRADEIN_EXCHANGE_SALE_REQUIRED',
            422,
          );
        }
        const linkedSale = await trx
          .selectFrom('sales')
          .select([
            'id',
            'status',
            'customer_id',
            'total',
            'paid_amount',
            sql<number>`COALESCE(NULLIF(to_jsonb(sales)->>'store_credit_used', '')::numeric, 0)`.as(
              'store_credit_used',
            ),
          ])
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', payload.saleId)
          .forUpdate()
          .executeTakeFirst();
        assertExchangeSaleLink(linkedSale);
        // Prompt 6 [P4]: the exchange credit is capped at the sale's
        // remaining receivable and needs a customer to credit.
        if (agreed > 0) {
          if (!linkedSale?.customer_id) {
            throw new AppError(
              'A valued exchange needs a sale with a customer to credit',
              'TRADEIN_EXCHANGE_CUSTOMER_REQUIRED',
              422,
            );
          }
          const receivable =
            Number(linkedSale.total || 0) -
            Number(linkedSale.paid_amount || 0) -
            Number(linkedSale.store_credit_used || 0);
          if (agreed > receivable + 0.0005) {
            throw new AppError(
              `Trade-in value ${agreed} exceeds the sale remaining receivable ${receivable}`,
              'TRADEIN_EXCHANGE_EXCEEDS_RECEIVABLE',
              422,
            );
          }
          exchangeCustomerId = Number(linkedSale.customer_id);
        }
        if (agreed > 0 && !payload.createdProductId && !payload.autoAddToInventory) {
          throw new AppError(
            'A valued exchange must stock the used device (link a product or auto-add it to inventory)',
            'TRADEIN_EXCHANGE_PRODUCT_REQUIRED',
            422,
          );
        }
      } else if (
        agreed > 0 &&
        (!['cash', 'bank'].includes(payload.paymentMethod ?? 'cash') ||
          (!payload.createdProductId && !payload.autoAddToInventory))
      ) {
        throw new AppError(
          'Paid trade-in requires a physical receipt and immediate cash or default-bank payout',
          'TRADEIN_POSTING_UNSUPPORTED',
          422,
        );
      }
      const conditionState = payload.deviceConditionState || 'used';
      const stateSuffixMap: Record<string, string> = {
        new_sealed: '(جديد متبرشم)',
        like_new: '(كسر زيرو)',
        used: '(مستعمل)',
        for_parts: '(قطع غيار)',
      };
      const conditionLabelMap: Record<string, string> = {
        new_sealed: 'جديد متبرشم (Sealed)',
        like_new: 'كسر زيرو (Like New)',
        used: 'مستعمل (Used)',
        for_parts: 'قطع غيار / تالف (For Parts)',
      };

      const conditionTag = conditionLabelMap[conditionState] || 'مستعمل';
      const rawNotes = payload.deviceConditionNotes?.trim() || '';
      const formattedConditionNotes = `[الحالة: ${conditionTag}] ${rawNotes}`.trim();

      // INV-DRAWER-DOCUMENT-CASH-LINK: resolve where the cash leaves from, locking the
      // shift before any write. Bank payouts and exchanges move no cash.
      const cashLink =
        agreed > 0 && !isExchange && payload.paymentMethod !== 'bank'
          ? await resolveDrawerCashLink(trx, {
              actor: { tenantId: scope.tenantId, userId: Number(auth.userId), role: String(auth.role) },
              direction: 'out',
              amount: agreed,
              digits: currencyMoneyDigits(await tenantBaseCurrency(trx, scope.tenantId)),
              requestedCashSource: payload.cashSource,
              computeExpectedCash: this.cashDrawer
                ? (shiftId) => this.cashDrawer!.computeShiftExpectedCash(shiftId, auth, trx)
                : undefined,
            })
          : null;
      const mainTreasuryAccountId =
        cashLink?.cashSource === 'main_treasury'
          ? await requireMainTreasuryAccountId(trx, scope.tenantId)
          : undefined;

      // Insert transaction placeholder to obtain atomic sequence ID
      const insertedTxn = await trx
        .insertInto('trade_in_transactions')
        .values({
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
          doc_no: 'PENDING_TRD',
          seller_name: payload.sellerName.trim(),
          seller_phone: payload.sellerPhone.trim(),
          seller_national_id: payload.sellerNationalId.trim(),
          device_brand: payload.deviceBrand?.trim() ?? null,
          device_model: payload.deviceModel.trim(),
          serial_number: payload.serialNumber.trim(),
          imei_2: payload.imei2?.trim() ?? null,
          device_condition_notes: formattedConditionNotes,
          agreed_purchase_price: payload.agreedPurchasePrice,
          transaction_type: transactionType,
          created_product_id: payload.createdProductId ?? null,
          sale_id: payload.saleId ?? null,
          // An exchange pays nothing out: 'exchange' records that no
          // payout rail applies, so no reader mistakes the row for a
          // cash purchase awaiting its treasury leg.
          payment_method: isExchange ? 'exchange' : (payload.paymentMethod ?? 'cash'),
          signature_data: payload.signatureData ?? null,
          branch_id: payload.branchId ?? null,
          location_id: payload.locationId ?? null,
          notes: payload.notes?.trim() ?? null,
          ...(cashLink?.cashSource ? { cash_source: cashLink.cashSource } : {}),
        })
        .returning('id')
        .executeTakeFirst();

      if (!insertedTxn?.id) {
        throw new AppError('تعذر تسجيل عملية الشراء', 'CREATE_TRADEIN_FAILED', 400);
      }

      const txnId = Number(insertedTxn.id);
      const docNo = formatDailyDocumentNumber(
        'TRD',
        txnId,
        new Date(),
        4,
        await getTenantTimezone(trx, scope.tenantId),
      );

      await trx
        .updateTable('trade_in_transactions')
        .set({ doc_no: docNo })
        .where('id', '=', txnId)
        .where('tenant_id', '=', scope.tenantId)
        .execute();

      let targetProductId = payload.createdProductId ?? null;
      if (targetProductId != null) {
        const target = await trx
          .selectFrom('products')
          .select('id')
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', Number(targetProductId))
          .executeTakeFirst();
        if (!target || !Number.isSafeInteger(Number(targetProductId))) {
          throw new AppError(
            'Trade-in linked product does not belong to this tenant',
            'TRADEIN_PRODUCT_SCOPE_INVALID',
            404,
          );
        }
      }
      if (payload.autoAddToInventory && !targetProductId) {
        const brandPrefix = payload.deviceBrand?.trim() ? `${payload.deviceBrand.trim()} ` : '';
        const stateSuffix = stateSuffixMap[conditionState] || '(مستعمل)';
        const productName = `${brandPrefix}${payload.deviceModel.trim()} ${stateSuffix}`;
        const existingProd = await trx
          .selectFrom('products')
          .select('id')
          .where('tenant_id', '=', scope.tenantId)
          .where('name', '=', productName)
          .executeTakeFirst();
        if (existingProd) {
          targetProductId = Number(existingProd.id);
        } else {
          const resalePrice = payload.resalePrice && payload.resalePrice > 0 ? payload.resalePrice : agreed;
          const insertedProd = await trx
            .insertInto('products')
            .values({
              tenant_id: scope.tenantId,
              account_id: scope.accountId,
              name: productName,
              barcode: `DEV-${payload.serialNumber.trim().slice(-8)}-${txnId}`,
              cost_price: agreed,
              retail_price: resalePrice,
              wholesale_price: agreed,
              stock_qty: 0,
              min_stock_qty: 0,
              is_active: true,
              track_serials: true,
              notes: `تم شراؤه وتنازل العميل عبر إيصال ${docNo} [${conditionTag}]`,
            })
            .returning('id')
            .executeTakeFirst();
          if (!insertedProd?.id)
            throw new AppError('Could not create used inventory product', 'TRADEIN_PRODUCT_CREATE_FAILED', 500);
          targetProductId = Number(insertedProd.id);
        }
      }
      let tradeInCogsVariance = 0;
      // I11 closure: a traded-in device enters stock at a concrete
      // location (explicit, or the single active default; else reject).
      const serialLocationId = targetProductId
        ? await resolveSerialLocationId(trx, scope.tenantId, payload.locationId, payload.branchId)
        : null;
      if (targetProductId) {
        // A serial currently active in inventory cannot be acquired again while in stock.
        // If it was previously sold, re-purchasing the used device is permitted.
        const occupiedSerial = await trx
          .selectFrom('product_serials')
          .select(['id', 'product_id', 'status'])
          .where('tenant_id', '=', scope.tenantId)
          .where('serial_number', '=', payload.serialNumber.trim())
          .where('status', '=', 'in_stock')
          .executeTakeFirst();
        if (occupiedSerial) {
          throw new AppError(
            'الجهاز مسجل بالفعل وموجود بالمخزن حالياً؛ لا يمكن إعادة شرائه قبل خروجه من المخزن أو بيعه',
            'TRADEIN_SERIAL_ALREADY_REGISTERED',
            409,
          );
        }

        // Also receive explicit existing product links: a recorded IMEI without
        // an actual stock movement previously created invisible inventory.
        await trx
          .updateTable('products')
          .set({ track_serials: true })
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', Number(targetProductId))
          .execute();
        // Phase 1 A9 (INV-PHASE1-A9-REMAINING-WRITER): the trade-in receipt
        // goes through the row-writer first, then valueStockReceipt uses
        // the returned globalAfter — same transaction, so a throw still
        // rolls the row back. agreed is validated via toMinorUnits above
        // (it throws when it exceeds minor-unit precision), so the
        // writer's roundMoney(1 * agreed, moneyDigits) == agreed and the
        // stored total is unchanged.
        const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, scope.tenantId));
        const movement = await recordStockMovement(trx, {
          productId: Number(targetProductId),
          delta: 1,
          branchId: payload.branchId ?? null,
          locationId: serialLocationId,
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          allowNegative: false,
          movementType: 'tradein_in',
          referenceType: 'trade_in',
          referenceId: txnId,
          reason: 'شراء جهاز مستعمل',
          note: `شراء مستعمل إيصال ${docNo}`,
          unitCost: agreed,
          moneyDigits,
          createdBy: auth.userId ? Number(auth.userId) : null,
        });
        const valuation = await valueStockReceipt(
          trx,
          scope.tenantId,
          Number(targetProductId),
          movement.globalAfter,
          1,
          agreed,
        );
        tradeInCogsVariance = valuation.cogsVariance;
        await trx
          .updateTable('trade_in_transactions')
          .set({ created_product_id: Number(targetProductId) })
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', txnId)
          .execute();
      }

      // If a product ID was linked or auto-created, automatically register the IMEI in product_serials
      if (targetProductId) {
        {
          const balance = await lockSerialLocationBalance(trx, {
            tenantId: scope.tenantId,
            productId: Number(targetProductId),
            locationId: serialLocationId as number,
          });
          assertSerialLocationBalance({
            mode: 'post-movement',
            existingActive: await countActiveSerialsAtLocation(trx, {
              tenantId: scope.tenantId,
              productId: Number(targetProductId),
              locationId: serialLocationId as number,
            }),
            newCount: 1,
            balance,
          });
          await trx
            .insertInto('product_serials')
            .values({
              tenant_id: scope.tenantId,
              account_id: scope.accountId,
              product_id: targetProductId,
              serial_number: payload.serialNumber.trim(),
              imei_2: payload.imei2?.trim() ?? null,
              status: 'in_stock',
              cost_price: payload.agreedPurchasePrice,
              branch_id: payload.branchId ?? null,
              location_id: serialLocationId,
              notes: `شراء مستعمل إيصال رقم ${docNo} من ${payload.sellerName}`,
            })
            .execute();
        }
      }

      // A real immediate payout (cash or configured bank) and its inventory
      // valuation journal are atomic. Never book an unsupported payment rail.
      // An exchange pays nothing out — the used-device value settles
      // against the linked sale, not through the treasury.
      if (agreed > 0 && !isExchange) {
        await recordTreasuryTransaction(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          txnType: 'expense',
          amount: -agreed,
          paymentChannel: payload.paymentMethod === 'bank' ? 'bank' : 'cash',
          note: `سداد شراء جهاز ${payload.deviceBrand ? `${payload.deviceBrand} ` : ''}${payload.deviceModel} (إقرار ${docNo}) - البائع: ${payload.sellerName}`,
          referenceType: 'trade_in',
          referenceId: txnId,
          branchId: payload.branchId ?? null,
          locationId: payload.locationId ?? null,
          createdBy: auth.userId ? Number(auth.userId) : null,
          cashierShiftId: cashLink?.cashierShiftId,
          chartAccountId: mainTreasuryAccountId,
        });
      }

      // Receipt, cash transfer and posted journal commit or roll back as one unit.
      // Prompt 6 [P4]: a valued exchange posts Dr inventory / Cr
      // customer receivable, advances sales.paid_amount by the agreed
      // value (so the sale stops showing it collectible) and lets the
      // central partner sync move the customer balance + ledger — all
      // in this transaction with the device entering stock.
      if (isExchange && agreed > 0) {
        const settings = await trx
          .selectFrom('accounting_settings')
          .select(['inventory_account_id', 'customer_receivable_account_id'])
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', 1)
          .executeTakeFirst();
        const resolveAccount = async (settingId: unknown, code: string) => {
          const bySetting = Number(settingId || 0);
          if (bySetting > 0) {
            const row = await trx
              .selectFrom('accounting_accounts')
              .select(['id', 'code', 'is_receivable'])
              .where('tenant_id', '=', scope.tenantId)
              .where('id', '=', bySetting)
              .where('is_active', '=', true)
              .executeTakeFirst();
            if (row) return row;
          }
          return trx
            .selectFrom('accounting_accounts')
            .select(['id', 'code', 'is_receivable'])
            .where('tenant_id', '=', scope.tenantId)
            .where('code', '=', code)
            .where('is_active', '=', true)
            .executeTakeFirst();
        };
        const inventoryAccount = await resolveAccount(settings?.inventory_account_id, '1140');
        const receivableAccount = await resolveAccount(settings?.customer_receivable_account_id, '1130');
        if (!inventoryAccount || !receivableAccount) {
          throw new AppError(
            'Inventory or customer receivable account is not configured for the exchange journal',
            'TRADEIN_EXCHANGE_ACCOUNT_MISSING',
            422,
          );
        }
        if (!receivableAccount.is_receivable && String(receivableAccount.code) !== '1130') {
          throw new AppError(
            'Customer receivable account is not a flagged receivable control account',
            'TRADEIN_EXCHANGE_ACCOUNT_NOT_CONTROL',
            422,
          );
        }
        await trx
          .updateTable('sales')
          .set({ paid_amount: sql<number>`COALESCE(paid_amount, 0) + ${agreed}` })
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', Number(payload.saleId))
          .execute();
        await this.accountingPosting.postDomainJournal(trx, {
          sourceType: 'trade_in_exchange',
          sourceId: txnId,
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          entryDate: new Date(),
          description: `استبدال جهاز مستعمل ${docNo} مقابل فاتورة بيع #${payload.saleId}`,
          branchId: payload.branchId ?? null,
          locationId: payload.locationId ?? null,
          createdBy: auth.userId ? Number(auth.userId) : null,
          partnerSubledger: {
            entryType: 'trade_in_exchange',
            referenceType: 'trade_in',
            referenceId: txnId,
            note: `استبدال جهاز مستعمل ${docNo}`,
          },
          lines: [
            {
              accountId: Number(inventoryAccount.id),
              debit: agreed,
              credit: 0,
              description: 'جهاز مستعمل دخل المخزون بالاستبدال',
              partnerType: 'none' as const,
              partnerId: null,
              branchId: payload.branchId ?? null,
              locationId: payload.locationId ?? null,
            },
            {
              accountId: Number(receivableAccount.id),
              debit: 0,
              credit: agreed,
              description: 'تخفيض مديونية العميل بقيمة الجهاز المستعمل',
              partnerType: 'customer' as const,
              partnerId: exchangeCustomerId,
              branchId: payload.branchId ?? null,
              locationId: payload.locationId ?? null,
            },
          ],
        });
        if (tradeInCogsVariance !== 0 && targetProductId) {
          await this.accountingPosting.postNegativeStockCogsVariance(
            trx,
            {
              sourceType: 'trade_in',
              sourceId: txnId,
              docLabel: docNo,
              items: [
                {
                  productId: Number(targetProductId),
                  cogsVariance: tradeInCogsVariance,
                  branchId: payload.branchId ?? null,
                  locationId: payload.locationId ?? null,
                },
              ],
              branchId: payload.branchId ?? null,
              locationId: payload.locationId ?? null,
            },
            auth,
          );
        }
      }
      if (!isExchange) {
        await this.accountingPosting.postTradeInCashPurchase(trx, txnId, auth);
        if (tradeInCogsVariance !== 0 && targetProductId) {
          await this.accountingPosting.postNegativeStockCogsVariance(
            trx,
            {
              sourceType: 'trade_in',
              sourceId: txnId,
              docLabel: docNo,
              items: [
                {
                  productId: Number(targetProductId),
                  cogsVariance: tradeInCogsVariance,
                  branchId: payload.branchId ?? null,
                  locationId: payload.locationId ?? null,
                },
              ],
              branchId: payload.branchId ?? null,
              locationId: payload.locationId ?? null,
            },
            auth,
          );
        }
      }
      return { id: String(txnId), docNo };
    });

    await this.audit.log(
      'Create Trade-In Transaction',
      `Registered used device purchase ${result.docNo} (${payload.deviceModel} IMEI: ${payload.serialNumber})`,
      auth,
    );

    return { ok: true, id: result.id, docNo: result.docNo };
  }

  async deleteTransaction(id: number, auth: AuthContext) {
    const scope = requireTenantScope(auth);
    await this.tx.runInTransaction(this.db, async (trx) => {
      const document = await trx
        .selectFrom('trade_in_transactions')
        .select(['id', 'agreed_purchase_price', 'created_product_id', 'sale_id', 'transaction_type'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!document) throw new AppError('Trade-in document not found', 'TRADEIN_NOT_FOUND', 404);
      const [stock, cash] = await Promise.all([
        trx
          .selectFrom('stock_movements')
          .select('id')
          .where('tenant_id', '=', scope.tenantId)
          .where('reference_type', '=', 'trade_in')
          .where('reference_id', '=', id)
          .executeTakeFirst(),
        trx
          .selectFrom('treasury_transactions')
          .select('id')
          .where('tenant_id', '=', scope.tenantId)
          .where('reference_type', '=', 'trade_in')
          .where('reference_id', '=', id)
          .executeTakeFirst(),
      ]);
      // Never delete a purchase/trade-in source after it has affected inventory,
      // cash or an associated sale. A real reversal must preserve source history.
      if (
        Number(document.agreed_purchase_price) > 0 ||
        document.created_product_id ||
        document.sale_id ||
        document.transaction_type !== 'cash_purchase' ||
        stock ||
        cash
      ) {
        throw new AppError(
          'Posted trade-in cannot be deleted; record an audited inventory/finance reversal instead',
          'TRADEIN_REVERSAL_REQUIRED',
          409,
        );
      }
      await trx
        .deleteFrom('trade_in_transactions')
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', id)
        .execute();
    });
    await this.audit.log('Delete Trade-In Transaction', `Deleted zero-impact trade-in draft #${id}`, auth);
    return { ok: true };
  }
}
