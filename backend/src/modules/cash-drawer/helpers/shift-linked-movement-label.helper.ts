import { DRAWER_LINKED_REFERENCE_TYPES } from '../../../common/utils/drawer-cash-link.util';

/** [cash in, cash out] labels of document cash linked to a shift. */
const LINKED_MOVEMENT_LABELS: Record<string, [string, string]> = {
  purchase: ['استرداد نقدية فاتورة شراء', 'سداد نقدي لفاتورة شراء'],
  maintenance_ticket: ['تحصيل صيانة', 'رد تحصيل صيانة'],
  maintenance_advance_refund: ['استرداد دفعة صيانة مقدمة', 'رد دفعة صيانة مقدمة'],
  pharmacy_prescription: ['تحصيل روشتة صيدلية', 'رد تحصيل روشتة صيدلية'],
  pharmacy_clinical_service: ['تحصيل خدمة صيدلية', 'رد تحصيل خدمة صيدلية'],
  trade_in: ['استرداد نقدية شراء جهاز مستعمل', 'شراء جهاز مستعمل'],
};

/** Null for any row that is not document-linked drawer cash. */
export function drawerLinkedMovementLabel(referenceType: unknown, amount: number): string | null {
  const type = String(referenceType || '');
  if (!DRAWER_LINKED_REFERENCE_TYPES.has(type)) return null;
  const [cashIn, cashOut] = LINKED_MOVEMENT_LABELS[type] ?? ['نقدية مستند واردة', 'نقدية مستند منصرفة'];
  return amount > 0 ? cashIn : cashOut;
}
