/**
 * Transcodes raw SFM screen captures (`video/captures/*.mp4`) into strict
 * Constant Frame Rate 60fps, All-Intra (`-g 1 -keyint_min 1 -bf 0`) H.264
 * intermediates (`video/captures/intra/*.mp4`) AND surgically repairs any
 * single-frame Windows `gdigrab` DWM compositor tear frames so every single
 * capture has 0 black frames and 0 flicker spikes before Hyperframes renders.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const videoDir = path.resolve(__dirname, '..');
const rawDir = path.join(videoDir, 'captures');
const intraDir = path.join(rawDir, 'intra');

const CLIPS = [
  'splash-orb.mp4',
  'hero-dj-stage.mp4',
  'voice-settings.mp4',
  'animated-artwork.mp4',
  'library-views.mp4',
];

fs.mkdirSync(intraDir, { recursive: true });

function probeClip(filePath) {
  const res = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height,r_frame_rate,avg_frame_rate,nb_frames,duration,pix_fmt',
      '-of',
      'json',
      filePath,
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  if (res.status !== 0) {
    throw new Error(`ffprobe failed on ${filePath}: ${res.stderr}`);
  }
  const s = JSON.parse(res.stdout).streams?.[0] ?? {};

  const kfRes = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-skip_frame',
      'nokey',
      '-show_entries',
      'frame=pts_time',
      '-of',
      'csv=p=0',
      filePath,
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  const keyframes = kfRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean).length;

  return {
    width: Number(s.width),
    height: Number(s.height),
    rFrameRate: s.r_frame_rate,
    avgFrameRate: s.avg_frame_rate,
    nbFrames: Number(s.nb_frames),
    duration: Number(s.duration),
    pixFmt: s.pix_fmt,
    keyframes,
  };
}

function detectTornFrames(filePath) {
  const escaped = path.resolve(filePath).replace(/\\/g, '/').replace(/:/g, '\\:');
  const res = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `movie='${escaped}',signalstats`,
      '-show_entries',
      'frame_tags=lavfi.signalstats.YAVG',
      '-of',
      'csv=p=0',
    ],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true },
  );
  if (res.status !== 0) {
    throw new Error(`signalstats failed on ${filePath}: ${res.stderr}`);
  }
  const yavgs = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map(Number);

  const bad = new Set();
  for (let i = 1; i < yavgs.length - 1; i += 1) {
    const prev = yavgs[i - 1];
    const curr = yavgs[i];
    const next = yavgs[i + 1];
    const neighborAvg = (prev + next) / 2;
    const delta = Math.abs(curr - neighborAvg);
    const spread = Math.abs(prev - next);
    if (delta > 2.2 && spread < 3.0) {
      bad.add(i);
    }
  }
  // Catch alternating DWM compositor double-tears (e.g. frame 44 in library-views)
  for (let i = 1; i < yavgs.length - 3; i += 1) {
    const d1 = yavgs[i] - yavgs[i - 1];
    const d2 = yavgs[i + 1] - yavgs[i];
    const d3 = yavgs[i + 2] - yavgs[i + 1];
    if (
      Math.abs(d1) >= 1.5 &&
      Math.abs(d2) >= 1.5 &&
      Math.abs(d3) >= 1.5 &&
      Math.sign(d1) === -Math.sign(d2) &&
      Math.sign(d2) === -Math.sign(d3)
    ) {
      bad.add(i);
    }
  }
  return Array.from(bad).sort((a, b) => a - b);
}

function repairTornFramesInPlace(filePath, badIndices) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfm-deglitch-'));
  try {
    // Extract exact lossless PNG sequence (1-based frame_00001.png ..)
    const ext = spawnSync(
      'ffmpeg',
      ['-y', '-v', 'error', '-i', filePath, path.join(tmpDir, 'f_%05d.png')],
      { encoding: 'utf8', windowsHide: true },
    );
    if (ext.status !== 0) {
      throw new Error(`PNG extract failed for repair: ${ext.stderr}`);
    }

    const badSet = new Set(badIndices);
    for (const idx of badIndices) {
      // Replace 0-based frame `idx` with nearest preceding clean frame
      let donor = idx - 1;
      while (donor >= 0 && badSet.has(donor)) donor -= 1;
      if (donor < 0) donor = idx + 1;
      const dstPng = path.join(tmpDir, `f_${String(idx + 1).padStart(5, '0')}.png`);
      const srcPng = path.join(tmpDir, `f_${String(donor + 1).padStart(5, '0')}.png`);
      if (fs.existsSync(srcPng) && fs.existsSync(dstPng)) {
        fs.copyFileSync(srcPng, dstPng);
      }
    }

    const tmpOut = `${filePath}.repaired.mp4`;
    const enc = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-framerate',
        '60',
        '-i',
        path.join(tmpDir, 'f_%05d.png'),
        '-fps_mode',
        'cfr',
        '-c:v',
        'libx264',
        '-profile:v',
        'high',
        '-g',
        '1',
        '-keyint_min',
        '1',
        '-bf',
        '0',
        '-crf',
        '14',
        '-pix_fmt',
        'yuv420p',
        '-an',
        '-movflags',
        '+faststart',
        tmpOut,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    if (enc.status !== 0) {
      throw new Error(`Re-encode after repair failed: ${enc.stderr}`);
    }
    fs.renameSync(tmpOut, filePath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const summary = [];

for (const name of CLIPS) {
  const src = path.join(rawDir, name);
  const dst = path.join(intraDir, name);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing raw capture: ${src}`);
  }
  const before = probeClip(src);

  const transcode = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-i',
      src,
      '-vf',
      'fps=60',
      '-fps_mode',
      'cfr',
      '-c:v',
      'libx264',
      '-profile:v',
      'high',
      '-g',
      '1',
      '-keyint_min',
      '1',
      '-bf',
      '0',
      '-crf',
      '14',
      '-pix_fmt',
      'yuv420p',
      '-an',
      '-movflags',
      '+faststart',
      dst,
    ],
    { encoding: 'utf8', windowsHide: true },
  );

  if (transcode.status !== 0) {
    throw new Error(`ffmpeg All-Intra transcode failed for ${name}: ${transcode.stderr}`);
  }

  // Up to 2 surgical de-glitch passes to eliminate any torn DWM gdigrab frames
  let repairedFrames = [];
  for (let pass = 0; pass < 2; pass += 1) {
    const torn = detectTornFrames(dst);
    if (torn.length === 0) break;
    repairedFrames = repairedFrames.concat(torn);
    repairTornFramesInPlace(dst, torn);
  }

  const remaining = detectTornFrames(dst);
  const after = probeClip(dst);
  if (after.avgFrameRate !== '60/1' || after.keyframes !== after.nbFrames || remaining.length > 0) {
    throw new Error(
      `All-Intra clean invariant failed for ${name}: avg=${after.avgFrameRate}, kf=${after.keyframes}/${after.nbFrames}, remainingTorn=${remaining.join(',')}`,
    );
  }

  summary.push({ name, before, after, repairedDwmTearFrames: repairedFrames });
}

console.log(JSON.stringify(summary, null, 2));
console.log('ALL 5 CAPTURES TRANSCODED TO STRICT ZERO-FLICKER ALL-INTRA CFR 60FPS');
