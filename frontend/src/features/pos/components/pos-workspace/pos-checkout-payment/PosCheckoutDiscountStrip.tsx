// Step 3 discount strip — amount + percent inputs and the manager-approval
// button. Pure move; the dialog keeps all state and mounts this component
// with the discount values and callbacks.

import { useState, type Dispatch, type SetStateAction } from 'react';
import type { PosWorkspaceState } from '@/features/pos/components/pos-workspace/posWorkspace.helpers';
import { type MoneyDigits } from '@/shared/utils/money';
import {
  calcInvoiceDiscountAmountFromPercent,
  calcInvoiceDiscountPercent,
  calcRoundDownFractionDiscount,
} from '@/features/pos/lib/pos-cart-totals';
import { Button } from '@/shared/ui/button';

function normalizeDecimalDraft(raw: string): string {
  return raw
    .replace(/[٠-٩]/g, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (ch) => String(ch.charCodeAt(0) - 0x06f0))
    .replace(/[،,]/g, '.');
}

interface PosCheckoutDiscountStripProps {
  isDiscountLocked: boolean;
  isMobile: boolean;
  pos: PosWorkspaceState;
  isTerminalApproved: boolean;
  isPercentFocused: boolean;
  percentStr: string;
  setIsPercentFocused: Dispatch<SetStateAction<boolean>>;
  setPercentStr: Dispatch<SetStateAction<string>>;
  bookDigits: MoneyDigits;
  onManagerPinErrorChange: (value: string) => void;
  onManagerPinDraftChange: (value: string) => void;
  onManagerApprovalOpenChange: (value: boolean | ((current: boolean) => boolean)) => void;
}

export function PosCheckoutDiscountStrip({
  isDiscountLocked,
  isMobile,
  pos,
  isTerminalApproved,
  isPercentFocused,
  percentStr,
  setIsPercentFocused,
  setPercentStr,
  bookDigits,
  onManagerPinErrorChange,
  onManagerPinDraftChange,
  onManagerApprovalOpenChange,
}: PosCheckoutDiscountStripProps) {
  const [draftAmount, setDraftAmount] = useState<string | null>(null);
  /* F1b (van trial problem 20): the "%" input is a percent of the NET
   * subtotal (gross minus line discounts) — the backend's stored
   * subtotal — never of the gross. 4% on gross 100.00 with a 4.00 line
   * discount is 3.84, not 4.00. */
  const discountBase = pos.totals.netSubTotal ?? pos.totals.subTotal;
  const roundDownTarget = !isDiscountLocked && !isTerminalApproved
    ? calcRoundDownFractionDiscount(
      {
        ...pos.totals,
        netSubTotal: discountBase,
        manualDiscount: Number(pos.discount || 0),
        loyaltyDiscount: Number(pos.totals.loyaltyDiscount || 0),
        serviceChargePercent: Number(pos.totals.serviceChargePercent || 0),
        taxRate: Number(pos.totals.taxRate || 0),
        pricesIncludeTax: Boolean(pos.totals.pricesIncludeTax),
        deliveryFee: Number(pos.totals.deliveryFee || 0),
        tipAmount: Number(pos.totals.tipAmount || 0),
      },
      bookDigits,
    )
    : null;

  const displayedAmount = draftAmount !== null
    ? draftAmount
    : (pos.discount === 0 ? '' : String(pos.discount));

  const handleAmountChange = (rawInput: string) => {
    const normalized = normalizeDecimalDraft(rawInput);
    if (normalized !== '' && !/^\d*\.?\d*$/.test(normalized)) return;
    setDraftAmount(normalized);
    if (!normalized || normalized === '.') {
      pos.setDiscount(0);
      return;
    }
    const parsed = Number(normalized);
    if (Number.isFinite(parsed) && parsed >= 0) {
      pos.setDiscount(parsed);
    }
  };

  const handleRoundDownFraction = () => {
    if (!roundDownTarget) return;
    setDraftAmount(null);
    setIsPercentFocused(false);
    pos.setDiscount(roundDownTarget.nextDiscount);
  };

  return (
    <>
      {/* Step 3: Dedicated Discount Strip (Cleanly separated from payment legs) */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: isDiscountLocked
            ? (isMobile ? 'repeat(2, minmax(0, 1fr))' : '1fr 1fr auto')
            : 'repeat(2, minmax(0, 1fr))',
          gap: '8px',
          alignItems: 'end',
          paddingTop: '6px',
          borderTop: '1px solid #e2e8f0',
          width: '100%',
          boxSizing: 'border-box',
        }}
      >
        <div className="field" style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: roundDownTarget ? 'space-between' : 'center', gap: '4px', minHeight: '20px' }}>
            <label
              htmlFor="pos-checkout-discount-amount-input"
              style={{ fontSize: '11.5px', fontWeight: 700, color: '#64748b', margin: 0, display: 'block', whiteSpace: 'nowrap' }}
            >
              الخصم (مبلغ)
            </label>
            {roundDownTarget ? (
              <button
                type="button"
                onClick={handleRoundDownFraction}
                title={`خصم الكسر (${roundDownTarget.fraction.toFixed(bookDigits)}) ليصبح الإجمالي ${roundDownTarget.targetTotal.toFixed(bookDigits)}`}
                style={{
                  background: '#eef2ff',
                  border: '1px solid #c7d2fe',
                  color: '#170e5e',
                  borderRadius: '5px',
                  height: '19px',
                  lineHeight: 1,
                  padding: '0 7px',
                  fontSize: '10.5px',
                  fontWeight: 800,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  display: 'inline-flex',
                  alignItems: 'center',
                  flexShrink: 0,
                  boxSizing: 'border-box',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                خصم الكسور (-{roundDownTarget.fraction.toFixed(bookDigits)})
              </button>
            ) : null}
          </div>
          <input
            id="pos-checkout-discount-amount-input"
            className="no-spin-arrows"
            type="text"
            inputMode="decimal"
            dir="ltr"
            value={displayedAmount}
            onWheel={(e) => e.currentTarget.blur()}
            onFocus={(e) => {
              setDraftAmount(pos.discount === 0 ? '' : String(pos.discount));
              e.currentTarget.select();
            }}
            onBlur={() => setDraftAmount(null)}
            onChange={(event) => handleAmountChange(event.target.value)}
            disabled={isDiscountLocked || isTerminalApproved}
            placeholder="0"
            style={{ boxSizing: 'border-box', width: '100%', height: '34px', borderRadius: '6px', fontSize: '13.5px', fontWeight: 700, border: '1px solid #cbd5e1', background: (isDiscountLocked || isTerminalApproved) ? '#f1f5f9' : '#ffffff', textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}
          />
        </div>
        <label className="field" style={{ margin: 0 }}>
          <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#64748b', marginBottom: '2px', display: 'block', textAlign: 'center', minHeight: '20px', lineHeight: '20px' }}>الخصم (%)</span>
          <input
            className="no-spin-arrows"
            type="number"
            step="0.01"
            min="0"
            value={isPercentFocused ? percentStr : (pos.discount > 0 && discountBase > 0 ? calcInvoiceDiscountPercent(pos.discount, discountBase).toFixed(2).replace(/\.00$/, '') : '')}
            onWheel={(e) => e.currentTarget.blur()}
            onFocus={(e) => { setIsPercentFocused(true); e.currentTarget.select(); }}
            onBlur={() => setIsPercentFocused(false)}
            onChange={(event) => {
              setDraftAmount(null);
              setPercentStr(event.target.value);
              const p = Number(event.target.value || 0);
              pos.setDiscount(calcInvoiceDiscountAmountFromPercent(p, discountBase, bookDigits));
            }}
            disabled={isDiscountLocked || isTerminalApproved || discountBase === 0}
            placeholder="0"
            style={{ boxSizing: 'border-box', width: '100%', height: '34px', borderRadius: '6px', fontSize: '13.5px', fontWeight: 700, border: '1px solid #cbd5e1', background: (isDiscountLocked || isTerminalApproved || discountBase === 0) ? '#f1f5f9' : '#ffffff', textAlign: 'center' }}
          />
        </label>
        {isDiscountLocked ? (
          <Button
            type="button"
            variant={pos.discountApprovalGranted ? 'success' : 'secondary'}
            onClick={() => {
              if (pos.discountApprovalGranted) return;
              onManagerPinErrorChange('');
              onManagerPinDraftChange('');
              onManagerApprovalOpenChange((current) => !current);
            }}
            disabled={pos.discountAuthorizationMutation.isPending}
            style={{ height: '34px', alignSelf: 'end', fontSize: '12px', gridColumn: isMobile ? '1 / -1' : undefined }}
          >
            {pos.discountAuthorizationMutation.isPending ? 'جاري...' : (pos.discountApprovalGranted ? 'معتمد' : 'اعتماد المدير')}
          </Button>
        ) : null}
      </div>
    </>
  );
}
