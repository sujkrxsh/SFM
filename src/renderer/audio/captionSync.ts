export interface SpeechCue {
  startMs: number;
  endMs: number;
  text: string;
}

export const MOCK_HOST_CUES: readonly SpeechCue[] = [
  {
    startMs: 0,
    endMs: 2200,
    text: 'You are tuned to SFM, curated locally from your own music collection.',
  },
  {
    startMs: 2200,
    endMs: 4600,
    text: 'Every track, mix, and transition stays completely private on your device.',
  },
  {
    startMs: 4600,
    endMs: 6800,
    text: 'Easing right into the next song on SFM.',
  },
];

export const MOCK_AZELMA_CUES = MOCK_HOST_CUES;

/**
 * Returns the index of the active DJ speech cue for a given playback clock offset in ms,
 * or -1 if outside the active cue spans. Designed for <= 50 ms clock alignment.
 */
export function findActiveSpeechCueIndex(cues: readonly SpeechCue[], elapsedMs: number): number {
  if (cues.length === 0 || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return -1;
  }
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (elapsedMs >= cue.startMs && elapsedMs < cue.endMs) {
      return i;
    }
  }
  return -1;
}

export function getTotalSpeechDurationMs(cues: readonly SpeechCue[]): number {
  if (cues.length === 0) return 0;
  return cues.reduce((maxEnd, c) => Math.max(maxEnd, c.endMs), 0);
}

/**
 * Pure queue reorder helper preserving the currently playing track index accurately.
 */
export function reorderQueue<T>(
  queue: readonly T[],
  activeIndex: number,
  fromIndex: number,
  toIndex: number,
): { queue: T[]; activeIndex: number } {
  if (
    fromIndex < 0 ||
    fromIndex >= queue.length ||
    toIndex < 0 ||
    toIndex >= queue.length ||
    fromIndex === toIndex
  ) {
    return { queue: [...queue], activeIndex };
  }

  const next = [...queue];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);

  let nextActive = activeIndex;
  if (activeIndex === fromIndex) {
    nextActive = toIndex;
  } else if (fromIndex < activeIndex && toIndex >= activeIndex) {
    nextActive = activeIndex - 1;
  } else if (fromIndex > activeIndex && toIndex <= activeIndex) {
    nextActive = activeIndex + 1;
  }

  return { queue: next, activeIndex: nextActive };
}
