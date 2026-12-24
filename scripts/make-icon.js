// Draws build/icon.png (256x256) and build/icon-mac.png (1024x1024): a rounded
// gradient tile with a white clipboard. Run with `node scripts/make-icon.js`.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function draw(S, file) {
  const K = S / 256; // the shapes below are laid out on a 256 px grid
  const px = Buffer.alloc(S * S * 4);

  // Signed distance to a rounded rectangle centred at (cx, cy).
  function roundRect(x, y, cx, cy, hw, hh, r) {
    const dx = Math.max(Math.abs(x - cx) - hw + r, 0);
    const dy = Math.max(Math.abs(y - cy) - hh + r, 0);
    const outside = Math.hypot(dx, dy) - r;
    const inside = Math.min(Math.max(Math.abs(x - cx) - hw, Math.abs(y - cy) - hh), 0);
    return outside + inside;
  }

  const cover = (d) => Math.min(1, Math.max(0, 0.5 - d * K));

  function blend(i, r, g, b, a) {
    if (a <= 0) return;
    // PNG alpha is straight, so the first layer sets the colour outright.
    const ia = px[i + 3] === 0 ? 0 : 1 - a;
    px[i] = px[i] * ia + r * a;
    px[i + 1] = px[i + 1] * ia + g * a;
    px[i + 2] = px[i + 2] * ia + b * a;
    px[i + 3] = Math.min(255, px[i + 3] + 255 * a);
  }

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const i = (y * S + x) * 4;
      const fx = (x + 0.5) / K;
      const fy = (y + 0.5) / K;
      // tile: blue -> violet diagonal gradient
      const t = (fx + fy) / 512;
      const tile = cover(roundRect(fx, fy, 128, 128, 120, 120, 54));
      blend(i, 79 + (139 - 79) * t, 140 + (92 - 140) * t, 255 + (246 - 255) * t, tile);
      // board
      blend(i, 255, 255, 255, cover(roundRect(fx, fy, 128, 140, 62, 76, 16)));
      // clip on top
      blend(i, 40, 44, 70, cover(roundRect(fx, fy, 128, 66, 30, 14, 9)));
      // text lines
      for (const [ly, w] of [[118, 38], [146, 38], [174, 24]]) {
        const lx = 128 - 38 + w;
        blend(i, 150, 160, 200, cover(roundRect(fx, fy, lx, ly, w, 6, 6)));
      }
    }
  }

  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  }

  const raw = Buffer.alloc(S * (S * 4 + 1));
  for (let y = 0; y < S; y++) px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(S, 0);
  ihdr.writeUInt32BE(S, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const out = path.join(__dirname, '..', 'build', file);
  fs.writeFileSync(out, png);
  console.log('wrote', out);
}

draw(256, 'icon.png');
draw(1024, 'icon-mac.png');
