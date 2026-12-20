'use strict';
/* The only bridge between the pages and the desktop shell. Nothing else is exposed. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('wrDesktop', {
  desktop: true,
  info: () => ipcRenderer.invoke('app:info'),
  listSources: () => ipcRenderer.invoke('sources:list'),
  chooseSource: (id) => ipcRenderer.invoke('sources:choose', id),
  openGuestWindow: (code) => ipcRenderer.invoke('window:guest', code),
  keepAwake: (on) => ipcRenderer.invoke('power:keep', on),
  openExternal: (url) => ipcRenderer.invoke('shell:open', url),
});
