// OAuth clients shipped inside the installer, so users just press "sign in".
// The values live in builtin-clients.json, which stays out of git; create it
// with `npm run import-clients` (see docs/phat-trien.md). A service without a Client ID is
// not offered in settings.
let clients = {};
try {
  clients = require('./builtin-clients.json');
} catch { /* not created yet */ }

module.exports = clients;
