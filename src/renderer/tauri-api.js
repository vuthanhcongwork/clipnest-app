// Under Tauri there is no preload script: build the same window.api here.
// Does nothing under Electron.
if (window.__TAURI__) {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const windows = navigator.userAgent.includes('Windows');
  // WebView2 serves a custom protocol as http://<name>.localhost.
  const clip = windows ? 'http://clip.localhost/' : 'clip://';
  window.api = {
    platform: windows ? 'win32' : 'darwin',
    clip,
    list: () => invoke('items_list'),
    fullText: (id) => invoke('item_fulltext', { id }),
    paste: (id, opts = {}) => invoke('item_paste', { id, plain: !!opts.plain, copyOnly: !!opts.copyOnly }),
    pin: (id, pinned) => invoke('item_pin', { id, pinned }),
    remove: (id) => invoke('item_delete', { id }),
    clear: () => invoke('items_clear'),
    confirm: (message) => invoke('confirm_clear', { message }),
    fileImage: (id) => `${clip}file/${id}`,
    reveal: (id) => invoke('item_reveal', { id }),
    hide: () => invoke('panel_hide'),
    setPreview: (open) => invoke('panel_preview', { open }),
    activate: () => invoke('panel_activate'),
    setOverrideWinV: (enable) => invoke('settings_winv', { enable }),
    openSettings: () => invoke('settings_open'),
    getSettings: () => invoke('settings_get'),
    updateSettings: (patch) => invoke('settings_update', { patch }),
    setPassphrase: (value) => invoke('settings_passphrase', { value }),
    syncStatus: () => invoke('sync_status'),
    syncNow: () => invoke('sync_now'),
    connect: (id) => invoke('sync_connect', { id }),
    disconnect: () => invoke('sync_disconnect'),
    on: (channel, fn) => { listen(channel, (e) => fn(e.payload)); },
  };
}
