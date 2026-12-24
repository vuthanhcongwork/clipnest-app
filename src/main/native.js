// Clipboard, focus and paste functions of the current system.
module.exports = process.platform === 'darwin' ? require('./mac') : require('./win32');
