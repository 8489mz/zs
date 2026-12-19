import { http } from '@/lib/http';
import { postIdempotentSupplierInstallment } from '@/lib/api/idempotent-account-payment';

export interface SupplierPaymentScheduleItem {
  id: string;
  purchaseId: string;
  supplierId: string;
  installmentNo: number;
  dueDate: string;
  amount: number;
  paidAmount: number;
  remainingAmount: number;
  status: 'pending' | 'partial' | 'paid' | 'overdue' | 'cancelled' | string;
  note: string;
  paidAt?: string | null;
}

export interface CreateSupplierPaymentSchedulePayload {
  mode: 'count' | 'amount';
  scheduleAmount?: number;
  installmentCount?: number;
  installmentAmount?: number;
  firstDueDate: string;
  intervalDays: number;
  roundingStep?: number;
  note?: string;
}

export interface SettleSupplierPaymentSchedulePayload {
  amount?: number;
  paymentChannel?: 'cash' | 'bank' | 'card' | 'wallet' | 'instapay';
  cashSource?: 'cash_drawer' | 'main_treasury';
  note?: string;
  branchId?: number;
  locationId?: number;
}

interface SupplierPaymentScheduleResponse {
  schedules?: SupplierPaymentScheduleItem[];
}

function unwrapSchedules(response: SupplierPaymentScheduleResponse): SupplierPaymentScheduleItem[] {
  return Array.isArray(response.schedules) ? response.schedules : [];
}

export const purchasePaymentScheduleApi = {
  list: async (purchaseId: string) => unwrapSchedules(await http<SupplierPaymentScheduleResponse>(`/api/purchases/${purchaseId}/payment-schedule`)),
  create: async (purchaseId: string, payload: CreateSupplierPaymentSchedulePayload) => unwrapSchedules(await http<SupplierPaymentScheduleResponse>(`/api/purchases/${purchaseId}/payment-schedule`, { method: 'POST', body: JSON.stringify(payload) })),
  // Axis3: this was the one keyless settle caller. It now goes
  // through the same persisted stable-key attempt as the supplier
  // balance card, so the backend can fail closed on a missing key
  // (service-keyed single reservation point) without breaking a
  // retry after a lost response.
  settle: async (scheduleId: string, payload: SettleSupplierPaymentSchedulePayload, supplierId: string) =>
    unwrapSchedules(
      (await postIdempotentSupplierInstallment(scheduleId, supplierId, payload)) as SupplierPaymentScheduleResponse,
    ),
};

export const supplierBalanceScheduleApi = {
  list: async (supplierId: string) => unwrapSchedules(await http<SupplierPaymentScheduleResponse>(`/api/suppliers/${supplierId}/payment-schedule`)),
  create: async (supplierId: string, payload: CreateSupplierPaymentSchedulePayload) => unwrapSchedules(await http<SupplierPaymentScheduleResponse>(`/api/suppliers/${supplierId}/payment-schedule`, { method: 'POST', body: JSON.stringify(payload) })),
  settle: async (scheduleId: string, payload: SettleSupplierPaymentSchedulePayload, supplierId: string) =>
    purchasePaymentScheduleApi.settle(scheduleId, payload, supplierId),
};
