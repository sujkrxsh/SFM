import type { LrcLine, LrcWord } from '../../shared/types';

/** Instrumental interlude indicator appears for gaps strictly > 6 s. */
export const INTERLUDE_MIN_GAP_MS = 6000;
/** Manual wheel/touch scroll yields auto-centering for 2.5 s before re-centering. */
export const MANUAL_SCROLL_YIELD_MS = 2500;
/** Speech <-> Lyrics crossfade transition duration. */
export const LANE_CROSSFADE_MS = 280;

export type LaneDisplayMode = 'speech' | 'lyrics';

export interface ActiveInterlude {
  afterLineIdx: number; // -1 means intro interlude before line 0
  startMs: number;
  endMs: number;
}

export interface WordProgressResult {
  progress: number; // 0..1
  state: 'upcoming' | 'active' | 'sung';
}

export interface LaneTransitionResult {
  mode: LaneDisplayMode;
  shouldCrossfade: boolean;
  shouldSnapLyrics: boolean;
  crossfadeMs: number;
}

/**
 * Pure binary search for active lyric line index at `currentTimeMs`.
 * Returns -1 before the first timestamp or when `lines` is empty.
 */
export function findActiveLrcLine(lines: readonly LrcLine[], currentTimeMs: number): number {
  if (lines.length === 0 || currentTimeMs < lines[0].timeMs) return -1;
  let low = 0;
  let high = lines.length - 1;
  let ans = 0;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (lines[mid].timeMs <= currentTimeMs) {
      ans = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return ans;
}

/**
 * Computes the effective end timestamp of a lyric line (exact last word endMs if word-synced,
 * or conservative text-length estimate bounded by nextLine.timeMs).
 */
export function getLyricLineEndMs(line: LrcLine, nextLine: LrcLine | null): number {
  if (line.words && line.words.length > 0) {
    const lastEnd = line.words[line.words.length - 1].endMs;
    if (nextLine) {
      return Math.min(nextLine.timeMs, Math.max(line.timeMs, lastEnd));
    }
    return Math.max(line.timeMs, lastEnd);
  }
  const est = Math.max(2200, Math.min(4800, line.text.length * 85));
  if (nextLine) {
    return Math.min(nextLine.timeMs, line.timeMs + est);
  }
  return line.timeMs + est;
}

/**
 * Detects an active instrumental break (`> 6 s` gap) either during a long song intro
 * before line 0 or between the end of the current lyric line and the next line.
 */
export function detectActiveInterlude(
  lines: readonly LrcLine[],
  activeLrcIdx: number,
  currentTimeMs: number,
  isSpeaking: boolean,
): ActiveInterlude | null {
  if (isSpeaking || lines.length === 0) return null;

  const first = lines[0];
  if (first.timeMs > INTERLUDE_MIN_GAP_MS && currentTimeMs < first.timeMs) {
    return { afterLineIdx: -1, startMs: 0, endMs: first.timeMs };
  }

  if (activeLrcIdx >= 0 && activeLrcIdx + 1 < lines.length) {
    const cur = lines[activeLrcIdx];
    const next = lines[activeLrcIdx + 1];
    const curEnd = getLyricLineEndMs(cur, next);
    if (next.timeMs - curEnd > INTERLUDE_MIN_GAP_MS && currentTimeMs >= curEnd && currentTimeMs < next.timeMs) {
      return { afterLineIdx: activeLrcIdx, startMs: curEnd, endMs: next.timeMs };
    }
  }

  return null;
}

/**
 * Computes deterministic, flicker-free per-word karaoke progress (`0..1`) and state.
 */
export function computeWordProgress(
  word: LrcWord,
  liveMs: number,
  isCurrentLine: boolean,
  isLinePast: boolean,
): WordProgressResult {
  if (!isCurrentLine) {
    const sung = isLinePast || liveMs >= word.endMs;
    return { progress: sung ? 1 : 0, state: sung ? 'sung' : 'upcoming' };
  }

  if (liveMs >= word.endMs) {
    return { progress: 1, state: 'sung' };
  }
  if (liveMs <= word.startMs) {
    return { progress: 0, state: 'upcoming' };
  }
  const dur = Math.max(32, word.endMs - word.startMs);
  const progress = Math.min(1, Math.max(0, (liveMs - word.startMs) / dur));
  return { progress, state: 'active' };
}

/**
 * Resolves speech <-> lyrics lane transition metadata so crossfades are deterministic
 * (`280 ms` opacity + `8 px` settle) and `speech -> lyrics` snaps immediately to the active line.
 */
export function resolveLaneTransition(
  prevMode: LaneDisplayMode | null,
  nextMode: LaneDisplayMode,
): LaneTransitionResult {
  if (prevMode === null || prevMode === nextMode) {
    return {
      mode: nextMode,
      shouldCrossfade: false,
      shouldSnapLyrics: false,
      crossfadeMs: LANE_CROSSFADE_MS,
    };
  }
  return {
    mode: nextMode,
    shouldCrossfade: true,
    shouldSnapLyrics: prevMode === 'speech' && nextMode === 'lyrics',
    crossfadeMs: LANE_CROSSFADE_MS,
  };
}

/**
 * Decides whether the lyrics scroll controller should immediately snap to the target line
 * (track change, manual seek/scrub, `speech -> lyrics` transition, or reduced motion)
 * versus gliding smoothly with spring damping between consecutive playback lines.
 */
export function shouldSnapLyricsScroll(input: {
  trackChanged: boolean;
  fromSpeech: boolean;
  prevIdx: number;
  nextIdx: number;
  timeJumpMs: number;
  userClickedSeek: boolean;
  reducedMotion: boolean;
}): boolean {
  if (input.reducedMotion || input.trackChanged || input.fromSpeech || input.userClickedSeek) {
    return true;
  }
  if (Math.abs(input.timeJumpMs) > 1500) {
    return true;
  }
  if (input.prevIdx < 0) {
    return true;
  }
  // Consecutive natural advance (prevIdx -> prevIdx + 1) glides smoothly; larger jumps snap
  const idxDelta = input.nextIdx - input.prevIdx;
  return idxDelta < 0 || idxDelta > 1;
}

/**
 * Deterministic critically-damped spring scroll controller for the lyrics container.
 * Replaces competing `scrollIntoView({ behavior: 'smooth' })` calls with:
 * - Instant snap on track change / seek / speech->lyrics
 * - Smooth spring glide during consecutive line progression
 * - Clean 2.5 s manual-scroll yield without fighting user wheel/touch scrolling
 */
export class SpringScrollController {
  private position = 0;
  private velocity = 0;
  private target = 0;
  private animating = false;
  private manualYieldUntilMs = 0;

  constructor(
    private readonly stiffness = 150,
    private readonly damping = 24.5,
  ) {}

  getPosition(): number {
    return this.position;
  }

  getTarget(): number {
    return this.target;
  }

  isAnimating(): boolean {
    return this.animating;
  }

  isUserYielding(nowMs: number): boolean {
    return nowMs < this.manualYieldUntilMs;
  }

  getManualYieldRemainingMs(nowMs: number): number {
    return Math.max(0, this.manualYieldUntilMs - nowMs);
  }

  onUserScroll(currentScrollTop: number, nowMs: number, yieldMs = MANUAL_SCROLL_YIELD_MS): void {
    this.position = currentScrollTop;
    this.velocity = 0;
    this.animating = false;
    this.manualYieldUntilMs = nowMs + yieldMs;
  }

  clearUserYield(): void {
    this.manualYieldUntilMs = 0;
  }

  snapTo(targetScrollTop: number): number {
    const clamped = Math.max(0, targetScrollTop);
    this.position = clamped;
    this.target = clamped;
    this.velocity = 0;
    this.animating = false;
    return clamped;
  }

  setTarget(targetScrollTop: number, currentScrollTop: number, nowMs: number): void {
    const clamped = Math.max(0, targetScrollTop);
    this.target = clamped;
    if (this.isUserYielding(nowMs)) {
      this.position = currentScrollTop;
      this.velocity = 0;
      this.animating = false;
      return;
    }
    if (!this.animating) {
      this.position = currentScrollTop;
    }
    if (Math.abs(this.target - this.position) < 0.5) {
      this.position = this.target;
      this.velocity = 0;
      this.animating = false;
    } else {
      this.animating = true;
    }
  }

  /**
   * Advances the spring integrator by `dtMs` (clamped <= 32 ms for frame-drop stability).
   * Returns the new scrollTop position, or `null` if currently yielded to manual user scroll.
   */
  step(dtMs: number, nowMs: number, currentScrollTop?: number): number | null {
    if (this.isUserYielding(nowMs)) {
      if (currentScrollTop !== undefined) {
        this.position = currentScrollTop;
      }
      this.velocity = 0;
      this.animating = false;
      return null;
    }

    if (!this.animating) {
      if (Math.abs(this.target - this.position) >= 0.5) {
        this.animating = true;
      } else {
        return this.position;
      }
    }

    const dt = Math.min(32, Math.max(1, dtMs)) / 1000;
    const displacement = this.position - this.target;
    const accel = -this.stiffness * displacement - this.damping * this.velocity;
    this.velocity += accel * dt;
    this.position += this.velocity * dt;

    if (this.position < 0) {
      this.position = 0;
      this.velocity = 0;
    }

    if (Math.abs(this.target - this.position) < 0.45 && Math.abs(this.velocity) < 1.0) {
      this.position = this.target;
      this.velocity = 0;
      this.animating = false;
    }

    return this.position;
  }
}
