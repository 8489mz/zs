import { storefrontApi } from '@/features/storefront/api/storefront.api';
import { persistDraftSnapshot, loadPosWorkspaceStorage } from '@/features/pos/lib/pos.persistence';
import type { PosItem } from '@/features/pos/types/pos.types';
import { buildPosLineKey, modifiersSignature, posLineNotesMatch } from '@/features/pos/lib/pos.domain';
import { uniquePosLineKey } from '@/features/pos/lib/pos-domain/pos-domain-line-keys';
import { writeRecalledBranchLocation } from '@/features/pos/lib/pos-held-snapshot';

export async function loadOnlineOrderIntoPosCart(orderId: number, navigate?: (to: string) => void) {
  const data = await storefrontApi.preparePos(orderId);

  const posItems: PosItem[] = [];
  for (const it of data.items) {
    const modifiers = Array.isArray(it.modifiers) ? it.modifiers : [];
    const variantName = String(it.variantName || '').trim();
    const baseKey = buildPosLineKey({ productId: it.productId, unitId: 'default', priceType: 'retail', modifiers });
    posItems.push({
      lineKey: uniquePosLineKey(posItems, baseKey),
      productId: String(it.productId),
      name: variantName && !it.name.includes(variantName) ? `${it.name} (${variantName})` : it.name,
      unitId: 'default',
      unitName: it.unitName || 'قطعة',
      unitMultiplier: 1,
      price: Number(it.price),
      costPrice: Number(it.costPrice || 0),
      qty: Number(it.qty || 1),
      stockLimit: Number(it.stockQty || 9999),
      currentStock: Number(it.stockQty || 9999),
      minStock: 0,
      priceType: 'retail',
      ...(modifiers.length ? { modifiers } : {}),
      ...(it.notes ? { notes: it.notes } : {}),
      // The ordered price is agreed: stock sync must not reprice or drop the line.
      priceHeldAt: Date.now(),
    });
  }

  // Payment state comes from the server's verified fields only, never the customer's claim.
  const isPaidOnline = data.isPaidOnline === true;
  const paidChannel = data.paymentChannel === 'instapay' ? 'instapay' : 'card';
  const paidTotal = isPaidOnline ? Number(data.totalAmount || 0) : 0;

  const baseNote = data.customerNotes && data.customerNotes.trim()
    ? data.customerNotes.trim()
    : `طلب متجر إلكتروني #${data.orderNumber}`;
  const couponNote = data.couponCode ? `${baseNote} - كوبون ${data.couponCode}` : baseNote;
  const noteText = isPaidOnline
    ? `مدفوع أونلاين (${paidChannel === 'instapay' ? 'إنستاباي' : 'بطاقة'}${data.paymentProvider ? ` - ${data.paymentProvider}` : ''}) - لا يتم التحصيل مرة أخرى • ${couponNote}`
    : couponNote;

  const existingStorage = loadPosWorkspaceStorage();
  const existingDraft = existingStorage.draft;
  let finalCart = posItems;
  let finalDiscount = Number(data.discountAmount || 0);

  // If the active draft is for the same table and has items, merge them instead of overwriting!
  if (
    data.orderType === 'dine_in' &&
    data.tableNumber &&
    existingDraft &&
    String(existingDraft.tableNumber || '').trim() === String(data.tableNumber).trim() &&
    Array.isArray(existingDraft.cart) &&
    existingDraft.cart.length > 0
  ) {
    const merged = [...existingDraft.cart];
    for (const newItem of posItems) {
      const idx = merged.findIndex(
        (m) => String(m.productId) === String(newItem.productId)
          && m.unitId === newItem.unitId
          && m.price === newItem.price
          && modifiersSignature(m.modifiers) === modifiersSignature(newItem.modifiers)
          && posLineNotesMatch(m.notes, newItem.notes)
      );
      if (idx !== -1) {
        merged[idx] = {
          ...merged[idx],
          qty: Number(merged[idx].qty || 0) + Number(newItem.qty || 0),
        };
      } else {
        merged.push({ ...newItem, lineKey: uniquePosLineKey(merged, newItem.lineKey) });
      }
    }
    finalCart = merged;
    finalDiscount = Number(existingDraft.discount || 0) + Number(data.discountAmount || 0);
  }

  const orderType = data.orderType === 'dine_in'
    ? 'dine_in'
    : ((data.orderType as string) === 'takeaway' || (data.orderType as string) === 'pickup' ? 'takeaway' : 'delivery');
  const branchId = data.branchId ? String(data.branchId) : '';
  const locationId = data.locationId ? String(data.locationId) : '';

  persistDraftSnapshot({
    cart: finalCart,
    customerId: data.customerId ? String(data.customerId) : (existingDraft?.customerId || ''),
    customerName: data.customerName || existingDraft?.customerName || '',
    customerPhone: data.customerPhone || existingDraft?.customerPhone || '',
    customerAddress: data.customerAddress || existingDraft?.customerAddress || '',
    quickCustomerName: data.customerName || existingDraft?.quickCustomerName || '',
    quickCustomerPhone: data.customerPhone || existingDraft?.quickCustomerPhone || '',
    quickCustomerAddress: data.customerAddress || existingDraft?.quickCustomerAddress || '',
    deliveryFee: Number(data.deliveryFee || 0),
    discount: finalDiscount,
    orderType,
    collectionStatus: orderType === 'delivery' ? (isPaidOnline ? 'prepaid_online' : 'cod') : '',
    note: existingDraft?.note && existingDraft.note !== noteText ? `${existingDraft.note} • ${noteText}` : noteText,
    paymentType: 'cash',
    paymentChannel: isPaidOnline ? paidChannel : 'cash',
    paidAmount: paidTotal,
    cashAmount: 0,
    cardAmount: paidChannel === 'card' ? paidTotal : 0,
    transferAmount: paidChannel === 'instapay' ? paidTotal : 0,
    search: '',
    priceType: 'retail',
    tableNumber: data.orderType === 'dine_in' ? (data.tableNumber || '') : '',
    branchId,
    locationId,
    deliveryRepId: '',
    onlineOrderId: data.orderId,
  } as any);

  try {
    localStorage.setItem('zs_pos_online_order_id', String(data.orderId));
    localStorage.setItem('zs_pos_online_order_number', String(data.orderNumber));
  } catch {}

  // Keeps the order's branch across POS mount and live reload.
  if (branchId) writeRecalledBranchLocation(branchId, locationId);

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('zs_pos_reload_draft', {
        detail: { orderId: data.orderId, tableNumber: data.tableNumber },
      })
    );
  }

  if (navigate) {
    navigate('/pos');
  }
  return data;
}
