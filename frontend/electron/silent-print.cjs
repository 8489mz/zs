// Silent printing for the renderer: the Windows thermal spooler first, then a
// hidden Chromium window. A result with `unknown: true` means the document may
// already be on paper, so it is never sent again from here.
function createSilentPrinter({
  BrowserWindow,
  printThermalLabels,
  printThermalReceipt,
  platform = process.platform,
  watchdogMs = 30000,
  log = console,
}) {
  let chromiumWin = null;
  let chromiumQueue = Promise.resolve();

  function dispose() {
    try {
      if (chromiumWin && !chromiumWin.isDestroyed()) chromiumWin.destroy();
    } catch {}
    chromiumWin = null;
  }

  const runChromiumPrint = ({ html, deviceName, orientation, resolvedPageSize }) =>
    new Promise((resolve) => {
      let completed = false;
      let printRequested = false;
      let watchdog = null;
      const cleanupListeners = (win) => {
        if (!win || win.isDestroyed()) return;
        win.webContents.removeListener('did-fail-load', onFail);
        win.webContents.removeListener('did-finish-load', onFinish);
      };
      const finish = (result) => {
        if (completed) return;
        completed = true;
        clearTimeout(watchdog);
        cleanupListeners(chromiumWin);
        resolve(result);
      };
      const onFail = (_e, code, reason) =>
        finish({ ok: false, error: `Print document failed to load (${code}): ${reason}` });
      const onFinish = () => {
        setTimeout(() => {
          if (completed || !chromiumWin || chromiumWin.isDestroyed()) return;
          try {
            printRequested = true;
            chromiumWin.webContents.print(
              {
                silent: true,
                printBackground: true,
                deviceName: typeof deviceName === 'string' ? deviceName : undefined,
                margins: { marginType: 'none' },
                ...(orientation === 'landscape' ? { landscape: true } : {}),
                pageSize: resolvedPageSize,
              },
              (success, reason) => finish(success ? { ok: true } : { ok: false, error: reason || 'Print failed' }),
            );
          } catch (error) {
            printRequested = false;
            finish({ ok: false, error: String(error.message || error) });
          }
        }, 20);
      };
      watchdog = setTimeout(() => {
        dispose();
        finish({ ok: false, error: 'Printing timed out', ...(printRequested ? { unknown: true } : {}) });
      }, watchdogMs);
      try {
        if (!chromiumWin || chromiumWin.isDestroyed()) {
          chromiumWin = new BrowserWindow({
            show: false,
            webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, javascript: false },
          });
        }
        chromiumWin.webContents.once('did-fail-load', onFail);
        chromiumWin.webContents.once('did-finish-load', onFinish);
        chromiumWin
          .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
          .catch((error) => finish({ ok: false, error: String(error.message || error) }));
      } catch (error) {
        finish({ ok: false, error: String(error.message || error) });
      }
    });

  async function print(options = {}) {
    const { html, deviceName, pageSize, receiptWidthMm, pageSizeMm, orientation } = options || {};
    if (typeof html !== 'string' || !html.trim() || html.length > 4 * 1024 * 1024) {
      return { ok: false, error: 'Invalid print document' };
    }
    const customWidthMm = Number(pageSizeMm && pageSizeMm.widthMm);
    const customHeightMm = Number(pageSizeMm && pageSizeMm.heightMm);
    const hasCustomLabelSize =
      Number.isFinite(customWidthMm) && customWidthMm > 0 && Number.isFinite(customHeightMm) && customHeightMm > 0;
    const receiptWidth = receiptWidthMm === 58 ? 58 : 80;

    let thermalJob = null;
    if (platform === 'win32' && hasCustomLabelSize) {
      thermalJob = () =>
        printThermalLabels({ BrowserWindow, html, deviceName, widthMm: customWidthMm, heightMm: customHeightMm });
    } else if (platform === 'win32' && pageSize === 'receipt') {
      thermalJob = () => printThermalReceipt({ BrowserWindow, html, deviceName, receiptWidthMm: receiptWidth });
    }
    if (thermalJob) {
      const thermalRes = await thermalJob();
      if (thermalRes && (thermalRes.ok || thermalRes.unknown)) return thermalRes;
      log.warn(
        '[ELECTRON] Windows thermal spooler failed, falling back to Chromium print:',
        thermalRes && thermalRes.error,
      );
    }

    const resolvedPageSize = hasCustomLabelSize
      ? { width: Math.round(customWidthMm * 1000), height: Math.round(customHeightMm * 1000) }
      : pageSize === 'receipt'
        ? { width: receiptWidth * 1000, height: 297000 }
        : pageSize === 'A4'
          ? 'A4'
          : undefined;

    const job = chromiumQueue
      .catch(() => {})
      .then(() => runChromiumPrint({ html, deviceName, orientation, resolvedPageSize }));
    chromiumQueue = job.catch(() => {});
    return job;
  }

  return { print, dispose };
}

module.exports = { createSilentPrinter };
