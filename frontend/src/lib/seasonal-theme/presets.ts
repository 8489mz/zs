import type {
  ActiveSeasonalThemeId,
  RemoteSeasonalThemeValue,
  SeasonalThemeDefinition,
  SeasonalThemeId,
} from './types';

export const ACTIVE_SEASONAL_THEME_IDS: readonly ActiveSeasonalThemeId[] = [
  'ramadan',
  'eid_fitr',
  'eid_adha',
  'hijri_new_year',
  'new_year',
] as const;

export const ALL_SEASONAL_THEME_IDS: readonly SeasonalThemeId[] = [
  'default',
  ...ACTIVE_SEASONAL_THEME_IDS,
] as const;

const VALID_THEME_SET = new Set<string>(ALL_SEASONAL_THEME_IDS);
const ACTIVE_THEME_SET = new Set<string>(ACTIVE_SEASONAL_THEME_IDS);

export function normalizeSeasonalThemeId(value: unknown): SeasonalThemeId | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase();
  if (cleaned === 'none') return 'default';
  return VALID_THEME_SET.has(cleaned) ? (cleaned as SeasonalThemeId) : null;
}

export function normalizeActiveSeasonalThemeId(value: unknown): ActiveSeasonalThemeId | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase();
  return ACTIVE_THEME_SET.has(cleaned) ? (cleaned as ActiveSeasonalThemeId) : null;
}

export function normalizeRemoteThemeValue(value: unknown): RemoteSeasonalThemeValue {
  if (typeof value !== 'string') return 'none';
  const cleaned = value.trim().toLowerCase();
  if (cleaned === 'none' || cleaned === 'default') return 'none';
  return ACTIVE_THEME_SET.has(cleaned) ? (cleaned as ActiveSeasonalThemeId) : 'none';
}

export const SEASONAL_THEMES: readonly SeasonalThemeDefinition[] = [
  {
    id: 'default',
    nameAr: 'الثيم المؤسسي الأصلي',
    nameEn: 'Original Enterprise Theme',
    shortBadgeAr: 'الأصلي',
    shortBadgeEn: 'Default',
    descriptionAr: 'الهوية الرسمية القياسية لمنظومة Z-ERP بالكحلي الملكي والأبيض النقي',
    descriptionEn: 'Official Z-ERP enterprise royal navy and clean light canvas',
    defaultGreetingAr: '',
    defaultGreetingEn: '',
    palette: {
      accent: '#170c5c',
      accentStrong: '#10003b',
      metallic: '#2563eb',
      lightPillText: '#170c5c',
      lightPillBg: '#f1f5f9',
      lightPillBorder: '#cbd5e1',
      darkPillText: '#e2e8f0',
      darkPillBg: '#1e293b',
      darkPillBorder: '#334155',
      splashWindowBg: '#f8fafc',
      splashGradient: 'radial-gradient(at 50% 0%, #ffffff 0%, #f1f5f9 65%, #e2e8f0 100%)',
      splashCardBg: '#ffffff',
      splashCardBorder: '#e2e8f0',
      splashTitleColor: '#0f172a',
      splashMutedColor: '#64748b',
      splashProgressGradient: 'linear-gradient(90deg, #170e5e 0%, #2563eb 100%)',
    },
  },
  {
    id: 'ramadan',
    nameAr: 'رمضان المبارك',
    nameEn: 'Ramadan',
    shortBadgeAr: 'رمضان',
    shortBadgeEn: 'Ramadan',
    descriptionAr: 'كحلي ليلي عميق مع ذهبي دافئ وزخارف هندسية إسلامية دقيقة وهلال وفانوس خطي راقٍ',
    descriptionEn: 'Deep midnight navy with warm gold and minimalist Islamic geometric lattice',
    defaultGreetingAr: 'رمضان كريم — تقبّل الله طاعاتكم',
    defaultGreetingEn: 'Ramadan Kareem — Wishing you peace and blessings',
    palette: {
      accent: '#151c47',
      accentStrong: '#0b102d',
      metallic: '#d4a84f',
      lightPillText: '#1b1d4a',
      lightPillBg: '#fbf7ec',
      lightPillBorder: '#dec180',
      darkPillText: '#f5dca0',
      darkPillBg: 'rgba(212, 168, 79, 0.14)',
      darkPillBorder: 'rgba(212, 168, 79, 0.36)',
      splashWindowBg: '#0b1028',
      splashGradient: 'radial-gradient(circle at 50% 18%, #1a2356 0%, #0e1435 55%, #070b1e 100%)',
      splashCardBg: 'rgba(17, 24, 58, 0.92)',
      splashCardBorder: 'rgba(212, 168, 79, 0.34)',
      splashTitleColor: '#f8fafc',
      splashMutedColor: '#cbd5e1',
      splashProgressGradient: 'linear-gradient(90deg, #b8892d 0%, #e4be6a 55%, #d4a84f 100%)',
    },
  },
  {
    id: 'eid_fitr',
    nameAr: 'عيد الفطر المبارك',
    nameEn: 'Eid Al-Fitr',
    shortBadgeAr: 'عيد الفطر',
    shortBadgeEn: 'Eid Fitr',
    descriptionAr: 'زمردي داكن هادئ مع ذهبي ناعم ونقوش هندسية إسلامية مشرقة ونظيفة',
    descriptionEn: 'Calm deep emerald with soft gold and refined luminous geometric patterns',
    defaultGreetingAr: 'عيد فطر مبارك — كل عام وأنتم بخير',
    defaultGreetingEn: 'Eid Al-Fitr Mubarak — Wishing you joy and prosperity',
    palette: {
      accent: '#0f4c3d',
      accentStrong: '#093329',
      metallic: '#d6b25e',
      lightPillText: '#0b3d31',
      lightPillBg: '#eef8f4',
      lightPillBorder: '#a8d7c6',
      darkPillText: '#a7f3d0',
      darkPillBg: 'rgba(16, 185, 129, 0.14)',
      darkPillBorder: 'rgba(214, 178, 94, 0.38)',
      splashWindowBg: '#072720',
      splashGradient: 'radial-gradient(circle at 50% 15%, #125645 0%, #0a372c 55%, #051e18 100%)',
      splashCardBg: 'rgba(10, 48, 39, 0.92)',
      splashCardBorder: 'rgba(214, 178, 94, 0.38)',
      splashTitleColor: '#f8fafc',
      splashMutedColor: '#cbd5e1',
      splashProgressGradient: 'linear-gradient(90deg, #10b981 0%, #d6b25e 100%)',
    },
  },
  {
    id: 'eid_adha',
    nameAr: 'عيد الأضحى المبارك',
    nameEn: 'Eid Al-Adha',
    shortBadgeAr: 'عيد الأضحى',
    shortBadgeEn: 'Eid Adha',
    descriptionAr: 'كحلي وعنابي ملكي وقور مع ذهبي نحاسي ونقوش هندسية معمارية فاخرة',
    descriptionEn: 'Dignified royal burgundy-navy with copper gold and architectural geometry',
    defaultGreetingAr: 'عيد أضحى مبارك — عساكم من عواده',
    defaultGreetingEn: 'Eid Al-Adha Mubarak — Wishing you peace and blessings',
    palette: {
      accent: '#4a1832',
      accentStrong: '#2c0d1e',
      metallic: '#c98a4b',
      lightPillText: '#4a1630',
      lightPillBg: '#fcf4f6',
      lightPillBorder: '#dfb8c4',
      darkPillText: '#f4c79c',
      darkPillBg: 'rgba(201, 138, 75, 0.16)',
      darkPillBorder: 'rgba(201, 138, 75, 0.40)',
      splashWindowBg: '#1c0c1b',
      splashGradient: 'radial-gradient(circle at 50% 16%, #451933 0%, #24122b 56%, #130918 100%)',
      splashCardBg: 'rgba(37, 16, 35, 0.92)',
      splashCardBorder: 'rgba(201, 138, 75, 0.38)',
      splashTitleColor: '#f8fafc',
      splashMutedColor: '#e2d7de',
      splashProgressGradient: 'linear-gradient(90deg, #a86434 0%, #dfb074 55%, #c98a4b 100%)',
    },
  },
  {
    id: 'hijri_new_year',
    nameAr: 'العام الهجري الجديد',
    nameEn: 'Hijri New Year',
    shortBadgeAr: 'عام هجري',
    shortBadgeEn: 'Hijri Year',
    descriptionAr: 'تركواز وزيتوني عميق مع ذهبي هادئ وهلال رفيع وتجريد هندسي أنيق',
    descriptionEn: 'Deep teal-olive with quiet gold, slender crescent and octagonal geometry',
    defaultGreetingAr: 'عام هجري سعيد — عام خير وبركة',
    defaultGreetingEn: 'Happy Hijri New Year — A year of goodness and blessing',
    palette: {
      accent: '#13464b',
      accentStrong: '#0b2d31',
      metallic: '#ccb06a',
      lightPillText: '#0e3c40',
      lightPillBg: '#eef7f7',
      lightPillBorder: '#a8cfd2',
      darkPillText: '#c5ebe8',
      darkPillBg: 'rgba(45, 212, 191, 0.12)',
      darkPillBorder: 'rgba(204, 176, 106, 0.36)',
      splashWindowBg: '#092428',
      splashGradient: 'radial-gradient(circle at 50% 16%, #164e52 0%, #0d3336 55%, #071e21 100%)',
      splashCardBg: 'rgba(13, 44, 48, 0.92)',
      splashCardBorder: 'rgba(204, 176, 106, 0.36)',
      splashTitleColor: '#f8fafc',
      splashMutedColor: '#cbd5e1',
      splashProgressGradient: 'linear-gradient(90deg, #1f7a7c 0%, #ccb06a 100%)',
    },
  },
  {
    id: 'new_year',
    nameAr: 'العام الميلادي الجديد',
    nameEn: 'New Year',
    shortBadgeAr: 'عام جديد',
    shortBadgeEn: 'New Year',
    descriptionAr: 'تصميم أعمال تنفيذي فاخر بالفحمي والكحلي العميق مع ذهبي شامبانيا وفضي وخطوط هندسية نظيفة',
    descriptionEn: 'Executive luxury deep charcoal-navy with champagne gold, silver and crisp geometric lines',
    defaultGreetingAr: 'عام جديد سعيد — نتمنى لكم عاماً حافلاً بالنجاح والنمو',
    defaultGreetingEn: 'Happy New Year — Wishing you a year of growth and success',
    palette: {
      accent: '#1e2538',
      accentStrong: '#0f172a',
      metallic: '#d5b97b',
      lightPillText: '#1e293b',
      lightPillBg: '#f6f5f0',
      lightPillBorder: '#d8ccb0',
      darkPillText: '#ebe0c5',
      darkPillBg: 'rgba(213, 185, 123, 0.14)',
      darkPillBorder: 'rgba(203, 213, 225, 0.32)',
      splashWindowBg: '#0b101b',
      splashGradient: 'radial-gradient(circle at 50% 14%, #1f2840 0%, #111827 56%, #070b14 100%)',
      splashCardBg: 'rgba(17, 24, 39, 0.93)',
      splashCardBorder: 'rgba(213, 185, 123, 0.34)',
      splashTitleColor: '#f8fafc',
      splashMutedColor: '#cbd5e1',
      splashProgressGradient: 'linear-gradient(90deg, #94a3b8 0%, #d5b97b 55%, #e5cfa0 100%)',
    },
  },
] as const;

export const SEASONAL_THEME_MAP: Record<SeasonalThemeId, SeasonalThemeDefinition> = SEASONAL_THEMES.reduce(
  (acc, item) => {
    acc[item.id] = item;
    return acc;
  },
  {} as Record<SeasonalThemeId, SeasonalThemeDefinition>,
);

export function getSeasonalThemeDefinition(id: SeasonalThemeId): SeasonalThemeDefinition {
  return SEASONAL_THEME_MAP[id] ?? SEASONAL_THEME_MAP.default;
}
