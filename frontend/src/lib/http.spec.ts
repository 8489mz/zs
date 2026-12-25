import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_NETWORK_STATE_EVENT, APP_UNAUTHORIZED_EVENT, getElectronSessionFallback, http, isElectronSessionFallbackClient, normalizeApiBaseUrl, setLocalSessionFallback } from '@/lib/http';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.useRealTimers();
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

describe('deploy-window retry', () => {
  const maintenance = () =>
    jsonResponse(
      { error: 'maintenance', message: 'Deploy in progress; writes are temporarily blocked, retry shortly.' },
      503,
    );

  it('replays a write refused by the deploy write-block until it lands', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => maintenance())
      .mockImplementationOnce(async () => maintenance())
      .mockImplementation(async () => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    const promise = http('/orders', { method: 'POST', body: JSON.stringify({ id: 1 }) });
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(promise).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      expect(init.body).toBe(JSON.stringify({ id: 1 }));
    }
  });

  it('never replays a write with an unknown or rate-limited outcome', async () => {
    for (const response of [
      jsonResponse({ error: 'Service Unavailable' }, 503),
      jsonResponse({ error: 'maintenance' }, 429),
      jsonResponse({ message: 'boom' }, 500),
      jsonResponse({ message: 'bad gateway' }, 502),
    ]) {
      const fetchMock = vi.fn().mockResolvedValue(response);
      vi.stubGlobal('fetch', fetchMock);
      await expect(
        http('/orders', { method: 'POST', body: JSON.stringify({ id: 1 }) }),
      ).rejects.toMatchObject({ status: response.status });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('gives up after the write retry budget with a maintenance code', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation(async () => maintenance());
    vi.stubGlobal('fetch', fetchMock);

    const promise = http('/orders', {
      method: 'POST',
      body: JSON.stringify({ id: 1 }),
      deployRetryBudgetMs: 6_000,
    });
    const assertion = expect(promise).rejects.toMatchObject({
      status: 503,
      code: 'maintenance',
    });
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
    // Initial attempt + retries after 2s and 4s of backoff.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries a read briefly on gateway errors, then surfaces the failure', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => jsonResponse({ message: 'bad gateway' }, 502))
      .mockImplementation(async () => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    const promise = http('/orders');
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(promise).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops the backoff wait when the caller aborts', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation(async () => maintenance());
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    const promise = http('/orders', {
      method: 'POST',
      body: JSON.stringify({ id: 1 }),
      signal: controller.signal,
    });
    const assertion = expect(promise).rejects.toMatchObject({ status: 408, code: 'timeout' });
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never holds a fail-fast caller (explicit short timeout or zero budget) in the retry', async () => {
    for (const init of [
      { method: 'POST', body: '{}', timeoutMs: 4_500 },
      { method: 'POST', body: '{}', deployRetryBudgetMs: 0 },
    ]) {
      const fetchMock = vi.fn().mockImplementation(async () => maintenance());
      vi.stubGlobal('fetch', fetchMock);
      await expect(http('/orders', init)).rejects.toMatchObject({
        status: 503,
        code: 'maintenance',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });
});
