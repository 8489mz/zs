import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_NETWORK_STATE_EVENT, APP_UNAUTHORIZED_EVENT, getElectronSessionFallback, http, isElectronSessionFallbackClient, normalizeApiBaseUrl, setLocalSessionFallback } from '@/lib/http';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).electronRuntime;
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('http client', () => {
  it('normalizes configured api base urls without a trailing slash', () => {
    expect(normalizeApiBaseUrl('https://api.example.com/')).toBe('https://api.example.com');
  });

  it('uses same-origin API proxy for portable static builds even if local dev api base is configured', () => {
    expect(normalizeApiBaseUrl('http://localhost:3001/', { port: '8080', protocol: 'http:', hostname: '127.0.0.1' })).toBe('');
    expect(normalizeApiBaseUrl('http://127.0.0.1:3001/', { port: '8080', protocol: 'http:', hostname: 'localhost' })).toBe('');
  });

  it('keeps the local API base for the Vite dev server', () => {
    // Dev server default moved to 3101 in 809fb72b; an explicitly configured base is still honoured as-is.
    expect(normalizeApiBaseUrl(undefined, { port: '5173', protocol: 'http:', hostname: 'localhost' })).toBe('http://localhost:3101');
    expect(normalizeApiBaseUrl('http://localhost:3001/', { port: '5173', protocol: 'http:', hostname: 'localhost' })).toBe('http://localhost:3001');
  });

  it('attaches the csrf header for unsafe methods', async () => {
    document.cookie = 'csrf_token=secure-token; path=/';
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(http('/orders', { method: 'POST', body: JSON.stringify({ id: 1 }) })).resolves.toEqual({ ok: true });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Headers;
    expect(init.credentials).toBe('include');
    expect(headers.get('x-csrf-token')).toBe('secure-token');
    expect(headers.get('Content-Type')).toBe('application/json');
  });

  it('web/PWA never stores or sends a session id and purges legacy copies', async () => {
    window.localStorage.setItem('zs.localSessionId', 'legacy-web-session');
    window.localStorage.setItem('zs.impersonationOriginalSession', 'legacy-original');
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    expect(isElectronSessionFallbackClient()).toBe(false);
    setLocalSessionFallback('fresh-session');
    expect(window.localStorage.getItem('zs.localSessionId')).toBeNull();
    expect(window.localStorage.getItem('zs.impersonationOriginalSession')).toBeNull();
    expect(getElectronSessionFallback()).toBe('');

    await http('/orders');
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Headers).get('x-session-id')).toBeNull();
    expect(init.credentials).toBe('include');
  });

  it('Electron keeps the header fallback (file:// renderer, cookie cannot ride)', async () => {
    (window as unknown as Record<string, unknown>).electronRuntime = {
      config: { runtimeMode: 'standalone', apiBaseUrl: 'http://127.0.0.1:3001' },
    };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    expect(isElectronSessionFallbackClient()).toBe(true);
    setLocalSessionFallback('electron-session');
    expect(window.localStorage.getItem('zs.localSessionId')).toBe('electron-session');
    expect(getElectronSessionFallback()).toBe('electron-session');

    await http('/orders');
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Headers).get('x-session-id')).toBe('electron-session');
  });

  it('emits the unauthorized event and preserves nested backend codes', async () => {
    const listener = vi.fn();
    window.addEventListener(APP_UNAUTHORIZED_EVENT, listener as EventListener);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: { message: 'انتهت الجلسة', code: 'session_expired' } }, 401)));

    await expect(http('/secure')).rejects.toMatchObject({
      status: 401,
      code: 'session_expired',
      message: 'انتهت الجلسة',
    });

    expect(listener).toHaveBeenCalledTimes(1);
    const event = listener.mock.calls[0][0] as CustomEvent<{ path: string; status: number; message: string }>;
    expect(event.detail).toEqual({
      path: '/secure',
      status: 401,
      message: 'تم تحديث الجلسة. من فضلك سجّل الدخول مرة أخرى.',
    });
  });

  it('maps transport failures to a network api error and emits a network-state event', async () => {
    const listener = vi.fn();
    window.addEventListener(APP_NETWORK_STATE_EVENT, listener as EventListener);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));

    await expect(http('/health')).rejects.toMatchObject({
      status: 0,
      code: 'network_error',
      message: 'تعذر الاتصال بالخادم. تحقق من الشبكة ثم أعد المحاولة.',
    });

    expect(listener).toHaveBeenCalledTimes(1);
    const event = listener.mock.calls[0][0] as CustomEvent<{ online: boolean; path: string }>;
    expect(event.detail.path).toBe('/health');
    expect(typeof event.detail.online).toBe('boolean');
  });
});
