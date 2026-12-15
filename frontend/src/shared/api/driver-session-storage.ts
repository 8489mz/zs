export interface StoredDriverPortalRep {
  id: number;
  name: string;
  phone: string;
  tenantId: string;
  tenantName: string;
  isVanRep?: boolean;
  vanLocationId?: number | null;
  mustChangePin?: boolean;
  permissions?: {
    can_edit_routes?: boolean;
    can_add_customers?: boolean;
    require_gps_on_visit?: boolean;
    can_give_discount?: boolean;
    can_give_invoice_discount?: boolean;
    max_discount_percent?: number;
    can_sell_over_credit_limit?: boolean;
    can_collect_cash?: boolean;
    [key: string]: any;
  };
}

export function getStoredDriverSession(): { token: string; rep: StoredDriverPortalRep } | null {
  try {
    const token = localStorage.getItem('zs_driver_portal_token');
    const rep = localStorage.getItem('zs_driver_portal_rep');
    if (token && rep) return { token, rep: JSON.parse(rep) };
    return null;
  } catch {
    return null;
  }
}
