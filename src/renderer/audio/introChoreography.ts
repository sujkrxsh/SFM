import type { IntroStrategy, TrackIntroAnalysis } from '../../shared/types';
import { dbToLinearGain } from './playbackFsm';

export interface IntroGainParamLike {
  value: number;
  cancelScheduledValues(cancelTime: number): void;
  setValueAtTime(value: number, startTime: number): void;
  linearRampToValueAtTime(value: number, endTime: number): void;
  setValueCurveAtTime?(values: Float32Array | number[], startTime: number, duration: number): void;
}

export interface IntroPlan {
  strategy: IntroStrategy;
  /** Total continuous smooth fade-in duration in ms (0.001 -> 1.0, typically 6.5 s - 10.0 s). */
  fadeInDurationMs: number;
  /** Delay after track start before Azelma begins speaking (0 for pre-intro-lead). */
  voiceDelayFromTrackStartMs: number;
  /** Delay after Azelma begins speaking before incoming track starts (>0 for pre-intro-lead). */
  trackStartDelayFromVoiceMs: number;
  /** Reference vocal-bed level (-16 dB to -12 dB) used for diagnostics / gentle initial slope shaping. */
  holdBedGainDb: number;
  /** Target release point (ms from track start) where music reaches full presence. */
  postReleaseMs: number;
  /** Retained for fast cancel/restore compatibility (continuous curve needs no separate post-speech jump). */
  swellDurationMs: number;
  /** Effective intro post boundary used for planning. */
  effectivePostMs: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Dynamically tunes the vocal-bed hold ceiling (-12 dB to -16 dB) from the track's intro floor:
 * quieter intros sit higher (-12 dB) so they remain warm and audible during a slow fade-in;
 * louder intros tuck deeper (-16 dB) to keep Azelma crystal clear without double-attenuation.
 */
export function computeDynamicBedGainDb(introFloorDb: number): number {
  // Linear map: -24 dBFS -> -12 dB; -12 dBFS -> -16 dB
  const t = clamp((introFloorDb - -24) / 12, 0, 1);
  return Number((-12 - 4 * t).toFixed(1));
}

/**
 * Builds a deterministic fallback IntroPlan when acoustic analysis is unavailable
 * (e.g. decode failed or cancelled): uses a lush 5.5 s slow bed swell with Azelma entering at 1.2 s.
 */
export function buildDefaultIntroPlan(
  voiceDurationMs: number,
  trackDurationMs?: number | null,
): IntroPlan {
  const safeVoiceMs = Math.max(800, Math.round(voiceDurationMs));
  const maxFadeMs =
    trackDurationMs && trackDurationMs > 0
      ? Math.max(1500, Math.min(10_000, Math.round(trackDurationMs * 0.42)))
      : 10_000;
  // Continuous smooth fade-in spanning ~7.5 s (or safely clamped on short tracks)
  const fadeInDurationMs = Math.min(maxFadeMs, clamp(Math.round(safeVoiceMs + 2800), 6500, 9500));
  const maxVoiceDelayMs =
    trackDurationMs && trackDurationMs > 0
      ? trackDurationMs <= 12_000
        ? 0
        : Math.min(4500, Math.max(0, Math.round(trackDurationMs * 0.18)))
      : 4500;
  const voiceDelayFromTrackStartMs = Math.min(
    maxVoiceDelayMs,
    Math.min(1200, Math.round(fadeInDurationMs * 0.2)),
  );
  const swellDurationMs = trackDurationMs && trackDurationMs < 20_000 ? 1200 : 1500;

  return {
    strategy: 'slow-bed-swell',
    fadeInDurationMs,
    voiceDelayFromTrackStartMs,
    trackStartDelayFromVoiceMs: 0,
    holdBedGainDb: -14,
    postReleaseMs: Math.max(fadeInDurationMs, voiceDelayFromTrackStartMs + safeVoiceMs),
    swellDurationMs,
    effectivePostMs: voiceDelayFromTrackStartMs + safeVoiceMs,
  };
}

/**
 * Computes the optimal slow fade-in + "hit the post" entry choreography from a track's
 * acoustic/lyric `TrackIntroAnalysis` and Azelma's exact pre-rendered WAV `voiceDurationMs`.
 */
export function planIntroChoreography(
  analysis: TrackIntroAnalysis,
  voiceDurationMs: number,
  trackDurationMs?: number | null,
): IntroPlan {
  const safeVoiceMs = Math.max(600, Math.round(voiceDurationMs));
  const effectivePostMs = Math.max(0, Math.round(analysis.postMs));
  const holdBedGainDb = computeDynamicBedGainDb(analysis.introFloorDb);

  // Clamp fade-in & voice entry delay safely on short tracks so outro crossfade never preempts Azelma
  const maxFadeMs =
    trackDurationMs && trackDurationMs > 0
      ? Math.max(1500, Math.min(10_000, Math.round(trackDurationMs * 0.42)))
      : 10_000;
  const maxVoiceDelayMs =
    trackDurationMs && trackDurationMs > 0
      ? trackDurationMs <= 12_000
        ? 0
        : Math.min(4500, Math.max(0, Math.round(trackDurationMs * 0.2)))
      : 4500;
  const swellDurationMs =
    trackDurationMs && trackDurationMs > 0 && trackDurationMs < 20_000 ? 1200 : 1500;

  const noDistinctDropOrVocalIn25s =
    (analysis.energyDropMs === null || analysis.energyDropMs > 25_000) &&
    (analysis.vocalOnsetMs === null || analysis.vocalOnsetMs > 25_000) &&
    effectivePostMs >= 20_000;

  // 1. Hot start (< 2.5 s before vocals/drop): start Azelma first, bloom track continuously near her tail
  if (effectivePostMs < 2500) {
    const overlapMs = Math.round(
      clamp(
        safeVoiceMs * 0.55,
        Math.min(1500, Math.round(safeVoiceMs * 0.7)),
        Math.min(2500, safeVoiceMs),
      ),
    );
    const trackStartDelayFromVoiceMs = Math.max(0, safeVoiceMs - overlapMs);
    const fadeInDurationMs = Math.min(maxFadeMs, Math.round(clamp(overlapMs + 4200, 6500, 8000)));
    return {
      strategy: 'pre-intro-lead',
      fadeInDurationMs,
      voiceDelayFromTrackStartMs: 0,
      trackStartDelayFromVoiceMs,
      holdBedGainDb,
      postReleaseMs: fadeInDurationMs,
      swellDurationMs,
      effectivePostMs,
    };
  }

  // 2. Long ambient/instrumental intro (no distinct drop or vocal onset in first 25 s)
  if (noDistinctDropOrVocalIn25s) {
    const fadeInDurationMs = Math.min(maxFadeMs, clamp(Math.round(safeVoiceMs + 3200), 7500, 10_000));
    const voiceDelayFromTrackStartMs = Math.min(
      maxVoiceDelayMs,
      Math.round(clamp(analysis.silenceEndMs + 1200, 1000, 4200)),
    );
    return {
      strategy: 'slow-bed-swell',
      fadeInDurationMs,
      voiceDelayFromTrackStartMs,
      trackStartDelayFromVoiceMs: 0,
      holdBedGainDb,
      postReleaseMs: fadeInDurationMs,
      swellDurationMs: Math.min(1800, swellDurationMs + 200),
      effectivePostMs,
    };
  }

  // 3. Spacious intro where postMs >= voiceDurationMs + 1400 ms -> classic "hit the post"
  if (effectivePostMs >= safeVoiceMs + 1400) {
    const rawFadeMs = clamp(Math.round(Math.max(effectivePostMs * 0.85, safeVoiceMs + 2600)), 6500, 10_000);
    const fadeInDurationMs = Math.min(maxFadeMs, rawFadeMs);

    // Back-time so Azelma's last word lands ~350 ms before the post, capped to 1.0 s - 4.5 s wait
    const backTimedStart = effectivePostMs - safeVoiceMs - 350;
    let voiceDelayFromTrackStartMs = clamp(backTimedStart, 1000, 4500);

    // Nudge cleanly toward the quietest low-vocal pocket when it still clears the post cleanly
    const pocketStart = clamp(analysis.quietPocketStartMs, 1000, 4500);
    if (
      pocketStart + safeVoiceMs <= effectivePostMs - 250 &&
      Math.abs(pocketStart - voiceDelayFromTrackStartMs) <= 1800
    ) {
      voiceDelayFromTrackStartMs = pocketStart;
    }

    // Never start before leading silence finishes (unless silence itself exceeds 4.5 s)
    voiceDelayFromTrackStartMs = Math.min(
      maxVoiceDelayMs,
      Math.round(
        clamp(Math.max(voiceDelayFromTrackStartMs, Math.min(analysis.silenceEndMs + 400, 4500)), 1000, 4500),
      ),
    );

    const postReleaseMs = Math.min(effectivePostMs, voiceDelayFromTrackStartMs + safeVoiceMs);
    return {
      strategy: 'hit-the-post',
      fadeInDurationMs,
      voiceDelayFromTrackStartMs,
      trackStartDelayFromVoiceMs: 0,
      holdBedGainDb,
      postReleaseMs,
      swellDurationMs,
      effectivePostMs,
    };
  }

  // 4. Medium tight intro (2.5 s <= postMs < voiceDurationMs + 1400 ms):
  // Lead slightly with Azelma so her tail lands smoothly along the continuous rising curve
  const targetOverlapMs = Math.round(
    clamp(effectivePostMs - 350, Math.min(1500, safeVoiceMs), safeVoiceMs),
  );
  const trackStartDelayFromVoiceMs = Math.max(0, safeVoiceMs - targetOverlapMs);
  const fadeInDurationMs = Math.min(maxFadeMs, Math.round(clamp(effectivePostMs + 3200, 6500, 8500)));
  return {
    strategy: 'pre-intro-lead',
    fadeInDurationMs,
    voiceDelayFromTrackStartMs: 0,
    trackStartDelayFromVoiceMs,
    holdBedGainDb,
    postReleaseMs: fadeInDurationMs,
    swellDurationMs,
    effectivePostMs,
  };
}

/**
 * Generates a single strictly monotonic smooth ease-in / S-curve from `startLinear` (0.001)
 * all the way to `1.0` (0 dB). Its gentle lower-to-mid slope keeps music tucked naturally beneath
 * Azelma's voice while rising seamlessly into full presence with ZERO flat plateau or step jump
 * when speech finishes.
 */
export function buildSmoothIntroCurve(
  steps = 64,
  startLinear = 0.001,
  targetLinear = 1.0,
): Float32Array {
  const n = Math.max(8, Math.round(steps));
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    // Smooth cubic ease-in-out weighted gently downward in the first half so speech sits clearly:
    // blends smoothstep (3t^2 - 2t^3) with gentle cubic ease-in (t^2.1)
    const smoothstep = t * t * (3 - 2 * t);
    const gentleLow = Math.pow(t, 2.15);
    const shaped = 0.45 * smoothstep + 0.55 * gentleLow;
    curve[i] = startLinear + (targetLinear - startLinear) * shaped;
  }
  curve[0] = startLinear;
  curve[n - 1] = targetLinear;
  return curve;
}

/**
 * Schedules a single continuous curved fade-in from near-silence (`0.001`) smoothly all the way
 * to full `0 dB` (`1.0`) over `fadeInSec` (typically 6.5 s - 10.0 s). Because the deck glides
 * continuously to `1.0`, there is NEVER an abrupt volume jump or duck release when Azelma finishes.
 */
export function scheduleContinuousCurvedFadeIn(
  gainParam: IntroGainParamLike,
  nowSec: number,
  fadeInSec: number,
  startLinear = 0.001,
): Float32Array {
  const dur = Math.max(0.5, fadeInSec);
  const clampedStart = clamp(startLinear, 0.001, 0.99);
  const curve = buildSmoothIntroCurve(64, clampedStart, 1.0);

  gainParam.cancelScheduledValues(nowSec);
  gainParam.setValueAtTime(clampedStart, nowSec);

  if (typeof gainParam.setValueCurveAtTime === 'function') {
    gainParam.setValueCurveAtTime(curve, nowSec, dur);
  } else {
    gainParam.linearRampToValueAtTime(1.0, nowSec + dur);
  }
  return curve;
}

/**
 * Retained compatibility helper: Stage 1 coordinated bed fade-in (0.001 -> dynamic vocal bed).
 */
export function scheduleCoordinatedBedFadeIn(
  gainParam: IntroGainParamLike,
  nowSec: number,
  fadeInSec: number,
  holdBedGainDb: number,
): number {
  const bedLinear = clamp(dbToLinearGain(holdBedGainDb), 0.05, 0.5);
  const startLinear = 0.001;
  const dur = Math.max(0.25, fadeInSec);

  gainParam.cancelScheduledValues(nowSec);
  gainParam.setValueAtTime(startLinear, nowSec);

  if (typeof gainParam.setValueCurveAtTime === 'function') {
    const curve = buildSmoothIntroCurve(64, startLinear, bedLinear);
    gainParam.setValueCurveAtTime(curve, nowSec, dur);
  } else {
    gainParam.linearRampToValueAtTime(bedLinear, nowSec + dur);
  }
  return bedLinear;
}

/**
 * Stage 2 coordinated post-speech swell: smoothly opens the deck from its current vocal-bed gain
 * up to full 0 dB (1.0) using a cosine S-curve over 1.2 s - 1.8 s (or fast 0.3 s restore on skip).
 */
export function schedulePostSpeechSwell(
  gainParam: IntroGainParamLike,
  nowSec: number,
  swellSec: number,
): void {
  const current = clamp(gainParam.value, 0.001, 1.0);
  const dur = Math.max(0.12, swellSec);

  gainParam.cancelScheduledValues(nowSec);
  gainParam.setValueAtTime(current, nowSec);

  if (typeof gainParam.setValueCurveAtTime === 'function') {
    const steps = 48;
    const curve = new Float32Array(steps);
    for (let i = 0; i < steps; i++) {
      const t = i / (steps - 1);
      const ease = 0.5 - 0.5 * Math.cos(t * Math.PI);
      curve[i] = current + (1.0 - current) * ease;
    }
    gainParam.setValueCurveAtTime(curve, nowSec, dur);
  } else {
    gainParam.linearRampToValueAtTime(1.0, nowSec + dur);
  }
}
