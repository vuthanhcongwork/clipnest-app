const $ = (sel) => document.querySelector(sel);
// `api` is the global exposed by preload.js.

const PROVIDERS = [
  { id: 'onedrive', name: 'OneDrive', account: 'Microsoft', fields: [['clientId', 'Application (client) ID']] },
  { id: 'gdrive', name: 'Google Drive', account: 'Google', fields: [['clientId', 'Client ID'], ['clientSecret', 'Client secret']] },
  { id: 'dropbox', name: 'Dropbox', account: 'Dropbox', fields: [['clientId', 'App key']] },
];

let settings;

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
  $('#launchAtLogin').checked = settings.launchAtLogin;
  $('#maxItems').value = settings.maxItems;
  $('#maxFileCopyMB').value = settings.maxFileCopyMB;
  $('#ignoredApps').value = settings.ignoredApps.join('\n');
  $('#intervalMin').value = settings.sync.intervalMin;
  $('#syncFiles').checked = settings.sync.syncFiles;
  $('#passphrase').placeholder = settings.hasPassphrase ? '•••••••• (đã đặt — để trống để tắt)' : 'Mật khẩu mã hoá';
}

function renderProviders() {
  const active = settings.sync.provider;
  $('#providers').innerHTML = '';
  for (const p of PROVIDERS) {
    const cfg = settings.sync.clients[p.id] || {};
    const card = document.createElement('div');
    card.className = 'setting';
    card.innerHTML = `<div class="row">${icon('cloud')}<span class="text"><span class="title">${p.name}</span>
      ${active === p.id ? `<span class="desc state on">${icon('checkmark_circle')}Đang đồng bộ</span>` : '<span class="desc state">Chưa kết nối</span>'}</span></div>
      <div class="expand"><div class="provider-fields"></div></div>`;
    const head = card.firstElementChild;
    const fields = card.querySelector('.provider-fields');
    // With a Client ID shipped in the app, sign-in is one click and the
    // fields for an own Client ID move under an "advanced" disclosure.
    const builtin = settings.builtinClients && settings.builtinClients[p.id];
    if (builtin) {
      const more = document.createElement('details');
      more.className = 'own-client';
      more.open = !!cfg.clientId;
      more.innerHTML = '<summary>Dùng Client ID riêng (nâng cao)</summary>';
      fields.replaceWith(more);
      more.appendChild(fields);
    }
    for (const [key, label] of p.fields) {
      const input = document.createElement('input');
      input.type = key === 'clientSecret' ? 'password' : 'text';
      input.placeholder = label;
      input.value = cfg[key] || '';
      input.spellcheck = false;
      input.onchange = () => save({ sync: { clients: { [p.id]: { [key]: input.value.trim() } } } }, $('#sync-msg'));
      fields.appendChild(input);
    }
    const btn = document.createElement('button');
    if (active === p.id) {
      btn.textContent = 'Ngắt kết nối';
      btn.classList.add('danger');
      btn.onclick = async () => {
        await api.disconnect();
        settings = await api.getSettings();
        renderProviders();
        msg($('#sync-msg'), `Đã ngắt ${p.name}. Dữ liệu trên cloud vẫn còn.`);
      };
    } else {
      btn.textContent = builtin && !cfg.clientId ? `Đăng nhập bằng ${p.account}` : 'Đăng nhập & kết nối';
      btn.classList.add('primary');
      btn.onclick = async () => {
        msg($('#sync-msg'), `Đang mở trình duyệt để đăng nhập ${p.name}…`);
        btn.disabled = true;
        try {
          await api.connect(p.id);
          msg($('#sync-msg'), `Đã kết nối ${p.name}.`);
        } catch (err) {
          msg($('#sync-msg'), errText(err), true);
        }
        btn.disabled = false;
        settings = await api.getSettings();
        renderProviders();
      };
    }
    head.appendChild(btn);
    $('#providers').appendChild(card);
  }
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

// Hotkey capture: build an Electron accelerator from the pressed keys.
$('#hotkey').addEventListener('keydown', (e) => {
  e.preventDefault();
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
  const mods = [];
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Super');
  if (!mods.length) {
    msg($('#general-msg'), 'Phím tắt cần ít nhất một phím Ctrl / Alt / Shift / Win', true);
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
  msg($('#general-msg'), enable ? 'Đang chuyển Win+V sang Clipboard Sync…' : 'Đang trả Win+V lại cho Windows…');
  try {
    const { error, pendingRestart } = await api.setOverrideWinV(enable);
    settings = await api.getSettings();
    fillGeneral();
    if (pendingRestart) msg($('#general-msg'), 'Đã lưu. Thay đổi có hiệu lực sau khi đăng xuất hoặc khởi động lại Explorer.');
    else if (error) msg($('#general-msg'), error, true);
    else msg($('#general-msg'), enable ? 'Win+V giờ mở Clipboard Sync.' : `Đã trả Win+V cho Windows. Phím tắt: ${settings.hotkey}`);
  } catch (err) {
    e.target.checked = !enable;
    msg($('#general-msg'), errText(err), true);
  }
  e.target.disabled = false;
};

for (const id of ['pasteOnSelect', 'launchAtLogin']) {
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
  if (!confirm('Xoá toàn bộ lịch sử chưa ghim? Nếu đang đồng bộ, các máy khác cũng sẽ xoá.')) return;
  await api.clear();
  msg($('#general-msg'), 'Đã xoá lịch sử.');
};

api.on('sync:status', showStatus);
hydrateIcons();

(async () => {
  settings = await api.getSettings();
  fillGeneral();
  renderProviders();
  showStatus(await api.syncStatus());
})();
