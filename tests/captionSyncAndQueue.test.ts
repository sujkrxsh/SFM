import { describe, expect, it } from 'vitest';
import {
  findActiveSpeechCueIndex,
  getTotalSpeechDurationMs,
  MOCK_AZELMA_CUES,
  reorderQueue,
} from '../src/renderer/audio/captionSync';

describe('captionSync & queue reordering', () => {
  it('aligns DJ speech cue transitions accurately within <= 50 ms tolerance', () => {
    expect(getTotalSpeechDurationMs(MOCK_AZELMA_CUES)).toBe(6800);

    // Before start
    expect(findActiveSpeechCueIndex(MOCK_AZELMA_CUES, -10)).toBe(-1);

    // Cue 0: [0, 2200)
    expect(findActiveSpeechCueIndex(MOCK_AZELMA_CUES, 0)).toBe(0);
    expect(findActiveSpeechCueIndex(MOCK_AZELMA_CUES, 2170)).toBe(0);

    // Boundary transition at 2200 ms (+/- 30 ms well within <= 50 ms spec tolerance)
    expect(findActiveSpeechCueIndex(MOCK_AZELMA_CUES, 2200)).toBe(1);
    expect(findActiveSpeechCueIndex(MOCK_AZELMA_CUES, 2230)).toBe(1);
    expect(findActiveSpeechCueIndex(MOCK_AZELMA_CUES, 4560)).toBe(1);

    // Cue 2: [4600, 6800)
    expect(findActiveSpeechCueIndex(MOCK_AZELMA_CUES, 4600)).toBe(2);
    expect(findActiveSpeechCueIndex(MOCK_AZELMA_CUES, 6760)).toBe(2);

    // After end
    expect(findActiveSpeechCueIndex(MOCK_AZELMA_CUES, 6800)).toBe(-1);
  });

  it('reorders queue items while preserving active track index accurately', () => {
    const base = ['T0', 'T1', 'T2', 'T3'];

    // Move active track T1 (idx 1) to idx 3
    const r1 = reorderQueue(base, 1, 1, 3);
    expect(r1.queue).toEqual(['T0', 'T2', 'T3', 'T1']);
    expect(r1.activeIndex).toBe(3);

    // Move track T0 (before active idx 2) to after active (idx 3) -> active shifts left to 1
    const r2 = reorderQueue(base, 2, 0, 3);
    expect(r2.queue).toEqual(['T1', 'T2', 'T3', 'T0']);
    expect(r2.activeIndex).toBe(1);

    // Move track T3 (after active idx 1) to before active (idx 0) -> active shifts right to 2
    const r3 = reorderQueue(base, 1, 3, 0);
    expect(r3.queue).toEqual(['T3', 'T0', 'T1', 'T2']);
    expect(r3.activeIndex).toBe(2);

    // Out-of-bounds no-op
    const r4 = reorderQueue(base, 1, -1, 2);
    expect(r4).toEqual({ queue: base, activeIndex: 1 });
  });
});
