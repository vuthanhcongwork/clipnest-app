const $ = (sel) => document.querySelector(sel);
// `api` is the global set by tauri-api.js.

const PROVIDERS = [
  { id: 'onedrive', name: 'OneDrive', account: 'Microsoft' },
  { id: 'gdrive', name: 'Google Drive', account: 'Google' },
  { id: 'dropbox', name: 'Dropbox', account: 'Dropbox' },
];

const IS_MAC = api.platform === 'darwin';

let settings;
let signInAttempt = 0;

function errText(err) {
  return String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function msg(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle('error', isError);
}

async function save(patch, msgEl = $('#general-msg')) {
  const { error } = await api.updateSettings(patch);
  settings = await api.getSettings();
  msg(msgEl, error || 'Đã lưu', !!error);
  if (error) fillGeneral();
}

function fillGeneral() {
  $('#about').textContent = `Phiên bản ${settings.version}`;
  $('#data-dir').textContent = `Dữ liệu lưu tại ${settings.dataDir}`;
  $('#hotkey').value = settings.overrideWinV ? 'Win+V' : settings.hotkey;
  $('#hotkey').disabled = settings.overrideWinV;
  $('#overrideWinV').checked = settings.overrideWinV;
  if (settings.hotkeyError) msg($('#general-msg'), settings.hotkeyError, true);
  $('#pasteOnSelect').checked = settings.pasteOnSelect;
  $('#recordIncognito').checked = settings.recordIncognito;
  $('#launchAtLogin').checked = settings.launchAtLogin;
  $('#maxItems').value = settings.maxItems;
  $('#maxFileCopyMB').value = settings.maxFileCopyMB;
  $('#ignoredApps').value = settings.ignoredApps.join('\n');
  $('#intervalMin').value = settings.sync.intervalMin;
  $('#syncFiles').checked = settings.sync.syncFiles;
  $('#passphrase').placeholder = settings.hasPassphrase ? '•••••••• (đã đặt — để trống để tắt)' : 'Mật khẩu mã hoá';
}

// Two states: connected shows only that service with a disconnect button,
// otherwise every service this build can sign in to.
function renderProviders() {
  const active = PROVIDERS.find((p) => p.id === settings.sync.provider);
  const shown = active ? [active] : PROVIDERS.filter((p) => settings.connectable.includes(p.id));
  $('#providers').innerHTML = shown.length ? '' : '<div class="setting row">Bản cài này chưa hỗ trợ dịch vụ đồng bộ nào.</div>';
  for (const p of shown) {
    const row = document.createElement('div');
    row.className = 'setting row';
    row.innerHTML = `${icon('cloud')}<span class="text"><span class="title">${p.name}</span>
      ${active ? `<span class="desc state on">${icon('checkmark_circle')}Đã kết nối</span>` : '<span class="desc state">Chưa kết nối</span>'}</span>`;
    const btn = document.createElement('button');
    btn.textContent = active ? 'Bỏ kết nối' : `Đăng nhập bằng ${p.account}`;
    btn.classList.add(active ? 'danger' : 'primary');
    btn.onclick = () => (active ? disconnect(p) : connect(p));
    row.appendChild(btn);
    $('#providers').appendChild(row);
  }
}

async function disconnect(p) {
  await api.disconnect();
  settings = await api.getSettings();
  renderProviders();
  msg($('#sync-msg'), `Đã bỏ kết nối ${p.name}. Dữ liệu trên cloud vẫn còn.`);
}

async function connect(p) {
  // The button stays clickable: pressing again opens a fresh sign-in page.
  const attempt = ++signInAttempt;
  msg($('#sync-msg'), `Đang chờ bạn đăng nhập ${p.name} trong trình duyệt… Lỡ đóng tab thì bấm lại nút đăng nhập.`);
  try {
    await api.connect(p.id);
    msg($('#sync-msg'), `Đã kết nối ${p.name}.`);
  } catch (err) {
    if (attempt !== signInAttempt) return; // replaced by a newer attempt
    msg($('#sync-msg'), errText(err), true);
  }
  settings = await api.getSettings();
  renderProviders();
}

function showStatus(s) {
  const el = $('#sync-status');
  const text = {
    off: 'Chưa bật đồng bộ. Chọn dịch vụ bên dưới và đăng nhập bằng tài khoản của bạn.',
    idle: `Đồng bộ hoạt động${s.lastSync ? ` — lần cuối ${new Date(s.lastSync).toLocaleString('vi-VN')}` : ''}.`,
    syncing: 'Đang đồng bộ…',
    error: `Lỗi: ${s.error}`,
  }[s.state];
  el.textContent = text;
  const bar = $('#sync-flash');
  bar.dataset.state = s.state;
  bar.querySelector('.icon').outerHTML = icon({ idle: 'checkmark_circle', syncing: 'arrow_sync', error: 'error_circle' }[s.state] || 'info');
}

// Hotkey capture: build an accelerator from the pressed keys.
$('#hotkey').addEventListener('keydown', (e) => {
  e.preventDefault();
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
  const mods = [];
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push(IS_MAC ? 'Command' : 'Super');
  if (!mods.length) {
    msg($('#general-msg'), `Phím tắt cần ít nhất một phím ${IS_MAC ? 'Cmd / Control / Option / Shift' : 'Ctrl / Alt / Shift / Win'}`, true);
    return;
  }
  let key = e.code.replace(/^Key/, '').replace(/^Digit/, '');
  if (key === 'Backquote') key = '`';
  if (key.startsWith('Arrow')) key = key.slice(5);
  const accel = [...mods, key].join('+');
  $('#hotkey').value = accel;
  save({ hotkey: accel });
});

$('#overrideWinV').onchange = async (e) => {
  const enable = e.target.checked;
  e.target.disabled = true;
  msg($('#general-msg'), enable ? 'Đang chuyển Win+V sang Clipnest…' : 'Đang trả Win+V lại cho Windows…');
  try {
    const { error, pendingRestart } = await api.setOverrideWinV(enable);
    settings = await api.getSettings();
    fillGeneral();
    if (pendingRestart) msg($('#general-msg'), 'Đã lưu. Thay đổi có hiệu lực sau khi đăng xuất hoặc khởi động lại Explorer.');
    else if (error) msg($('#general-msg'), error, true);
    else msg($('#general-msg'), enable ? 'Win+V giờ mở Clipnest.' : `Đã trả Win+V cho Windows. Phím tắt: ${settings.hotkey}`);
  } catch (err) {
    e.target.checked = !enable;
    msg($('#general-msg'), errText(err), true);
  }
  e.target.disabled = false;
};

for (const id of ['pasteOnSelect', 'recordIncognito', 'launchAtLogin']) {
  $(`#${id}`).onchange = (e) => save({ [id]: e.target.checked });
}
for (const id of ['maxItems', 'maxFileCopyMB']) {
  $(`#${id}`).onchange = (e) => save({ [id]: Number(e.target.value) });
}
$('#ignoredApps').onchange = (e) => save({ ignoredApps: e.target.value.split('\n').map((s) => s.trim()).filter(Boolean) });
$('#intervalMin').onchange = (e) => save({ sync: { intervalMin: Number(e.target.value) } }, $('#sync-msg'));
$('#syncFiles').onchange = (e) => save({ sync: { syncFiles: e.target.checked } }, $('#sync-msg'));

$('#save-pass').onclick = async () => {
  const value = $('#passphrase').value;
  await api.setPassphrase(value);
  $('#passphrase').value = '';
  settings = await api.getSettings();
  fillGeneral();
  msg($('#sync-msg'), value ? 'Đã bật mã hoá. Dữ liệu mới sẽ được mã hoá trước khi tải lên.' : 'Đã tắt mã hoá.');
};

$('#sync-now').onclick = async () => {
  try {
    await api.syncNow();
  } catch (err) {
    msg($('#sync-msg'), errText(err), true);
  }
};

$('#clear').onclick = async () => {
  const question = 'Xoá toàn bộ lịch sử chưa ghim? Nếu đang đồng bộ, các máy khác cũng sẽ xoá.';
  if (!(await api.confirm(question))) return;
  await api.clear();
  msg($('#general-msg'), 'Đã xoá lịch sử.');
};

api.on('sync:status', showStatus);
hydrateIcons();
if (IS_MAC) {
  $('#incognito-row').style.display = 'none';
  document.querySelectorAll('[data-mac]').forEach((el) => { el.textContent = el.dataset.mac; });
  $('#overrideWinV').closest('.setting').style.display = 'none';
}

(async () => {
  settings = await api.getSettings();
  fillGeneral();
  renderProviders();
  showStatus(await api.syncStatus());
})();
