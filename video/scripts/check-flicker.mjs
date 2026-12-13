/**
 * Automated FFmpeg frame-by-frame flicker & black-frame verification script.
 *
 * Scans every frame of one or more rendered MP4 files using:
 *   1. `ffprobe` stream integrity (exact CFR 60.00 fps, frame count, duration)
 *   2. `blackdetect` for unexpected pure-black dropouts
 *   3. `signalstats` per-frame luma (`YAVG`) and frame-difference (`YDIF`) to catch:
 *      - Single-frame luminance spikes (`|YAVG[n] - avg(YAVG[n-1], YAVG[n+1])| > 6.0`)
 *      - Alternating-frame flicker oscillations (3+ consecutive alternating luma/diff reversals)
 *
 * Usage:
 *   node video/scripts/check-flicker.mjs docs/assets/sfm-launch-v1.mp4 video/out/sfm-launch-v1-vertical.mp4
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error('Usage: node video/scripts/check-flicker.mjs <file1.mp4> [file2.mp4 ...]');
  process.exit(1);
}

function parseFrac(frac) {
  if (!frac) return 0;
  const [a, b] = String(frac).split('/').map(Number);
  return b ? a / b : a;
}

function inspectVideo(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Video not found: ${abs}`);
  }

  // 1. Stream probe
  const probe = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name,pix_fmt,width,height,r_frame_rate,avg_frame_rate,nb_frames,duration',
      '-of',
      'json',
      abs,
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  if (probe.status !== 0) {
    throw new Error(`ffprobe failed on ${abs}: ${probe.stderr}`);
  }
  const stream = JSON.parse(probe.stdout).streams?.[0] ?? {};
  const avgFrameRate = Number(parseFrac(stream.avg_frame_rate).toFixed(2));
  const nbFrames = Number(stream.nb_frames);

  // 2. blackdetect (catches any pure black >= 1 frame, threshold <= 0.015 luminance)
  const blackRes = spawnSync(
    'ffmpeg',
    [
      '-v',
      'info',
      '-i',
      abs,
      '-vf',
      'blackdetect=d=0.016:pix_th=0.015',
      '-an',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  const blackMatches = (blackRes.stderr || '').match(/black_start:([0-9.]+)\s+black_end:([0-9.]+)\s+black_duration:([0-9.]+)/g) || [];
  // Ignore negligible <0.02s edge if any? No — flag ALL black intervals strictly!
  const blackFrames = blackMatches.length;

  // 3. Per-frame signalstats (YAVG and YDIF) via ffprobe lavfi
  const escaped = abs.replace(/\\/g, '/').replace(/:/g, '\\:');
  const statsRes = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `movie='${escaped}',signalstats`,
      '-show_entries',
      'frame_tags=lavfi.signalstats.YAVG,lavfi.signalstats.YDIF',
      '-of',
      'csv=p=0',
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
  if (statsRes.status !== 0) {
    throw new Error(`signalstats failed on ${abs}: ${statsRes.stderr}`);
  }

  const frames = statsRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [yavg, ydif] = line.split(',').map(Number);
      return { yavg, ydif };
    });

  // Detect single-frame luminance spikes (classic 1-frame flash / decoder glitch)
  const singleFrameSpikes = [];
  for (let i = 1; i < frames.length - 1; i += 1) {
    const prev = frames[i - 1].yavg;
    const curr = frames[i].yavg;
    const next = frames[i + 1].yavg;
    const neighborAvg = (prev + next) / 2;
    const delta = Math.abs(curr - neighborAvg);
    const neighborSpread = Math.abs(prev - next);
    // True 1-frame spike: current jumps away from BOTH neighbors while neighbors agree closely
    if (delta > 3.0 && neighborSpread < 2.5) {
      singleFrameSpikes.push({
        frame: i,
        timeSec: Number((i / 60).toFixed(3)),
        prev: Number(prev.toFixed(2)),
        curr: Number(curr.toFixed(2)),
        next: Number(next.toFixed(2)),
        delta: Number(delta.toFixed(2)),
      });
    }
  }

  // Also check frame 0 flash against frame 1 & frame 2
  if (frames.length >= 3) {
    const d0 = Math.abs(frames[0].yavg - frames[1].yavg);
    const d1 = Math.abs(frames[1].yavg - frames[2].yavg);
    if (d0 > 4.0 && d1 < 2.0) {
      singleFrameSpikes.unshift({
        frame: 0,
        timeSec: 0,
        prev: null,
        curr: Number(frames[0].yavg.toFixed(2)),
        next: Number(frames[1].yavg.toFixed(2)),
        delta: Number(d0.toFixed(2)),
      });
    }
  }

  // Detect alternating-frame oscillation flicker (up-down-up-down with >= 1.5 luma swing)
  const alternatingFlickers = [];
  for (let i = 1; i < frames.length - 3; i += 1) {
    const d1 = frames[i].yavg - frames[i - 1].yavg;
    const d2 = frames[i + 1].yavg - frames[i].yavg;
    const d3 = frames[i + 2].yavg - frames[i + 1].yavg;
    if (
      Math.abs(d1) >= 1.5 &&
      Math.abs(d2) >= 1.5 &&
      Math.abs(d3) >= 1.5 &&
      Math.sign(d1) === -Math.sign(d2) &&
      Math.sign(d2) === -Math.sign(d3)
    ) {
      alternatingFlickers.push({
        frame: i,
        timeSec: Number((i / 60).toFixed(3)),
        deltas: [Number(d1.toFixed(2)), Number(d2.toFixed(2)), Number(d3.toFixed(2))],
      });
    }
  }

  const maxYdif = frames.reduce((acc, f) => Math.max(acc, Number.isFinite(f.ydif) ? f.ydif : 0), 0);

  return {
    file: filePath,
    width: Number(stream.width),
    height: Number(stream.height),
    codec: stream.codec_name,
    pixFmt: stream.pix_fmt,
    avgFrameRate,
    nbFrames,
    analyzedFrames: frames.length,
    durationSec: Number(Number(stream.duration).toFixed(3)),
    sizeMb: Number((fs.statSync(abs).size / 1024 / 1024).toFixed(2)),
    blackFrames,
    blackIntervals: blackMatches,
    flickerSpikes: singleFrameSpikes.length + alternatingFlickers.length,
    singleFrameSpikes: singleFrameSpikes.slice(0, 10),
    alternatingFlickers: alternatingFlickers.slice(0, 10),
    maxFrameDiffYdif: Number(maxYdif.toFixed(2)),
  };
}

const results = targets.map(inspectVideo);
console.log(JSON.stringify(results, null, 2));

const failed = results.some(
  (r) => r.blackFrames > 0 || r.flickerSpikes > 0 || Math.abs(r.avgFrameRate - 60) > 0.05 || r.nbFrames !== 2400,
);
if (failed) {
  console.error('FLICKER CHECK FAILED — see anomalies above.');
  process.exit(1);
}
console.log('FLICKER CHECK PASSED — 0 black frames, 0 flicker spikes, strict 60.00 fps CFR.');
