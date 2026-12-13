import type { IpcResult, LrcDocument, TrackIntroAnalysis, TrackRecord } from '../../shared/types';

export const INTRO_ANALYZER_VERSION = 1;
export const MAX_INTRO_ANALYZE_SEC = 45;
export const TARGET_ANALYSIS_SAMPLE_RATE = 11025;
const FFT_SIZE = 1024;
const HOP_MS = 50;
const SILENCE_THRESHOLD_DB = -45;
const VOCAL_MIN_HZ = 300;
const VOCAL_MAX_HZ = 3400;

// Precomputed Hann window and radix-2 bit-reversal / twiddle tables for fast 1024-point FFT
const HANN_WINDOW = new Float32Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
}

const BIT_REV = new Uint16Array(FFT_SIZE);
{
  const bits = Math.log2(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    let rev = 0;
    let x = i;
    for (let b = 0; b < bits; b++) {
      rev = (rev << 1) | (x & 1);
      x >>= 1;
    }
    BIT_REV[i] = rev;
  }
}

const COS_TABLE = new Float32Array(FFT_SIZE / 2);
const SIN_TABLE = new Float32Array(FFT_SIZE / 2);
for (let i = 0; i < FFT_SIZE / 2; i++) {
  const angle = (-2 * Math.PI * i) / FFT_SIZE;
  COS_TABLE[i] = Math.cos(angle);
  SIN_TABLE[i] = Math.sin(angle);
}

/**
 * Iterative in-place radix-2 Cooley-Tukey FFT (1024 points, zero heap allocations per frame).
 */
function fft1024(re: Float32Array, im: Float32Array): void {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = BIT_REV[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let len = 2; len <= FFT_SIZE; len <<= 1) {
    const half = len >> 1;
    const step = FFT_SIZE / len;
    for (let i = 0; i < FFT_SIZE; i += len) {
      for (let j = 0; j < half; j++) {
        const twIdx = j * step;
        const wr = COS_TABLE[twIdx];
        const wi = SIN_TABLE[twIdx];
        const k = i + j + half;
        const tr = wr * re[k] - wi * im[k];
        const ti = wr * im[k] + wi * re[k];
        re[k] = re[i + j] - tr;
        im[k] = im[i + j] - ti;
        re[i + j] += tr;
        im[i + j] += ti;
      }
    }
  }
}

/**
 * Downsamples mono PCM to `targetRate` with simple boxcar anti-alias averaging
 * (clamped to MAX_INTRO_ANALYZE_SEC) so high-frequency energy does not alias into the vocal band.
 */
export function downsampleMonoPcm(
  samples: Float32Array,
  sourceSampleRate: number,
  targetSampleRate: number = TARGET_ANALYSIS_SAMPLE_RATE,
  maxSeconds: number = MAX_INTRO_ANALYZE_SEC,
): { pcm: Float32Array; sampleRate: number } {
  const maxSourceSamples = Math.min(samples.length, Math.floor(sourceSampleRate * maxSeconds));
  if (sourceSampleRate <= targetSampleRate * 1.15) {
    return {
      pcm: samples.subarray(0, maxSourceSamples),
      sampleRate: sourceSampleRate,
    };
  }

  const ratio = sourceSampleRate / targetSampleRate;
  const outLen = Math.max(1, Math.floor(maxSourceSamples / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(maxSourceSamples, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) {
      sum += samples[j];
    }
    out[i] = sum / (end - start);
  }
  return { pcm: out, sampleRate: targetSampleRate };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return -30;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}

export interface AnalyzeIntroPcmOptions {
  trackId?: number;
  mtimeMs?: number;
  firstLyricMs?: number | null;
  durationMs?: number | null;
}

/**
 * Pure TypeScript DSP analyzer for the opening window (up to 45 s) of an incoming track:
 * - 50 ms hopped frames with 1024-point Hann-windowed FFT at ~11025 Hz.
 * - Detects leading silence end (`silenceEndMs`), sustained +6 dB beat/energy drop (`energyDropMs`),
 *   300-3400 Hz vocal-band spectrogram onset (`vocalOnsetMs`), quiet low-vocal pocket,
 *   and fuses with synced lyrics (`firstLyricMs`) when available.
 */
export function analyzeIntroPcm(
  rawMono: Float32Array,
  sourceSampleRate: number,
  options: AnalyzeIntroPcmOptions = {},
): TrackIntroAnalysis {
  const { pcm, sampleRate } = downsampleMonoPcm(rawMono, sourceSampleRate);
  const hopSamples = Math.max(1, Math.round((sampleRate * HOP_MS) / 1000));
  const analyzedDurationMs = Math.round((pcm.length / sampleRate) * 1000);
  const numFrames = Math.max(1, Math.floor(pcm.length / hopSamples));

  const halfFft = FFT_SIZE / 2;
  const binHz = sampleRate / FFT_SIZE;
  const vocalStartBin = Math.max(1, Math.floor(VOCAL_MIN_HZ / binHz));
  const vocalEndBin = Math.min(halfFft, Math.ceil(VOCAL_MAX_HZ / binHz));

  const rmsDbArr = new Float32Array(numFrames);
  const vocalRatioArr = new Float32Array(numFrames);
  const vocalDbArr = new Float32Array(numFrames);
  const vocalFluxArr = new Float32Array(numFrames);

  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const prevMag = new Float32Array(halfFft + 1);

  for (let f = 0; f < numFrames; f++) {
    const start = f * hopSamples;
    let sumSq = 0;
    let count = 0;
    for (let n = 0; n < FFT_SIZE; n++) {
      const idx = start + n;
      const sample = idx < pcm.length ? pcm[idx] : 0;
      if (idx < pcm.length) {
        sumSq += sample * sample;
        count += 1;
      }
      re[n] = sample * HANN_WINDOW[n];
      im[n] = 0;
    }

    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    rmsDbArr[f] = 20 * Math.log10(Math.max(rms, 1e-6));

    fft1024(re, im);

    let totalPow = 0;
    let vocalPow = 0;
    let vocalMagSum = 0;
    let vocalFluxSum = 0;

    for (let k = 1; k <= halfFft; k++) {
      const pow = re[k] * re[k] + im[k] * im[k];
      totalPow += pow;
      const mag = Math.sqrt(pow);
      if (k >= vocalStartBin && k <= vocalEndBin) {
        vocalPow += pow;
        vocalMagSum += mag;
        const diff = mag - prevMag[k];
        if (diff > 0) vocalFluxSum += diff;
      }
      prevMag[k] = mag;
    }

    vocalRatioArr[f] = totalPow > 1e-12 ? vocalPow / totalPow : 0;
    // Normalize vocal band power to approximate dBFS scale
    vocalDbArr[f] = 10 * Math.log10(Math.max(vocalPow / (FFT_SIZE * FFT_SIZE * 0.25), 1e-12));
    vocalFluxArr[f] = vocalMagSum > 1e-6 ? vocalFluxSum / vocalMagSum : 0;
  }

  // 1. silenceEndMs: first sustained 150 ms (3 frames) above -45 dBFS
  let silenceFrame = 0;
  for (let f = 0; f <= numFrames - 3; f++) {
    if (
      rmsDbArr[f] > SILENCE_THRESHOLD_DB &&
      rmsDbArr[f + 1] > SILENCE_THRESHOLD_DB &&
      rmsDbArr[f + 2] > SILENCE_THRESHOLD_DB
    ) {
      silenceFrame = f;
      break;
    }
  }
  const silenceEndMs = silenceFrame * HOP_MS;

  // 2. introFloorDb: 40th percentile of active frames in opening 4 s after silence
  const floorWindowEnd = Math.min(numFrames, silenceFrame + 80); // 4.0 s
  const introActiveDbs: number[] = [];
  for (let f = silenceFrame; f < floorWindowEnd; f++) {
    if (rmsDbArr[f] > SILENCE_THRESHOLD_DB) {
      introActiveDbs.push(rmsDbArr[f]);
    }
  }
  const introFloorDb = Number(
    Math.max(-45, Math.min(-3, percentile(introActiveDbs.length > 0 ? introActiveDbs : [-28], 0.4))).toFixed(2),
  );

  // 3. energyDropMs: first sustained >= +6 dB jump above introFloorDb lasting >= 1.0 s (20 frames)
  let energyDropMs: number | null = null;
  const dropWin = 20; // 1.0 s
  for (let f = silenceFrame + 20; f <= numFrames - dropWin; f++) {
    // Require the onset frame itself to cross +6 dB so lookahead never fires 1 s early
    if (rmsDbArr[f] < introFloorDb + 6.0) continue;
    let sum = 0;
    let strongCount = 0;
    for (let j = 0; j < dropWin; j++) {
      const db = rmsDbArr[f + j];
      sum += db;
      if (db >= introFloorDb + 5.5) strongCount += 1;
    }
    const meanDb = sum / dropWin;
    if (meanDb >= introFloorDb + 6.0 && strongCount >= 16) {
      energyDropMs = f * HOP_MS;
      break;
    }
  }

  // 4. spectralVocalOnsetMs: 300-3400 Hz vocal-band spectrogram onset
  let spectralVocalOnsetMs: number | null = null;

  // Check for immediate hot vocal start right after silence
  const hotWin = Math.min(10, numFrames - silenceFrame);
  if (hotWin >= 4) {
    let hotRatioSum = 0;
    let hotDbSum = 0;
    for (let j = 0; j < hotWin; j++) {
      hotRatioSum += vocalRatioArr[silenceFrame + j];
      hotDbSum += rmsDbArr[silenceFrame + j];
    }
    if (hotRatioSum / hotWin >= 0.55 && hotDbSum / hotWin >= -26) {
      spectralVocalOnsetMs = silenceEndMs;
    }
  }

  if (spectralVocalOnsetMs === null) {
    const baseEnd = Math.min(numFrames, silenceFrame + 50); // first 2.5 s
    const baseVocalDbs: number[] = [];
    const baseVocalRatios: number[] = [];
    for (let f = silenceFrame; f < baseEnd; f++) {
      if (rmsDbArr[f] > SILENCE_THRESHOLD_DB) {
        baseVocalDbs.push(vocalDbArr[f]);
        baseVocalRatios.push(vocalRatioArr[f]);
      }
    }
    const baseVocalDb = percentile(baseVocalDbs.length > 0 ? baseVocalDbs : [-42], 0.35);
    const baseVocalRatio = percentile(baseVocalRatios.length > 0 ? baseVocalRatios : [0.15], 0.35);

    const vocalWin = 9; // 450 ms sustained vocal phrase
    for (let f = silenceFrame + 4; f <= numFrames - vocalWin; f++) {
      let qualifying = 0;
      let fluxPeak = 0;
      let dbJumpFrames = 0;
      for (let j = 0; j < vocalWin; j++) {
        const idx = f + j;
        const db = rmsDbArr[idx];
        const vr = vocalRatioArr[idx];
        const vdb = vocalDbArr[idx];
        if (vocalFluxArr[idx] > fluxPeak) fluxPeak = vocalFluxArr[idx];
        const strongVocalJump = vdb >= baseVocalDb + 5.0;
        const dominantVocalBand = vr >= Math.max(0.5, baseVocalRatio + 0.16) && vdb >= -34;
        if (db > -38 && vr >= 0.38 && (strongVocalJump || dominantVocalBand)) {
          qualifying += 1;
          if (vdb >= baseVocalDb + 6.0) dbJumpFrames += 1;
        }
      }
      if (qualifying >= 7 && (fluxPeak >= 0.05 || dbJumpFrames >= 6)) {
        spectralVocalOnsetMs = f * HOP_MS;
        break;
      }
    }
  }

  // 5. Lyrics fusion (prefer synced firstLyricMs when it precedes or confirms spectralVocalOnsetMs)
  const rawFirstLyric =
    typeof options.firstLyricMs === 'number' &&
    Number.isFinite(options.firstLyricMs) &&
    options.firstLyricMs >= 0
      ? Math.round(options.firstLyricMs)
      : null;

  let vocalOnsetMs: number | null = spectralVocalOnsetMs;
  if (rawFirstLyric !== null) {
    if (spectralVocalOnsetMs === null || rawFirstLyric <= spectralVocalOnsetMs + 1500) {
      vocalOnsetMs = rawFirstLyric;
    } else {
      vocalOnsetMs = Math.min(rawFirstLyric, spectralVocalOnsetMs);
    }
  }

  const boundaryCandidates: number[] = [];
  if (rawFirstLyric !== null) boundaryCandidates.push(rawFirstLyric);
  if (vocalOnsetMs !== null) boundaryCandidates.push(vocalOnsetMs);
  if (energyDropMs !== null) boundaryCandidates.push(energyDropMs);

  const trackLimitMs =
    options.durationMs && options.durationMs > 0
      ? Math.min(options.durationMs, MAX_INTRO_ANALYZE_SEC * 1000)
      : analyzedDurationMs;

  const postMs =
    boundaryCandidates.length > 0
      ? Math.max(silenceEndMs, Math.min(trackLimitMs, Math.round(Math.min(...boundaryCandidates))))
      : Math.min(28_000, Math.max(silenceEndMs, trackLimitMs));

  // 6. Quiet low-vocal pocket inside [silenceEndMs, postMs]
  const postFrame = Math.max(
    silenceFrame + 1,
    Math.min(numFrames, Math.floor(postMs / HOP_MS)),
  );
  const availableFrames = Math.max(1, postFrame - silenceFrame);
  const pocketFrames = Math.min(80, Math.max(1, Math.min(availableFrames, Math.max(20, Math.floor(availableFrames * 0.5)))));

  let bestStartFrame = silenceFrame;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let f = silenceFrame; f <= postFrame - pocketFrames; f++) {
    let scoreSum = 0;
    for (let j = 0; j < pocketFrames; j++) {
      // Lower RMS and lower vocal-band density = cleaner bed for Azelma's voice
      scoreSum += rmsDbArr[f + j] + 20 * vocalRatioArr[f + j];
    }
    const meanScore = scoreSum / pocketFrames;
    if (meanScore < bestScore) {
      bestScore = meanScore;
      bestStartFrame = f;
    }
  }

  const quietPocketStartMs = bestStartFrame * HOP_MS;
  const quietPocketEndMs = Math.min(postMs, (bestStartFrame + pocketFrames) * HOP_MS);

  return {
    trackId: options.trackId ?? 0,
    mtimeMs: options.mtimeMs ?? 0,
    silenceEndMs,
    energyDropMs,
    vocalOnsetMs,
    postMs,
    introFloorDb,
    quietPocketStartMs,
    quietPocketEndMs: Math.max(quietPocketStartMs, quietPocketEndMs),
    analyzerVersion: INTRO_ANALYZER_VERSION,
    analyzedAt: new Date().toISOString(),
  };
}

export function extractFirstSyncedLyricMs(doc: LrcDocument | null): number | null {
  if (!doc || doc.synced === false || doc.lines.length === 0) return null;
  for (const line of doc.lines) {
    if (line.text.trim().length > 0 && Number.isFinite(line.timeMs) && line.timeMs >= 0) {
      return Math.round(line.timeMs);
    }
  }
  return null;
}

export interface IntroAnalysisDeps {
  getCachedAnalysis: (
    trackId: number,
    analyzerVersion?: number,
  ) => Promise<IpcResult<TrackIntroAnalysis | null>>;
  saveCachedAnalysis: (
    payload: Omit<TrackIntroAnalysis, 'analyzedAt'> & { analyzedAt?: string },
  ) => Promise<IpcResult<{ saved: boolean }>>;
  getLyrics?: (trackId: number) => Promise<IpcResult<LrcDocument | null>>;
  decodeAudioData?: (audioBytes: ArrayBuffer) => Promise<AudioBuffer>;
  /**
   * Low-RAM decoder hook: decodes on a short-lived AudioContext, extracts up to 45 s of mono PCM,
   * and immediately closes the AudioContext so Chromium frees decoded PCM immediately.
   */
  decodeMonoPrefix?: (
    audioBytes: ArrayBuffer,
  ) => Promise<{ mono: Float32Array; sampleRate: number; durationMs: number }>;
  fetchBytes?: (url: string, signal?: AbortSignal) => Promise<ArrayBuffer>;
}

/**
 * Downmixes up to the first `MAX_INTRO_ANALYZE_SEC` seconds of an AudioBuffer to mono
 * so the decoded AudioBuffer can be released immediately afterward (flat memory).
 */
export function downmixAudioBufferToMonoPrefix(buffer: AudioBuffer): {
  mono: Float32Array;
  sampleRate: number;
} {
  const sampleRate = buffer.sampleRate;
  const maxFrames = Math.min(buffer.length, Math.floor(sampleRate * MAX_INTRO_ANALYZE_SEC));
  const channels = buffer.numberOfChannels;
  const mono = new Float32Array(maxFrames);

  if (channels <= 1) {
    mono.set(buffer.getChannelData(0).subarray(0, maxFrames));
    return { mono, sampleRate };
  }

  const scale = 1 / channels;
  for (let ch = 0; ch < channels; ch++) {
    const chData = buffer.getChannelData(ch);
    for (let i = 0; i < maxFrames; i++) {
      mono[i] += chData[i] * scale;
    }
  }
  return { mono, sampleRate };
}

/**
 * Analyzes an incoming track's intro on demand (checking SQLite cache first, then decoding
 * via `sfm-media://track/<id>`, fusing synced lyrics, releasing the AudioBuffer immediately,
 * and persisting the compact result to SQLite). Never throws on corrupt/missing media.
 */
export async function analyzeTrackIntroOnDemand(
  track: TrackRecord,
  deps: IntroAnalysisDeps,
  signal?: AbortSignal,
): Promise<{ analysis: TrackIntroAnalysis; cached: boolean } | null> {
  try {
    // 1. Check SQLite cache first (invalidated automatically in Main if mtime_ms changed)
    const cachedRes = await deps.getCachedAnalysis(track.id, INTRO_ANALYZER_VERSION);
    if (
      cachedRes.ok &&
      cachedRes.data &&
      cachedRes.data.mtimeMs === track.mtimeMs &&
      cachedRes.data.analyzerVersion === INTRO_ANALYZER_VERSION
    ) {
      return { analysis: cachedRes.data, cached: true };
    }
    if (signal?.aborted) return null;

    // 2. Fetch audio bytes via sfm-media:// and synced lyrics in parallel
    const fetchBytes =
      deps.fetchBytes ??
      (async (url: string, sig?: AbortSignal) => {
        const res = await fetch(url, { signal: sig });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.arrayBuffer();
      });

    const lyricsPromise =
      deps.getLyrics && track.hasLyrics !== false
        ? deps
            .getLyrics(track.id)
            .then((r) => (r.ok ? extractFirstSyncedLyricMs(r.data) : null))
            .catch(() => null)
        : Promise.resolve<number | null>(null);

    const [audioBytes, firstLyricMs] = await Promise.all([
      fetchBytes(track.audioUrl, signal),
      lyricsPromise,
    ]);
    if (signal?.aborted) return null;

    // 3. Decode (preferring short-lived AudioContext mono extractor), drop AudioBuffer immediately
    let mono: Float32Array;
    let sampleRate: number;
    let decodedDurationMs: number;
    if (deps.decodeMonoPrefix) {
      const extracted = await deps.decodeMonoPrefix(audioBytes);
      mono = extracted.mono;
      sampleRate = extracted.sampleRate;
      decodedDurationMs = extracted.durationMs;
    } else if (deps.decodeAudioData) {
      let decoded: AudioBuffer | null = await deps.decodeAudioData(audioBytes);
      const prefix = downmixAudioBufferToMonoPrefix(decoded);
      mono = prefix.mono;
      sampleRate = prefix.sampleRate;
      decodedDurationMs = Math.round(decoded.duration * 1000);
      decoded = null;
    } else {
      return null;
    }

    if (signal?.aborted) return null;

    const analysis = analyzeIntroPcm(mono, sampleRate, {
      trackId: track.id,
      mtimeMs: track.mtimeMs,
      firstLyricMs,
      durationMs: track.durationMs ?? decodedDurationMs,
    });

    // 4. Persist compact result in SQLite so future transitions hit cache in < 1 ms
    void deps.saveCachedAnalysis(analysis).catch(() => undefined);

    return { analysis, cached: false };
  } catch {
    return null;
  }
}
