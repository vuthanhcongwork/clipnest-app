// Copies the OAuth clients entered in the installed app's settings into
// src/main/sync/builtin-clients.json, so the next build ships them. Prints
// which services were copied, never the values.
const fs = require('fs');
const path = require('path');

const from = path.join(process.env.APPDATA, 'Clipboard Sync', 'settings.json');
const to = path.join(__dirname, '..', 'src', 'main', 'sync', 'builtin-clients.json');

function read(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

const saved = (read(from).sync || {}).clients || {};
const clients = read(to);
const copied = Object.keys(saved).filter((id) => saved[id].clientId);
for (const id of copied) clients[id] = saved[id];

if (copied.length) {
  fs.writeFileSync(to, JSON.stringify(clients, null, 2));
  console.log(`Đã lấy Client ID của: ${copied.join(', ')}`);
} else if (Object.keys(clients).length) {
  console.log(`Dùng lại Client ID đã lưu của: ${Object.keys(clients).join(', ')}`);
} else {
  console.error(`Không tìm thấy Client ID nào trong ${from}`);
  process.exit(1);
}
