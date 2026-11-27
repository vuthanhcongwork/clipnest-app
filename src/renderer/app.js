const $ = (sel) => document.querySelector(sel);
const strip = $('#strip');
const search = $('#search');
const menu = $('#menu');

let items = [];
let visible = [];
let selected = 0;
let filter = 'all';

const KIND = { text: 'Văn bản', image: 'Hình ảnh', files: 'File' };
const HEAD_COLORS = ['#5b6cff', '#e0592a', '#16a37f', '#c2417a', '#7b5bd6', '#d18b0f', '#2b8fd6', '#5c8a2b', '#b84e4e', '#3e7f8f'];
const PIN_SVG = '<svg class="pin" viewBox="0 0 24 24"><path d="M16 3l5 5-3 1-4 4 1 5-2 2-4-4-5 5-1-1 5-5-4-4 2-2 5 1 4-4z"/></svg>';

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function colorFor(name) {
  let h = 0;
  for (const ch of name || '') h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return HEAD_COLORS[h % HEAD_COLORS.length];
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

function body(item) {
  if (item.type === 'image') {
    return `<div class="card-body media"><img class="thumb" loading="lazy" src="clip://thumb/${item.id}" alt=""></div>`;
  }
  if (item.type === 'files') {
    const [first, ...rest] = item.files;
    return `<div class="card-body"><div class="files">
      <div class="first"><img src="clip://thumb/${item.id}" alt="" onerror="this.style.visibility='hidden'">
        <span class="name">${esc(first.name)}</span></div>
      ${rest.length ? `<div class="more">+ ${rest.length} mục khác: ${esc(rest.slice(0, 4).map((f) => f.name).join(', '))}</div>` : ''}
      ${item.device !== deviceId && !item.files.some((f) => f.blob) ? '<div class="missing">Chỉ có tên file — nội dung không được đồng bộ</div>' : ''}
    </div></div>`;
  }
  const text = item.preview || '';
  const trimmed = text.trim();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed) || /^rgba?\([\d\s.,%]+\)$/i.test(trimmed)) {
    return `<div class="card-body media"><div class="color-swatch" style="background:${esc(trimmed)}"></div>
      <pre class="text big on-color">${esc(trimmed)}</pre></div>`;
  }
  const isCode = /[{};]|^\s{2,}\S|=>|<\/?[a-z]/m.test(text) && text.split('\n').length > 1;
  const isBig = trimmed.length <= 24 && !trimmed.includes('\n');
  return `<div class="card-body"><pre class="text${isCode ? ' code' : ''}${isBig ? ' big' : ''}">${esc(text.slice(0, 500))}</pre></div>`;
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
    return `<article class="card${idx === selected ? ' selected' : ''}" data-idx="${idx}" style="--head:${colorFor(src.name || item.type)}">
      <div class="card-head">
        <div class="meta"><div class="kind">${KIND[item.type]}</div><div class="when">${timeAgo(item.copiedAt)}${src.name ? ` · ${esc(src.name)}` : ''}</div></div>
        ${item.pinned ? PIN_SVG : ''}
        ${src.icon ? `<img class="app" src="${src.icon}" alt="">` : ''}
      </div>
      ${body(item)}
      <div class="card-foot"><span>${footText(item)}</span>${idx < 9 ? `<span class="num">${idx + 1}</span>` : ''}</div>
    </article>`;
  }).join('');
  $('#empty').hidden = visible.length > 0;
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

// ---------------------------------------------------------------- menu

function openMenu(item, x, y) {
  const entries = [
    ['Dán', () => paste(item)],
    item.type === 'text' && ['Dán dạng chữ thuần', () => paste(item, { plain: true })],
    ['Chỉ copy (không dán)', () => paste(item, { copyOnly: true })],
    ['-'],
    [item.pinned ? 'Bỏ ghim' : 'Ghim', () => run(window.api.pin(item.id, !item.pinned))],
    item.type !== 'text' && [item.type === 'files' ? 'Mở thư mục chứa' : 'Mở ảnh', () => run(window.api.reveal(item.id))],
    ['-'],
    ['Xoá', () => run(window.api.remove(item.id)), 'danger'],
  ].filter(Boolean);
  menu.innerHTML = '';
  for (const [label, fn, cls] of entries) {
    if (label === '-') {
      menu.appendChild(document.createElement('hr'));
      continue;
    }
    const b = document.createElement('button');
    b.textContent = label;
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

$('#settings').onclick = () => window.api.openSettings();
$('#sync').onclick = () => run(window.api.syncNow());

document.addEventListener('keydown', (e) => {
  if (!menu.hidden) {
    if (e.key === 'Escape') closeMenu();
    return;
  }
  const item = visible[selected];
  const inSearch = document.activeElement === search;
  if (e.key === 'Escape') {
    if (search.value) {
      search.value = '';
      render();
    } else {
      window.api.hide();
    }
  } else if (e.key === 'ArrowRight' || (e.key === 'Tab' && !e.shiftKey)) {
    e.preventDefault();
    select(selected + 1);
  } else if (e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey)) {
    if (inSearch && search.selectionStart > 0 && e.key === 'ArrowLeft') return;
    e.preventDefault();
    select(selected - 1);
  } else if (e.key === 'Home' && !inSearch) {
    select(0);
  } else if (e.key === 'End' && !inSearch) {
    select(visible.length - 1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    paste(item, { plain: e.shiftKey });
  } else if (e.ctrlKey && /^[1-9]$/.test(e.key)) {
    e.preventDefault();
    paste(visible[Number(e.key) - 1]);
  } else if (e.ctrlKey && e.key.toLowerCase() === 'c' && !search.selectionEnd) {
    e.preventDefault();
    paste(item, { copyOnly: true });
  } else if (e.ctrlKey && e.key.toLowerCase() === 'p') {
    e.preventDefault();
    if (item) run(window.api.pin(item.id, !item.pinned));
  } else if (e.key === 'Delete' && item && !(inSearch && search.value)) {
    e.preventDefault();
    run(window.api.remove(item.id));
  } else if (!inSearch && e.key.length === 1 && !e.ctrlKey && !e.altKey) {
    // Typing anywhere goes to the search box.
    search.focus();
  }
});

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

(async () => {
  deviceId = (await window.api.getSettings()).deviceId;
  await refresh();
  showSync(await window.api.syncStatus());
})();
