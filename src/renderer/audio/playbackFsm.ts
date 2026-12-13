export type DeckId = 'A' | 'B';

export type DeckState =
  | 'EMPTY'
  | 'LOADING'
  | 'READY'
  | 'PLAYING'
  | 'PAUSED'
  | 'FADING_OUT'
  | 'ENDED'
  | 'ERROR';

export interface DeckSlot {
  state: DeckState;
  trackId: number | null;
}

export interface PlaybackCoordinatorState {
  activeDeck: DeckId;
  decks: Record<DeckId, DeckSlot>;
  stopping: boolean;
}

export type PlaybackEvent =
  | { type: 'LOAD_TRACK'; deck: DeckId; trackId: number }
  | { type: 'CAN_PLAY'; deck: DeckId }
  | { type: 'MEDIA_ERROR'; deck: DeckId }
  | { type: 'PLAY'; deck: DeckId }
  | { type: 'PAUSE' }
  | { type: 'RESUME' }
  | { type: 'START_CROSSFADE'; fromDeck: DeckId; toDeck: DeckId }
  | { type: 'DJ_SHIFT_FADE'; fromDeck: DeckId; toDeck: DeckId }
  | { type: 'FADE_COMPLETE'; deck: DeckId }
  | { type: 'TRACK_ENDED'; deck: DeckId }
  | { type: 'STOP' }
  | { type: 'APP_SHUTDOWN' };

export type BroadcastPhase =
  | 'IDLE'
  | 'PLANNING'
  | 'TTS_PENDING'
  | 'READY'
  | 'DJ_SPEAKING'
  | 'SHIFT_REQUESTED'
  | 'ERROR_RECOVERABLE';

export interface BroadcastFsmState {
  phase: BroadcastPhase;
  requestId: number;
  isDucked: boolean;
  lastError: string | null;
}

export type BroadcastEvent =
  | { type: 'SEED_STARTED' }
  | { type: 'DJ_PRESSED' }
  | { type: 'PLAN_VALID'; requestId: number }
  | { type: 'PLAN_FAILED_OR_TIMEOUT'; requestId: number; reason: string }
  | { type: 'TTS_READY'; requestId: number }
  | { type: 'VOICE_CUE_TRIGGER'; requestId: number }
  | { type: 'TTS_FAILED_OR_SKIPPED'; requestId: number }
  | { type: 'VOICE_ENDED'; requestId: number }
  | { type: 'VOICE_ERROR'; requestId: number; reason: string };

export const AUDIO_DEFAULTS = {
  CROSSFADE_SEC: 4.0,
  CROSSFADE_MAX_TRACK_RATIO: 0.25,
  DUCK_DB: -14,
  DUCK_ATTACK_SEC: 0.18,
  DUCK_RELEASE_SEC: 0.3,
  DJ_MUSIC_FADE_SEC: 4.0,
  DJ_MOOD_FADE_SEC: 4.5,
  DJ_TRACK_FADE_IN_SEC: 1.2,
  DJ_VOICE_FADE_SEC: 0.2,
  PEAK_CEILING_LINEAR: 1.0, // <= 0 dBFS
} as const;

export function otherDeck(deck: DeckId): DeckId {
  return deck === 'A' ? 'B' : 'A';
}

export function createInitialPlaybackState(): PlaybackCoordinatorState {
  return {
    activeDeck: 'A',
    decks: {
      A: { state: 'EMPTY', trackId: null },
      B: { state: 'EMPTY', trackId: null },
    },
    stopping: false,
  };
}

export function createInitialBroadcastState(): BroadcastFsmState {
  return {
    phase: 'IDLE',
    requestId: 0,
    isDucked: false,
    lastError: null,
  };
}

export function reducePlaybackState(
  prev: PlaybackCoordinatorState,
  event: PlaybackEvent,
): PlaybackCoordinatorState {
  if (event.type === 'APP_SHUTDOWN') {
    return {
      activeDeck: prev.activeDeck,
      decks: {
        A: { state: 'EMPTY', trackId: null },
        B: { state: 'EMPTY', trackId: null },
      },
      stopping: true,
    };
  }

  if (prev.stopping) {
    return prev;
  }

  switch (event.type) {
    case 'LOAD_TRACK': {
      return {
        ...prev,
        decks: {
          ...prev.decks,
          [event.deck]: { state: 'LOADING', trackId: event.trackId },
        },
      };
    }

    case 'CAN_PLAY': {
      const slot = prev.decks[event.deck];
      if (slot.state !== 'LOADING') return prev;
      return {
        ...prev,
        decks: {
          ...prev.decks,
          [event.deck]: { ...slot, state: 'READY' },
        },
      };
    }

    case 'MEDIA_ERROR': {
      const slot = prev.decks[event.deck];
      return {
        ...prev,
        decks: {
          ...prev.decks,
          [event.deck]: { ...slot, state: 'ERROR' },
        },
      };
    }

    case 'PLAY': {
      const slot = prev.decks[event.deck];
      if (slot.trackId === null) return prev;
      return {
        ...prev,
        activeDeck: event.deck,
        decks: {
          ...prev.decks,
          [event.deck]: { ...slot, state: 'PLAYING' },
        },
      };
    }

    case 'PAUSE': {
      const nextDecks: Record<DeckId, DeckSlot> = {
        A:
          prev.decks.A.state === 'PLAYING' || prev.decks.A.state === 'FADING_OUT'
            ? { ...prev.decks.A, state: 'PAUSED' }
            : prev.decks.A,
        B:
          prev.decks.B.state === 'PLAYING' || prev.decks.B.state === 'FADING_OUT'
            ? { ...prev.decks.B, state: 'PAUSED' }
            : prev.decks.B,
      };
      return { ...prev, decks: nextDecks };
    }

    case 'RESUME': {
      const active = prev.decks[prev.activeDeck];
      if (active.state !== 'PAUSED') return prev;
      return {
        ...prev,
        decks: {
          ...prev.decks,
          [prev.activeDeck]: { ...active, state: 'PLAYING' },
        },
      };
    }

    case 'START_CROSSFADE':
    case 'DJ_SHIFT_FADE': {
      const outgoing = prev.decks[event.fromDeck];
      const incoming = prev.decks[event.toDeck];
      if (incoming.trackId === null) return prev;
      return {
        ...prev,
        activeDeck: event.toDeck,
        decks: {
          ...prev.decks,
          [event.fromDeck]:
            outgoing.trackId !== null ? { ...outgoing, state: 'FADING_OUT' } : outgoing,
          [event.toDeck]: { ...incoming, state: 'PLAYING' },
        },
      };
    }

    case 'FADE_COMPLETE': {
      return {
        ...prev,
        decks: {
          ...prev.decks,
          [event.deck]: { state: 'ENDED', trackId: prev.decks[event.deck].trackId },
        },
      };
    }

    case 'TRACK_ENDED': {
      return {
        ...prev,
        decks: {
          ...prev.decks,
          [event.deck]: { ...prev.decks[event.deck], state: 'ENDED' },
        },
      };
    }

    case 'STOP': {
      return {
        ...prev,
        decks: {
          A: { state: 'EMPTY', trackId: null },
          B: { state: 'EMPTY', trackId: null },
        },
      };
    }
  }
}

export function reduceBroadcastState(
  prev: BroadcastFsmState,
  event: BroadcastEvent,
): BroadcastFsmState {
  switch (event.type) {
    case 'SEED_STARTED': {
      return {
        phase: 'PLANNING',
        requestId: prev.requestId + 1,
        isDucked: false,
        lastError: null,
      };
    }

    case 'DJ_PRESSED': {
      // ADR-012: Immediate interrupt — increment requestId and guarantee duck restore
      return {
        phase: 'SHIFT_REQUESTED',
        requestId: prev.requestId + 1,
        isDucked: false,
        lastError: null,
      };
    }

    case 'PLAN_VALID': {
      if (event.requestId !== prev.requestId) return prev;
      if (prev.phase !== 'PLANNING' && prev.phase !== 'SHIFT_REQUESTED') return prev;
      return {
        ...prev,
        phase: 'TTS_PENDING',
        lastError: null,
      };
    }

    case 'PLAN_FAILED_OR_TIMEOUT': {
      if (event.requestId !== prev.requestId) return prev;
      return {
        ...prev,
        phase: 'ERROR_RECOVERABLE',
        isDucked: false,
        lastError: event.reason,
      };
    }

    case 'TTS_READY': {
      if (event.requestId !== prev.requestId) return prev;
      if (prev.phase !== 'TTS_PENDING') return prev;
      return {
        ...prev,
        phase: 'READY',
      };
    }

    case 'VOICE_CUE_TRIGGER': {
      if (event.requestId !== prev.requestId) return prev;
      if (prev.phase !== 'READY' && prev.phase !== 'TTS_PENDING') return prev;
      return {
        ...prev,
        phase: 'DJ_SPEAKING',
        isDucked: true,
      };
    }

    case 'TTS_FAILED_OR_SKIPPED': {
      if (event.requestId !== prev.requestId) return prev;
      return {
        ...prev,
        phase: 'IDLE',
        isDucked: false,
      };
    }

    case 'VOICE_ENDED': {
      if (event.requestId !== prev.requestId) return prev;
      return {
        ...prev,
        phase: 'IDLE',
        isDucked: false,
      };
    }

    case 'VOICE_ERROR': {
      if (event.requestId !== prev.requestId) return prev;
      // Guaranteed duck restore on error
      return {
        ...prev,
        phase: 'ERROR_RECOVERABLE',
        isDucked: false,
        lastError: event.reason,
      };
    }
  }
}

/**
 * ADR-012: Default 4 s equal-power crossfade, clamped to <= 25% of the shorter track.
 */
export function clampCrossfadeSeconds(
  requestedSec: number,
  outgoingDurationSec: number | null,
  incomingDurationSec: number | null,
): number {
  if (!Number.isFinite(requestedSec) || requestedSec <= 0) return 0;

  const validDurations = [outgoingDurationSec, incomingDurationSec].filter(
    (d): d is number => typeof d === 'number' && Number.isFinite(d) && d > 0,
  );
  if (validDurations.length === 0) return requestedSec;

  const shortest = Math.min(...validDurations);
  const maxAllowed = shortest * AUDIO_DEFAULTS.CROSSFADE_MAX_TRACK_RATIO;
  return Math.max(0, Math.min(requestedSec, maxAllowed));
}

/**
 * Generates equal-power fade-out (cos) and fade-in (sin) curves normalized <= 1.0 (<= 0 dBFS).
 */
export function buildEqualPowerCurves(steps = 64): {
  fadeOut: Float32Array;
  fadeIn: Float32Array;
} {
  const n = Math.max(2, steps);
  const fadeOut = new Float32Array(n);
  const fadeIn = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    fadeOut[i] = Math.cos((t * Math.PI) / 2);
    fadeIn[i] = Math.sin((t * Math.PI) / 2);
  }
  // Ensure clean endpoints
  fadeOut[0] = 1;
  fadeOut[n - 1] = 0;
  fadeIn[0] = 0;
  fadeIn[n - 1] = 1;
  return { fadeOut, fadeIn };
}

export function dbToLinearGain(db: number): number {
  return Math.pow(10, db / 20);
}
