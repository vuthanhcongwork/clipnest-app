const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const {
  app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, clipboard,
  nativeImage, screen, shell, protocol, net, dialog, nativeTheme,
} = require('electron');
const win32 = require('./win32');
const { Settings } = require('./settings');
const winkey = require('./winkey');
const { Store } = require('./store');
const { Watcher } = require('./watcher');
const { SyncEngine } = require('./sync/engine');

const PANEL_HEIGHT = 340;
const WIN_V = 'Super+V';
const ICON = path.join(__dirname, '..', '..', 'build', 'icon.png');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'clip', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let settings;
let store;
let watcher;
let sync;
let panel;
let settingsWin;
let tray;
let prevWindow = 0;
let panelArea = null; // work area of the display the panel is shown on
let hotkeyError = null;

app.setAppUserModelId('com.vuthanhcong.clipboardsync');

app.whenReady().then(() => {
  const dataDir = app.getPath('userData');
  settings = new Settings(dataDir);
  store = new Store(path.join(dataDir, 'history'), settings.get().deviceId);
  watcher = new Watcher(store, () => settings.get());
  sync = new SyncEngine(store, settings);

  // clip://thumb/<id> serves cached thumbnails, clip://blob/<key> full images.
  protocol.handle('clip', (req) => {
    const url = new URL(req.url);
    const name = path.basename(decodeURIComponent(url.pathname));
    const file = url.host === 'thumb' ? store.thumbPath(name) : store.blobPath(name);
    if (!fs.existsSync(file)) return new Response('', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });

  createPanel();
  createTray();
  registerHotkey();
  applyLoginItem();
  watcher.start();
  store.prune(settings.get().maxItems);

  let notifyTimer;
  store.on('changed', () => {
    clearTimeout(notifyTimer);
    notifyTimer = setTimeout(() => {
      store.prune(settings.get().maxItems);
      broadcast('items:changed');
    }, 100);
  });
  sync.on('status', (status) => {
    broadcast('sync:status', status);
    updateTray();
  });
});

app.on('second-instance', () => showPanel());
app.on('window-all-closed', (e) => e.preventDefault());
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  store && store.flush();
});

function broadcast(channel, payload) {
  for (const w of [panel, settingsWin]) {
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

// ---------------------------------------------------------------- windows

function createPanel() {
  panel = new BrowserWindow({
    width: 1200,
    height: PANEL_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js') },
  });
  panel.setAlwaysOnTop(true, 'pop-up-menu');
  panel.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  panel.on('blur', () => {
    if (!panel.webContents.isDevToolsOpened()) hidePanel();
  });
}

// Grows the panel window upward to make room for the Space preview, or shrinks it back.
function setPanelHeight(h) {
  const { x, y, width, height } = panelArea;
  const target = Math.min(h, height);
  panel.setBounds({ x, y: y + height - target, width, height: target });
}

function showPanel() {
  if (panel.isVisible()) return;
  prevWindow = win32.foregroundWindow();
  panelArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  setPanelHeight(PANEL_HEIGHT);
  panel.webContents.send('panel:shown');
  panel.show();
  panel.focus();
}

function hidePanel() {
  if (panel && panel.isVisible()) {
    panel.webContents.send('panel:hidden');
    panel.hide();
  }
}

function togglePanel() {
  if (panel.isVisible()) hidePanel();
  else showPanel();
}

function openSettings() {
  hidePanel();
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow({
    width: 760,
    height: 720,
    title: 'Clipboard Sync — Cài đặt',
    icon: ICON,
    autoHideMenuBar: true,
    // Primer bgColor-default for the current Windows theme.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0d1117' : '#ffffff',
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js') },
  });
  settingsWin.loadFile(path.join(__dirname, '..', 'renderer', 'settings.html'));
}

function trayImage() {
  return nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 });
}

function createTray() {
  tray = new Tray(trayImage());
  tray.on('click', () => togglePanel());
  updateTray();
}

function updateTray() {
  if (!tray) return;
  const s = sync.status;
  const syncLabel = {
    off: 'Đồng bộ: chưa bật',
    idle: `Đồng bộ: OK${s.lastSync ? ` (${new Date(s.lastSync).toLocaleTimeString()})` : ''}`,
    syncing: 'Đồng bộ: đang chạy…',
    error: `Đồng bộ lỗi: ${(s.error || '').slice(0, 60)}`,
  }[s.state];
  tray.setToolTip(`Clipboard Sync — ${hotkeyError ? 'lỗi phím tắt' : hotkeyLabel()}\n${syncLabel}`.slice(0, 127));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Mở lịch sử (${hotkeyLabel()})`, click: () => showPanel() },
    {
      label: 'Tạm dừng ghi clipboard',
      type: 'checkbox',
      checked: watcher.paused,
      click: (mi) => { watcher.paused = mi.checked; },
    },
    { type: 'separator' },
    { label: syncLabel, enabled: false },
    { label: 'Đồng bộ ngay', enabled: s.state !== 'off', click: () => sync.sync() },
    { type: 'separator' },
    { label: 'Cài đặt…', click: () => openSettings() },
    { label: 'Thoát', click: () => app.quit() },
  ]));
}

function activeHotkey() {
  return settings.get().overrideWinV ? WIN_V : settings.get().hotkey;
}

function hotkeyLabel() {
  return activeHotkey().replace('Super', 'Win').replace('Control', 'Ctrl');
}

function registerHotkey() {
  globalShortcut.unregisterAll();
  hotkeyError = null;
  const accel = activeHotkey();
  try {
    if (!globalShortcut.register(accel, togglePanel)) {
      if (accel === WIN_V) {
        // Keep the regular hotkey working until Windows lets go of Win+V.
        globalShortcut.register(settings.get().hotkey, togglePanel);
        hotkeyError = `Win+V vẫn đang do Windows giữ — cần khởi động lại Explorer (hoặc đăng xuất). Tạm thời dùng ${settings.get().hotkey}`;
      } else {
        hotkeyError = `Phím tắt ${hotkeyLabel()} đang bị app khác dùng`;
      }
    }
  } catch (err) {
    hotkeyError = `Phím tắt không hợp lệ: ${err.message}`;
  }
  if (tray) updateTray();
  return hotkeyError;
}

// Explorer takes a few seconds to come back and release the hotkey.
async function registerHotkeyWithRetry(attempts = 8) {
  for (let i = 0; i < attempts; i++) {
    if (!registerHotkey()) return null;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return hotkeyError;
}

async function setOverrideWinV(enable) {
  const changed = await winkey.setWinVFreed(enable);
  settings.update({ overrideWinV: enable });
  let restarted = false;
  if (changed) {
    const { response } = await dialog.showMessageBox(settingsWin && !settingsWin.isDestroyed() ? settingsWin : null, {
      type: 'question',
      title: 'Clipboard Sync',
      message: enable ? 'Dùng Win+V cho Clipboard Sync' : 'Trả Win+V lại cho Windows',
      detail: 'Windows chỉ áp dụng thay đổi này sau khi khởi động lại Explorer (thanh taskbar và các cửa sổ File Explorer đang mở sẽ đóng rồi mở lại), hoặc sau khi bạn đăng xuất.',
      buttons: ['Khởi động lại Explorer ngay', 'Để sau'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      await winkey.restartExplorer();
      restarted = true;
    }
  }
  const error = restarted || !changed ? await registerHotkeyWithRetry(restarted ? 8 : 1) : registerHotkey();
  return { error, pendingRestart: changed && !restarted };
}

function applyLoginItem() {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: settings.get().launchAtLogin });
}

// ---------------------------------------------------------------- clipboard

function restoredFilePath(item, file) {
  const dir = path.join(app.getPath('userData'), 'restored', item.id);
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, file.name);
  if (!fs.existsSync(out)) fs.copyFileSync(store.blobPath(file.blob), out);
  return out;
}

function writeItem(item, { plain = false } = {}) {
  if (item.type === 'text') {
    const text = store.fullText(item);
    if (!plain && item.html) clipboard.write({ text, html: item.html });
    else clipboard.writeText(text);
  } else if (item.type === 'image') {
    clipboard.writeImage(nativeImage.createFromPath(store.blobPath(item.blobs[0])));
  } else if (item.type === 'files') {
    // Prefer the original file; fall back to our copy (e.g. item synced from another PC).
    const paths = item.files
      .map((f) => {
        if (fs.existsSync(f.path)) return f.path;
        if (f.blob && store.hasBlob(f.blob)) return restoredFilePath(item, f);
        return null;
      })
      .filter(Boolean);
    if (!paths.length) throw new Error('Các file này không còn tồn tại trên máy');
    win32.writeFileList(paths);
  }
  watcher.skipCurrent();
  store.update(item.id, { copiedAt: Date.now() });
}

// ---------------------------------------------------------------- IPC

function getItem(id) {
  const item = store.get(id);
  if (!item) throw new Error('Không tìm thấy mục');
  return item;
}

ipcMain.handle('items:list', () => store.list().map((i) => {
  const { html, ...rest } = i;
  return rest;
}));

ipcMain.handle('item:fulltext', (_e, id) => store.fullText(getItem(id)));

ipcMain.handle('item:paste', async (_e, id, opts = {}) => {
  writeItem(getItem(id), opts);
  hidePanel();
  if (!settings.get().pasteOnSelect || opts.copyOnly) return;
  win32.focusWindow(prevWindow);
  await new Promise((r) => setTimeout(r, 80));
  win32.sendPaste();
});

ipcMain.handle('item:pin', (_e, id, pinned) => store.update(id, { pinned }));
ipcMain.handle('item:delete', (_e, id) => store.remove(id));
ipcMain.handle('items:clear', () => store.clear({ keepPinned: true }));
ipcMain.handle('item:reveal', (_e, id) => {
  const item = getItem(id);
  if (item.type === 'files') {
    const existing = item.files.find((f) => fs.existsSync(f.path));
    if (existing) shell.showItemInFolder(existing.path);
  } else if (item.type === 'image') {
    shell.openPath(store.blobPath(item.blobs[0]));
  }
  hidePanel();
});

ipcMain.handle('panel:hide', () => hidePanel());
ipcMain.handle('panel:preview', (_e, open) => {
  if (!panel.isVisible() || !panelArea) return;
  setPanelHeight(open ? PANEL_HEIGHT + Math.min(560, Math.round(panelArea.height * 0.6)) : PANEL_HEIGHT);
});
ipcMain.handle('settings:open', () => openSettings());

ipcMain.handle('settings:get', () => ({
  ...settings.get(),
  hasPassphrase: !!settings.getSecret('passphrase'),
  hotkeyError,
  version: app.getVersion(),
  dataDir: app.getPath('userData'),
}));

ipcMain.handle('settings:update', (_e, patch) => {
  const before = settings.get();
  settings.update(patch);
  let error = null;
  if (patch.hotkey && patch.hotkey !== before.hotkey) error = registerHotkey();
  if ('launchAtLogin' in patch) applyLoginItem();
  if (patch.sync) sync.restart();
  updateTray();
  return { error };
});

ipcMain.handle('settings:winv', (_e, enable) => setOverrideWinV(!!enable));

ipcMain.handle('settings:passphrase', (_e, value) => {
  settings.setSecret('passphrase', value || null);
  sync.restart();
});

ipcMain.handle('sync:status', () => sync.status);
ipcMain.handle('sync:now', () => sync.sync());
ipcMain.handle('sync:connect', async (_e, id) => {
  await sync.connect(id);
  return sync.status;
});
ipcMain.handle('sync:disconnect', () => sync.disconnect());
