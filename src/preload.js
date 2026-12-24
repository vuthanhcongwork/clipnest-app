const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  list: invoke('items:list'),
  fullText: invoke('item:fulltext'),
  paste: invoke('item:paste'),
  pin: invoke('item:pin'),
  remove: invoke('item:delete'),
  clear: invoke('items:clear'),
  reveal: invoke('item:reveal'),
  hide: invoke('panel:hide'),
  setPreview: invoke('panel:preview'),
  activate: invoke('panel:activate'),
  openSettings: invoke('settings:open'),
  getSettings: invoke('settings:get'),
  updateSettings: invoke('settings:update'),
  setOverrideWinV: invoke('settings:winv'),
  setPassphrase: invoke('settings:passphrase'),
  syncStatus: invoke('sync:status'),
  syncNow: invoke('sync:now'),
  connect: invoke('sync:connect'),
  disconnect: invoke('sync:disconnect'),
  on: (channel, fn) => {
    const allowed = ['items:changed', 'sync:status', 'panel:shown', 'panel:hidden', 'panel:key'];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => fn(payload));
  },
});
