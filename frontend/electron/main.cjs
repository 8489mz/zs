// Enable Node.js 22+ built-in V8 compile cache for accelerated startup
try {
  const { enableCompileCache } = require('node:module');
  if (typeof enableCompileCache === 'function') {
    enableCompileCache();
  }
} catch {}

const { app, BrowserWindow, ipcMain, dialog, session, Menu, screen, shell, safeStorage, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile, execFileSync } = require('child_process');
const activationGate = require('./activation-gate.cjs');

// Enforce single application instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  console.log('[ELECTRON] Another instance of the application is already running. Focusing existing instance.');
  app.quit();
  process.exit(0);
}

const RuntimeConfig = require('./runtime-config.cjs');
const { SeasonalThemeStore } = require('./seasonal-theme-store.cjs');
const {
  printThermalLabelsOnWindows,
  printThermalReceiptOnWindows,
  warmThermalSpooler,
  shutdownThermalSpooler,
} = require('./thermal-label-printer.cjs');
let sharedChromiumPrintWin = null;
let chromiumPrintQueue = Promise.resolve();
let runtimeConfigInstance = null;
let seasonalThemeStore = null;
let currentConfig = null;

function compareSemverStrings(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function getAppDisplayVersion() {
  const candidates = [];
  const pushValid = (raw) => {
    const clean = String(raw || '').trim().replace(/^v/i, '');
    if (/^\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/.test(clean) && clean !== '0.0.0') {
      candidates.push(clean);
    }
  };

  try {
    const portableRoot = path.dirname(process.execPath);
    const versionFile = path.join(portableRoot, 'runtime', 'run', '.app_version');
    if (fs.existsSync(versionFile)) {
      pushValid(fs.readFileSync(versionFile, 'ascii'));
    }
  } catch { /* ignore */ }

  try {
    const unpackedBackendPkg = path.join(
      __dirname.includes('app.asar') ? __dirname.replace('app.asar', 'app.asar.unpacked') : __dirname,
      'backend/package.json'
    );
    if (fs.existsSync(unpackedBackendPkg)) {
      const pkg = JSON.parse(fs.readFileSync(unpackedBackendPkg, 'utf8'));
      pushValid(pkg.version);
    }
  } catch { /* ignore */ }

  try {
    pushValid(require('../package.json').version);
  } catch { /* ignore */ }

  try {
    pushValid(app.getVersion());
  } catch { /* ignore */ }

  if (candidates.length === 0) return '1.0.0';
  candidates.sort((a, b) => compareSemverStrings(b, a));
  return candidates[0];
}

const packageVersion = getAppDisplayVersion();

// INV-DESKTOP-LOGS-ONE-FOLDER: this is the single logs folder for the
// whole desktop install. renderer.log, backend.log, electron.log,
// postgresql.log, system-errors.log and the launcher/update logs all
// live here; the backend receives it as ZS_LOGS_DIR.
function getLogsDir() {
  if (app.isPackaged) {
    return path.join(path.dirname(process.execPath), 'runtime', 'logs');
  }
  const devRuntimeLogs = path.resolve(__dirname, '../../portable/runtime/logs');
  if (fs.existsSync(path.dirname(devRuntimeLogs))) {
    return devRuntimeLogs;
  }
  return path.resolve(process.cwd(), 'portable_data', '../logs');
}

function appendDesktopLog(fileName, msg) {
  try {
    const logsDir = getLogsDir();
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }
    fs.appendFileSync(path.join(logsDir, fileName), `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
  } catch {}
}

// Tee the main process console into electron.log so startup and crash
// lines survive after the window closes, in the same folder as the rest.
for (const level of ['log', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    original(...args);
    appendDesktopLog(
      'electron.log',
      args.map((a) => (a instanceof Error ? a.stack || a.message : String(a))).join(' '),
    );
  };
}

function logRenderer(msg) {
  appendDesktopLog('renderer.log', msg);
}

function cleanupDesktopLogs() {
  try {
    const logsDir = getLogsDir();
    if (!fs.existsSync(logsDir)) return;
    const files = fs.readdirSync(logsDir);
    const now = Date.now();
    // Retention: Minimum 90 days (3 months), or if file was marked as uploaded/synced to server
    const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
    for (const file of files) {
      const isLog = file.endsWith('.log') || file.endsWith('.log.gz');
      const isSyncedOrUploaded = file.includes('.synced') || file.includes('.uploaded');
      if (isLog || isSyncedOrUploaded) {
        const filePath = path.join(logsDir, file);
        // Rotate active logs if larger than 25MB
        if (['backend.log', 'renderer.log', 'electron.log', 'system-errors.log', 'updater.log'].includes(file)) {
          try {
            const stats = fs.statSync(filePath);
            if (stats.size > 25 * 1024 * 1024) {
              const rotatedName = `${file.replace('.log', '')}-${new Date().toISOString().slice(0, 10)}.log`;
              fs.renameSync(filePath, path.join(logsDir, rotatedName));
            }
          } catch {}
          continue;
        }

        const stats = fs.statSync(filePath);
        if (isSyncedOrUploaded || (now - stats.mtimeMs > RETENTION_MS)) {
          try {
            fs.unlinkSync(filePath);
          } catch {}
        }
      }
    }
  } catch (err) {
    console.error('[ELECTRON] Failed to clean up desktop logs:', err);
  }
}

function getLoadingHtmlPath() {
  const isDev = process.env.NODE_ENV === 'development';
  if (isDev) {
    return path.join(__dirname, 'loading.html');
  }

  // 1. Check unpacked dist/loading.html (updated via OTA patches)
  const unpackedDistLoading = path.join(
    __dirname.includes('app.asar') ? __dirname.replace('app.asar', 'app.asar.unpacked') : __dirname,
    '../dist/loading.html'
  );
  if (fs.existsSync(unpackedDistLoading)) {
    return unpackedDistLoading;
  }

  // 2. Check unpacked electron/loading.html
  const unpackedElectronLoading = path.join(
    __dirname.includes('app.asar') ? __dirname.replace('app.asar', 'app.asar.unpacked') : __dirname,
    'loading.html'
  );
  if (fs.existsSync(unpackedElectronLoading)) {
    return unpackedElectronLoading;
  }

  // 3. Check resources/loading.html
  try {
    const portableRoot = path.dirname(process.execPath);
    const resourcesLoading = path.join(portableRoot, 'resources', 'loading.html');
    if (fs.existsSync(resourcesLoading)) {
      return resourcesLoading;
    }
  } catch { /* ignore */ }

  // 4. Fallback to asar
  return path.join(__dirname, 'loading.html');
}

let loadingWindow = null;
let mainWindow = null;
let activationWindow = null;

const getDisplayDimensions = () => {
  try {
    const primaryDisplay = screen && screen.getPrimaryDisplay ? screen.getPrimaryDisplay() : null;
    if (primaryDisplay && primaryDisplay.workAreaSize) {
      return {
        width: Math.max(1024, primaryDisplay.workAreaSize.width),
        height: Math.max(700, primaryDisplay.workAreaSize.height)
      };
    }
  } catch {}
  return { width: 1280, height: 800 };
};

const createLoadingWindow = () => {
  const { width, height } = getDisplayDimensions();
  const splashCtx = seasonalThemeStore
    ? seasonalThemeStore.resolveSplashContext()
    : { effectiveTheme: 'default', windowBg: '#f8fafc', greetingAr: '' };

  loadingWindow = new BrowserWindow({
    width,
    height,
    backgroundColor: splashCtx.windowBg || '#f8fafc',
    icon: path.join(__dirname, '../public/logo_cropped.png'),
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    },
    show: false
  });

  loadingWindow.setMenuBarVisibility(false);
  loadingWindow.maximize();
  loadingWindow.show();
  const liveVersion = getAppDisplayVersion();
  const query = {
    v: liveVersion,
    port: String((currentConfig && currentConfig.port) || 3001),
    managed: '1',
  };
  if (splashCtx.effectiveTheme && splashCtx.effectiveTheme !== 'default') {
    query.theme = splashCtx.effectiveTheme;
    if (splashCtx.greetingAr) {
      query.greeting = splashCtx.greetingAr;
    }
  }
  loadingWindow.loadFile(getLoadingHtmlPath(), { query });
};

const updateLoadingProgress = (pct, text, state = 'loading') => {
  try {
    if (!loadingWindow || loadingWindow.isDestroyed()) return;
    const js = `window.__zsSetBootProgress && window.__zsSetBootProgress(${JSON.stringify(pct)}, ${JSON.stringify(text)}, ${JSON.stringify(state)});`;
    loadingWindow.webContents.executeJavaScript(js).catch(() => {});
  } catch {}
};

let isBackendReady = false;
let isMainWindowRendered = false;
let hasRevealedApp = false;
let isForceClosing = false;

function toggleFullScreen(win = mainWindow) {
  if (!win || win.isDestroyed()) return false;
  const isFS = win.isFullScreen();
  if (isFS) {
    win.setFullScreen(false);
    win.maximize();
    if (!win.isDestroyed()) {
      win.webContents.send('fullscreen-changed', false);
    }
    return false;
  } else {
    win.maximize();
    win.setFullScreen(true);
    if (!win.isDestroyed()) {
      win.webContents.send('fullscreen-changed', true);
    }
    return true;
  }
}

const tryRevealApp = () => {
  if (hasRevealedApp) return;
  if (!isBackendReady || !isMainWindowRendered) return;
  hasRevealedApp = true;

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.maximize();
    setImmediate(() => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setFullScreen(true);
        }
      } catch {}
    });
  }

  if (loadingWindow && !loadingWindow.isDestroyed()) {
    setTimeout(() => {
      try {
        if (loadingWindow && !loadingWindow.isDestroyed()) {
          loadingWindow.destroy();
          loadingWindow = null;
        }
      } catch {}
    }, 80);
  }
};

function loadAppIntoWindow(win = mainWindow) {
  if (!win || win.isDestroyed()) return;
  const isDev = process.env.NODE_ENV === 'development';
  if (isDev) {
    win.loadURL('http://localhost:5173');
  } else {
    const unpackedDist = path.join(
      __dirname.includes('app.asar') ? __dirname.replace('app.asar', 'app.asar.unpacked') : __dirname,
      '../dist/index.html'
    );
    win.loadFile(unpackedDist);
  }
}

const createMainWindow = (customLoadHandler, autoLoad = true) => {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  Menu.setApplicationMenu(null);

  const { width, height } = getDisplayDimensions();

  mainWindow = new BrowserWindow({
    width,
    height,
    backgroundColor: '#ffffff',
    icon: path.join(__dirname, '../public/logo_cropped.png'),
    autoHideMenuBar: true,
    fullscreenable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      devTools: process.env.NODE_ENV === 'development',
      additionalArguments: [`--electron-runtime-config=${JSON.stringify(currentConfig)}`]
    },
    show: false
  });

  mainWindow.setMenuBarVisibility(false);

  // Never give untrusted windows our privileged preload bridge.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank') {
      return { action: 'allow', overrideBrowserWindowOptions: {
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
      } };
    }
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch((error) => console.error('Cannot open external URL:', error));
    }
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const isDevNavigation = process.env.NODE_ENV === 'development' && /^http:\/\/localhost:5173(?:\/|$)/.test(url);
    const isAppNavigation = url.startsWith('file://') && url.split('#')[0] === mainWindow.webContents.getURL().split('#')[0];
    if (!isDevNavigation && !isAppNavigation) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) {
        shell.openExternal(url).catch((error) => console.error('Cannot open external URL:', error));
      }
    }
  });

  mainWindow.webContents.on('will-prevent-unload', (event) => {
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('show-custom-close-dialog');
    }
  });

  let closeAttemptCount = 0;
  let closeAttemptTimer = null;

  mainWindow.on('close', (event) => {
    if (isForceClosing) {
      return;
    }
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('show-custom-close-dialog');

      closeAttemptCount++;
      if (closeAttemptTimer) clearTimeout(closeAttemptTimer);
      closeAttemptTimer = setTimeout(() => {
        closeAttemptCount = 0;
      }, 2500);

      // Infallible fallback: If clicked twice or renderer is unresponsive, offer native exit
      if (closeAttemptCount >= 2) {
        closeAttemptCount = 0;
        const choice = dialog.showMessageBoxSync(mainWindow, {
          type: 'question',
          buttons: ['إغلاق البرنامج ومغادرة', 'البقاء في البرنامج'],
          defaultId: 0,
          cancelId: 1,
          title: 'تأكيد إغلاق المنظومة',
          message: 'هل أنت متأكد من رغبتك في إغلاق تطبيق Z-ERP الآن؟',
        });
        if (choice === 0) {
          isForceClosing = true;
          app.quit();
        }
      }
    }
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    const isDevToolsShortcut =
      input.key === 'F12' ||
      ((input.control || input.meta) && input.shift && ['I', 'J', 'C'].includes(String(input.key).toUpperCase()));
    if (isDevToolsShortcut && process.env.NODE_ENV !== 'development') {
      event.preventDefault();
      return;
    }
    if (input.key === 'F11' && input.type === 'keyDown') {
      toggleFullScreen(mainWindow);
      event.preventDefault();
    }
  });

  mainWindow.on('enter-full-screen', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('fullscreen-changed', true);
    }
  });

  mainWindow.on('leave-full-screen', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.maximize();
      mainWindow.webContents.send('fullscreen-changed', false);
    }
  });

  mainWindow.once('ready-to-show', () => {
    isMainWindowRendered = true;
    tryRevealApp();
  });

  mainWindow.webContents.on('did-finish-load', () => {
    isMainWindowRendered = true;
    tryRevealApp();
    if (isBackendReady && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('backend-ready');
    }
  });

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    logRenderer(`[FAIL-LOAD] code=${errorCode} (${errorDescription}) URL=${validatedURL}`);
  });

  mainWindow.webContents.on('render-process-gone', (event, details) => {
    logRenderer(`[PROCESS GONE] reason=${details.reason}, exitCode=${details.exitCode}`);
  });

  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    if (level >= 2) {
      logRenderer(`[CONSOLE-${level === 3 ? 'ERROR' : 'WARN'}] (${sourceId || 'inline'}:${line}) ${message}`);
    }
  });

  if (autoLoad) {
    if (customLoadHandler) {
      customLoadHandler(mainWindow);
    } else {
      loadAppIntoWindow(mainWindow);
    }
  }

  return mainWindow;
};

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  } else if (activationWindow && !activationWindow.isDestroyed()) {
    if (activationWindow.isMinimized()) activationWindow.restore();
    activationWindow.focus();
  } else if (loadingWindow && !loadingWindow.isDestroyed()) {
    if (loadingWindow.isMinimized()) loadingWindow.restore();
    loadingWindow.focus();
  }
});


app.whenReady().then(async () => {
  runtimeConfigInstance = new RuntimeConfig(app.getPath('userData'));
  seasonalThemeStore = new SeasonalThemeStore(app.getPath('userData'));
  currentConfig = runtimeConfigInstance.getConfig();
  cleanupDesktopLogs();

  // Ensure port 3001 isn't locked by an orphan process from a previous crash/abrupt close
  if (currentConfig.runtimeMode !== 'lan_client') {
    const targetPort = currentConfig.port || 3001;

    const net = require('net');
    const findFreePort = (port) => {
      return new Promise((resolve) => {
        const server = net.createServer();
        server.listen(port, '127.0.0.1', () => {
          server.once('close', () => resolve(port));
          server.close();
        });
        server.on('error', () => {
          resolve(findFreePort(port + 1));
        });
      });
    };
    const freePort = await findFreePort(targetPort);
    if (freePort !== targetPort) {
      if (currentConfig.runtimeMode === 'lan_server') {
        dialog.showErrorBox('منفذ الشبكة المحلية مشغول',
          `المنفذ ${targetPort} مستخدم بالفعل. أغلق الخدمة التي تستخدمه أو غيّر إعداد الشبكة قبل التشغيل.`);
        app.quit();
        return;
      }
      console.log(`[ELECTRON] Port ${targetPort} is busy. Using ${freePort} for standalone backend.`);
      currentConfig.port = freePort;
    }
  }

  // Log App Version details for Update Checker & Debugging
  const runtimeVersion = getAppDisplayVersion();
  console.log('----------------------------------------');
  console.log(`[ELECTRON] Application started`);
  console.log(`[ELECTRON] app.getVersion(): ${app.getVersion()}`);
  console.log(`[ELECTRON] runtime version: ${runtimeVersion}`);
  console.log(`[ELECTRON] process.env.APP_MODE: ${process.env.APP_MODE || 'SELF_CONTAINED'}`);
  console.log('----------------------------------------');

  // Only clear Chromium HTTP Cache on explicit flag/update to preserve V8 code cache across routine boots
  const shouldClearCache = process.argv.includes('--clear-cache') || process.env.ELECTRON_FORCE_CLEAR_CACHE === 'true';
  if (shouldClearCache) {
    try {
      await session.defaultSession.clearCache();
      console.log('[ELECTRON] Cleared Chromium HTTP Cache on explicit request.');
    } catch (err) {
      console.error('[ELECTRON] Failed to clear cache:', err);
    }
  }

  // ─── Live hardware id (Desktop Pack) ────────────────────────────────────
  // Activation is verified by BOTH this ASAR-packed Electron gate and the
  // backend ActivationService using live 2-of-3 hardware hashes + Ed25519
  // signatures. No raw hardwareId or unsigned license flag is ever stored.
  const LICENSE_CODE_REGEX = activationGate.SIGNED_CODE_REGEX;
  const computeHardwareId = () => activationGate.getMachineFingerprint().machineId;

  ipcMain.handle('get-hardware-id', () => computeHardwareId());
  // Legacy IPC kept for compatibility; nothing unsigned is stored on disk/registry.
  ipcMain.handle('get-saved-license', () => null);
  ipcMain.handle('save-license-key', (_event, key) => {
    const trimmed = typeof key === 'string' ? key.trim() : '';
    if (!LICENSE_CODE_REGEX.test(trimmed)) return { ok: false, error: 'Invalid license code format' };
    return { ok: false, error: 'Activation is handled by the signed activation screen' };
  });

  // Optional secondary backup folder picker (dialog IPC).
  ipcMain.handle('choose-backup-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'اختيار مجلد النسخ الاحتياطي الثاني',
    });
    if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
    return { ok: true, folderPath: result.filePaths[0] };
  });

  // LAN server firewall rule (Private profile only), added on user request.
  ipcMain.handle('allow-lan-firewall', async () => {
    if (process.platform !== 'win32') return { ok: false, error: 'Windows only' };
    const port = Number(currentConfig.port || 3001);
    const args = [
      'advfirewall', 'firewall', 'add', 'rule',
      'name=ZSystems LAN Server', 'dir=in', 'action=allow',
      'protocol=TCP', `localport=${port}`, 'profile=private',
    ];
    return new Promise((resolve) => {
      execFile('netsh', args, { timeout: 10000, windowsHide: true }, (error, stdout, stderr) => {
        if (error) resolve({ ok: false, error: String(stderr || error.message) });
        else resolve({ ok: true, port, profile: 'private' });
      });
    });
  });

  ipcMain.handle('get-runtime-config', () => currentConfig);

  ipcMain.handle('get-updater-status', () => {
    try {
      const logsDir = getLogsDir();
      const statusPath = path.join(logsDir, 'updater-status.json');
      if (!fs.existsSync(statusPath)) return null;
      const raw = fs.readFileSync(statusPath, 'utf8').replace(/^\uFEFF/, '').trim();
      if (!raw.startsWith('{')) return null;
      const parsed = JSON.parse(raw);
      const logPath = path.join(logsDir, 'updater.log');
      let recentLog = '';
      try {
        if (fs.existsSync(logPath)) {
          const logText = fs.readFileSync(logPath, 'utf8');
          const lines = logText.split(/\r?\n/).filter(Boolean);
          recentLog = lines.slice(-25).join('\n');
        }
      } catch {}
      return { ...parsed, logPath, recentLog };
    } catch {
      return null;
    }
  });

  ipcMain.handle('dismiss-updater-status', () => {
    try {
      const logsDir = getLogsDir();
      const statusPath = path.join(logsDir, 'updater-status.json');
      if (!fs.existsSync(statusPath)) return { ok: true };
      const raw = fs.readFileSync(statusPath, 'utf8').replace(/^\uFEFF/, '').trim();
      if (!raw.startsWith('{')) return { ok: true };
      const parsed = JSON.parse(raw);
      parsed.dismissed = true;
      const tmp = `${statusPath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2), 'utf8');
      fs.renameSync(tmp, statusPath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  });

  ipcMain.handle('seasonal-theme:get-state', () => {
    return seasonalThemeStore ? seasonalThemeStore.getState() : null;
  });

  ipcMain.handle('seasonal-theme:update-state', (_event, patch) => {
    if (!seasonalThemeStore) return null;
    const updated = seasonalThemeStore.updateState(patch);
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        try {
          win.webContents.send('seasonal-theme-updated', updated);
        } catch {}
      }
    }
    return updated;
  });

  ipcMain.handle('open-new-window', (event, routePath) => {
    try {
      const { width, height } = getDisplayDimensions();
      const subWin = new BrowserWindow({
        width: Math.min(width, 1366),
        height: Math.min(height, 820),
        backgroundColor: '#ffffff',
        icon: path.join(__dirname, '../public/logo_cropped.png'),
        autoHideMenuBar: true,
        webPreferences: {
          preload: path.join(__dirname, 'preload.cjs'),
          nodeIntegration: false,
          contextIsolation: true,
          additionalArguments: [`--electron-runtime-config=${JSON.stringify(currentConfig)}`]
        }
      });
      subWin.setMenuBarVisibility(false);
      const cleanHash = routePath ? (routePath.startsWith('#') ? routePath : `#${routePath.replace(/^\//, '')}`) : '#/';
      if (app.isPackaged) {
        subWin.loadFile(path.join(__dirname, '../dist/index.html'), { hash: cleanHash.replace(/^#/, '') });
      } else {
        subWin.loadURL(`http://127.0.0.1:5173/${cleanHash}`);
      }
      return { ok: true };
    } catch (err) {
      console.error('[ELECTRON] Failed to open new window:', err);
      return { ok: false, error: err.message };
    }
  });

  // Prepare PostgresManager early to inspect whether this is a fresh install
  // or a pre-enforcement legacy customer database BEFORE starting any services.
  const PostgresManager = require('./postgres-manager.cjs');
  const pgManager = new PostgresManager(app.getAppPath(), app.isPackaged);

  const preBootGate = activationGate.evaluatePreBootGate({
    postgresDataDir: pgManager.postgresDataDir,
    isPackaged: app.isPackaged,
    runtimeMode: currentConfig.runtimeMode,
  });

  if (!preBootGate.allowed) {
    const activatedInGate = await new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        try { ipcMain.removeHandler('electron-activation:get-info'); } catch {}
        try { ipcMain.removeHandler('electron-activation:copy-request-code'); } catch {}
        try { ipcMain.removeHandler('electron-activation:submit-code'); } catch {}
        ipcMain.removeAllListeners('electron-activation:close-app');
        if (activationWindow && !activationWindow.isDestroyed()) {
          activationWindow.destroy();
        }
        activationWindow = null;
        resolve(ok);
      };

      ipcMain.handle('electron-activation:get-info', () => ({
        requestCode: preBootGate.requestCode,
        machineId: preBootGate.machineId,
        componentCount: preBootGate.componentCount || 0,
        version: getAppDisplayVersion(),
      }));
      ipcMain.handle('electron-activation:copy-request-code', () => {
        if (preBootGate.requestCode) {
          clipboard.writeText(preBootGate.requestCode);
          return { ok: true };
        }
        return { ok: false };
      });
      ipcMain.handle('electron-activation:submit-code', (_event, code) => {
        const res = activationGate.activateInElectronGate(code, { isPackaged: app.isPackaged });
        if (res.ok) {
          setTimeout(() => finish(true), 350);
        }
        return res;
      });
      ipcMain.on('electron-activation:close-app', () => finish(false));

      Menu.setApplicationMenu(null);
      activationWindow = new BrowserWindow({
        width: 740,
        height: 540,
        resizable: false,
        center: true,
        backgroundColor: '#f8fafc',
        icon: path.join(__dirname, '../public/logo_cropped.png'),
        autoHideMenuBar: true,
        webPreferences: {
          preload: path.join(__dirname, 'activation-preload.cjs'),
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          devTools: process.env.NODE_ENV === 'development',
        },
        show: false,
      });
      activationWindow.setMenuBarVisibility(false);
      activationWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      activationWindow.webContents.on('before-input-event', (event, input) => {
        const isDevToolsShortcut =
          input.key === 'F12' ||
          ((input.control || input.meta) && input.shift && ['I', 'J', 'C'].includes(String(input.key).toUpperCase()));
        if (isDevToolsShortcut && process.env.NODE_ENV !== 'development') {
          event.preventDefault();
        }
      });
      activationWindow.once('ready-to-show', () => {
        if (activationWindow && !activationWindow.isDestroyed()) activationWindow.show();
      });
      activationWindow.on('closed', () => finish(false));
      activationWindow.loadFile(path.join(__dirname, 'activation.html'));
    });

    if (!activatedInGate) {
      app.quit();
      return;
    }
  }

  // Show loading window with progress immediately
  createLoadingWindow();

  // Background seasonal theme remote sync (short timeout, never blocks boot)
  setTimeout(() => {
    if (!seasonalThemeStore) return;
    const { net: electronNet } = require('electron');
    const fetchFn = electronNet && typeof electronNet.fetch === 'function' ? electronNet.fetch.bind(electronNet) : undefined;
    seasonalThemeStore
      .syncFromRemote({ fetchFn, timeoutMs: 2500 })
      .then((result) => {
        if (!result || !result.synced) return;
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            try {
              win.webContents.send('seasonal-theme-updated', result.state);
            } catch {}
          }
        }
      })
      .catch(() => {});
  }, 400);

  // Create main window structure silently in advance so Chromium initializes
  createMainWindow(null, false);

  // Start the bundled Postgres Server
  if (currentConfig.runtimeMode !== 'lan_client' && currentConfig.runtimeMode !== 'invalid') {
    updateLoadingProgress(25, 'جاري تشغيل محرك قواعد البيانات المحلية...');
    try {
      await pgManager.setupAndStart();
      updateLoadingProgress(55, 'تم تشغيل قاعدة البيانات • جاري تشغيل السيرفر الداخلي...');
    } catch (err) {
      console.error('Failed to start Postgres runtime:', err);
      updateLoadingProgress(100, 'تعذر تشغيل قاعدة البيانات المحلية', 'error');
      dialog.showErrorBox('قاعدة البيانات المحلية لم تبدأ',
        'تعذر تشغيل قاعدة البيانات. لن يتم فتح البرنامج حتى لا يتم تسجيل بيانات بشكل خاطئ.\\n' + String(err.message || err));
      app.quit();
      return;
    }
  }

  // Start the bundled NestJS backend in offline mode
  const { fork } = require('child_process');
  const backendPath = path.join(
    __dirname.includes('app.asar') ? __dirname.replace('app.asar', 'app.asar.unpacked') : __dirname,
    'backend',
    'dist',
    'main.js'
  );
  
  // Load or generate session secrets securely.
  // Data dir: Z_DATA_DIR override, else portable runtime/data; when the app
  // is installed under Program Files (not writable), fall back to
  // ProgramData/ZSystems/data so first run never fails on permissions.
  const fsLib = require('fs');
  const cryptoLib = require('crypto');
  const resolveWritableDataDir = () => {
    const candidates = [
      process.env.Z_DATA_DIR,
      app.isPackaged ? path.join(path.dirname(process.execPath), 'runtime', 'data') : path.join(process.cwd(), 'portable_data'),
      process.env.PROGRAMDATA ? path.join(process.env.PROGRAMDATA, 'ZSystems', 'data') : null,
      path.join(app.getPath('userData'), 'data'),
    ].filter(Boolean);
    for (const candidate of candidates) {
      try {
        fsLib.mkdirSync(candidate, { recursive: true });
        const probe = path.join(candidate, '.zs-write-test');
        fsLib.writeFileSync(probe, 'ok');
        fsLib.unlinkSync(probe);
        return candidate;
      } catch {}
    }
    return candidates[candidates.length - 1];
  };
  const dataDir = resolveWritableDataDir();
  const secretsPath = path.join(dataDir, 'secrets.json');
  let sessionSecret, csrfSecret, developerMasterPassword;
  try {
    if (fsLib.existsSync(secretsPath)) {
      const raw = fsLib.readFileSync(secretsPath, 'utf8');
      const parsed = JSON.parse(raw);
      // safeStorage (DPAPI on Windows) encrypted form; legacy plain form is
      // read once and re-saved encrypted below.
      const secretsData = parsed && parsed.encrypted && safeStorage.isEncryptionAvailable()
        ? JSON.parse(safeStorage.decryptString(Buffer.from(parsed.encrypted, 'base64')))
        : parsed;
      sessionSecret = secretsData.sessionSecret;
      csrfSecret = secretsData.csrfSecret;
      developerMasterPassword = secretsData.developerMasterPassword;
    }
  } catch (err) {
    console.error('Error reading secrets.json', err);
  }
  // The developer panel unlocks every paid module, and in lan_server mode the
  // backend listens on 0.0.0.0 — per-installation random secret only, never a
  // fixed fallback shipped in the build.
  if (!sessionSecret || !csrfSecret || !developerMasterPassword) {
    sessionSecret = sessionSecret || cryptoLib.randomBytes(32).toString('hex');
    csrfSecret = csrfSecret || cryptoLib.randomBytes(32).toString('hex');
    developerMasterPassword = developerMasterPassword || cryptoLib.randomBytes(24).toString('hex');
  }
  try {
    fsLib.mkdirSync(dataDir, { recursive: true });
    const payload = JSON.stringify({ sessionSecret, csrfSecret, developerMasterPassword });
    if (safeStorage.isEncryptionAvailable()) {
      fsLib.writeFileSync(
        secretsPath,
        JSON.stringify({ encrypted: safeStorage.encryptString(payload).toString('base64') }),
        { mode: 0o600 },
      );
    } else {
      fsLib.writeFileSync(secretsPath, payload, { mode: 0o600 });
      if (process.platform === 'win32') {
        // Fallback when DPAPI is unavailable: ACL the file to the current user.
        try {
          execFileSync('icacls', [secretsPath, '/inheritance:r', '/grant:r', `${process.env.USERNAME || ''}:F`], {
            timeout: 5000, windowsHide: true, stdio: 'ignore',
          });
        } catch {}
      }
    }
  } catch (err) {
    console.error('Error writing secrets.json', err);
  }

  // Always run migrations on startup to handle manual data folder replacements
  // Ensure compile cache directory exists for fast V8 bytecode caching
  const compileCacheDir = path.join(dataDir, '.compile_cache');
  try {
    if (!fsLib.existsSync(compileCacheDir)) {
      fsLib.mkdirSync(compileCacheDir, { recursive: true });
    }
  } catch {}

  // Provide environment variables for the backend
  try {
    const runDir = path.join(dataDir, '..', 'run');
    fsLib.mkdirSync(runDir, { recursive: true });
    fsLib.writeFileSync(path.join(runDir, '.backend_port'), String(currentConfig.port || 3001), 'utf8');
  } catch {}
  const backendEnv = {
    ...process.env,
    ...pgManager.getEnvironmentVariables(),
    Z_DATA_DIR: dataDir,
    ZS_LOGS_DIR: getLogsDir(),
    PG_DUMP_PATH: path.join(pgManager.postgresBinDir, 'pg_dump.exe'),
    PORTABLE_MODE: 'false',
    IS_ELECTRON: 'true',
    TENANT_ID: 'default',
    ACCOUNT_ID: 'default',
    APP_PORT: String(currentConfig.port || 3001),
    APP_HOST: currentConfig.runtimeMode === 'lan_server' ? '0.0.0.0' : '127.0.0.1',
    APP_MODE: 'SELF_CONTAINED',
    NODE_ENV: 'production',
    NODE_COMPILE_CACHE: compileCacheDir,
    SESSION_SECRET: sessionSecret,
    SESSION_CSRF_SECRET: csrfSecret,
    CORS_ORIGINS: `http://localhost:${currentConfig.port || 3001},http://127.0.0.1:${currentConfig.port || 3001},file://`,
    ALLOW_SESSION_ID_HEADER: 'true',
    ELECTRON_EXE_PATH: process.execPath,
    ELECTRON_MAIN_PID: String(process.pid),
    SKIP_MIGRATIONS: 'false',
    ELECTRON_RUNTIME_MODE: currentConfig.runtimeMode,
    NODE_OPTIONS: '--max-old-space-size=512',
    FRONTEND_DIST_DIR: path.join(__dirname.includes('app.asar') ? __dirname.replace('app.asar', 'app.asar.unpacked') : __dirname, '../dist'),
    // Packaged Electron builds ALWAYS enforce desktop activation and refuse env public-key overrides.
    ACTIVATION_ENFORCED: app.isPackaged ? 'true' : (process.env.ACTIVATION_ENFORCED || 'false'),
    ACTIVATION_PUBLIC_KEY: app.isPackaged ? '' : (process.env.ACTIVATION_PUBLIC_KEY || ''),
    ZS_LEGACY_PRE_ENFORCEMENT_DB: preBootGate.legacyPreEnforcementDb ? 'true' : 'false',
    DEVELOPER_MASTER_PASSWORD: developerMasterPassword,
  };

  let backendProcess = null;
  let backendSignaledReady = false;
  let backendStartupFailed = false;
  let isQuitting = false;
  let backendStdoutBytes = 0;
  let backendStderrBytes = 0;
  let backendExitCode = null;
  let backendExitSignal = null;
  let backendLastOutputAt = 0;

  const backendLogPath = path.join(dataDir, '../logs', 'backend.log');
  let backendLogStream = null;
  const writeBackendLog = (line) => {
    try {
      if (backendLogStream) backendLogStream.write(line);
    } catch {}
  };
  try {
    if (!fsLib.existsSync(path.dirname(backendLogPath))) {
      fsLib.mkdirSync(path.dirname(backendLogPath), { recursive: true });
    }
    backendLogStream = fsLib.createWriteStream(backendLogPath, { flags: 'a' });
    writeBackendLog(`\n\n--- Backend Starting at ${new Date().toISOString()} (mode=${currentConfig.runtimeMode}, port=${currentConfig.port || 3001}, entryExists=${fsLib.existsSync(backendPath)}) ---\n`);
  } catch (err) {
    console.error('Could not create backend log stream', err);
  }

  let lastBackendError = '';

  // Backend watchdog: a runtime crash restarts the backend up to 3 times in
  // 5 minutes with backoff and a banner; startup failures still show the dialog.
  const backendRestartTimes = [];
  const startBackend = () => {
    backendProcess = fork(backendPath, [], {
      env: backendEnv,
      stdio: 'pipe'
    });
    writeBackendLog(`--- Backend Forked (pid=${backendProcess && backendProcess.pid ? backendProcess.pid : 'none'}) ---\n`);

    if (backendProcess.stdout) {
      backendProcess.stdout.on('data', (data) => {
        const text = data.toString();
        backendStdoutBytes += data.length;
        backendLastOutputAt = Date.now();
        process.stdout.write(text);
        writeBackendLog(text);
        if (text.includes('Running database migrations')) {
          updateLoadingProgress(82, 'جاري فحص وتحديث جداول قاعدة البيانات...');
        } else if (text.includes('Database migrations completed')) {
          updateLoadingProgress(90, 'اكتمل فحص قاعدة البيانات • جاري تجهيز الواجهة...');
        }
      });
    }

    if (backendProcess.stderr) {
      backendProcess.stderr.on('data', (data) => {
        const text = data.toString();
        backendStderrBytes += data.length;
        backendLastOutputAt = Date.now();
        process.stderr.write(text);
        writeBackendLog(text);
        // keep last 500 chars for error dialog
        lastBackendError = (lastBackendError + text).slice(-500);
      });
    }

    backendProcess.on('error', (err) => {
      backendStartupFailed = true;
      const errText = err && err.stack ? err.stack : String(err);
      console.error('Backend process error:', err);
      writeBackendLog(`\n--- Backend process error: ${errText} ---\n`);
      lastBackendError = (lastBackendError + '\n' + String(err && err.message ? err.message : err)).slice(-500);
    });

    backendProcess.on('message', (msg) => {
      if (msg === 'ready') {
        console.log('[ELECTRON] Backend signaled ready via IPC.');
        backendSignaledReady = true;
      }
    });

    // When the backend exits cleanly (code 0, no signal), it means it triggered
    // a self-update. Close Electron so ApplyAndRestart.ps1 can replace the files
    // and relaunch the EXE.
    backendProcess.on('exit', (code, signal) => {
      backendExitCode = code;
      backendExitSignal = signal;
      if (code === 0 && !signal && !isQuitting) {
        console.log('[ELECTRON] Backend exited cleanly — closing Electron for update restart...');
        // The main-window close handler normally shows a confirmation dialog.
        // An update is a controlled shutdown: bypass that dialog and let the
        // before-quit handler actually stop bundled PostgreSQL.
        isForceClosing = true;
        app.quit();
      } else if (code !== 0 && !isQuitting) {
        console.error(`[ELECTRON] Backend crashed with code ${code} and signal ${signal}`);
        writeBackendLog(`\n--- Backend crashed with code ${code} (signal=${signal}) ---\n`);
        const now = Date.now();
        while (backendRestartTimes.length && now - backendRestartTimes[0] > 5 * 60 * 1000) backendRestartTimes.shift();
        if (isBackendReady && backendRestartTimes.length < 3) {
          backendRestartTimes.push(now);
          const attempt = backendRestartTimes.length;
          const backoffMs = attempt * 3000;
          writeBackendLog(`--- Backend watchdog restart ${attempt}/3 in ${backoffMs}ms ---\n`);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('backend-watchdog', { attempt, maxAttempts: 3, backoffMs });
          }
          setTimeout(() => { if (!isQuitting) startBackend(); }, backoffMs);
          return;
        }
        backendStartupFailed = true;
        updateLoadingProgress(100, 'توقف السيرفر الداخلي بشكل غير متوقع', 'error');
        dialog.showErrorBox(
          'فشل تشغيل السيرفر الداخلي',
          'حدث خطأ أدى إلى توقف السيرفر المحلي، وبالتالي لا يمكن تسجيل فواتير حتى يعود للعمل.\n\n' +
          'السبب المحتمل:\n' +
          lastBackendError.trim() + '\n\n' +
          'للمزيد من التفاصيل، راجع ملف backend.log الموجود في مجلد logs.'
        );
      }
    });
  };
  if (currentConfig.runtimeMode !== 'lan_client' && currentConfig.runtimeMode !== 'invalid') {
    startBackend();
  }

  // Ensure backend shuts down cleanly when Electron closes
  let cleanShutdownPromise = null;
  const cleanShutdown = () => {
    if (cleanShutdownPromise) return cleanShutdownPromise;
    isQuitting = true;
    cleanShutdownPromise = (async () => {
      try { shutdownThermalSpooler(); } catch {}
      try {
        if (sharedChromiumPrintWin && !sharedChromiumPrintWin.isDestroyed()) {
          sharedChromiumPrintWin.destroy();
        }
        sharedChromiumPrintWin = null;
      } catch {}
      // Destroy all renderer windows so Chromium child processes release file handles before update swap.
      try {
        for (const win of BrowserWindow.getAllWindows()) {
          if (win && !win.isDestroyed()) {
            win.destroy();
          }
        }
      } catch {}
      if (backendProcess && backendProcess.pid && !backendProcess.killed && backendExitCode === null) {
        // Ask the backend to run its due safety backup, then exit; only kill
        // after a bounded wait so Postgres never stops under a live backup.
        const exited = new Promise((resolve) => backendProcess.once('exit', resolve));
        try { backendProcess.send({ type: 'zs-shutdown-backup' }); } catch {}
        const timedOut = await Promise.race([
          exited.then(() => false),
          new Promise((resolve) => setTimeout(() => resolve(true), 30000)),
        ]);
        if (timedOut && backendProcess && !backendProcess.killed) {
          try { backendProcess.kill(); } catch (err) {
            console.error('[ELECTRON] Backend graceful shutdown failed:', err);
          }
        }
      }
      try {
        if (backendLogStream) {
          backendLogStream.end();
          backendLogStream = null;
        }
      } catch {}
      if (currentConfig.runtimeMode !== 'lan_client' && currentConfig.runtimeMode !== 'invalid') {
        try {
          pgManager.stopServer();
        } catch (err) {
          console.error('Failed to stop postgres on quit', err);
        }
      }
    })();
    return cleanShutdownPromise;
  };

  let quitAfterCleanShutdown = false;
  app.on('before-quit', (event) => {
    if (quitAfterCleanShutdown) return;
    event.preventDefault();
    cleanShutdown().finally(() => {
      quitAfterCleanShutdown = true;
      app.quit();
    });
  });

  // Handle IPC for LAN Modes
  ipcMain.on('force-close-app', async () => {
    isForceClosing = true;
    try {
      await cleanShutdown();
    } catch {}
    app.exit(0);
  });

  // Handle IPC for Fullscreen
  ipcMain.handle('toggle-fullscreen', () => {
    return toggleFullScreen(mainWindow);
  });
  ipcMain.handle('get-fullscreen-state', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      return mainWindow.isFullScreen();
    }
    return false;
  });
  ipcMain.handle('set-fullscreen', (event, flag) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (flag) {
        mainWindow.maximize();
        mainWindow.setFullScreen(true);
      } else {
        mainWindow.setFullScreen(false);
        mainWindow.maximize();
      }
      return mainWindow.isFullScreen();
    }
    return false;
  });

  // Handle IPC for Silent Printing
  ipcMain.handle('get-printers', async () => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        const printers = await mainWindow.webContents.getPrintersAsync();
        return printers.map(p => ({ name: p.name, displayName: p.displayName, isDefault: p.isDefault }));
      }
      return [];
    } catch (err) {
      console.error('Failed to get printers', err);
      return [];
    }
  });

  ipcMain.handle('print-html-silent', async (_event, options = {}) => {
    const { html, deviceName, pageSize, receiptWidthMm, pageSizeMm, orientation } = options || {};
    if (typeof html !== 'string' || !html.trim() || html.length > 4 * 1024 * 1024) {
      return { ok: false, error: 'Invalid print document' };
    }
    const customWidthMm = Number(pageSizeMm && pageSizeMm.widthMm);
    const customHeightMm = Number(pageSizeMm && pageSizeMm.heightMm);
    const hasCustomLabelSize =
      Number.isFinite(customWidthMm) && customWidthMm > 0 && Number.isFinite(customHeightMm) && customHeightMm > 0;
    if (process.platform === 'win32' && hasCustomLabelSize) {
      const thermalRes = await printThermalLabelsOnWindows({
        BrowserWindow,
        html,
        deviceName,
        widthMm: customWidthMm,
        heightMm: customHeightMm,
      });
      if (thermalRes && thermalRes.ok) {
        return thermalRes;
      }
      console.warn('[ELECTRON] Windows thermal label spooler failed, falling back to Chromium print:', thermalRes && thermalRes.error);
    }
    if (process.platform === 'win32' && pageSize === 'receipt' && !hasCustomLabelSize) {
      const receiptRes = await printThermalReceiptOnWindows({
        BrowserWindow,
        html,
        deviceName,
        receiptWidthMm: receiptWidthMm === 58 ? 58 : 80,
      });
      if (receiptRes && receiptRes.ok) {
        return receiptRes;
      }
      console.warn('[ELECTRON] Windows thermal receipt spooler failed, falling back to Chromium print:', receiptRes && receiptRes.error);
    }
    const resolvedPageSize =
      hasCustomLabelSize
        ? { width: Math.round(customWidthMm * 1000), height: Math.round(customHeightMm * 1000) }
        : pageSize === 'receipt'
          ? { width: receiptWidthMm === 58 ? 58000 : 80000, height: 297000 }
          : (pageSize === 'A4' ? 'A4' : undefined);
    const runChromiumSilentPrint = () => new Promise((resolve) => {
      let completed = false;
      const cleanupListeners = (win) => {
        if (!win || win.isDestroyed()) return;
        win.webContents.removeListener('did-fail-load', onFail);
        win.webContents.removeListener('did-finish-load', onFinish);
      };
      const finish = (result) => {
        if (completed) return;
        completed = true;
        clearTimeout(watchdog);
        cleanupListeners(sharedChromiumPrintWin);
        resolve(result);
      };
      const watchdog = setTimeout(() => {
        try {
          if (sharedChromiumPrintWin && !sharedChromiumPrintWin.isDestroyed()) {
            sharedChromiumPrintWin.destroy();
          }
          sharedChromiumPrintWin = null;
        } catch {}
        finish({ ok: false, error: 'Printing timed out' });
      }, 30000);
      const onFail = (_e, code, reason) =>
        finish({ ok: false, error: `Print document failed to load (${code}): ${reason}` });
      const onFinish = () => {
        setTimeout(() => {
          if (completed || !sharedChromiumPrintWin || sharedChromiumPrintWin.isDestroyed()) return;
          try {
            sharedChromiumPrintWin.webContents.print({
              silent: true,
              printBackground: true,
              deviceName: typeof deviceName === 'string' ? deviceName : undefined,
              margins: { marginType: 'none' },
              ...(orientation === 'landscape' ? { landscape: true } : {}),
              pageSize: resolvedPageSize
            }, (success, reason) => finish(success ? { ok: true } : { ok: false, error: reason || 'Print failed' }));
          } catch (error) {
            finish({ ok: false, error: String(error.message || error) });
          }
        }, 20);
      };
      try {
        if (!sharedChromiumPrintWin || sharedChromiumPrintWin.isDestroyed()) {
          sharedChromiumPrintWin = new BrowserWindow({
            show: false,
            webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, javascript: false }
          });
        }
        sharedChromiumPrintWin.webContents.once('did-fail-load', onFail);
        sharedChromiumPrintWin.webContents.once('did-finish-load', onFinish);
        sharedChromiumPrintWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
          .catch((error) => finish({ ok: false, error: String(error.message || error) }));
      } catch (error) {
        finish({ ok: false, error: String(error.message || error) });
      }
    });

    const queuedPrint = chromiumPrintQueue.catch(() => {}).then(runChromiumSilentPrint);
    chromiumPrintQueue = queuedPrint.catch(() => {});
    return queuedPrint;
  });

  // Handle IPC for Cash Drawer Kick
  ipcMain.handle('kick-cash-drawer', async (e, { deviceName } = {}) => {
    return new Promise((resolve) => {
      // 1. Check if printer is network TCP (e.g. 192.168.1.100:9100)
      if (deviceName && (deviceName.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(deviceName))) {
        try {
          const net = require('net');
          const [host, rawPort] = deviceName.split(':');
          const port = rawPort === undefined ? 9100 : Number(rawPort);
          const octets = String(host).split('.').map(Number);
          const isPrivateLan =
            octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
            (octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
             (octets[0] === 192 && octets[1] === 168) || host === '127.0.0.1');
          if (!isPrivateLan || !Number.isInteger(port) || port < 1 || port > 65535) {
            return resolve({ ok: false, error: 'Drawer printer must be a LAN address (private IP, port 9100 by default)' });
          }
          const client = new net.Socket();
          client.setTimeout(2500);
          client.connect(port, host, () => {
            const kickBytes = Buffer.from([27, 112, 0, 25, 250, 27, 112, 1, 25, 250, 7]);
            client.write(kickBytes, () => {
              client.end();
              resolve({ ok: true });
            });
          });
          client.on('error', (err) => {
            console.error('TCP drawer kick error:', err);
            resolve({ ok: false, error: err.message });
          });
          client.on('timeout', () => {
            client.destroy();
            resolve({ ok: false, error: 'Connection timeout' });
          });
          return;
        } catch (netErr) {
          console.error('Failed to init TCP drawer kick:', netErr);
        }
      }

      // 2. Windows local printer via kick-drawer.ps1
      const psScript = path.join(__dirname, 'kick-drawer.ps1');
      const printerName = typeof deviceName === 'string' ? deviceName.trim() : '';
      if (printerName.length > 256) return resolve({ ok: false, error: 'Invalid printer name' });
      const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psScript];
      if (printerName) args.push('-PrinterName', printerName);

      execFile('powershell.exe', args, { timeout: 4000, windowsHide: true }, (error, stdout, stderr) => {
        if (error) {
          console.error('Drawer kick script failed:', error, stderr);
          resolve({ ok: false, error: stderr || error.message });
        } else {
          resolve({ ok: true, output: (stdout || '').trim() });
        }
      });
    });
  });
  ipcMain.handle('switch-to-standalone', async () => {
    runtimeConfigInstance.switchToStandalone();
    await cleanShutdown();
    app.relaunch();
    app.exit();
  });

  ipcMain.handle('clear-app-cache', async () => {
    try {
      await session.defaultSession.clearCache();
      return { ok: true };
    } catch (error) {
      console.error('Failed to clear app cache:', error);
      return { ok: false, error: String(error) };
    }
  });

  ipcMain.handle('switch-to-lan-server', async () => {
    runtimeConfigInstance.switchToLanServer();
    await cleanShutdown();
    app.relaunch();
    app.exit();
  });
  ipcMain.handle('switch-to-lan-client', async (e, { serverUrl, port }) => {
    runtimeConfigInstance.switchToLanClient(serverUrl, port);
    await cleanShutdown();
    app.relaunch();
    app.exit();
  });
  ipcMain.handle('test-lan-server', async (e, { serverUrl }) => {
    try {
      const { net: electronNet } = require('electron');
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      const res = await electronNet.fetch(`${serverUrl}/api/runtime/health`, { signal: controller.signal });
      clearTimeout(timeoutId);
      if (!res.ok) throw new Error('Server returned ' + res.status);
      const data = await res.json();
      return { ok: true, data };
    } catch (err) {
      let errorMsg = err.message || String(err);
      if (err.name === 'AbortError' || errorMsg.includes('aborted')) {
        errorMsg = 'فشل الاتصال: يرجى التأكد من أن البرنامج يعمل على الجهاز الرئيسي، وأنه متصل بنفس الشبكة ولا يمنعه الجدار الناري.';
      } else if (errorMsg.includes('fetch failed')) {
        errorMsg = 'تعذر الاتصال بالجهاز الرئيسي. تأكد من صحة الرابط.';
      }
      return { ok: false, error: errorMsg };
    }
  });

  // Wait for backend to be ready then load the actual app
  const net = require('net');
  const waitForBackend = () => {
    if (currentConfig.runtimeMode === 'invalid') return Promise.resolve(false);
    
    if (currentConfig.runtimeMode === 'lan_client') {
      return new Promise((resolve) => {
        const { net: electronNet } = require('electron');
        let attempts = 0;
        const pingLan = async () => {
          attempts++;
          if (attempts > 15) { // wait up to 15 seconds
            return resolve(false); 
          }
          try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 1000);
            const res = await electronNet.fetch(`${currentConfig.serverUrl}/api/runtime/health`, { signal: controller.signal });
            clearTimeout(timeoutId);
            if (res.ok && (await res.json()).runtimeMode === 'lan_server') return resolve(true);
          } catch {}
          setTimeout(pingLan, 1000);
        };
        pingLan();
      });
    }

    return new Promise((resolve) => {
      const waitStartedAt = Date.now();
      const BASE_TIMEOUT_MS = 90000;
      const ACTIVE_PROGRESS_MAX_TIMEOUT_MS = 150000;
      const targetPort = Number(currentConfig.port || 3001);
      let lastPortOpen = false;
      const ping = () => {
        if (backendStartupFailed) return resolve(false);
        if (backendSignaledReady) {
          return resolve(true);
        }
        const elapsedMs = Date.now() - waitStartedAt;
        const hasRecentProgress = backendLastOutputAt > 0 && (Date.now() - backendLastOutputAt) < 45000;
        const effectiveTimeoutMs = hasRecentProgress ? ACTIVE_PROGRESS_MAX_TIMEOUT_MS : BASE_TIMEOUT_MS;
        if (elapsedMs >= effectiveTimeoutMs) {
          const alive = Boolean(
            backendProcess &&
            backendProcess.pid &&
            backendExitCode === null &&
            backendExitSignal === null &&
            !backendProcess.killed
          );
          writeBackendLog(
            `\n--- Backend Readiness Timeout after ${elapsedMs}ms (pid=${backendProcess && backendProcess.pid ? backendProcess.pid : 'none'}, alive=${alive}, exitCode=${backendExitCode}, signal=${backendExitSignal}, stdoutBytes=${backendStdoutBytes}, stderrBytes=${backendStderrBytes}, portOpen=${lastPortOpen}, signaledReady=${backendSignaledReady}) ---\n`
          );
          return resolve(false);
        }
        const socket = new net.Socket();
        socket.setTimeout(800);
        socket.once('connect', () => {
          lastPortOpen = true;
          socket.destroy();
          // Only the forked backend's IPC message confirms migrations completed.
          if (backendSignaledReady) return resolve(true);
          setTimeout(ping, 100);
        });
        socket.once('error', () => {
          lastPortOpen = false;
          socket.destroy();
          if (backendSignaledReady) return resolve(true);
          setTimeout(ping, 100);
        });
        socket.once('timeout', () => {
          lastPortOpen = false;
          socket.destroy();
          if (backendSignaledReady) return resolve(true);
          setTimeout(ping, 100);
        });
        socket.connect(targetPort, '127.0.0.1');
      };
      ping();
    });
  };

  const backendReady = await waitForBackend();

  // Never write a successful version marker for a failed backend bootstrap.
  if (backendReady) try {
    updateLoadingProgress(100, 'اكتمل الإقلاع بنجاح • جاري فتح المنظومة...', 'done');
    if (!fsLib.existsSync(dataDir)) {
      fsLib.mkdirSync(dataDir, { recursive: true });
    }
    const versionMarkerPath = path.join(dataDir, '.version');
    fsLib.writeFileSync(versionMarkerPath, packageVersion, 'utf8');
  } catch (err) {
    console.error('Error writing version marker:', err);
  }

  // Error screens must still be displayed; failed standalone startup must not load the POS.
  isBackendReady = true;
  if (!backendReady && currentConfig.runtimeMode !== 'lan_client' && currentConfig.runtimeMode !== 'invalid') {
    updateLoadingProgress(100, 'فشل تشغيل السيرفر الداخلي', 'error');
    const detailLines = [
      'لم يتم التأكد من جاهزية السيرفر المحلي وقاعدة البيانات. أعد تشغيل البرنامج وافحص backend.log.'
    ];
    if (lastBackendError.trim()) {
      detailLines.push('', 'التفاصيل:', lastBackendError.trim());
    } else if (backendStdoutBytes === 0 && backendStderrBytes === 0) {
      detailLines.push(
        '',
        'ملاحظة تشخيصية: لم تصدر أي استجابة من عملية السيرفر المحلي خلال مهلة الانتظار. يحدث ذلك غالباً عندما يمنع أو يفحص برنامج الحماية (Windows Security / Smart App Control / Antivirus) مجلد البرنامج. يُرجى استثناء مجلد التثبيت من الحماية ثم إعادة التشغيل.'
      );
    }
    dialog.showErrorBox('فشل تشغيل السيرفر الداخلي', detailLines.join('\n'));
    app.quit();
    return;
  }

  if (currentConfig.runtimeMode === 'invalid') {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadFile(path.join(__dirname, 'config-error.html'));
    }
  } else if (currentConfig.runtimeMode === 'lan_client' && !backendReady) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadFile(path.join(__dirname, 'server-offline.html'));
    }
  } else {
    // Backend is 100% online, verified and listening! Load React now without race conditions
    if (mainWindow && !mainWindow.isDestroyed()) {
      loadAppIntoWindow(mainWindow);
    }
  }

  tryRevealApp();

  // Warm the silent print offscreen renderer + PowerShell System.Drawing daemon in the background
  setTimeout(() => {
    if (!isQuitting) {
      warmThermalSpooler(BrowserWindow);
    }
  }, 1500);

  // Safety fallback: if app did not signal rendered within 10s of backend ready, reveal anyway
  setTimeout(() => {
    if (!hasRevealedApp && isBackendReady) {
      isMainWindowRendered = true;
      tryRevealApp();
    }
  }, 10000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
