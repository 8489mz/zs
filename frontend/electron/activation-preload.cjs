'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronActivationGate', {
  getInfo: () => ipcRenderer.invoke('electron-activation:get-info'),
  copyRequestCode: () => ipcRenderer.invoke('electron-activation:copy-request-code'),
  submitCode: (activationCode) => ipcRenderer.invoke('electron-activation:submit-code', activationCode),
  closeApp: () => ipcRenderer.send('electron-activation:close-app'),
});
