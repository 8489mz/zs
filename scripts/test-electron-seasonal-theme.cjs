'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveElectronSeasonalTheme,
  resolveOfflineCalendarSeason,
} = require('../frontend/electron/seasonal-theme-calendar.cjs');
const { SeasonalThemeStore } = require('../frontend/electron/seasonal-theme-store.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zs-seasonal-theme-'));
}

test('Electron seasonal calendar resolves all 5 windows and stays null outside windows', () => {
  assert.equal(resolveOfflineCalendarSeason(new Date(2026, 2, 5, 12, 0, 0)), 'ramadan');
  assert.equal(resolveOfflineCalendarSeason(new Date(2026, 2, 22, 12, 0, 0)), 'eid_fitr');
  assert.equal(resolveOfflineCalendarSeason(new Date(2026, 4, 28, 12, 0, 0)), 'eid_adha');
  assert.equal(resolveOfflineCalendarSeason(new Date(2026, 5, 17, 12, 0, 0)), 'hijri_new_year');
  assert.equal(resolveOfflineCalendarSeason(new Date(2026, 11, 29, 12, 0, 0)), 'new_year');
  assert.equal(resolveOfflineCalendarSeason(new Date(2027, 0, 2, 12, 0, 0)), 'new_year');
  assert.equal(resolveOfflineCalendarSeason(new Date(2026, 8, 10, 12, 0, 0)), null);
});

test('Electron theme priority: user original > preview > active remote > offline calendar > default', () => {
  const ramadanDay = new Date(2026, 2, 1, 12, 0, 0);
  const ordinaryDay = new Date(2026, 8, 10, 12, 0, 0);
  const activeRemote = {
    activeTheme: 'eid_adha',
    startsAt: '2026-01-01',
    endsAt: '2026-12-31',
    customGreetingAr: 'تهنئة مركزية',
  };

  // 1. User original wins over everything
  const r1 = resolveElectronSeasonalTheme(
    { useOriginalTheme: true, adminPreviewTheme: 'new_year', remoteConfig: activeRemote },
    ramadanDay,
  );
  assert.equal(r1.effectiveTheme, 'default');
  assert.equal(r1.source, 'user_original');

  // 2. Admin preview beats remote & calendar
  const r2 = resolveElectronSeasonalTheme(
    { useOriginalTheme: false, adminPreviewTheme: 'new_year', remoteConfig: activeRemote },
    ramadanDay,
  );
  assert.equal(r2.effectiveTheme, 'new_year');
  assert.equal(r2.source, 'admin_preview');

  // 3. Remote config beats calendar
  const r3 = resolveElectronSeasonalTheme(
    { useOriginalTheme: false, adminPreviewTheme: null, remoteConfig: activeRemote },
    ramadanDay,
  );
  assert.equal(r3.effectiveTheme, 'eid_adha');
  assert.equal(r3.source, 'remote_config');
  assert.equal(r3.customGreetingAr, 'تهنئة مركزية');

  // 4. Expired remote config falls back to calendar or default
  const r4 = resolveElectronSeasonalTheme(
    {
      useOriginalTheme: false,
      adminPreviewTheme: null,
      remoteConfig: { activeTheme: 'eid_adha', startsAt: '2026-01-01', endsAt: '2026-01-10' },
    },
    ordinaryDay,
  );
  assert.equal(r4.effectiveTheme, 'default');
  assert.equal(r4.source, 'default');
});

test('SeasonalThemeStore recovers safely from corrupted or missing seasonal-theme.json', () => {
  const dir = makeTempDir();
  try {
    const filePath = path.join(dir, 'seasonal-theme.json');

    // Missing file
    const storeMissing = new SeasonalThemeStore(dir);
    assert.equal(storeMissing.getState().useOriginalTheme, false);
    assert.equal(storeMissing.getState().remoteConfig, null);

    // Corrupted JSON
    fs.writeFileSync(filePath, '{not valid json!!!', 'utf8');
    const storeCorrupted = new SeasonalThemeStore(dir);
    assert.equal(storeCorrupted.getState().useOriginalTheme, false);
    assert.equal(storeCorrupted.getState().adminPreviewTheme, null);
    assert.equal(storeCorrupted.getState().remoteConfig, null);

    // Empty file
    fs.writeFileSync(filePath, '   ', 'utf8');
    const storeEmpty = new SeasonalThemeStore(dir);
    assert.equal(storeEmpty.getState().useOriginalTheme, false);

    // Valid persistence roundtrip across restarts
    storeEmpty.updateState({
      useOriginalTheme: false,
      remoteConfig: {
        activeTheme: 'ramadan',
        startsAt: '2026-01-01',
        endsAt: '2026-12-31',
        customGreetingAr: 'رمضان مبارك',
      },
    });
    const reloaded = new SeasonalThemeStore(dir);
    const splash = reloaded.resolveSplashContext(new Date(2026, 8, 10, 12, 0, 0));
    assert.equal(splash.effectiveTheme, 'ramadan');
    assert.equal(splash.windowBg, '#0b1028');
    assert.equal(splash.greetingAr, 'رمضان مبارك');

    // User switches back to original theme -> persisted for next boot
    reloaded.updateState({ useOriginalTheme: true });
    const nextBoot = new SeasonalThemeStore(dir);
    const defaultSplash = nextBoot.resolveSplashContext(new Date(2026, 2, 1, 12, 0, 0));
    assert.equal(defaultSplash.effectiveTheme, 'default');
    assert.equal(defaultSplash.windowBg, '#f8fafc');
    assert.equal(defaultSplash.greetingAr, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SeasonalThemeStore background sync persists valid JSON and ignores HTML captive portals/errors', async () => {
  const dir = makeTempDir();
  try {
    const store = new SeasonalThemeStore(dir);

    // Valid JSON response
    const okRes = await store.syncFromRemote({
      url: 'https://example.invalid/api/public/seasonal-theme',
      fetchFn: async () => ({
        ok: true,
        text: async () =>
          JSON.stringify({
            activeTheme: 'eid_fitr',
            startsAt: '2026-03-19',
            endsAt: '2026-03-25',
            customGreetingAr: 'عيد فطر سعيد',
          }),
      }),
    });
    assert.equal(okRes.synced, true);
    assert.equal(okRes.state.remoteConfig.activeTheme, 'eid_fitr');

    // Captive portal HTML must NOT overwrite cached config
    const htmlRes = await store.syncFromRemote({
      url: 'https://example.invalid/api/public/seasonal-theme',
      fetchFn: async () => ({
        ok: true,
        text: async () => '<!doctype html><html><body>Captive Portal</body></html>',
      }),
    });
    assert.equal(htmlRes.synced, false);
    assert.equal(store.getState().remoteConfig.activeTheme, 'eid_fitr');

    // Network rejection must NOT throw or erase cached config
    const errRes = await store.syncFromRemote({
      url: 'https://example.invalid/api/public/seasonal-theme',
      fetchFn: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    assert.equal(errRes.synced, false);
    assert.equal(store.getState().remoteConfig.activeTheme, 'eid_fitr');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Electron loading.html avoids hardcoded stale version literals and preserves all 6 scenes', () => {
  const root = path.resolve(__dirname, '..');
  const loadingHtml = fs.readFileSync(path.join(root, 'frontend/electron/loading.html'), 'utf8');
  const mainCjs = fs.readFileSync(path.join(root, 'frontend/electron/main.cjs'), 'utf8');

  assert.doesNotMatch(loadingHtml, /v1\.1\.\d+/, 'loading.html must never hardcode a static release version');
  assert.match(
    loadingHtml,
    /const queryVersion = urlParams\.get\('v'\);[\s\S]*if \(queryVersion/,
    'loading.html must give live ?v= from main.cjs priority over stale localStorage',
  );
  for (const sceneId of [
    'scene-default',
    'scene-ramadan',
    'scene-eid_fitr',
    'scene-eid_adha',
    'scene-hijri_new_year',
    'scene-new_year',
  ]) {
    assert.ok(loadingHtml.includes(`id="${sceneId}"`), `loading.html missing ${sceneId}`);
  }
  assert.match(mainCjs, /compareSemverStrings/, 'main.cjs must pick highest semver across runtime version sources');
  assert.match(mainCjs, /managed:\s*'1'/, 'main.cjs must pass managed=1 to loading.html');
});
