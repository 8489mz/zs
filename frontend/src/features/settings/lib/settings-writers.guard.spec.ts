import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/*
 * Every caller that writes PUT /api/settings. The list is exact and only meant
 * to shrink: a new writer must send the edited keys only (or a single-purpose
 * patch) and be recorded here with its count.
 *
 *  changed-only    a screen that loads settings and sends what the user edited
 *  single-purpose  writes a fixed, named key or an explicit patch
 *  transport       the API function itself; its callers are what is listed
 */
type Mode = 'changed-only' | 'single-purpose' | 'transport';

const WRITERS: Record<string, [number, Mode]> = {
  'features/apps-store/pages/AppsStorePage.tsx': [1, 'single-purpose'],
  'features/activation/pages/SaaSOnboardingPage.tsx': [1, 'single-purpose'],
  'features/audit/components/loss-prevention/AntiTheftControlsTab.tsx': [1, 'changed-only'],
  'features/delivery-reps/pages/van-admin/admin-settings-dialog.tsx': [1, 'changed-only'],
  'features/manufacturing/pages/ManufacturingSettingsPage.tsx': [1, 'single-purpose'],
  'features/pos/components/pos-workspace/PosTablesFloorPlanDialog.tsx': [1, 'single-purpose'],
  'features/pos/hooks/usePosUiCustomization.ts': [1, 'changed-only'],
  'features/products/components/BarcodePrinterPicker.tsx': [1, 'single-purpose'],
  'features/settings/components/forms/SettingsMainForm.tsx': [1, 'changed-only'],
  'features/settings/components/modular-configurator/FirstLoginOnboardingModal.tsx': [1, 'single-purpose'],
  'features/settings/hooks/useSettingsMutations.ts': [1, 'changed-only'],
  'lib/api/catalog.ts': [2, 'transport'],
  'shared/api/catalog.ts': [2, 'transport'],
  'shared/api/settings.api.ts': [1, 'transport'],
};

const PATTERNS = [
  /\bsettingsApi\.update\b/g,
  /\bsettingsUpdate\b/g,
  /(?<!function )\buseSettingsUpdateMutation\(/g,
  /['"`]\/api\/settings['"`]\s*,\s*\{[^}]*\bmethod:\s*['"](?:PUT|PATCH|POST)['"]/g,
];

const SRC = join(__dirname, '..', '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'test' || name === '__tests__' ? [] : sourceFiles(full);
    return /\.tsx?$/.test(name) && !/\.(spec|test)\.tsx?$/.test(name) ? [full] : [];
  });
}

function countWrites(source: string): number {
  const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
  return PATTERNS.reduce((total, pattern) => total + (code.match(pattern)?.length ?? 0), 0);
}

describe('writers of /api/settings', () => {
  it('are exactly the recorded ones', () => {
    const found = Object.fromEntries(
      sourceFiles(SRC)
        .map((file) => [relative(SRC, file).replace(/\\/g, '/'), countWrites(readFileSync(file, 'utf8'))] as const)
        .filter(([, count]) => count > 0),
    );
    expect(found).toEqual(Object.fromEntries(Object.entries(WRITERS).map(([file, [count]]) => [file, count])));
  });

  it('catches a new writer', () => {
    expect(countWrites('await settingsApi.update(wholeForm);')).toBe(1);
    expect(countWrites("http('/api/settings', { method: 'PUT', body })")).toBe(1);
    expect(countWrites("http('/api/settings')")).toBe(0);
  });
});
