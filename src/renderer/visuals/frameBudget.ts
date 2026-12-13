export type BackdropRenderMode = 'webgl' | 'css-fallback';

export type FallbackReason =
  | 'none'
  | 'reduced-motion'
  | 'webgl-unavailable'
  | 'webgl-context-lost'
  | 'frame-budget-exceeded';

export interface FrameBudgetSnapshot {
  mode: BackdropRenderMode;
  fallbackReason: FallbackReason;
  rollingFrameMs: number;
  fps: number;
  sustainedSlowMs: number;
}

export const FRAME_BUDGET_LIMITS = {
  MAX_FRAME_MS: 33, // > 33 ms (~< 30 fps)
  SUSTAINED_MS: 3000, // for 3 continuous seconds
  WINDOW_SIZE: 24,
} as const;

/**
 * Pure frame-time monitor enforcing ADR-016 / UI_UX_SPEC.md:
 * Automatically triggers CSS fallback if rolling average frame time exceeds 33 ms for 3 s.
 */
export class FrameBudgetMonitor {
  private readonly samples: number[] = [];
  private sustainedSlowMs = 0;
  private mode: BackdropRenderMode = 'webgl';
  private fallbackReason: FallbackReason = 'none';

  constructor(
    private readonly maxFrameMs: number = FRAME_BUDGET_LIMITS.MAX_FRAME_MS,
    private readonly sustainedLimitMs: number = FRAME_BUDGET_LIMITS.SUSTAINED_MS,
    private readonly windowSize: number = FRAME_BUDGET_LIMITS.WINDOW_SIZE,
  ) {}

  forceFallback(reason: Exclude<FallbackReason, 'none'>): FrameBudgetSnapshot {
    this.mode = 'css-fallback';
    this.fallbackReason = reason;
    return this.getSnapshot();
  }

  /**
   * Records one rendered frame delta in milliseconds.
   * Large deltas from tab backgrounding/resume (> 250 ms) are clamped so visibility resume
   * does not falsely trip the GPU performance fallback.
   */
  recordFrame(deltaMs: number): FrameBudgetSnapshot {
    if (this.mode === 'css-fallback') {
      return this.getSnapshot();
    }
    if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
      return this.getSnapshot();
    }

    const clampedDelta = Math.min(deltaMs, 250);
    this.samples.push(clampedDelta);
    if (this.samples.length > this.windowSize) {
      this.samples.shift();
    }

    const avgMs = this.getRollingFrameMs();
    if (avgMs > this.maxFrameMs) {
      this.sustainedSlowMs += clampedDelta;
      if (this.sustainedSlowMs >= this.sustainedLimitMs) {
        this.mode = 'css-fallback';
        this.fallbackReason = 'frame-budget-exceeded';
      }
    } else {
      this.sustainedSlowMs = 0;
    }

    return this.getSnapshot();
  }

  getRollingFrameMs(): number {
    if (this.samples.length === 0) return 16.67;
    const sum = this.samples.reduce((acc, v) => acc + v, 0);
    return Number((sum / this.samples.length).toFixed(1));
  }

  getSnapshot(): FrameBudgetSnapshot {
    const rollingFrameMs = this.getRollingFrameMs();
    const fps = rollingFrameMs > 0 ? Math.min(240, Math.round(1000 / rollingFrameMs)) : 60;
    return {
      mode: this.mode,
      fallbackReason: this.fallbackReason,
      rollingFrameMs,
      fps,
      sustainedSlowMs: Math.round(this.sustainedSlowMs),
    };
  }
}
