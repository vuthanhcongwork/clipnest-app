// OAuth clients shipped with the app, so users can sign in with one click
// instead of registering their own. Desktop clients are public by design
// (PKCE protects the flow), so these values are safe to commit. Leave a value
// empty to require users to enter their own Client ID for that service.
// See README → "Client ID dùng chung" for how to register them.
module.exports = {
  onedrive: { clientId: '' },
  gdrive: { clientId: '', clientSecret: '' },
  dropbox: { clientId: '' },
};
