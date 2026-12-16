import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HashRouter, Link, MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppErrorBoundary } from '@/shared/system/app-error-boundary';

function BrokenPage(): null {
  throw new Error("Cannot read properties of undefined (reading 'net')");
}

function HealthyPosPage() {
  return <div data-testid="pos-page">POS Ready</div>;
}

function HealthyHomePage() {
  return <div data-testid="home-page">Dashboard Ready</div>;
}

function ShellWithProtectedBoundary() {
  const location = useLocation();
  return (
    <div>
      <aside data-testid="app-sidebar">
        <Link to="/pos">POS</Link>
        <button type="button">تسجيل الخروج</button>
      </aside>
      <main>
        <AppErrorBoundary key={location.pathname}>
          <Outlet />
        </AppErrorBoundary>
      </main>
    </div>
  );
}

describe('AppErrorBoundary protected-shell isolation and Electron recovery', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    fetchSpy.mockRestore();
    window.location.hash = '';
  });

  it('keeps sidebar and logout mounted on page crash, logs to backend, and resets on route change', () => {
    render(
      <MemoryRouter initialEntries={['/broken']}>
        <Routes>
          <Route path="/" element={<ShellWithProtectedBoundary />}>
            <Route path="broken" element={<BrokenPage />} />
            <Route path="pos" element={<HealthyPosPage />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId('app-sidebar')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'تسجيل الخروج' })).toBeInTheDocument();
    expect(screen.getByText(/Cannot read properties of undefined/)).toBeInTheDocument();

    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/api/logs/frontend-error'),
      expect.objectContaining({ method: 'POST' }),
    );
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'react_frontend_error',
      expect.any(Error),
      expect.objectContaining({ componentStack: expect.any(String) }),
    );

    fireEvent.click(screen.getByRole('link', { name: 'POS' }));
    expect(screen.getByTestId('pos-page')).toBeInTheDocument();
    expect(screen.getByTestId('app-sidebar')).toBeInTheDocument();
  });

  it('recovers through hash navigation without double-crashing on Electron hash routes', async () => {
    window.location.hash = '#/broken';

    render(
      <HashRouter>
        <Routes>
          <Route path="/" element={<ShellWithProtectedBoundary />}>
            <Route index element={<HealthyHomePage />} />
            <Route path="broken" element={<BrokenPage />} />
          </Route>
        </Routes>
      </HashRouter>,
    );

    expect(screen.getByText(/Cannot read properties of undefined/)).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'العودة إلى لوحة التحكم' }));

    await waitFor(() => {
      expect(window.location.hash).toBe('#/');
      expect(screen.getByTestId('home-page')).toBeInTheDocument();
    });
    // Must not synchronously re-mount /broken and send a duplicate error log.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
