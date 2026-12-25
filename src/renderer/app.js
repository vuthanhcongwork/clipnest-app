const $ = (sel) => document.querySelector(sel);
const strip = $('#strip');
const search = $('#search');
const IS_MAC = window.api.platform === 'darwin';
// Where thumbnails and pictures are served from.
const CLIP = window.api.clip;
const menu = $('#menu');

let items = [];
let visible = [];
let selected = 0;
let filter = 'all';

const KIND = { text: 'Văn bản', image: 'Hình ảnh', files: 'File' };
const KIND_ICON = { text: 'text_description', image: 'image', files: 'document' };

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function timeAgo(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 45) return 'Vừa xong';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} phút trước`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} giờ trước`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} ngày trước`;
  return new Date(ts).toLocaleDateString('vi-VN');
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function matches(item, q) {
  if (filter === 'pinned' && !item.pinned) return false;
  if (filter !== 'all' && filter !== 'pinned' && item.type !== filter) return false;
  if (!q) return true;
  const hay = [
    item.preview,
    item.source && item.source.name,
    ...(item.files || []).map((f) => f.name),
  ].join('\n').toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}

const NO_PICTURE = `<div class="missing">${icon('warning')}Chưa xem được ảnh: ảnh chưa tải về máy này hoặc định dạng không được hỗ trợ</div>`;

// A copied image file is shown as a picture.
function isImageFile(item) {
  return item.type === 'files' && item.files.length === 1
    && /\.(png|jpe?g|gif|webp|bmp|heic|tiff?)$/i.test(item.files[0].name);
}

function body(item) {
  if (isImageFile(item)) {
    return `<div class="card-body media"><img class="thumb" loading="lazy" src="${window.api.fileImage(item.id)}" alt=""></div>`;
  }
  if (item.type === 'image') {
    return `<div class="card-body media"><img class="thumb" loading="lazy" src="${CLIP}thumb/${item.id}" alt=""></div>`;
  }
  if (item.type === 'files') {
    const [first, ...rest] = item.files;
    return `<div class="card-body"><div class="files">
      <div class="first"><img src="${CLIP}thumb/${item.id}" alt="">
        <span class="name">${esc(first.name)}</span></div>
      ${rest.length ? `<div class="more">+ ${rest.length} mục khác: ${esc(rest.slice(0, 4).map((f) => f.name).join(', '))}</div>` : ''}
      ${item.device !== deviceId && !item.files.some((f) => f.blob) ? `<div class="missing">${icon('warning')}Chỉ có tên file — nội dung không được đồng bộ</div>` : ''}
    </div></div>`;
  }
  const text = item.preview || '';
  const trimmed = text.trim();
  if (isColor(trimmed)) {
    return `<div class="card-body media"><div class="color-swatch" style="background:${esc(trimmed)}"></div>
      <pre class="text big on-color">${esc(trimmed)}</pre></div>`;
  }
  const code = isCode(text);
  const isBig = trimmed.length <= 24 && !trimmed.includes('\n');
  return `<div class="card-body${code ? ' code-body' : ''}"><pre class="text${code ? ' code' : ''}${isBig ? ' big' : ''}">${esc(text.slice(0, 500))}</pre></div>`;
}

function isColor(s) {
  return /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s) || /^rgba?\([\d\s.,%]+\)$/i.test(s);
}

function lineCount(s) {
  return (s.match(/\n/g) || []).length + 1;
}

function isCode(s) {
  return /[{};]|^\s{2,}\S|=>|<\/?[a-z]/m.test(s) && s.split('\n').length > 1;
}

function footText(item) {
  if (item.type === 'text') return `${item.length.toLocaleString('vi-VN')} ký tự`;
  if (item.type === 'image') return `${item.width} × ${item.height}`;
  const total = item.files.reduce((n, f) => n + (f.size || 0), 0);
  return `${item.files.length} mục${total ? ` · ${fmtSize(total)}` : ''}`;
}

function render() {
  const q = search.value.trim().toLowerCase();
  visible = items.filter((i) => matches(i, q));
  selected = Math.min(selected, Math.max(0, visible.length - 1));
  strip.innerHTML = visible.map((item, idx) => {
    const src = item.source || {};
    const appName = src.name || 'Không rõ nguồn';
    return `<article class="card${idx === selected ? ' selected' : ''}" data-idx="${idx}">
      <div class="card-head">
        ${src.icon ? `<img class="app" src="${src.icon}" alt="">` : `<span class="app-fallback">${icon('copy')}</span>`}
        <div class="meta"><span class="app-name" title="${esc(appName)}">${esc(appName)}</span><span class="when">${timeAgo(item.copiedAt)}</span></div>
        ${item.pinned ? icon('pin', 'pin') : ''}
      </div>
      ${body(item)}
      <div class="card-foot">${icon(KIND_ICON[item.type])}<span>${footText(item)}</span>${idx < 9 ? `<span class="num">${idx + 1}</span>` : ''}</div>
    </article>`;
  }).join('');
  $('#empty').hidden = visible.length > 0;
  if (previewOpen) renderPreview();
}

function select(idx, { scroll = true } = {}) {
  if (!visible.length) return;
  selected = Math.max(0, Math.min(idx, visible.length - 1));
  strip.querySelectorAll('.card.selected').forEach((c) => c.classList.remove('selected'));
  const card = strip.children[selected];
  if (card) {
    card.classList.add('selected');
    if (scroll) card.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }
  if (previewOpen) renderPreview();
}

async function refresh() {
  items = await window.api.list();
  render();
}

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, 2500);
}

async function run(promise) {
  try {
    await promise;
  } catch (err) {
    toast(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
}

function paste(item, opts) {
  if (item) run(window.api.paste(item.id, opts));
}

// ---------------------------------------------------------------- Space preview

const preview = $('#preview');
let previewOpen = false;
let previewToken = 0;

function previewBody(item, token) {
  if (isImageFile(item)) {
    return `<div class="preview-body media checker"><img src="${window.api.fileImage(item.id)}" alt=""></div>`;
  }
  if (item.type === 'image') {
    const src = item.blobs && item.blobs[0] ? `${CLIP}blob/${item.blobs[0]}` : `${CLIP}thumb/${item.id}`;
    const img = `<img src="${src}" alt="">`;
    return `<div class="preview-body media checker">${img}</div>`;
  }
  if (item.type === 'files') {
    const rows = item.files.map((f) => `<div class="file-row">${icon(f.isDir ? 'folder' : 'document')}
      <span class="meta"><span class="name">${esc(f.name)}</span>${f.path ? `<span class="path">${esc(f.path)}</span>` : ''}</span>
      ${f.blob ? `<span class="saved">${icon('checkmark_circle')}Đã lưu bản sao</span>` : ''}
      ${f.size ? `<span class="size">${fmtSize(f.size)}</span>` : ''}</div>`).join('');
    return `<div class="preview-body"><div class="file-list">${rows}</div></div>`;
  }
  const trimmed = (item.preview || '').trim();
  if (isColor(trimmed)) {
    return `<div class="preview-body media" style="background:${esc(trimmed)}"><span class="swatch-label">${esc(trimmed)}</span></div>`;
  }
  // Show the stored preview now, then swap in the full text (long text lives in a blob).
  const fill = (text) => `<div class="preview-body"><pre class="${isCode(text) ? 'code' : ''}">${esc(text)}</pre></div>`;
  if (item.preview && item.preview.length < item.length) {
    window.api.fullText(item.id).then((text) => {
      if (token !== previewToken || text == null) return;
      preview.querySelector('.preview-body').outerHTML = fill(text);
      const sub = preview.querySelector('.sub');
      sub.textContent = sub.textContent.replace(/\d+\+ dòng$/, `${lineCount(text)} dòng`);
    }).catch(() => {});
  }
  return fill(item.preview || '');
}

function renderPreview() {
  const item = visible[selected];
  if (!item) return closePreview();
  const token = ++previewToken;
  const src = item.source || {};
  const info = [timeAgo(item.copiedAt), footText(item)];
  if (item.type === 'text') info.push(`${lineCount(item.preview)}${item.preview.length < item.length ? '+' : ''} dòng`);
  preview.innerHTML = `<header class="preview-head">
      ${src.icon ? `<img class="app" src="${src.icon}" alt="">` : icon(KIND_ICON[item.type])}
      <span class="meta"><span class="title">${esc(src.name || KIND[item.type])}</span><span class="sub">${esc(info.join(' · '))}</span></span>
      <button class="btn primary" data-act="paste">${icon('clipboard_paste')}Dán</button>
      <button class="btn subtle" data-act="copy">${icon('copy')}Chỉ copy</button>
      <button class="btn subtle icon-only" data-act="close" title="Đóng (Space)" aria-label="Đóng">${icon('dismiss')}</button>
    </header>${previewBody(item, token)}`;
  preview.hidden = false;
}

async function openPreview() {
  if (!visible[selected]) return;
  previewOpen = true;
  closeMenu();
  // Grow the window first so the preview never renders squashed.
  await window.api.setPreview(true);
  if (previewOpen) renderPreview();
}

function closePreview() {
  preview.hidden = true;
  preview.innerHTML = '';
  if (!previewOpen) return;
  previewOpen = false;
  window.api.setPreview(false);
}

preview.addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]');
  if (!act) return;
  const item = visible[selected];
  if (act.dataset.act === 'close') closePreview();
  else paste(item, { copyOnly: act.dataset.act === 'copy' });
});

// A full image may not be on this device yet (synced item): fall back to the thumbnail.
preview.addEventListener('error', (e) => {
  const img = e.target;
  if (img.tagName !== 'IMG' || !img.closest('.preview-body')) return;
  if (visible[selected].type === 'image' && !img.src.startsWith(`${CLIP}thumb/`)) img.src = `${CLIP}thumb/${visible[selected].id}`;
  else img.outerHTML = NO_PICTURE;
}, true);

// ---------------------------------------------------------------- menu

function openMenu(item, x, y) {
  const entries = [
    ['Dán', 'clipboard_paste', () => paste(item)],
    ['Xem trước (Space)', 'eye', () => openPreview()],
    item.type === 'text' && ['Dán dạng chữ thuần', 'text_font', () => paste(item, { plain: true })],
    ['Chỉ copy (không dán)', 'copy', () => paste(item, { copyOnly: true })],
    ['-'],
    [item.pinned ? 'Bỏ ghim' : 'Ghim', item.pinned ? 'pin_off' : 'pin', () => run(window.api.pin(item.id, !item.pinned))],
    item.type !== 'text' && [item.type === 'files' ? 'Mở thư mục chứa' : 'Mở ảnh', item.type === 'files' ? 'folder' : 'image', () => run(window.api.reveal(item.id))],
    ['-'],
    ['Xoá', 'delete', () => run(window.api.remove(item.id)), 'danger'],
  ].filter(Boolean);
  menu.innerHTML = '';
  for (const [label, iconName, fn, cls] of entries) {
    if (label === '-') {
      menu.appendChild(document.createElement('hr'));
      continue;
    }
    const b = document.createElement('button');
    b.setAttribute('role', 'menuitem');
    b.innerHTML = `${icon(iconName)}<span>${esc(label)}</span>`;
    if (cls) b.className = cls;
    b.onclick = () => { closeMenu(); fn(); };
    menu.appendChild(b);
  }
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - r.height - 8))}px`;
}

function closeMenu() {
  menu.hidden = true;
}

// ---------------------------------------------------------------- events

strip.addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  const idx = Number(card.dataset.idx);
  if (idx === selected || e.detail > 1) paste(visible[idx]);
  else select(idx, { scroll: false });
});

// Hide file icons whose thumbnail is missing (CSP blocks inline onerror handlers).
strip.addEventListener('error', (e) => {
  if (e.target.tagName !== 'IMG') return;
  if (e.target.classList.contains('thumb')) e.target.outerHTML = NO_PICTURE;
  else e.target.style.visibility = 'hidden';
}, true);

strip.addEventListener('contextmenu', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  e.preventDefault();
  select(Number(card.dataset.idx), { scroll: false });
  openMenu(visible[selected], e.clientX, e.clientY);
});

// Vertical mouse wheel scrolls the strip sideways.
strip.addEventListener('wheel', (e) => {
  if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
    e.preventDefault();
    strip.scrollBy({ left: e.deltaY * 1.5, behavior: 'auto' });
  }
}, { passive: false });

document.addEventListener('mousedown', (e) => {
  if (!menu.hidden && !menu.contains(e.target)) closeMenu();
  // Clicking the empty area around the preview closes it.
  if (previewOpen && e.target === document.body) closePreview();
});

search.addEventListener('input', () => {
  selected = 0;
  render();
  strip.scrollLeft = 0;
});

$('#filters').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  filter = b.dataset.filter;
  document.querySelectorAll('#filters button').forEach((x) => x.classList.toggle('active', x === b));
  selected = 0;
  render();
  strip.scrollLeft = 0;
});

$('#settings').onclick = () => run(window.api.openSettings());
$('#sync').onclick = () => run(window.api.syncNow());

function handleKey(e) {
  if (!menu.hidden) {
    if (e.key === 'Escape') closeMenu();
    return;
  }
  const item = visible[selected];
  const inSearch = document.activeElement === search;
  const mod = IS_MAC ? e.metaKey : e.ctrlKey;
  if (e.key === ' ' && !(inSearch && search.value)) {
    // Space toggles the preview, unless it is being typed into the search box.
    e.preventDefault();
    if (previewOpen) closePreview();
    else openPreview();
  } else if (e.key === 'Escape' && previewOpen) {
    closePreview();
  } else if (e.key === 'Escape') {
    if (search.value) {
      search.value = '';
      render();
    } else {
      window.api.hide();
    }
  } else if (e.key === 'ArrowRight' || (e.key === 'Tab' && !e.shiftKey)) {
    e.preventDefault();
    strip.focus(); // leave the search box so Space previews instead of typing
    select(selected + 1);
  } else if (e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey)) {
    if (inSearch && search.selectionStart > 0 && e.key === 'ArrowLeft') return;
    e.preventDefault();
    strip.focus();
    select(selected - 1);
  } else if (e.key === 'Home' && !inSearch) {
    select(0);
  } else if (e.key === 'End' && !inSearch) {
    select(visible.length - 1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    paste(item, { plain: e.shiftKey });
  } else if (mod && /^[1-9]$/.test(e.key)) {
    e.preventDefault();
    paste(visible[Number(e.key) - 1]);
  } else if (mod && e.key.toLowerCase() === 'c' && !search.selectionEnd) {
    e.preventDefault();
    paste(item, { copyOnly: true });
  } else if (mod && e.key.toLowerCase() === 'p') {
    e.preventDefault();
    if (item) run(window.api.pin(item.id, !item.pinned));
  } else if ((e.key === 'Delete' || (mod && e.key === 'Backspace')) && item && !(inSearch && search.value)) {
    e.preventDefault();
    run(window.api.remove(item.id));
  } else if (!inSearch && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    // Typing anywhere goes to the search box.
    search.focus();
  }
}

document.addEventListener('keydown', handleKey);

// Keys pressed while the panel is open without focus arrive as hotkeys.
window.api.on('panel:key', (k) => {
  if (/^[a-z0-9]$/.test(k.key) && !k.ctrlKey) {
    // Start a search: take keyboard focus so the rest can be typed normally.
    window.api.activate();
    closeMenu();
    search.focus();
    search.value += k.key;
    search.dispatchEvent(new Event('input'));
    return;
  }
  handleKey({ ...k, preventDefault() {} });
});

// Clicking the search box gives the panel keyboard focus.
search.addEventListener('mousedown', () => window.api.activate());

// ---------------------------------------------------------------- sync status

const SYNC_LABEL = {
  off: () => 'Chưa đồng bộ',
  idle: (s) => (s.lastSync ? `Đã đồng bộ ${timeAgo(s.lastSync).toLowerCase()}` : 'Đã kết nối'),
  syncing: () => 'Đang đồng bộ…',
  error: () => 'Lỗi đồng bộ',
};

function showSync(status) {
  const btn = $('#sync');
  btn.dataset.state = status.state;
  btn.title = status.error || 'Bấm để đồng bộ ngay';
  $('#sync-label').textContent = SYNC_LABEL[status.state](status);
}

let deviceId = null;

window.api.on('items:changed', refresh);
window.api.on('sync:status', showSync);
window.api.on('panel:hidden', () => {
  // The main process resets the window height on the next show.
  previewOpen = false;
  closePreview();
});
window.api.on('panel:shown', async () => {
  closeMenu();
  search.value = '';
  filter = 'all';
  document.querySelectorAll('#filters button').forEach((x) => x.classList.toggle('active', x.dataset.filter === 'all'));
  selected = 0;
  await refresh();
  strip.scrollLeft = 0;
  showSync(await window.api.syncStatus());
  search.focus();
});

hydrateIcons();
if (IS_MAC) {
  document.querySelectorAll('[data-mac]').forEach((el) => { el.textContent = el.dataset.mac; });
}

(async () => {
  deviceId = (await window.api.getSettings()).deviceId;
  await refresh();
  showSync(await window.api.syncStatus());
})();
