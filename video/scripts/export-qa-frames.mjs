/**
 * Extracts all 13 mandatory mid-scene AND mid-transition boundary QA frames from
 * `docs/assets/sfm-launch-v1.mp4`:
 *   0:02.0, 0:04.3, 0:07.5, 0:11.3, 0:14.5, 0:18.3, 0:21.5,
 *   0:24.3, 0:27.5, 0:31.3, 0:33.5, 0:36.3, 0:38.5
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const videoDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(videoDir, '..');

const masterMp4 = path.join(repoRoot, 'docs', 'assets', 'sfm-launch-v1.mp4');
const qaDir = path.join(videoDir, 'qa-frames', 'keynote');

if (!fs.existsSync(masterMp4)) {
  console.error('Master video missing:', masterMp4);
  process.exit(1);
}

fs.mkdirSync(qaDir, { recursive: true });

const timestamps = [
  { sec: 2.0, label: '01-0m02.0s-cold-open.png' },
  { sec: 4.3, label: '02-0m04.3s-trans-orb-to-stage.png' },
  { sec: 7.5, label: '03-0m07.5s-hero-stage.png' },
  { sec: 11.3, label: '04-0m11.3s-trans-stage-to-voices.png' },
  { sec: 14.5, label: '05-0m14.5s-voices-flyout.png' },
  { sec: 18.3, label: '06-0m18.3s-trans-voices-to-art.png' },
  { sec: 21.5, label: '07-0m21.5s-animated-artwork.png' },
  { sec: 24.3, label: '08-0m24.3s-trans-art-to-library.png' },
  { sec: 27.5, label: '09-0m27.5s-library-albums.png' },
  { sec: 31.3, label: '10-0m31.3s-trans-library-to-bento.png' },
  { sec: 33.5, label: '11-0m33.5s-obsidian-bento.png' },
  { sec: 36.3, label: '12-0m36.3s-trans-bento-to-end.png' },
  { sec: 38.5, label: '13-0m38.5s-end-card.png' },
];

for (const item of timestamps) {
  const outPng = path.join(qaDir, item.label);
  const res = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-ss',
      String(item.sec),
      '-i',
      masterMp4,
      '-frames:v',
      '1',
      outPng,
    ],
    { stdio: 'inherit', windowsHide: true },
  );
  if (res.status !== 0) {
    throw new Error(`Failed to extract QA frame at ${item.sec}s`);
  }
  console.log(`Exported ${outPng}`);
}
