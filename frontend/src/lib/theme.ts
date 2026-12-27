export type DisplaySurfaceTheme = 'standard' | 'high-contrast' | 'soft-slate' | 'warm-paper';

export interface DisplaySurfaceThemePreset {
  id: DisplaySurfaceTheme;
  labelAr: string;
  labelEn: string;
  shortLabelAr: string;
  shortLabelEn: string;
  descriptionAr: string;
  descriptionEn: string;
  preview: {
    canvas: string;
    panel: string;
    elevated: string;
    border: string;
    text: string;
  };
}

export const DISPLAY_SURFACE_THEME_STORAGE_KEY = 'zs_display_surface_theme_device_v1';
export const DISPLAY_SURFACE_THEME_EVENT = 'zs-display-surface-theme-changed';
export const DEFAULT_DISPLAY_SURFACE_THEME: DisplaySurfaceTheme = 'standard';

export const DISPLAY_SURFACE_THEMES: readonly DisplaySurfaceThemePreset[] = [
  {
    id: 'standard',
    labelAr: 'قياسي (افتراضي)',
    labelEn: 'Standard (Default)',
    shortLabelAr: 'قياسي',
    shortLabelEn: 'Standard',
    descriptionAr: 'أرضية هادئة متوازنة وكروت بيضاء ناصعة بحدود واضحة',
    descriptionEn: 'Balanced slate canvas with crisp white cards and clear borders',
    preview: {
      canvas: '#eef2f7',
      panel: '#ffffff',
      elevated: '#f1f5f9',
      border: '#cbd5e1',
      text: '#0f172a',
    },
  },
  {
    id: 'high-contrast',
    labelAr: 'تباين عالٍ (شاشات الكاشير)',
    labelEn: 'High Contrast (POS)',
    shortLabelAr: 'تباين عالٍ',
    shortLabelEn: 'High Contrast',
    descriptionAr: 'أرضية رمادية نقية وحدود واضحة لشاشات المحلات القديمة',
    descriptionEn: 'Clean slate canvas and crisp borders for retail monitors',
    preview: {
      canvas: '#dce3ed',
      panel: '#ffffff',
      elevated: '#e8eef5',
      border: '#8796ab',
      text: '#0f172a',
    },
  },
  {
    id: 'soft-slate',
    labelAr: 'رمادي هادئ (ضد التوهج)',
    labelEn: 'Soft Slate (Anti-Glare)',
    shortLabelAr: 'رمادي هادئ',
    shortLabelEn: 'Soft Slate',
    descriptionAr: 'يخفف سطوع الأبيض بأسطح هادئة وحدود متوازنة',
    descriptionEn: 'Softens pure white glare with calm refined slate tones',
    preview: {
      canvas: '#dce4ee',
      panel: '#f7f9fc',
      elevated: '#edf2f7',
      border: '#8fa0b5',
      text: '#0f172a',
    },
  },
  {
    id: 'warm-paper',
    labelAr: 'ورقي دافئ (مريح للعين)',
    labelEn: 'Warm Paper (Comfort)',
    shortLabelAr: 'ورقي دافئ',
    shortLabelEn: 'Warm Paper',
    descriptionAr: 'درجات عاجية دافئة تقلل إجهاد العين في الورديات الطويلة',
    descriptionEn: 'Soft ivory paper tones that ease eye strain on long shifts',
    preview: {
      canvas: '#ebe6dc',
      panel: '#fdfcf9',
      elevated: '#f3efe6',
      border: '#a99e8b',
      text: '#1c1917',
    },
  },
] as const;

const VALID_SURFACE_THEMES = new Set<DisplaySurfaceTheme>([
  'standard',
  'high-contrast',
  'soft-slate',
  'warm-paper',
]);

export function normalizeDisplaySurfaceTheme(value: unknown): DisplaySurfaceTheme | null {
  const cleaned = String(value ?? '').trim().toLowerCase() as DisplaySurfaceTheme;
  return VALID_SURFACE_THEMES.has(cleaned) ? cleaned : null;
}

export function getDisplaySurfaceThemePreset(theme: DisplaySurfaceTheme): DisplaySurfaceThemePreset {
  return DISPLAY_SURFACE_THEMES.find((item) => item.id === theme) ?? DISPLAY_SURFACE_THEMES[0];
}

export function getDeviceDisplaySurfaceTheme(): DisplaySurfaceTheme | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(DISPLAY_SURFACE_THEME_STORAGE_KEY);
    return normalizeDisplaySurfaceTheme(raw);
  } catch {
    return null;
  }
}

export function resolveEffectiveDisplaySurfaceTheme(
  tenantDefault?: unknown,
  deviceOverride?: DisplaySurfaceTheme | null,
): DisplaySurfaceTheme {
  const normalizedDevice = deviceOverride !== undefined
    ? normalizeDisplaySurfaceTheme(deviceOverride)
    : getDeviceDisplaySurfaceTheme();
  if (normalizedDevice) {
    return normalizedDevice;
  }
  return normalizeDisplaySurfaceTheme(tenantDefault) ?? DEFAULT_DISPLAY_SURFACE_THEME;
}

export function applyDisplaySurfaceThemeToDocument(theme?: DisplaySurfaceTheme | null) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const normalized = normalizeDisplaySurfaceTheme(theme) ?? DEFAULT_DISPLAY_SURFACE_THEME;
  if (normalized === 'standard') {
    root.removeAttribute('data-surface-theme');
  } else {
    root.setAttribute('data-surface-theme', normalized);
  }
}

export function setDeviceDisplaySurfaceTheme(
  theme: DisplaySurfaceTheme | null,
  tenantDefault?: unknown,
): DisplaySurfaceTheme {
  const normalizedDevice = theme === null ? null : normalizeDisplaySurfaceTheme(theme);
  if (typeof window !== 'undefined') {
    try {
      if (normalizedDevice === null) {
        window.localStorage.removeItem(DISPLAY_SURFACE_THEME_STORAGE_KEY);
      } else {
        window.localStorage.setItem(DISPLAY_SURFACE_THEME_STORAGE_KEY, normalizedDevice);
      }
    } catch {
      // Ignore storage quota/privacy failures; still apply to DOM for current session.
    }
  }
  const effectiveTheme = resolveEffectiveDisplaySurfaceTheme(tenantDefault, normalizedDevice);
  applyDisplaySurfaceThemeToDocument(effectiveTheme);
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(
        new CustomEvent(DISPLAY_SURFACE_THEME_EVENT, {
          detail: {
            deviceTheme: normalizedDevice,
            effectiveTheme,
          },
        }),
      );
    } catch {
      // Ignore event dispatch failures in restricted test environments.
    }
  }
  return effectiveTheme;
}

export function initDisplaySurfaceThemeEarly(): DisplaySurfaceTheme {
  const deviceTheme = getDeviceDisplaySurfaceTheme();
  const effective = resolveEffectiveDisplaySurfaceTheme(undefined, deviceTheme);
  applyDisplaySurfaceThemeToDocument(effective);
  return effective;
}

export function adjustColorBrightness(hex: string, percent: number): string {
  let cleanHex = String(hex || '').trim().replace(/^#/, '');
  if (cleanHex.length === 3) {
    cleanHex = cleanHex.split('').map((c) => c + c).join('');
  }
  if (cleanHex.length !== 6) return hex || '#170c5c';

  const num = parseInt(cleanHex, 16);
  if (Number.isNaN(num)) return hex;

  let r = (num >> 16) + percent;
  let g = ((num >> 8) & 0x00ff) + percent;
  let b = (num & 0x0000ff) + percent;

  r = Math.min(255, Math.max(0, r));
  g = Math.min(255, Math.max(0, g));
  b = Math.min(255, Math.max(0, b));

  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}

export function applyAccentColorToDocument(accentColor?: string | null) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const primary = String(accentColor || '').trim() || '#170c5c';
  const primaryDark = adjustColorBrightness(primary, -25);
  const primaryLight = `${primary}1a`;

  root.style.setProperty('--primary', primary);
  root.style.setProperty('--primary-color', primary);
  root.style.setProperty('--color-primary', primary);
  root.style.setProperty('--primary2', primaryDark);
  root.style.setProperty('--color-primary-dark', primaryDark);
  root.style.setProperty('--color-primary-light', primaryLight);
  root.style.setProperty('--accent', primary);
  root.style.setProperty('--pos-primary', primary);
  root.style.setProperty('--dashboard-primary', primary);
  root.style.setProperty('--report-primary', primary);
}
