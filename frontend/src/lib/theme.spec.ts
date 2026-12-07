import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyDisplaySurfaceThemeToDocument,
  DISPLAY_SURFACE_THEME_STORAGE_KEY,
  getDeviceDisplaySurfaceTheme,
  initDisplaySurfaceThemeEarly,
  normalizeDisplaySurfaceTheme,
  resolveEffectiveDisplaySurfaceTheme,
  setDeviceDisplaySurfaceTheme,
} from './theme';

describe('display surface theme resolution and persistence', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute('data-surface-theme');
  });

  it('normalizes valid presets and rejects invalid values', () => {
    expect(normalizeDisplaySurfaceTheme('standard')).toBe('standard');
    expect(normalizeDisplaySurfaceTheme('HIGH-CONTRAST')).toBe('high-contrast');
    expect(normalizeDisplaySurfaceTheme(' soft-slate ')).toBe('soft-slate');
    expect(normalizeDisplaySurfaceTheme('warm-paper')).toBe('warm-paper');
    expect(normalizeDisplaySurfaceTheme('neon-pink')).toBeNull();
    expect(normalizeDisplaySurfaceTheme('')).toBeNull();
    expect(normalizeDisplaySurfaceTheme(undefined)).toBeNull();
  });

  it('prioritizes browser/device override over tenant default and falls back cleanly', () => {
    expect(resolveEffectiveDisplaySurfaceTheme(undefined, null)).toBe('standard');
    expect(resolveEffectiveDisplaySurfaceTheme('high-contrast', null)).toBe('high-contrast');
    expect(resolveEffectiveDisplaySurfaceTheme('high-contrast', 'warm-paper')).toBe('warm-paper');
    expect(resolveEffectiveDisplaySurfaceTheme('high-contrast', 'standard')).toBe('standard');
  });

  it('removes data-surface-theme in standard mode and sets it for enhanced modes', () => {
    applyDisplaySurfaceThemeToDocument('high-contrast');
    expect(document.documentElement.getAttribute('data-surface-theme')).toBe('high-contrast');

    applyDisplaySurfaceThemeToDocument('standard');
    expect(document.documentElement.hasAttribute('data-surface-theme')).toBe(false);
  });

  it('persists device override to localStorage and reverts to tenant default when cleared', () => {
    const applied = setDeviceDisplaySurfaceTheme('soft-slate', 'high-contrast');
    expect(applied).toBe('soft-slate');
    expect(window.localStorage.getItem(DISPLAY_SURFACE_THEME_STORAGE_KEY)).toBe('soft-slate');
    expect(getDeviceDisplaySurfaceTheme()).toBe('soft-slate');
    expect(document.documentElement.getAttribute('data-surface-theme')).toBe('soft-slate');

    const reverted = setDeviceDisplaySurfaceTheme(null, 'high-contrast');
    expect(reverted).toBe('high-contrast');
    expect(window.localStorage.getItem(DISPLAY_SURFACE_THEME_STORAGE_KEY)).toBeNull();
    expect(getDeviceDisplaySurfaceTheme()).toBeNull();
    expect(document.documentElement.getAttribute('data-surface-theme')).toBe('high-contrast');
  });

  it('applies persisted device override during early boot before settings load', () => {
    window.localStorage.setItem(DISPLAY_SURFACE_THEME_STORAGE_KEY, 'warm-paper');
    expect(initDisplaySurfaceThemeEarly()).toBe('warm-paper');
    expect(document.documentElement.getAttribute('data-surface-theme')).toBe('warm-paper');
  });
});
