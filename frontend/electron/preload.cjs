const { contextBridge, ipcRenderer } = require('electron');

let runtimeConfig = { runtimeMode: 'standalone', port: 3001, apiBaseUrl: 'http://127.0.0.1:3001' };
for (const arg of process.argv) {
  if (arg.startsWith('--electron-runtime-config=')) {
    try {
      runtimeConfig = JSON.parse(arg.split('=')[1]);
      if (runtimeConfig.runtimeMode === 'lan_client' && runtimeConfig.serverUrl) {
        runtimeConfig.apiBaseUrl = runtimeConfig.serverUrl;
      } else {
        runtimeConfig.apiBaseUrl = `http://127.0.0.1:${runtimeConfig.port || 3001}`;
      }
    } catch (e) {
      console.error('Failed to parse runtime config from args', e);
    }
  }
}

contextBridge.exposeInMainWorld('electronAPI', {
  getHardwareId: () => ipcRenderer.invoke('get-hardware-id'),
  getSavedLicense: () => ipcRenderer.invoke('get-saved-license'),
  saveLicenseKey: (key) => ipcRenderer.invoke('save-license-key', key),
  openNewWindow: (routePath) => ipcRenderer.invoke('open-new-window', routePath)
});

contextBridge.exposeInMainWorld('electronRuntime', {
  openNewWindow: (routePath) => ipcRenderer.invoke('open-new-window', routePath),
  config: runtimeConfig,
  getRuntimeConfig: () => ipcRenderer.invoke('get-runtime-config'),
  getUpdaterStatus: () => ipcRenderer.invoke('get-updater-status'),
  dismissUpdaterStatus: () => ipcRenderer.invoke('dismiss-updater-status'),
  clearAppCache: () => ipcRenderer.invoke('clear-app-cache'),
  switchToStandalone: () => ipcRenderer.invoke('switch-to-standalone'),
  switchToLanServer: () => ipcRenderer.invoke('switch-to-lan-server'),
  switchToLanClient: (opts) => ipcRenderer.invoke('switch-to-lan-client', opts),
  testLanServer: (opts) => ipcRenderer.invoke('test-lan-server', opts),
  forceCloseApp: () => ipcRenderer.send('force-close-app'),
  toggleFullScreen: () => ipcRenderer.invoke('toggle-fullscreen'),
  getFullScreenState: () => ipcRenderer.invoke('get-fullscreen-state'),
  setFullScreen: (flag) => ipcRenderer.invoke('set-fullscreen', flag),
  onFullScreenChange: (callback) => {
    const handler = (_event, isFullScreen) => callback(isFullScreen);
    ipcRenderer.on('fullscreen-changed', handler);
    return () => ipcRenderer.removeListener('fullscreen-changed', handler);
  },
  onShowCustomCloseDialog: (callback) => {
    ipcRenderer.on('show-custom-close-dialog', callback);
    return () => ipcRenderer.removeListener('show-custom-close-dialog', callback);
  },
  chooseBackupFolder: () => ipcRenderer.invoke('choose-backup-folder'),
  allowLanFirewall: () => ipcRenderer.invoke('allow-lan-firewall'),
  onBackendWatchdog: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('backend-watchdog', handler);
    return () => ipcRenderer.removeListener('backend-watchdog', handler);
  },
  onBackendReady: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('backend-ready', handler);
    return () => ipcRenderer.removeListener('backend-ready', handler);
  }
});

contextBridge.exposeInMainWorld('electronPrinter', {
  getPrinters: () => ipcRenderer.invoke('get-printers'),
  printHtmlSilent: (opts) => ipcRenderer.invoke('print-html-silent', opts),
  kickCashDrawer: (opts) => ipcRenderer.invoke('kick-cash-drawer', typeof opts === 'string' ? { deviceName: opts } : opts)
});

contextBridge.exposeInMainWorld('electronSeasonalTheme', {
  getState: () => ipcRenderer.invoke('seasonal-theme:get-state'),
  updateState: (patch) => ipcRenderer.invoke('seasonal-theme:update-state', patch),
  onStateUpdated: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('seasonal-theme-updated', handler);
    return () => ipcRenderer.removeListener('seasonal-theme-updated', handler);
  }
});
