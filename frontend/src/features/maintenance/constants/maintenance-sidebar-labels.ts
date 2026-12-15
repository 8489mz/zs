export type MaintenanceProfileKey =
  | 'mobile'
  | 'computer'
  | 'console'
  | 'printer'
  | 'screens'
  | 'appliances'
  | 'cooling'
  | 'scooters'
  | 'general';

export interface MaintenanceSidebarLabels {
  sidebarTitle: string;
  sidebarSerialLabel: string;
}

export const MAINTENANCE_PROFILE_SIDEBAR_LABELS: Record<MaintenanceProfileKey, MaintenanceSidebarLabels> = {
  mobile: {
    sidebarTitle: 'قسم الموبايل والتابلت',
    sidebarSerialLabel: 'سجل وتتبع IMEI والأجهزة',
  },
  computer: {
    sidebarTitle: 'قسم الكمبيوتر واللابتوب',
    sidebarSerialLabel: 'سجل وسيريالات الأجهزة',
  },
  console: {
    sidebarTitle: 'قسم أجهزة البلايستيشن',
    sidebarSerialLabel: 'سجل وسيريالات الكونسول',
  },
  printer: {
    sidebarTitle: 'قسم صيانة الطابعات',
    sidebarSerialLabel: 'سجل وسيريالات الطابعات',
  },
  screens: {
    sidebarTitle: 'قسم صيانة الشاشات',
    sidebarSerialLabel: 'سجل وسيريالات الشاشات',
  },
  appliances: {
    sidebarTitle: 'قسم الأجهزة المنزلية',
    sidebarSerialLabel: 'سجل وسيريالات الأجهزة',
  },
  cooling: {
    sidebarTitle: 'قسم التكييفات والتبريد',
    sidebarSerialLabel: 'سجل وسيريالات التكييف',
  },
  scooters: {
    sidebarTitle: 'قسم السكوتر والدراجات',
    sidebarSerialLabel: 'سجل وشاسيه السكوتر',
  },
  general: {
    sidebarTitle: 'مركز الصيانة المعتمد',
    sidebarSerialLabel: 'سجل وسيريالات الأجهزة',
  },
};

export function getMaintenanceSidebarLabels(key?: string | null): MaintenanceSidebarLabels {
  if (key && key in MAINTENANCE_PROFILE_SIDEBAR_LABELS) {
    return MAINTENANCE_PROFILE_SIDEBAR_LABELS[key as MaintenanceProfileKey];
  }
  return MAINTENANCE_PROFILE_SIDEBAR_LABELS.mobile;
}
