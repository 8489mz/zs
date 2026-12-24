import { escapeHtml } from '@/lib/browser';
import { getPrintOption } from '@/lib/pos-printing/shared';
import type { AppSettings } from '@/types/domain';
import { resolveStoreIdentity, getAdaptiveBrandFontSize, formatReceiptText } from './template-helpers';
import { resolveCachedReceiptLogo } from './logo-cache';

export interface PosReceiptStoreModel {
  name: string;
  logoData?: string;
  phone?: string;
  address?: string;
  taxNumber?: string;
}

export function buildStoreHeaderModel(settings?: Partial<AppSettings> | null): PosReceiptStoreModel {
  const { brandName } = resolveStoreIdentity(settings);
  const showLogo = getPrintOption(settings, 'printShowLogo', true);
  const showPhone = getPrintOption(settings, 'printShowPhone', true);
  const showAddress = getPrintOption(settings, 'printShowAddress', true);
  const showTaxNumber = settings?.currency === 'KWD' ? false : getPrintOption(settings, 'printShowTaxNumber', false);
  const phone = showPhone ? formatReceiptText(String(settings?.phone || '').trim(), settings) : '';
  const address = showAddress ? String(settings?.address || '').trim() : '';
  const taxNumber = showTaxNumber ? formatReceiptText(String(settings?.taxNumber || '').trim(), settings) : '';
  const logoData = showLogo ? resolveCachedReceiptLogo(settings?.logoData) : '';
  return {
    name: brandName,
    ...(logoData ? { logoData } : {}),
    ...(phone ? { phone } : {}),
    ...(address ? { address } : {}),
    ...(taxNumber ? { taxNumber } : {}),
  };
}

export function renderStoreHeader(settings?: Partial<AppSettings> | null, compact = false) {
  const store = buildStoreHeaderModel(settings);
  const brandName = store.name;
  const phone = store.phone || '';
  const address = store.address || '';
  const taxNumber = store.taxNumber || '';
  const logoData = store.logoData || '';
  const details = [
    phone ? `<div class="store-detail-line store-phone-line">${escapeHtml(phone)}</div>` : '',
    address ? `<div class="store-detail-line store-address-line">${escapeHtml(address)}</div>` : '',
    taxNumber ? `<div class="store-detail-line store-tax-line">الرقم الضريبي: ${escapeHtml(taxNumber)}</div>` : '',
  ].filter(Boolean).join('');

  return `
    <section class="invoice-card invoice-store-card${compact ? ' compact' : ''}">
      <div class="invoice-brand-row"${!logoData ? ' style="justify-content:center;"' : ''}>
        ${logoData ? `<div class="invoice-logo-wrapper"><img class="invoice-logo" src="${escapeHtml(logoData)}" alt="شعار المتجر" /></div>` : ''}
        <div class="invoice-brand-copy">
          <h2 title="${escapeHtml(brandName)}" style="font-size:${getAdaptiveBrandFontSize(brandName, compact)}">${escapeHtml(brandName)}</h2>
          ${details ? `<div class="store-inline-details">${details}</div>` : ''}
        </div>
      </div>
    </section>
  `;
}

export function renderMetaPanel(rows: Array<{ label: string; value?: string | number | null; isBadge?: boolean; isHtml?: boolean; noColon?: boolean; customClass?: string }>, compact = false, settings?: Partial<AppSettings> | null, paired = false) {
  const visibleRows = rows.filter((row) => String(row.value ?? '').trim());
  if (!visibleRows.length) return '';
  const renderRow = (row: (typeof visibleRows)[number]) => `
        <div class="meta-line${row.isBadge ? ' meta-document-badge' : ''}${row.customClass ? ` ${row.customClass}` : ''}"${paired ? ' style="flex:1 1 0;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"' : ''}>
          <span class="meta-label">${escapeHtml(row.label)}${row.noColon ? '' : ':'}</span>
          <span class="meta-value">${row.isHtml ? row.value : escapeHtml(formatReceiptText(row.value ?? '—', settings))}</span>
        </div>
      `;
  // INV-VAN-RECEIPT-POS-TEMPLATE: paired meta (van receipt) puts two
  // facts on one smaller line; default single-column POS layout is
  // byte-identical when paired is off.
  const body = paired
    ? Array.from({ length: Math.ceil(visibleRows.length / 2) }, (_, i) =>
        `<div class="meta-pair-row" style="display:flex;gap:8px;">${visibleRows.slice(i * 2, i * 2 + 2).map(renderRow).join('')}</div>`,
      ).join('')
    : visibleRows.map(renderRow).join('');
  return `
    <section class="invoice-card invoice-meta-panel${compact ? ' compact' : ''}">
      ${body}
    </section>
  `;
}
