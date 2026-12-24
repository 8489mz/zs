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

export function renderMetaPanel(
  rows: Array<{ label: string; value?: string | number | null; isBadge?: boolean; isHtml?: boolean; noColon?: boolean; fullWidth?: boolean; customClass?: string }>,
  compact = false,
  settings?: Partial<AppSettings> | null,
  paired = false,
) {
  const visibleRows = rows.filter((row) => String(row.value ?? '').trim());
  if (!visibleRows.length) return '';
  const renderRow = (row: (typeof visibleRows)[number], isPairedHalf = false) => {
    const cleanLabel = String(row.label || '').trim();
    const labelHtml =
      cleanLabel || !row.noColon
        ? `<span class="meta-label">${escapeHtml(row.label)}${row.noColon ? '' : ':'}</span>`
        : '';
    const rowStyle = row.fullWidth
      ? ' style="flex:1 1 100%;min-width:0;white-space:normal;word-break:break-word;"'
      : isPairedHalf
        ? ' style="flex:1 1 0;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"'
        : '';
    return `
        <div class="meta-line${row.isBadge ? ' meta-document-badge' : ''}${row.fullWidth ? ' meta-line-full' : ''}${row.customClass ? ` ${row.customClass}` : ''}"${rowStyle}>
          ${labelHtml}
          <span class="meta-value"${!labelHtml ? ' style="text-align:right;width:100%;"' : ''}>${row.isHtml ? row.value : escapeHtml(formatReceiptText(row.value ?? '—', settings))}</span>
        </div>
      `;
  };
  // INV-VAN-RECEIPT-POS-TEMPLATE: paired meta (van receipt) puts two
  // short facts on one line while fullWidth rows (e.g. customer address
  // without label prefix) span the full card width without truncation.
  let body: string;
  if (paired) {
    const groupedHtml: string[] = [];
    let pending: (typeof visibleRows)[number] | null = null;
    for (const row of visibleRows) {
      if (row.fullWidth) {
        if (pending) {
          groupedHtml.push(`<div class="meta-pair-row" style="display:flex;gap:8px;">${renderRow(pending, true)}</div>`);
          pending = null;
        }
        groupedHtml.push(`<div class="meta-pair-row meta-full-row" style="display:flex;gap:8px;">${renderRow(row, false)}</div>`);
      } else if (!pending) {
        pending = row;
      } else {
        groupedHtml.push(`<div class="meta-pair-row" style="display:flex;gap:8px;">${renderRow(pending, true)}${renderRow(row, true)}</div>`);
        pending = null;
      }
    }
    if (pending) {
      groupedHtml.push(`<div class="meta-pair-row" style="display:flex;gap:8px;">${renderRow(pending, true)}</div>`);
    }
    body = groupedHtml.join('');
  } else {
    body = visibleRows.map((row) => renderRow(row, false)).join('');
  }
  return `
    <section class="invoice-card invoice-meta-panel${compact ? ' compact' : ''}">
      ${body}
    </section>
  `;
}
