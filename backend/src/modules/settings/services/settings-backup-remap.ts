/** Points type-tagged reference columns of a restored row at the new ids. */
export function remapPolymorphicReferences(
  tableName: string,
  row: Record<string, unknown>,
  idMap: Map<string, Map<string, string>>,
): void {
  if (tableName === 'customer_ledger') {
    const refType = String(row.reference_type || '').toLowerCase();
    const refId = row.reference_id != null ? String(row.reference_id) : null;
    if (refId) {
      if ((refType === 'sale' || refType === 'invoice') && idMap.has('sales')) {
        const newId = idMap.get('sales')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if ((refType === 'payment' || refType === 'customer_payment') && idMap.has('customer_payments')) {
        const newId = idMap.get('customer_payments')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType === 'return' && idMap.has('return_documents')) {
        const newId = idMap.get('return_documents')!.get(refId);
        if (newId) row.reference_id = newId;
      }
    }
  }

  if (tableName === 'supplier_ledger') {
    const refType = String(row.reference_type || '').toLowerCase();
    const refId = row.reference_id != null ? String(row.reference_id) : null;
    if (refId) {
      if ((refType === 'purchase' || refType === 'bill') && idMap.has('purchases')) {
        const newId = idMap.get('purchases')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if ((refType === 'payment' || refType === 'supplier_payment') && idMap.has('supplier_payments')) {
        const newId = idMap.get('supplier_payments')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType === 'return' && idMap.has('return_documents')) {
        const newId = idMap.get('return_documents')!.get(refId);
        if (newId) row.reference_id = newId;
      }
    }
  }

  if (tableName === 'treasury_transactions') {
    const refType = String(row.reference_type || '').toLowerCase();
    const refId = row.reference_id != null ? String(row.reference_id) : null;
    if (refId) {
      if (refType === 'sale' && idMap.has('sales')) {
        const newId = idMap.get('sales')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType === 'purchase' && idMap.has('purchases')) {
        const newId = idMap.get('purchases')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType === 'expense' && idMap.has('expenses')) {
        const newId = idMap.get('expenses')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType === 'customer_payment' && idMap.has('customer_payments')) {
        const newId = idMap.get('customer_payments')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType === 'supplier_payment' && idMap.has('supplier_payments')) {
        const newId = idMap.get('supplier_payments')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType === 'return' && idMap.has('return_documents')) {
        const newId = idMap.get('return_documents')!.get(refId);
        if (newId) row.reference_id = newId;
      }
    }
  }

  if (tableName === 'stock_movements') {
    const refType = String(row.reference_type || row.movement_type || '').toLowerCase();
    const refId = row.reference_id != null ? String(row.reference_id) : null;
    if (refId) {
      if (refType.includes('sale') && idMap.has('sales')) {
        const newId = idMap.get('sales')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType.includes('purchase') && idMap.has('purchases')) {
        const newId = idMap.get('purchases')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType.includes('transfer') && idMap.has('stock_transfers')) {
        const newId = idMap.get('stock_transfers')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType.includes('count') && idMap.has('stock_count_sessions')) {
        const newId = idMap.get('stock_count_sessions')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType.includes('damaged') && idMap.has('damaged_stock_records')) {
        const newId = idMap.get('damaged_stock_records')!.get(refId);
        if (newId) row.reference_id = newId;
      } else if (refType.includes('return') && idMap.has('return_documents')) {
        const newId = idMap.get('return_documents')!.get(refId);
        if (newId) row.reference_id = newId;
      }
    }
  }

  if (tableName === 'journal_entries') {
    const srcType = String(row.source_type || '').toLowerCase();
    const srcId = row.source_id != null ? String(row.source_id) : null;
    if (srcId) {
      if (srcType === 'sale' && idMap.has('sales')) {
        const newId = idMap.get('sales')!.get(srcId);
        if (newId) row.source_id = newId;
      } else if (srcType === 'purchase' && idMap.has('purchases')) {
        const newId = idMap.get('purchases')!.get(srcId);
        if (newId) row.source_id = newId;
      } else if (srcType === 'expense' && idMap.has('expenses')) {
        const newId = idMap.get('expenses')!.get(srcId);
        if (newId) row.source_id = newId;
      } else if (srcType === 'customer_payment' && idMap.has('customer_payments')) {
        const newId = idMap.get('customer_payments')!.get(srcId);
        if (newId) row.source_id = newId;
      } else if (srcType === 'supplier_payment' && idMap.has('supplier_payments')) {
        const newId = idMap.get('supplier_payments')!.get(srcId);
        if (newId) row.source_id = newId;
      } else if (srcType === 'return' && idMap.has('return_documents')) {
        const newId = idMap.get('return_documents')!.get(srcId);
        if (newId) row.source_id = newId;
      }
    }
  }

  if (tableName === 'journal_entry_lines') {
    const partnerType = String(row.partner_type || '').toLowerCase();
    const partnerId = row.partner_id != null ? String(row.partner_id) : null;
    if (partnerId) {
      if (partnerType === 'customer' && idMap.has('customers')) {
        const newId = idMap.get('customers')!.get(partnerId);
        if (newId) row.partner_id = newId;
      } else if (partnerType === 'supplier' && idMap.has('suppliers')) {
        const newId = idMap.get('suppliers')!.get(partnerId);
        if (newId) row.partner_id = newId;
      }
    }
  }
}
