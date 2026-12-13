import { describe, expect, it } from 'vitest';
import { FRAME_BUDGET_LIMITS, FrameBudgetMonitor } from '../src/renderer/visuals/frameBudget';

describe('FrameBudgetMonitor — >33 ms for 3 s automatic WebGL fallback (ADR-016)', () => {
  it('stays in webgl mode when rolling frame time remains <= 33 ms', () => {
    const monitor = new FrameBudgetMonitor();
    for (let i = 0; i < 300; i++) {
      monitor.recordFrame(16.6);
    }
    const snap = monitor.getSnapshot();
    expect(snap.mode).toBe('webgl');
    expect(snap.fallbackReason).toBe('none');
    expect(snap.fps).toBeGreaterThanOrEqual(58);
  });

  it('triggers css-fallback after sustained > 33 ms frame times lasting >= 3 s', () => {
    const monitor = new FrameBudgetMonitor();
    // 60 frames at 45 ms = 2700 ms -> still webgl (not yet 3000 ms)
    for (let i = 0; i < 60; i++) {
      monitor.recordFrame(45);
    }
    expect(monitor.getSnapshot().mode).toBe('webgl');

    // 10 more frames at 45 ms (+450 ms => 3150 ms >= 3000 ms) -> automatic fallback
    for (let i = 0; i < 10; i++) {
      monitor.recordFrame(45);
    }
    const snap = monitor.getSnapshot();
    expect(snap.mode).toBe('css-fallback');
    expect(snap.fallbackReason).toBe('frame-budget-exceeded');
    expect(snap.rollingFrameMs).toBeGreaterThan(FRAME_BUDGET_LIMITS.MAX_FRAME_MS);
  });

  it('resets sustained slow timer when frames recover and ignores huge visibility spikes', () => {
    const monitor = new FrameBudgetMonitor();
    // 2 seconds of slow frames
    for (let i = 0; i < 50; i++) {
      monitor.recordFrame(40);
    }
    expect(monitor.getSnapshot().mode).toBe('webgl');
    expect(monitor.getSnapshot().sustainedSlowMs).toBeGreaterThanOrEqual(1900);

    // Recover with fast 16 ms frames -> sustainedSlowMs resets to 0
    for (let i = 0; i < 30; i++) {
      monitor.recordFrame(16);
    }
    expect(monitor.getSnapshot().sustainedSlowMs).toBe(0);
    expect(monitor.getSnapshot().mode).toBe('webgl');

    // Single tab-resume spike of 5000 ms is clamped to 250 ms and must not trigger fallback alone
    monitor.recordFrame(5000);
    expect(monitor.getSnapshot().mode).toBe('webgl');
  });

  it('supports forced fallback reasons for reduced-motion and context loss', () => {
    const m1 = new FrameBudgetMonitor();
    expect(m1.forceFallback('reduced-motion')).toMatchObject({
      mode: 'css-fallback',
      fallbackReason: 'reduced-motion',
    });

    const m2 = new FrameBudgetMonitor();
    expect(m2.forceFallback('webgl-context-lost')).toMatchObject({
      mode: 'css-fallback',
      fallbackReason: 'webgl-context-lost',
    });
  });
});
