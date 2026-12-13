/**
 * Repeatable automated screenshot capture for SFM's README & release showcase.
 *
 * Launches the packaged `release/win-unpacked/SFM.exe` against a fresh temporary
 * `userData` directory and a synthetic fictional demo library (10 tracks across
 * 6 albums with vibrant 640x640 procedural album covers + Enhanced LRC lyrics),
 * captures 6 crisp PNGs into `docs/assets/`, and cleans up all temporary files.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const packagedExe = path.join(rootDir, 'release', 'win-unpacked', 'SFM.exe');
const outAssetsDir = path.join(rootDir, 'docs', 'assets');

if (!fs.existsSync(packagedExe)) {
  console.error('Packaged executable missing. Run `npm run dist:dir` first:', packagedExe);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 1. Pure-Node 640x640 vibrant procedural glass/gradient/geometric PNG encoder
// ---------------------------------------------------------------------------

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

function generateProceduralCoverPng(spec, size = 640) {
  const { bgTop, bgBot, orb1, orb2, orb3, ringColor, motif, seed } = spec;
  const stride = size * 3 + 1;
  const raw = Buffer.alloc(stride * size);

  let rng = seed >>> 0;
  const nextNoise = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return ((rng >>> 24) / 255 - 0.5) * 6.5;
  };

  for (let y = 0; y < size; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // PNG filter type 0
    const ny = y / (size - 1);

    for (let x = 0; x < size; x += 1) {
      const nx = x / (size - 1);
      const diag = nx * 0.42 + ny * 0.58;

      // Rich base gradient
      let r = bgTop[0] + (bgBot[0] - bgTop[0]) * diag;
      let g = bgTop[1] + (bgBot[1] - bgTop[1]) * diag;
      let b = bgTop[2] + (bgBot[2] - bgTop[2]) * diag;

      // Soft multi-point luminous radial orbs
      const d1 = Math.hypot(nx - orb1.x, ny - orb1.y);
      const w1 = Math.exp(-(d1 * d1) / (2 * orb1.r * orb1.r)) * orb1.a;
      const d2 = Math.hypot(nx - orb2.x, ny - orb2.y);
      const w2 = Math.exp(-(d2 * d2) / (2 * orb2.r * orb2.r)) * orb2.a;
      const d3 = Math.hypot(nx - orb3.x, ny - orb3.y);
      const w3 = Math.exp(-(d3 * d3) / (2 * orb3.r * orb3.r)) * orb3.a;

      r += orb1.c[0] * w1 + orb2.c[0] * w2 + orb3.c[0] * w3;
      g += orb1.c[1] * w1 + orb2.c[1] * w2 + orb3.c[1] * w3;
      b += orb1.c[2] * w1 + orb2.c[2] * w2 + orb3.c[2] * w3;

      // Crisp geometric glass motif per album
      const cx = nx - 0.5;
      const cy = ny - 0.5;
      const dist = Math.hypot(cx, cy);
      let accent = 0;

      if (motif === 'rings') {
        const ring1 = Math.exp(-Math.pow((dist - 0.24) / 0.0085, 2));
        const ring2 = Math.exp(-Math.pow((dist - 0.35) / 0.0055, 2)) * 0.65;
        const core = Math.exp(-Math.pow(dist / 0.145, 2)) * 0.55;
        const sheen = Math.exp(-Math.pow((nx + ny - 0.85) / 0.14, 2)) * (dist < 0.24 ? 0.32 : 0.04);
        accent = ring1 * 0.88 + ring2 + core + sheen;
      } else if (motif === 'arcs') {
        const a1 = Math.exp(-Math.pow((Math.hypot(nx - 0.72, ny - 0.28) - 0.36) / 0.012, 2));
        const a2 = Math.exp(-Math.pow((Math.hypot(nx - 0.24, ny - 0.78) - 0.42) / 0.014, 2));
        const horiz = Math.exp(-Math.pow((ny - 0.62) / 0.005, 2)) * 0.55;
        accent = a1 * 0.82 + a2 * 0.65 + horiz;
      } else if (motif === 'wave') {
        const waveY = 0.52 + 0.11 * Math.sin(nx * Math.PI * 2.6 + 0.4);
        const waveY2 = 0.46 + 0.09 * Math.sin(nx * Math.PI * 3.1 - 0.7);
        const band1 = Math.exp(-Math.pow((ny - waveY) / 0.038, 2));
        const band2 = Math.exp(-Math.pow((ny - waveY2) / 0.018, 2));
        accent = band1 * 0.72 + band2 * 0.65;
      } else if (motif === 'sun') {
        const disc = dist < 0.23 ? 0.62 * (1 - dist * 1.4) : 0;
        const rim = Math.exp(-Math.pow((dist - 0.235) / 0.009, 2)) * 0.85;
        const stripe = ny > 0.56 ? Math.max(0, Math.sin(ny * 78)) * 0.22 * (1 - Math.abs(cx) * 1.6) : 0;
        accent = disc + rim + Math.max(0, stripe);
      } else if (motif === 'prism') {
        const beam1 = Math.exp(-Math.pow((ny - (0.82 - nx * 0.65)) / 0.025, 2));
        const beam2 = Math.exp(-Math.pow((ny - (0.28 + nx * 0.48)) / 0.014, 2));
        const diamond = Math.exp(-Math.pow((Math.abs(cx) + Math.abs(cy) - 0.28) / 0.009, 2));
        accent = beam1 * 0.62 + beam2 * 0.52 + diamond * 0.85;
      } else {
        // halo
        const halo = Math.exp(-Math.pow((dist - 0.27) / 0.028, 2)) * 0.78;
        const inner = Math.exp(-Math.pow((dist - 0.16) / 0.006, 2)) * 0.7;
        const glow = Math.exp(-Math.pow(dist / 0.11, 2)) * 0.42;
        accent = halo + inner + glow;
      }

      r += ringColor[0] * accent;
      g += ringColor[1] * accent;
      b += ringColor[2] * accent;

      // Subtle vignette + organic film grain
      const vig = 1 - Math.min(0.28, dist * dist * 0.48);
      const grain = nextNoise();
      const idx = rowOff + 1 + x * 3;
      raw[idx] = clampByte(r * vig + grain);
      raw[idx + 1] = clampByte(g * vig + grain);
      raw[idx + 2] = clampByte(b * vig + grain);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// 2. Pure-Node WAV + ID3v2.3 (`id3 ` chunk) writer with embedded PNG cover art
// ---------------------------------------------------------------------------

function encodeSynchsafe32(val) {
  const b = Buffer.alloc(4);
  b[0] = (val >>> 21) & 0x7f;
  b[1] = (val >>> 14) & 0x7f;
  b[2] = (val >>> 7) & 0x7f;
  b[3] = val & 0x7f;
  return b;
}

function id3TextFrame(frameId, text) {
  const payload = Buffer.concat([Buffer.from([0x03]), Buffer.from(String(text), 'utf8')]);
  const header = Buffer.alloc(10);
  header.write(frameId, 0, 4, 'ascii');
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function id3ApicFrame(pngBytes) {
  const payload = Buffer.concat([
    Buffer.from([0x00]), // ISO-8859-1
    Buffer.from('image/png\0', 'ascii'),
    Buffer.from([0x03]), // front cover
    Buffer.from('\0', 'ascii'), // empty description
    pngBytes,
  ]);
  const header = Buffer.alloc(10);
  header.write('APIC', 0, 4, 'ascii');
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function buildId3v23Tag(meta, pngBytes) {
  const frames = [
    id3TextFrame('TIT2', meta.title),
    id3TextFrame('TPE1', meta.artist),
    id3TextFrame('TPE2', meta.artist),
    id3TextFrame('TALB', meta.album),
    id3TextFrame('TCON', meta.genre),
    id3TextFrame('TYER', String(meta.year)),
    id3TextFrame('TRCK', String(meta.trackNumber)),
    id3ApicFrame(pngBytes),
  ];
  const body = Buffer.concat(frames);
  const header = Buffer.concat([
    Buffer.from('ID3', 'ascii'),
    Buffer.from([0x03, 0x00, 0x00]), // v2.3.0
    encodeSynchsafe32(body.length),
  ]);
  return Buffer.concat([header, body]);
}

function writeTaggedWav(filePath, durationSec, baseFreqHz, meta, pngBytes) {
  const sampleRate = 22050;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const pcm = Buffer.alloc(dataSize);
  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    // Gentle warm ambient triad (low amplitude so audio stays pleasant)
    const env = Math.min(1, t / 0.25) * Math.min(1, (durationSec - t) / 0.25);
    const s =
      0.5 * Math.sin(2 * Math.PI * baseFreqHz * t) +
      0.3 * Math.sin(2 * Math.PI * baseFreqHz * 1.25 * t) +
      0.2 * Math.sin(2 * Math.PI * baseFreqHz * 1.5 * t);
    pcm.writeInt16LE(Math.round(s * 1600 * env), i * 2);
  }

  const id3Buf = buildId3v23Tag(meta, pngBytes);
  const id3Pad = id3Buf.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);

  const fmtChunk = Buffer.alloc(24);
  fmtChunk.write('fmt ', 0, 4, 'ascii');
  fmtChunk.writeUInt32LE(16, 4);
  fmtChunk.writeUInt16LE(1, 8); // PCM
  fmtChunk.writeUInt16LE(1, 10); // mono
  fmtChunk.writeUInt32LE(sampleRate, 12);
  fmtChunk.writeUInt32LE(sampleRate * 2, 16);
  fmtChunk.writeUInt16LE(2, 20);
  fmtChunk.writeUInt16LE(16, 22);

  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 4, 'ascii');
  dataHeader.writeUInt32LE(dataSize, 4);

  const id3Header = Buffer.alloc(8);
  id3Header.write('id3 ', 0, 4, 'ascii');
  id3Header.writeUInt32LE(id3Buf.length, 4);

  const body = Buffer.concat([fmtChunk, dataHeader, pcm, id3Header, id3Buf, id3Pad]);
  const riffHeader = Buffer.alloc(12);
  riffHeader.write('RIFF', 0, 4, 'ascii');
  riffHeader.writeUInt32LE(4 + body.length, 4);
  riffHeader.write('WAVE', 8, 4, 'ascii');

  fs.writeFileSync(filePath, Buffer.concat([riffHeader, body]));
}

// ---------------------------------------------------------------------------
// 3. Synthetic Demo Library (10 fictional tracks across 6 distinct albums)
// ---------------------------------------------------------------------------

const ALBUM_COVERS = {
  'Midnight Telemetry': {
    bgTop: [9, 14, 42],
    bgBot: [26, 12, 62],
    orb1: { x: 0.34, y: 0.34, r: 0.34, a: 0.92, c: [46, 148, 255] },
    orb2: { x: 0.72, y: 0.68, r: 0.32, a: 0.85, c: [152, 64, 255] },
    orb3: { x: 0.52, y: 0.48, r: 0.18, a: 0.65, c: [96, 232, 255] },
    ringColor: [185, 236, 255],
    motif: 'rings',
    seed: 101,
  },
  'Glass Horizon': {
    bgTop: [46, 12, 44],
    bgBot: [18, 10, 32],
    orb1: { x: 0.68, y: 0.32, r: 0.34, a: 0.92, c: [255, 118, 86] },
    orb2: { x: 0.28, y: 0.66, r: 0.36, a: 0.85, c: [224, 52, 168] },
    orb3: { x: 0.56, y: 0.52, r: 0.22, a: 0.62, c: [255, 206, 110] },
    ringColor: [255, 224, 186],
    motif: 'arcs',
    seed: 202,
  },
  'After Hours FM': {
    bgTop: [6, 26, 30],
    bgBot: [10, 14, 28],
    orb1: { x: 0.32, y: 0.42, r: 0.35, a: 0.88, c: [28, 214, 180] },
    orb2: { x: 0.74, y: 0.58, r: 0.32, a: 0.82, c: [48, 132, 228] },
    orb3: { x: 0.52, y: 0.5, r: 0.2, a: 0.55, c: [148, 255, 226] },
    ringColor: [176, 255, 236],
    motif: 'wave',
    seed: 303,
  },
  'Analog Drift': {
    bgTop: [54, 18, 16],
    bgBot: [24, 10, 26],
    orb1: { x: 0.5, y: 0.44, r: 0.32, a: 0.95, c: [255, 126, 68] },
    orb2: { x: 0.25, y: 0.76, r: 0.34, a: 0.75, c: [220, 62, 108] },
    orb3: { x: 0.76, y: 0.26, r: 0.24, a: 0.55, c: [255, 198, 118] },
    ringColor: [255, 212, 166],
    motif: 'sun',
    seed: 404,
  },
  'Neon Rain': {
    bgTop: [24, 8, 48],
    bgBot: [8, 18, 42],
    orb1: { x: 0.28, y: 0.3, r: 0.35, a: 0.92, c: [236, 56, 188] },
    orb2: { x: 0.74, y: 0.72, r: 0.34, a: 0.88, c: [56, 178, 255] },
    orb3: { x: 0.5, y: 0.5, r: 0.2, a: 0.58, c: [176, 102, 255] },
    ringColor: [240, 198, 255],
    motif: 'prism',
    seed: 505,
  },
  'Dawn Protocol': {
    bgTop: [14, 24, 48],
    bgBot: [28, 34, 62],
    orb1: { x: 0.5, y: 0.46, r: 0.34, a: 0.9, c: [112, 188, 255] },
    orb2: { x: 0.7, y: 0.34, r: 0.28, a: 0.72, c: [255, 212, 148] },
    orb3: { x: 0.28, y: 0.72, r: 0.3, a: 0.68, c: [164, 152, 255] },
    ringColor: [224, 242, 255],
    motif: 'halo',
    seed: 606,
  },
  'Chromatic Tide': {
    bgTop: [10, 34, 46],
    bgBot: [28, 14, 52],
    orb1: { x: 0.36, y: 0.62, r: 0.36, a: 0.9, c: [42, 206, 232] },
    orb2: { x: 0.72, y: 0.3, r: 0.3, a: 0.82, c: [248, 128, 182] },
    orb3: { x: 0.52, y: 0.48, r: 0.22, a: 0.58, c: [132, 244, 224] },
    ringColor: [216, 250, 255],
    motif: 'wave',
    seed: 707,
  },
  'Night Bus 04': {
    bgTop: [16, 18, 34],
    bgBot: [44, 22, 18],
    orb1: { x: 0.64, y: 0.44, r: 0.34, a: 0.9, c: [255, 168, 56] },
    orb2: { x: 0.28, y: 0.66, r: 0.34, a: 0.78, c: [64, 126, 240] },
    orb3: { x: 0.5, y: 0.26, r: 0.22, a: 0.56, c: [255, 224, 140] },
    ringColor: [255, 232, 184],
    motif: 'arcs',
    seed: 808,
  },
  'Static Bloom': {
    bgTop: [22, 42, 24],
    bgBot: [10, 18, 32],
    orb1: { x: 0.48, y: 0.42, r: 0.34, a: 0.9, c: [110, 234, 146] },
    orb2: { x: 0.72, y: 0.72, r: 0.32, a: 0.8, c: [52, 186, 212] },
    orb3: { x: 0.26, y: 0.28, r: 0.24, a: 0.62, c: [216, 255, 152] },
    ringColor: [220, 255, 224],
    motif: 'rings',
    seed: 909,
  },
  'Subzero Echoes': {
    bgTop: [26, 14, 40],
    bgBot: [10, 26, 54],
    orb1: { x: 0.32, y: 0.32, r: 0.36, a: 0.9, c: [122, 92, 255] },
    orb2: { x: 0.72, y: 0.64, r: 0.34, a: 0.85, c: [48, 214, 248] },
    orb3: { x: 0.5, y: 0.5, r: 0.22, a: 0.62, c: [204, 178, 255] },
    ringColor: [226, 236, 255],
    motif: 'prism',
    seed: 1010,
  },
};

const HERO_ENHANCED_LRC = `[ti:Midnight Telemetry]
[ar:Nova Pulse]
[al:Midnight Telemetry]
[00:01.00]<00:01.00>Quiet <00:01.65>signals <00:02.45>drifting <00:03.25>through <00:03.90>the <00:04.25>midnight <00:04.95>glass
[00:05.40]<00:05.40>City <00:05.95>reflections <00:06.85>blooming <00:07.60>slow <00:08.15>across <00:08.60>the <00:08.90>dial
[00:09.10]<00:09.10>Stay <00:09.45>inside <00:09.95>the <00:10.25>warm <00:10.75>analog <00:11.45>glow <00:12.00>tonight
[00:12.80]<00:12.80>Every <00:13.35>frequency <00:14.20>tuned <00:14.75>for <00:15.10>the <00:15.40>after <00:15.95>hours
[00:16.80]<00:16.80>Silver <00:17.40>waves <00:18.00>and <00:18.40>distant <00:19.10>lights <00:19.85>in <00:20.20>orbit
[00:21.00]<00:21.00>Let <00:21.45>the <00:21.80>late <00:22.25>transmission <00:23.15>carry <00:23.80>us <00:24.25>home
`;

const SECOND_LRC = `[00:01.50]Amber horizons fading into quiet cobalt light
[00:06.20]Hold the stillness while the tape keeps rolling
[00:11.40]Soft glass echoes drifting through the room
`;

const DEMO_TRACKS = [
  {
    folder: 'Midnight Telemetry',
    file: '01 - Midnight Telemetry.wav',
    title: 'Midnight Telemetry',
    artist: 'Nova Pulse',
    album: 'Midnight Telemetry',
    genre: 'Electronic',
    year: 2026,
    trackNumber: 1,
    durationSec: 28,
    freq: 220,
    lrc: HERO_ENHANCED_LRC,
  },
  {
    folder: 'Midnight Telemetry',
    file: '02 - Orbital Echoes.wav',
    title: 'Orbital Echoes',
    artist: 'Nova Pulse',
    album: 'Midnight Telemetry',
    genre: 'Electronic',
    year: 2026,
    trackNumber: 2,
    durationSec: 24,
    freq: 246.9,
  },
  {
    folder: 'Glass Horizon',
    file: '01 - Glass Horizon.wav',
    title: 'Glass Horizon',
    artist: 'Kairo Echo',
    album: 'Glass Horizon',
    genre: 'Synthwave',
    year: 2025,
    trackNumber: 1,
    durationSec: 24,
    freq: 261.6,
    lrc: SECOND_LRC,
  },
  {
    folder: 'Glass Horizon',
    file: '02 - Amber Telemetry.wav',
    title: 'Amber Telemetry',
    artist: 'Kairo Echo',
    album: 'Glass Horizon',
    genre: 'Synthwave',
    year: 2025,
    trackNumber: 2,
    durationSec: 22,
    freq: 293.7,
  },
  {
    folder: 'After Hours FM',
    file: '01 - Velvet Frequency.wav',
    title: 'Velvet Frequency',
    artist: 'Velvet Static',
    album: 'After Hours FM',
    genre: 'Downtempo',
    year: 2025,
    trackNumber: 1,
    durationSec: 24,
    freq: 329.6,
  },
  {
    folder: 'After Hours FM',
    file: '02 - Signal Drift.wav',
    title: 'Signal Drift',
    artist: 'Velvet Static',
    album: 'After Hours FM',
    genre: 'Downtempo',
    year: 2025,
    trackNumber: 2,
    durationSec: 22,
    freq: 349.2,
  },
  {
    folder: 'Analog Drift',
    file: '01 - Sunset Cassette.wav',
    title: 'Sunset Cassette',
    artist: 'Solis',
    album: 'Analog Drift',
    genre: 'Chillwave',
    year: 2024,
    trackNumber: 1,
    durationSec: 24,
    freq: 392.0,
  },
  {
    folder: 'Neon Rain',
    file: '01 - Prism Avenue.wav',
    title: 'Prism Avenue',
    artist: 'Meridian',
    album: 'Neon Rain',
    genre: 'Synthpop',
    year: 2026,
    trackNumber: 1,
    durationSec: 24,
    freq: 440.0,
  },
  {
    folder: 'Neon Rain',
    file: '02 - Rain on Chrome.wav',
    title: 'Rain on Chrome',
    artist: 'Meridian',
    album: 'Neon Rain',
    genre: 'Synthpop',
    year: 2026,
    trackNumber: 2,
    durationSec: 22,
    freq: 493.9,
  },
  {
    folder: 'Dawn Protocol',
    file: '01 - First Light.wav',
    title: 'First Light',
    artist: 'Luma',
    album: 'Dawn Protocol',
    genre: 'Ambient',
    year: 2025,
    trackNumber: 1,
    durationSec: 24,
    freq: 523.3,
  },
  {
    folder: 'Chromatic Tide',
    file: '01 - Coral Signal.wav',
    title: 'Coral Signal',
    artist: 'Solara',
    album: 'Chromatic Tide',
    genre: 'Dream Pop',
    year: 2026,
    trackNumber: 1,
    durationSec: 24,
    freq: 277.2,
  },
  {
    folder: 'Night Bus 04',
    file: '01 - Sodium Lamps.wav',
    title: 'Sodium Lamps',
    artist: 'Kestrel',
    album: 'Night Bus 04',
    genre: 'Lo-Fi Beats',
    year: 2025,
    trackNumber: 1,
    durationSec: 24,
    freq: 311.1,
  },
  {
    folder: 'Static Bloom',
    file: '01 - Emerald Static.wav',
    title: 'Emerald Static',
    artist: 'Aether',
    album: 'Static Bloom',
    genre: 'Ambient',
    year: 2025,
    trackNumber: 1,
    durationSec: 24,
    freq: 369.9,
  },
  {
    folder: 'Subzero Echoes',
    file: '01 - Frost Carrier.wav',
    title: 'Frost Carrier',
    artist: 'Vexis',
    album: 'Subzero Echoes',
    genre: 'Electronic',
    year: 2026,
    trackNumber: 1,
    durationSec: 24,
    freq: 415.3,
  },
];

function seedSyntheticLibrary(musicDir) {
  const pngByAlbum = new Map();
  for (const [album, spec] of Object.entries(ALBUM_COVERS)) {
    pngByAlbum.set(album, generateProceduralCoverPng(spec, 640));
  }

  for (const t of DEMO_TRACKS) {
    const dir = path.join(musicDir, t.folder);
    fs.mkdirSync(dir, { recursive: true });
    const wavPath = path.join(dir, t.file);
    writeTaggedWav(wavPath, t.durationSec, t.freq, t, pngByAlbum.get(t.album));
    if (t.lrc) {
      const lrcPath = wavPath.replace(/\.wav$/i, '.lrc');
      fs.writeFileSync(lrcPath, t.lrc, 'utf8');
    }
  }
}

function seedUserData(userDataDir, musicDir) {
  fs.mkdirSync(path.join(userDataDir, 'db'), { recursive: true });
  fs.mkdirSync(path.join(userDataDir, 'voices'), { recursive: true });
  fs.mkdirSync(path.join(userDataDir, 'models'), { recursive: true });

  const db = new Database(path.join(userDataDir, 'db', 'sfm.sqlite'));
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS library_roots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      canonical_path TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      last_scanned_at TEXT,
      scan_status TEXT NOT NULL DEFAULT 'idle',
      scan_cursor TEXT
    );
  `);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO library_roots (canonical_path, display_name, status, created_at, scan_status) VALUES (?, ?, 'active', ?, 'idle')`,
  ).run(fs.realpathSync(musicDir), 'Demo Library', now);
  db.prepare(
    `INSERT OR REPLACE INTO app_state (key, value, updated_at) VALUES ('user_preferences', ?, ?)`,
  ).run(
    JSON.stringify({
      lyricsVisible: true,
      volume: 0.72,
      muted: true,
      activeModelId: null,
      selectedVoiceId: 'kokoro:af_heart',
      onboardingCompleted: true,
    }),
    now,
  );
  db.close();
}

const isVideoMode = process.argv.includes('--mode') && process.argv[process.argv.indexOf('--mode') + 1] === 'video';
const videoCaptureDir = path.join(rootDir, 'video', 'captures');
const targetDir = isVideoMode ? videoCaptureDir : outAssetsDir;
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), isVideoMode ? 'sfm-video-caps-' : 'sfm-readme-shots-'));

try {
  const musicDir = path.join(workDir, 'Music');
  const udDir = path.join(workDir, 'userData');
  const outJson = path.join(workDir, 'capture-report.json');

  fs.mkdirSync(targetDir, { recursive: true });
  seedSyntheticLibrary(musicDir);
  seedUserData(udDir, musicDir);

  const run = spawnSync(packagedExe, [], {
    env: {
      ...process.env,
      SFM_USER_DATA_DIR: udDir,
      SFM_SKIP_STARTUP_SCAN: '1',
      SFM_SKIP_TTS_STARTUP: '1',
      SFM_SMOKE_MODE: isVideoMode ? 'video-captures' : 'readme-screenshots',
      SFM_SMOKE_OUTPUT: outJson,
      SFM_SMOKE_SCREENSHOT_DIR: targetDir,
      SFM_VIDEO_CAPTURE_DIR: targetDir,
    },
    timeout: isVideoMode ? 240_000 : 120_000,
    encoding: 'utf8',
  });

  if (run.status !== 0 || !fs.existsSync(outJson)) {
    throw new Error(`Capture failed (status=${run.status}): ${run.stderr || run.stdout}`);
  }

  const report = JSON.parse(fs.readFileSync(outJson, 'utf8'));
  const expectedFiles = isVideoMode
    ? [
        'splash-orb.mp4',
        'hero-dj-stage.mp4',
        'voice-settings.mp4',
        'animated-artwork.mp4',
        'library-views.mp4',
      ]
    : [
        'splash-orb.png',
        'hero-dj-stage.png',
        'albums-view.png',
        'tracks-view.png',
        'settings-voices.png',
        'animated-artwork-modal.png',
      ];
  const minBytes = isVideoMode ? 50_000 : 10_000;
  const captured = expectedFiles.map((name) => {
    const p = path.join(targetDir, name);
    const exists = fs.existsSync(p);
    const bytes = exists ? fs.statSync(p).size : 0;
    return { name, exists, bytes };
  });

  console.log(JSON.stringify({ report, captured }, null, 2));

  const allOk =
    report.externalRequests?.length === 0 &&
    report.hasActiveWorker === false &&
    report.sidecarPid === null &&
    captured.every((c) => c.exists && c.bytes > minBytes);

  if (!allOk) {
    console.error(`${isVideoMode ? 'Video clip' : 'README screenshot'} verification failed.`);
    process.exit(1);
  }
  console.log(
    isVideoMode
      ? 'VIDEO CLIPS CAPTURED SUCCESSFULLY'
      : 'README SCREENSHOTS CAPTURED SUCCESSFULLY',
  );
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
