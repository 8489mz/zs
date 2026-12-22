'use strict';

/**
 * Splash theme metadata for Electron loading window (matches frontend presets).
 * Ensures zero white flash on BrowserWindow creation via exact splashWindowBg.
 */
const SPLASH_THEMES = {
  default: {
    id: 'default',
    windowBg: '#f8fafc',
    defaultGreetingAr: '',
  },
  ramadan: {
    id: 'ramadan',
    windowBg: '#0b1028',
    defaultGreetingAr: 'رمضان كريم — تقبّل الله طاعاتكم',
  },
  eid_fitr: {
    id: 'eid_fitr',
    windowBg: '#072720',
    defaultGreetingAr: 'عيد فطر مبارك — كل عام وأنتم بخير',
  },
  eid_adha: {
    id: 'eid_adha',
    windowBg: '#1c0c1b',
    defaultGreetingAr: 'عيد أضحى مبارك — عساكم من عواده',
  },
  hijri_new_year: {
    id: 'hijri_new_year',
    windowBg: '#092428',
    defaultGreetingAr: 'عام هجري سعيد — عام خير وبركة',
  },
  new_year: {
    id: 'new_year',
    windowBg: '#0b101b',
    defaultGreetingAr: 'عام جديد سعيد — نتمنى لكم عاماً حافلاً بالنجاح والنمو',
  },
};

function getSplashThemeDescriptor(themeId, customGreetingAr) {
  const entry = SPLASH_THEMES[themeId] || SPLASH_THEMES.default;
  const greetingAr =
    entry.id === 'default'
      ? ''
      : (typeof customGreetingAr === 'string' && customGreetingAr.trim()) || entry.defaultGreetingAr;
  return {
    id: entry.id,
    windowBg: entry.windowBg,
    greetingAr,
  };
}

module.exports = {
  SPLASH_THEMES,
  getSplashThemeDescriptor,
};
