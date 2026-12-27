/* Every silent Electron print goes through the shared path, which handles
 * failure, and replaying offline sales prints nothing. */
import { describe, expect, it } from 'vitest';

const sources = import.meta.glob<string>(['/src/**/*.{ts,tsx}', '!/src/**/*.spec.*'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

describe('silent print guard', () => {
  it('only the shared path calls the Electron silent printer', () => {
    const callers = Object.entries(sources)
      .filter(([, code]) => /\.printHtmlSilent\s*\(/.test(code))
      .map(([file]) => file);
    expect(callers).toEqual(['/src/lib/pos-printing/silent-electron-print.ts']);
  });

  it('the offline sales sync never prints', () => {
    const sync = Object.entries(sources).filter(([file]) => /pos-offline-sync|PosGlobalOfflineSyncHost/.test(file));
    expect(sync.length).toBeGreaterThanOrEqual(2);
    for (const [file, code] of sync) expect(code, file).not.toMatch(/pos-printing|printHtmlDocument|printKitchen/);
  });
});
