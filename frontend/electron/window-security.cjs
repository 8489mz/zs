/*
 * Settings shared by every window that loads the application with the
 * privileged preload bridge (main window and "open in new window").
 */
const path = require('path');

const isDevelopment = () => process.env.NODE_ENV === 'development';

function appWebPreferences(runtimeConfig) {
  return {
    preload: path.join(__dirname, 'preload.cjs'),
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    devTools: isDevelopment(),
    additionalArguments: [`--electron-runtime-config=${JSON.stringify(runtimeConfig)}`],
  };
}

function isAllowedNavigation(url, currentUrl, development = isDevelopment()) {
  if (development && /^http:\/\/(localhost|127\.0\.0\.1):5173(?:\/|$)/.test(url)) return true;
  return url.startsWith('file://') && url.split('#')[0] === String(currentUrl).split('#')[0];
}

/** Never give untrusted windows or pages the privileged preload bridge. */
function guardAppWindow(win, { shell, log = console } = {}) {
  const openOutside = (url) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch((error) => log.error('Cannot open external URL:', error));
    }
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
        },
      };
    }
    openOutside(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (isAllowedNavigation(url, win.webContents.getURL())) return;
    event.preventDefault();
    openOutside(url);
  });
  win.webContents.on('before-input-event', (event, input) => {
    const isDevToolsShortcut =
      input.key === 'F12' ||
      ((input.control || input.meta) && input.shift && ['I', 'J', 'C'].includes(String(input.key).toUpperCase()));
    if (isDevToolsShortcut && !isDevelopment()) event.preventDefault();
  });
}

module.exports = { appWebPreferences, guardAppWindow, isAllowedNavigation };
