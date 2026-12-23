import { Injectable, Inject } from '@nestjs/common';
import { KYSELY_DB } from '../../../../database/database.constants';
import { Kysely } from 'kysely';
import { Database } from '../../../../database/database.types';
import { TaxSettingsService } from '../tax-settings/tax-settings.service';
import { buildDocumentTax } from '../../engines/document-tax.engine';
import { selectConfiguredTaxRow } from '../../engines/configured-tax-id.engine';
import { roundMoney } from '../../../accounting/engines/money-minor-units.engine';
import { parseSettingsText } from '../../engines/zatca-seller-identity.engine';

@Injectable()
export class EtaSerializerService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly taxSettings: TaxSettingsService,
  ) {}

  async serializeSaleToEtaFormat(tenantId: string, saleId: number): Promise<any> {
    // INV-CONFIGURED-TAX-ID-SINGLE-SOURCE: the ETA row is picked by
    // the shared selector (exact provider, no fallback).
    // INV-PROMPT5-ETA-ISSUER-TRUTH + the closure batch 2 A3 rule: EVERY issuer field (name, tax id,
    // street, governate, region/city, building number, branch,
    // country, taxpayer activity code) comes from the tenant's own
    // settings / branch record only. Any missing mandatory field
    // rejects the send with a clear message naming it — zero
    // hardcoded fallbacks (no invented city, building, branch
    // or activity code).
    const configuredTaxRows = await this.db
      .selectFrom('tenant_tax_settings')
      .select(['provider', 'tax_id', 'is_active'])
      .where('tenant_id', '=', tenantId)
      .execute();
    const configuredTax = selectConfiguredTaxRow(configuredTaxRows, {
      provider: 'ETA_EGYPT',
      allowFallback: false,
    });
    if (!configuredTax) throw new Error('ETA Settings not configured');
    const issuerTaxId = String(configuredTax.taxId || '').trim();
    if (!issuerTaxId) {
      throw new Error('الرقم الضريبي للمنشأة غير مسجل في إعدادات الضرائب؛ لا يمكن إرسال الفاتورة إلى مصلحة الضرائب');
    }
    const settings = { tax_id: issuerTaxId };
    const sale = await this.db
      .selectFrom('sales')
      .selectAll()
      .where('id', '=', saleId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow();

    const identityRows = await this.db
      .selectFrom('settings')
      .select(['key', 'value'])
      .where('tenant_id', '=', tenantId)
      .where('key', 'in', [
        'companyName',
        'storeName',
        'address',
        'country',
        'etaActivityCode',
        'etaBranchId',
        'etaBuildingNumber',
        'etaGovernate',
        'etaRegionCity',
      ])
      .execute();
    const identityByKey = new Map(
      (Array.isArray(identityRows) ? identityRows : []).map((row: any) => [row.key, row.value]),
    );
    const settingText = (key: string) => parseSettingsText(identityByKey.get(key));
    const tenantRow = await this.db
      .selectFrom('tenants')
      .select(['business_name'])
      .where('id', '=', tenantId)
      .executeTakeFirst();
    const branchRow = sale.branch_id
      ? await this.db
          .selectFrom('branches')
          .select(['code'])
          .where('id', '=', Number(sale.branch_id))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst()
      : null;
    const issuer = {
      name: settingText('companyName') || settingText('storeName') || String(tenantRow?.business_name || '').trim(),
      street: settingText('address'),
      governate: settingText('etaGovernate'),
      regionCity: settingText('etaRegionCity'),
      buildingNumber: settingText('etaBuildingNumber'),
      branchId: String(branchRow?.code || '').trim() || settingText('etaBranchId'),
      country: settingText('country'),
      activityCode: settingText('etaActivityCode'),
    };
    const missingIssuerFields = (
      [
        ['name', 'اسم المنشأة (companyName)'],
        ['street', 'عنوان المنشأة (address)'],
        ['governate', 'محافظة المنشأة (etaGovernate)'],
        ['regionCity', 'مدينة/منطقة المنشأة (etaRegionCity)'],
        ['buildingNumber', 'رقم مبنى المنشأة (etaBuildingNumber)'],
        ['branchId', 'فرع المنشأة لدى الضرائب (etaBranchId أو كود الفرع)'],
        ['country', 'دولة المنشأة (country)'],
        ['activityCode', 'كود نشاط المنشأة (etaActivityCode)'],
      ] as const
    )
      .filter(([field]) => !issuer[field])
      .map(([, label]) => label);
    if (missingIssuerFields.length > 0) {
      throw new Error(
        `بيانات المُصدر لدى مصلحة الضرائب غير مكتملة في الإعدادات: ${missingIssuerFields.join('، ')}؛ لا يمكن إرسال الفاتورة`,
      );
    }

    const items = await this.db
      .selectFrom('sale_items')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('sale_id', '=', saleId)
      .execute();

    const customer = sale.customer_id
      ? await this.db
          .selectFrom('customers')
          .selectAll()
          .where('id', '=', Number(sale.customer_id))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst()
      : null;

    const isBusinessCustomer = Boolean(customer?.tax_number);

    // Unified document-tax engine (tax unification, package 2): the ETA
    // document attests the POSTED invoice — per-line stored allocations
    // at document precision — never a recomputation at a hardcoded 14%.
    // The stored sale.tax_rate is the document rate; the posting gate
    // (Tax F1) owns whether that rate was lawful, not the serializer.
    const documentTax = buildDocumentTax({
      rate: sale.tax_rate,
      pricesIncludeTax: Boolean(sale.prices_include_tax),
      documentDigits: 2,
      lines: items.map((item) => ({
        lineTotal: Number(item.line_total || Math.max(1, Number(item.qty || 1)) * Number(item.unit_price || 0)),
        netLineTotal: item.net_line_total == null ? null : Number(item.net_line_total),
        allocatedDiscount: item.allocated_discount == null ? null : Number(item.allocated_discount),
        allocatedTax: item.allocated_tax == null ? null : Number(item.allocated_tax),
      })),
    });

    const invoiceLines = items.map((item, index) => {
      const qty = Math.max(1, Number(item.qty || 1));
      const unitPrice = Number(item.unit_price || 0);
      const lineTotal = Number(item.line_total || qty * unitPrice);
      const taxed = documentTax.lines[index];

      return {
        description: item.product_name || `Item ${index + 1}`,
        itemType: 'EGS',
        itemCode: 'EG-' + settings.tax_id + '-' + (item.product_id || index + 1),
        unitType: 'EA',
        quantity: qty,
        internalCode: String(item.product_id || index + 1),
        salesTotal: lineTotal,
        total: taxed.total,
        valueDifference: 0,
        totalTaxableFees: 0,
        netTotal: taxed.base,
        itemsDiscount: roundMoney(Number(item.allocated_discount ?? 0), 2),
        unitValue: {
          currencySold: 'EGP',
          amountEGP: unitPrice,
          currencyExchangeRate: 1,
        },
        discount: { rate: 0, amount: 0 },
        taxableItems: [
          {
            taxType: 'T1',
            amount: taxed.tax,
            subType: 'V009',
            rate: taxed.rate,
          },
        ],
      };
    });

    // INV-PROMPT5-ETA-TOTALS-MATCH-GL: delivery, service charge and
    // tip are real charge lines, so the document total equals the
    // posted sale total to the millime. The service charge carries
    // the residual tax (sale tax minus the item-allocated tax);
    // delivery/tip carry none, exactly as the GL posting splits
    // them. The header discount is the sum of the line discounts
    // already netted in netTotal — never counted a second time.
    const deliveryFee = roundMoney(Number(sale.delivery_fee || 0), 2);
    const serviceCharge = roundMoney(Number(sale.service_charge || 0), 2);
    const tipAmount = roundMoney(Number(sale.tip_amount || 0), 2);
    const serviceTax = roundMoney(Number(sale.tax_amount || 0) - documentTax.vatTotal, 2);
    const chargeLine = (description: string, code: string, amount: number, tax: number) => ({
      description,
      itemType: 'EGS',
      itemCode: 'EG-' + settings.tax_id + '-' + code,
      unitType: 'EA',
      quantity: 1,
      internalCode: code,
      salesTotal: amount,
      total: roundMoney(amount + tax, 2),
      valueDifference: 0,
      totalTaxableFees: 0,
      netTotal: amount,
      itemsDiscount: 0,
      unitValue: { currencySold: 'EGP', amountEGP: amount, currencyExchangeRate: 1 },
      discount: { rate: 0, amount: 0 },
      taxableItems: [{ taxType: 'T1', amount: tax, subType: 'V009', rate: Number(sale.tax_rate || 0) }],
    });
    if (serviceCharge > 0 || serviceTax !== 0)
      invoiceLines.push(chargeLine('رسم خدمة', 'SERVICE-CHARGE', serviceCharge, serviceTax));
    if (deliveryFee > 0) invoiceLines.push(chargeLine('رسوم توصيل', 'DELIVERY-FEE', deliveryFee, 0));
    if (tipAmount > 0) invoiceLines.push(chargeLine('إكرامية', 'TIP', tipAmount, 0));

    const itemsDiscountTotal = roundMoney(
      invoiceLines.reduce((sum, line) => sum + Number(line.itemsDiscount || 0), 0),
      2,
    );
    const netAmount = roundMoney(
      invoiceLines.reduce((sum, line) => sum + Number(line.netTotal || 0), 0),
      2,
    );
    const totalSalesAmount = roundMoney(
      invoiceLines.reduce((sum, line) => sum + Number(line.salesTotal || 0), 0),
      2,
    );
    const totalTax = roundMoney(
      invoiceLines.reduce((sum, line) => sum + Number(line.taxableItems[0]?.amount || 0), 0),
      2,
    );
    const totalAmount = roundMoney(
      invoiceLines.reduce((sum, line) => sum + Number(line.total || 0), 0),
      2,
    );

    // INV-CLOSURE-BATCH2-A3-ETA-ISSUER-SETTINGS-ONLY (totals leg):
    // the document total must equal the posted sale total to the
    // piastre (tolerance <= 0.01) or the send is rejected here,
    // before any ETA call — ETA never receives a document whose
    // total disagrees with the books.
    const saleTotal = sale.total == null ? NaN : roundMoney(Number(sale.total), 2);
    if (!Number.isFinite(saleTotal) || roundMoney(Math.abs(totalAmount - saleTotal), 2) > 0.01) {
      throw new Error(
        `إجمالي وثيقة مصلحة الضرائب (${totalAmount}) لا يطابق إجمالي الفاتورة المسجل (${sale.total ?? 'غير مسجل'})؛ رُفض الإرسال قبل الاتصال بمصلحة الضرائب`,
      );
    }
    const receiverName = String(sale.customer_name || customer?.name || '').trim();
    if (!receiverName) {
      throw new Error('اسم المستلم غير مسجل على الفاتورة؛ لا يمكن إرسالها إلى مصلحة الضرائب');
    }

    const etaDocument = {
      issuer: {
        address: {
          branchID: issuer.branchId,
          country: issuer.country,
          governate: issuer.governate,
          regionCity: issuer.regionCity,
          street: issuer.street,
          buildingNumber: issuer.buildingNumber,
        },
        type: 'B',
        id: settings.tax_id,
        name: issuer.name,
      },
      receiver: {
        address: {
          country: issuer.country,
          governate: '',
          regionCity: '',
          street: String(customer?.address || sale.customer_address || '').trim(),
          buildingNumber: '',
        },
        type: isBusinessCustomer ? 'B' : 'P',
        id: isBusinessCustomer ? String(customer?.tax_number) : customer?.phone || '',
        name: receiverName,
      },
      documentType: 'I',
      documentTypeVersion: '1.0',
      dateTimeIssued: new Date(sale.created_at || Date.now()).toISOString(),
      taxpayerActivityCode: issuer.activityCode,
      internalID: sale.doc_no || String(sale.id),
      purchaseOrderReference: '',
      purchaseOrderDescription: '',
      salesOrderReference: '',
      salesOrderDescription: '',
      proformaInvoiceNumber: '',
      payment: {
        bankName: '',
        bankAddress: '',
        bankAccountNo: '',
        bankAccountIBAN: '',
        swiftCode: '',
        terms: '',
      },
      delivery: {
        approach: '',
        packaging: '',
        dateValidity: '',
        exportPort: '',
        grossWeight: 0,
        netWeight: 0,
        terms: '',
      },
      invoiceLines,
      totalDiscountAmount: itemsDiscountTotal,
      totalSalesAmount,
      netAmount: netAmount,
      taxTotals: [
        {
          taxType: 'T1',
          amount: Number(totalTax.toFixed(2)),
        },
      ],
      totalAmount: totalAmount,
      extraDiscountAmount: 0,
      totalItemsDiscountAmount: itemsDiscountTotal,
    };

    return etaDocument;
  }
}
