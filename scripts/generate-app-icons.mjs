/**
 * Generates SFM's multi-resolution Windows application icons from `build/icon.svg`
 * using Electron's built-in Chromium renderer for crisp anti-aliased transparent PNGs.
 *
 * Outputs:
 *   - `build/icon.png` (512x512 RGBA PNG)
 *   - `build/icon.ico` (multi-size PNG-in-ICO: 16, 24, 32, 48, 64, 128, 256)
 *   - `public/favicon.png` (64x64 RGBA PNG for renderer HTML favicon)
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const svgPath = path.join(rootDir, 'build', 'icon.svg');
const outPngPath = path.join(rootDir, 'build', 'icon.png');
const outIcoPath = path.join(rootDir, 'build', 'icon.ico');
const outFaviconPath = path.join(rootDir, 'public', 'favicon.png');

const ALL_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

if (!fs.existsSync(svgPath)) {
  console.error('Missing source emblem:', svgPath);
  process.exit(1);
}

/**
 * Packs an array of `{ size, pngBuffer }` entries into a valid Windows PNG-in-ICO file.
 */
function packMultiSizeIco(entries) {
  const count = entries.length;
  const headerSize = 6 + count * 16;
  const header = Buffer.alloc(headerSize);

  // ICONDIR
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = 1 (ICO)
  header.writeUInt16LE(count, 4);

  let offset = headerSize;
  const buffers = [header];

  for (let i = 0; i < count; i += 1) {
    const { size, png } = entries[i];
    const dirOff = 6 + i * 16;
    header[dirOff + 0] = size >= 256 ? 0 : size; // width (0 means 256)
    header[dirOff + 1] = size >= 256 ? 0 : size; // height (0 means 256)
    header[dirOff + 2] = 0; // palette colors
    header[dirOff + 3] = 0; // reserved
    header.writeUInt16LE(1, dirOff + 4); // color planes
    header.writeUInt16LE(32, dirOff + 6); // bits per pixel
    header.writeUInt32LE(png.length, dirOff + 8); // PNG data length
    header.writeUInt32LE(offset, dirOff + 12); // offset in ICO
    offset += png.length;
    buffers.push(png);
  }

  return Buffer.concat(buffers);
}

const electronBin = require('electron');
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfm-icon-gen-'));

try {
  const svgBase64 = fs.readFileSync(svgPath).toString('base64');
  const outJsonPath = path.join(workDir, 'icons.json');
  const runnerPath = path.join(workDir, 'rasterize.cjs');

  const runnerCode = `
    const fs = require('node:fs');
    const { app, BrowserWindow } = require('electron');
    app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      const win = new BrowserWindow({
        width: 512,
        height: 512,
        show: false,
        transparent: true,
        webPreferences: { offscreen: true, contextIsolation: false, nodeIntegration: false },
      });
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><html><body style="margin:0;background:transparent"></body></html>'));
      const sizes = ${JSON.stringify(ALL_SIZES)};
      const svgDataUrl = 'data:image/svg+xml;base64,${svgBase64}';
      const result = await win.webContents.executeJavaScript(\`
        (async () => {
          const img = new Image();
          await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = reject;
            img.src = \${JSON.stringify(svgDataUrl)};
          });
          const out = {};
          for (const size of \${JSON.stringify(sizes)}) {
            const canvas = document.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            ctx.clearRect(0, 0, size, size);
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(img, 0, 0, size, size);
            const dataUrl = canvas.toDataURL('image/png');
            out[String(size)] = dataUrl.slice('data:image/png;base64,'.length);
          }
          return out;
        })();
      \`);
      fs.writeFileSync(${JSON.stringify(outJsonPath)}, JSON.stringify(result), 'utf8');
      app.exit(0);
    }).catch((err) => {
      console.error(err);
      app.exit(1);
    });
  `;

  fs.writeFileSync(runnerPath, runnerCode, 'utf8');

  const childEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  const res = spawnSync(electronBin, [runnerPath], {
    env: childEnv,
    timeout: 45_000,
    encoding: 'utf8',
  });

  if (res.status !== 0 || !fs.existsSync(outJsonPath)) {
    throw new Error(`Icon rasterization failed (status=${res.status}): ${res.stderr || res.stdout}`);
  }

  const rawMap = JSON.parse(fs.readFileSync(outJsonPath, 'utf8'));
  const pngBySize = new Map();
  for (const size of ALL_SIZES) {
    const b64 = rawMap[String(size)];
    if (!b64) throw new Error(`Missing rasterized PNG for size ${size}`);
    pngBySize.set(size, Buffer.from(b64, 'base64'));
  }

  fs.mkdirSync(path.dirname(outPngPath), { recursive: true });
  fs.mkdirSync(path.dirname(outFaviconPath), { recursive: true });

  fs.writeFileSync(outPngPath, pngBySize.get(512));
  fs.writeFileSync(outFaviconPath, pngBySize.get(64));

  const icoBuf = packMultiSizeIco(
    ICO_SIZES.map((size) => ({ size, png: pngBySize.get(size) })),
  );
  fs.writeFileSync(outIcoPath, icoBuf);

  // Also emit a temporary 32x32 preview if requested via CLI flag
  if (process.argv.includes('--emit-preview-32')) {
    fs.writeFileSync(path.join(rootDir, 'build', 'icon-32-preview.png'), pngBySize.get(32));
  }

  console.log(
    JSON.stringify(
      {
        iconPng: { path: 'build/icon.png', size: '512x512', bytes: pngBySize.get(512).length },
        iconIco: { path: 'build/icon.ico', sizes: ICO_SIZES, bytes: icoBuf.length },
        faviconPng: { path: 'public/favicon.png', size: '64x64', bytes: pngBySize.get(64).length },
      },
      null,
      2,
    ),
  );
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
