'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  runCommand: (command) => ipcRenderer.invoke('cmd:run', command),
  getEnvText: () => ipcRenderer.invoke('env:get'),
  saveEnvText: (text) => ipcRenderer.invoke('env:set', text),
  restartServer: () => ipcRenderer.invoke('server:restart'),
  shutdownServer: () => ipcRenderer.invoke('server:shutdown'),
  setTab: (tab) => ipcRenderer.send('desktop:tab-changed', tab),
  setMenuHidden: (hidden) => ipcRenderer.send('desktop:menu-hidden', Boolean(hidden)),
  showMenu: () => ipcRenderer.send('desktop:show-menu')
});

module.exports = { exposeDesktopApi: contextBridge.exposeInMainWorld };
