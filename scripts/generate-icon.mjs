import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const buildDir = path.resolve(__dirname, '..', 'build');
fs.mkdirSync(buildDir, { recursive: true });

// Minimal pure-Node RGBA -> PNG encoder (zero external deps / zero network fetches)
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function renderIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const radius = size * 0.46;
  const cornerR = size * 0.24;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      // Rounded-square SDF for Liquid Glass badge
      const dx = Math.abs(x - cx) - (radius - cornerR);
      const dy = Math.abs(y - cy) - (radius - cornerR);
      const sd =
        Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - cornerR;

      if (sd > 1.2) {
        buf[idx + 3] = 0;
        continue;
      }

      const edgeAlpha = sd <= -0.5 ? 1 : Math.max(0, Math.min(1, (1.2 - sd) / 1.7));
      const nx = (x - cx) / radius;
      const ny = (y - cy) / radius;
      const dist = Math.hypot(nx, ny);

      // Deep nocturnal midnight gradient + warm teal/indigo aurora bloom
      let r = 14 + 26 * Math.max(0, 1 - Math.hypot(nx + 0.35, ny + 0.35));
      let g = 22 + 64 * Math.max(0, 1 - Math.hypot(nx + 0.2, ny + 0.3));
      let b = 42 + 95 * Math.max(0, 1 - Math.hypot(nx - 0.25, ny - 0.2));

      // Warm coral/amber nocturnal horizon glow
      const warmGlow = Math.exp(-3.4 * Math.pow(Math.hypot(nx - 0.38, ny + 0.22), 2));
      r += 165 * warmGlow;
      g += 88 * warmGlow;
      b += 92 * warmGlow;

      // Concentric translucent radio dial rings + luminous center orb (Azelma)
      const outerRing = Math.exp(-Math.pow((dist - 0.62) / 0.042, 2));
      const midRing = Math.exp(-Math.pow((dist - 0.40) / 0.038, 2));
      const centerOrb = Math.exp(-Math.pow(dist / 0.19, 2));

      r += 110 * outerRing + 145 * midRing + 190 * centerOrb;
      g += 205 * outerRing + 230 * midRing + 245 * centerOrb;
      b += 205 * outerRing + 225 * midRing + 235 * centerOrb;

      // Directional Liquid Glass specular rim at top-left
      const rim = sd > -size * 0.025 && sd < 0.8 ? 1 : 0;
      if (rim) {
        const spec = Math.max(0.15, 0.85 - (nx + ny) * 0.45);
        r += 150 * spec;
        g += 175 * spec;
        b += 200 * spec;
      }

      buf[idx] = clampByte(r);
      buf[idx + 1] = clampByte(g);
      buf[idx + 2] = clampByte(b);
      buf[idx + 3] = clampByte(edgeAlpha * 255);
    }
  }
  return buf;
}

function encodeIco(pngEntries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type ICO
  header.writeUInt16LE(pngEntries.length, 4);

  const dirEntries = [];
  let offset = 6 + pngEntries.length * 16;
  for (const { size, png } of pngEntries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngEntries.map((e) => e.png)]);
}

const sizes = [16, 32, 48, 64, 256];
const entries = sizes.map((size) => ({
  size,
  png: encodePng(size, size, renderIconRgba(size)),
}));

const png256 = entries[entries.length - 1].png;
fs.writeFileSync(path.join(buildDir, 'icon.png'), png256);
fs.writeFileSync(path.join(buildDir, 'icon.ico'), encodeIco(entries));
console.log('Generated build/icon.png (256x256) and build/icon.ico (16/32/48/64/256).');
