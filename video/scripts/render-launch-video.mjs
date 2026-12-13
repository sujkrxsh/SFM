/**
 * One-line flagship launch video render pipeline for SFM v1.0.0.
 *
 * Usage:
 *   npm --prefix video run render
 *   npm --prefix video run render:landscape
 *   npm --prefix video run render:vertical
 *
 * Pipeline guarantees:
 *   1. Ensures all 5 screen captures are transcoded to strict All-Intra CFR 60fps (`-g 1 -bf 0`)
 *      so Hyperframes parallel workers step every frame with zero temporal flicker.
 *   2. Automatically prefers a custom drop-in `video/assets/soundtrack.mp3` (or `.wav`)
 *      normalized to -14 LUFS with a clean 1.2s tail fade-out, falling back to `default-pulse.wav`.
 *   3. Runs `hyperframes check` before rendering 60fps H.264 `yuv420p` `+faststart` masters
 *      (without any jarring frame-0 poster flash swap!).
 *   4. Extracts standalone `.jpg` poster stills into `video/out/`.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const videoDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(videoDir, '..');

const onlyIdx = process.argv.indexOf('--only');
const onlyTarget = onlyIdx !== -1 ? process.argv[onlyIdx + 1] : 'all';

const hyperframesBin = path.join(videoDir, 'node_modules', 'hyperframes', 'bin', 'hyperframes.mjs');
if (!fs.existsSync(hyperframesBin)) {
  console.error('Hyperframes not installed in video/. Run: npm --prefix video install');
  process.exit(1);
}

function runOrThrow(cmd, args, cwd = videoDir) {
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit', windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

function ensureAllIntraCaptures() {
  const intraDir = path.join(videoDir, 'captures', 'intra');
  const required = [
    'splash-orb.mp4',
    'hero-dj-stage.mp4',
    'voice-settings.mp4',
    'animated-artwork.mp4',
    'library-views.mp4',
  ];
  const needsTranscode = required.some((f) => !fs.existsSync(path.join(intraDir, f)));
  if (needsTranscode) {
    console.log('[captures] Transcoding raw captures to All-Intra CFR 60fps...');
    runOrThrow(process.execPath, [path.join(videoDir, 'scripts', 'prepare-captures.mjs')]);
  }
  return intraDir;
}

function ensureAudioBed(targetCompDir) {
  const customMp3 = path.join(videoDir, 'assets', 'soundtrack.mp3');
  const customWav = path.join(videoDir, 'assets', 'soundtrack.wav');
  const defaultWav = path.join(videoDir, 'assets', 'default-pulse.wav');

  if (!fs.existsSync(defaultWav)) {
    runOrThrow(process.execPath, [path.join(videoDir, 'scripts', 'build-soundtrack.mjs')]);
  }

  const audioOutDir = path.join(targetCompDir, 'assets', 'audio');
  fs.mkdirSync(audioOutDir, { recursive: true });
  const activeBedWav = path.join(audioOutDir, 'bed-active.wav');

  if (fs.existsSync(customMp3) || fs.existsSync(customWav)) {
    const src = fs.existsSync(customMp3) ? customMp3 : customWav;
    console.log(`[soundtrack] Using custom drop-in soundtrack (-14 LUFS): ${src}`);
    runOrThrow('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-i',
      src,
      '-t',
      '40',
      '-af',
      'loudnorm=I=-14:TP=-1.5:LRA=9,afade=t=out:st=38.8:d=1.2',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      activeBedWav,
    ]);
  } else {
    console.log(`[soundtrack] Using -14 LUFS 112 BPM Noctis pulse: ${defaultWav}`);
    fs.copyFileSync(defaultWav, activeBedWav);
  }
}

function syncAssetsInto(targetCompDir, intraDir) {
  const requiredClips = [
    'splash-orb.mp4',
    'hero-dj-stage.mp4',
    'voice-settings.mp4',
    'animated-artwork.mp4',
    'library-views.mp4',
  ];
  for (const name of requiredClips) {
    const src = path.join(intraDir, name);
    const dst = path.join(targetCompDir, 'assets', 'clips', name);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  const primaryAssets = path.join(videoDir, 'composition', 'assets');
  const targetAssets = path.join(targetCompDir, 'assets');
  if (path.resolve(primaryAssets) !== path.resolve(targetAssets)) {
    for (const sub of ['vendor', 'fonts', 'brand', 'sfx']) {
      const fromDir = path.join(primaryAssets, sub);
      const toDir = path.join(targetAssets, sub);
      fs.mkdirSync(toDir, { recursive: true });
      for (const file of fs.readdirSync(fromDir)) {
        fs.copyFileSync(path.join(fromDir, file), path.join(toDir, file));
      }
    }
  }

  ensureAudioBed(targetCompDir);
}

function exportStandalonePoster(mp4Path, posterPath, posterTimestampSec = 7.5) {
  fs.mkdirSync(path.dirname(posterPath), { recursive: true });
  runOrThrow('ffmpeg', [
    '-y',
    '-v',
    'error',
    '-ss',
    String(posterTimestampSec),
    '-i',
    mp4Path,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    posterPath,
  ]);
}

function renderOne({ name, compDir, outMp4, posterJpg, crf, intraDir }) {
  console.log(`\n=== Rendering ${name} (${compDir}) ===`);
  syncAssetsInto(compDir, intraDir);
  fs.mkdirSync(path.dirname(outMp4), { recursive: true });

  console.log(`[check] Running Hyperframes check gate for ${name}...`);
  runOrThrow(process.execPath, [hyperframesBin, 'check', compDir]);

  console.log(`[render] Rendering 60fps All-Intra-backed MP4 -> ${outMp4}`);
  runOrThrow(process.execPath, [
    hyperframesBin,
    'render',
    compDir,
    '--fps',
    '60',
    '--quality',
    'delivery',
    '--crf',
    String(crf),
    '--video-frame-format',
    'png',
    '--workers',
    '4',
    '--output',
    outMp4,
  ]);

  if (posterJpg) {
    exportStandalonePoster(outMp4, posterJpg, 7.5);
  }

  const sizeMb = (fs.statSync(outMp4).size / 1024 / 1024).toFixed(2);
  console.log(`[done] ${name}: ${outMp4} (${sizeMb} MB)`);
}

const intraDir = ensureAllIntraCaptures();

if (onlyTarget === 'all' || onlyTarget === 'landscape') {
  renderOne({
    name: '16:9 Master (1920x1080 @ 60fps)',
    compDir: path.join(videoDir, 'composition'),
    outMp4: path.join(repoRoot, 'docs', 'assets', 'sfm-launch-v1.mp4'),
    posterJpg: path.join(videoDir, 'out', 'sfm-launch-v1-poster.jpg'),
    crf: 20,
    intraDir,
  });
}

if (onlyTarget === 'all' || onlyTarget === 'vertical') {
  renderOne({
    name: '9:16 Vertical Social Cut (1080x1920 @ 60fps)',
    compDir: path.join(videoDir, 'composition-vertical'),
    outMp4: path.join(videoDir, 'out', 'sfm-launch-v1-vertical.mp4'),
    posterJpg: path.join(videoDir, 'out', 'sfm-launch-v1-vertical-poster.jpg'),
    crf: 21,
    intraDir,
  });
}
