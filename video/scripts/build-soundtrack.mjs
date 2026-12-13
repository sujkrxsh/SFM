/**
 * Generates an Apple Keynote-grade, ultra-minimal 112 BPM Noctis ambient sub-bass,
 * soft pulse, and reverse-swell transition soundtrack (`video/assets/default-pulse.wav`,
 * 40.0s, 48kHz 16-bit stereo PCM) normalized cleanly to -14 LUFS with a gentle 1.2s
 * tail fade-out.
 *
 * If the user drops a custom `video/assets/soundtrack.mp3` (or `.wav`), the render
 * pipeline automatically prefers that file instead.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(__dirname, '..', 'assets', 'default-pulse.wav');
const rawTmpPath = outPath.replace(/\.wav$/i, '.raw.wav');

const SAMPLE_RATE = 48_000;
const DURATION_SEC = 40.0;
const TOTAL_SAMPLES = Math.round(SAMPLE_RATE * DURATION_SEC);
const BPM = 112;
const BEAT_SEC = 60 / BPM; // ~0.535714s

// Noctis D minor 9 / Bbmaj7 / C6/9 / Am7 chord cycle (Hz)
const CHORDS = [
  [73.42, 146.83, 220.0, 261.63, 329.63], // Dm9
  [58.27, 116.54, 174.61, 220.0, 293.66], // Bbmaj7
  [65.41, 130.81, 196.0, 246.94, 293.66], // C6/9
  [55.0, 110.0, 164.81, 220.0, 261.63],   // Am7
];

// Major seamless camera transition arrivals (seconds)
const CAMERA_MOVES = [4.0, 11.0, 18.0, 24.0, 31.0, 36.0];
const ARRIVAL_NOTES = [440.0, 349.23, 392.0, 329.63, 261.63, 293.66]; // A4, F4, G4, E4, C4, D4

const left = new Float32Array(TOTAL_SAMPLES);
const right = new Float32Array(TOTAL_SAMPLES);

// Deterministic PRNG for silky low-pass air swells & brushed percussion
let rng = 0x5f3759df;
function randSigned() {
  rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
  return (rng / 0xffffffff) * 2 - 1;
}

let lpAirL = 0;
let lpAirR = 0;
let lpBrushL = 0;
let lpBrushR = 0;

for (let i = 0; i < TOTAL_SAMPLES; i += 1) {
  const t = i / SAMPLE_RATE;

  // Smooth 0.9s fade-in, lush sustain, graceful 1.4s tail fade-out into silence at 40.0s
  const fadeIn = Math.min(1, t / 0.9);
  const fadeOut = t > 38.4 ? Math.max(0, 1 - (t - 38.4) / 1.55) : 1;
  const masterEnv = fadeIn * fadeIn * (fadeOut * fadeOut * (3 - 2 * fadeOut));

  // Smoothly interpolated section energy curve (no sudden jumps!)
  let bedLevel = 0.44;
  if (t < 4.0) {
    const p = t / 4.0;
    bedLevel = 0.28 + 0.20 * (p * p * (3 - 2 * p));
  } else if (t < 30.6) {
    bedLevel = 0.48;
  } else if (t < 31.6) {
    const p = (t - 30.6) / 1.0;
    bedLevel = 0.48 - 0.16 * (p * p * (3 - 2 * p));
  } else if (t < 35.8) {
    bedLevel = 0.32; // Crisp architectural space for Obsidian Bento Grid
  } else {
    const p = Math.min(1, (t - 35.8) / 0.8);
    bedLevel = 0.32 + 0.08 * (p * p * (3 - 2 * p)); // Warm convergence bloom
  }

  // Smoothly crossfade 2-bar chord progression (1 bar = 4 beats = 2.1429s)
  const barFloat = t / (BEAT_SEC * 4);
  const chordIndex = Math.floor(barFloat / 2) % CHORDS.length;
  const nextChordIndex = (chordIndex + 1) % CHORDS.length;
  const chordPhase = (barFloat / 2) % 1;
  const rawXfade = chordPhase > 0.84 ? (chordPhase - 0.84) / 0.16 : 0;
  const xfade = rawXfade * rawXfade * (3 - 2 * rawXfade);

  const cA = CHORDS[chordIndex];
  const cB = CHORDS[nextChordIndex];

  let padL = 0;
  let padR = 0;
  const breath = 0.88 + 0.12 * Math.sin(2 * Math.PI * (t / (BEAT_SEC * 4)));
  for (let n = 0; n < cA.length; n += 1) {
    const fA = cA[n];
    const fB = cB[n];
    const w = n === 0 ? 0.38 : n === 1 ? 0.19 : 0.085;
    const detune = (n % 2 === 0 ? 1 : -1) * 0.002;
    const sAL = Math.sin(2 * Math.PI * fA * (1 - detune) * t);
    const sAR = Math.sin(2 * Math.PI * fA * (1 + detune) * t);
    const sBL = Math.sin(2 * Math.PI * fB * (1 - detune) * t);
    const sBR = Math.sin(2 * Math.PI * fB * (1 + detune) * t);
    padL += ((1 - xfade) * sAL + xfade * sBL) * w;
    padR += ((1 - xfade) * sAR + xfade * sBR) * w;
  }
  padL *= bedLevel * breath;
  padR *= bedLevel * breath;

  // Muted 112 BPM warm sub-pulse (smoothly eased in at 3.9s, eased out before Bento at 30.8s)
  let pulse = 0;
  if (t >= 3.85 && t < 31.1) {
    const pulseFade = Math.min(1, (t - 3.85) / 0.6) * Math.min(1, (31.1 - t) / 0.8);
    const beatPos = t / BEAT_SEC;
    const beatIdx = Math.floor(beatPos);
    const bt = (beatPos - beatIdx) * BEAT_SEC;
    const inBar = beatIdx % 4;
    if (inBar === 0 || inBar === 2) {
      const env = Math.exp(-bt * 12.5) * Math.min(1, bt / 0.012);
      const freq = 45 + 38 * Math.exp(-bt * 24);
      pulse = Math.sin(2 * Math.PI * freq * bt) * env * 0.32 * pulseFade;
    } else if (inBar === 3 && bt > BEAT_SEC * 0.5) {
      const gt = bt - BEAT_SEC * 0.5;
      const env = Math.exp(-gt * 17) * Math.min(1, gt / 0.012);
      pulse = Math.sin(2 * Math.PI * 56 * gt) * env * 0.11 * pulseFade;
    }
  } else if (t >= 36.0 && t < 37.6) {
    const bt = t - 36.0;
    const env = Math.exp(-bt * 3.8) * Math.min(1, bt / 0.025);
    pulse = Math.sin(2 * Math.PI * 50 * bt) * env * 0.28;
  }

  // Soft brushed eighth-note shimmer (zero harsh highs)
  const nL = randSigned();
  const nR = randSigned();
  lpBrushL = lpBrushL * 0.86 + nL * 0.14;
  lpBrushR = lpBrushR * 0.86 + nR * 0.14;
  let brushL = 0;
  let brushR = 0;
  if (t >= 4.0 && t < 30.8) {
    const bFade = Math.min(1, (t - 4.0) / 0.6) * Math.min(1, (30.8 - t) / 0.8);
    const eighthPos = t / (BEAT_SEC * 0.5);
    const eIdx = Math.floor(eighthPos);
    const et = (eighthPos - eIdx) * (BEAT_SEC * 0.5);
    const accent = eIdx % 2 === 1 ? 1.0 : 0.4;
    const env = Math.exp(-et * 44) * accent * bFade;
    brushL = (nL - lpBrushL) * env * 0.024;
    brushR = (nR - lpBrushR) * env * 0.024;
  }

  // Smooth low-end reverse transition swells + warm harmonic bloom on each camera glide
  lpAirL = lpAirL * 0.94 + nL * 0.06;
  lpAirR = lpAirR * 0.94 + nR * 0.06;
  let transL = 0;
  let transR = 0;
  for (let s = 0; s < CAMERA_MOVES.length; s += 1) {
    const targetT = CAMERA_MOVES[s];
    const dt = t - targetT;
    // Reverse air + warm sub-rise over [-0.72s .. 0.0s] leading seamlessly into the move
    if (dt >= -0.72 && dt < 0.0) {
      const p = (dt + 0.72) / 0.72; // 0 -> 1
      const rise = p * p * p; // exponential reverse swell
      const subRise = Math.sin(2 * Math.PI * (55 + 32 * p) * t) * rise * 0.11;
      transL += (lpAirL * 0.16 * rise) + subRise;
      transR += (lpAirR * 0.16 * rise) + subRise;
    }
    // Velvety harmonic arrival bloom over [0.0s .. 2.2s]
    if (dt >= 0 && dt < 2.2) {
      const f = ARRIVAL_NOTES[s];
      const attack = Math.min(1, dt / 0.065);
      const decay = Math.exp(-dt * 2.0);
      const amp = (s === 5 ? 0.15 : 0.095) * attack * decay;
      const tone =
        Math.sin(2 * Math.PI * f * dt) +
        0.18 * Math.sin(2 * Math.PI * f * 2 * dt) * Math.exp(-dt * 3.8);
      const pan = s % 2 === 0 ? 0.56 : 0.44;
      transL += tone * amp * (1 - pan * 0.24);
      transR += tone * amp * (0.76 + pan * 0.24);
    }
  }

  const rawL = (padL + pulse + brushL + transL) * masterEnv;
  const rawR = (padR + pulse + brushR + transR) * masterEnv;
  left[i] = Math.tanh(rawL * 1.15) * 0.82;
  right[i] = Math.tanh(rawR * 1.15) * 0.82;
}

function writeStereoWav(filePath, chL, chR, sampleRate) {
  const numFrames = chL.length;
  const dataSize = numFrames * 4;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  let off = 44;
  for (let i = 0; i < numFrames; i += 1) {
    const sL = Math.max(-1, Math.min(1, chL[i]));
    const sR = Math.max(-1, Math.min(1, chR[i]));
    buf.writeInt16LE(Math.round(sL * 32767), off);
    buf.writeInt16LE(Math.round(sR * 32767), off + 2);
    off += 4;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

writeStereoWav(rawTmpPath, left, right, SAMPLE_RATE);

// Normalize cleanly to -14 LUFS broadcast loudness with smooth 1.2s tail fade-out
const norm = spawnSync(
  'ffmpeg',
  [
    '-y',
    '-v',
    'error',
    '-i',
    rawTmpPath,
    '-af',
    'loudnorm=I=-14:TP=-1.5:LRA=9,afade=t=out:st=38.8:d=1.2',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    outPath,
  ],
  { encoding: 'utf8', windowsHide: true },
);
fs.rmSync(rawTmpPath, { force: true });
if (norm.status !== 0) {
  throw new Error(`loudnorm failed: ${norm.stderr}`);
}

console.log(
  `Generated -14 LUFS 112 BPM Noctis soundtrack with reverse swells: ${outPath} (${(
    fs.statSync(outPath).size /
    1024 /
    1024
  ).toFixed(2)} MB)`,
);
