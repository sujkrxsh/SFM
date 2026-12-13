import { describe, expect, it } from 'vitest';
import {
  AUDIO_DEFAULTS,
  buildEqualPowerCurves,
  clampCrossfadeSeconds,
  createInitialBroadcastState,
  createInitialPlaybackState,
  dbToLinearGain,
  reduceBroadcastState,
  reducePlaybackState,
} from '../src/renderer/audio/playbackFsm';

describe('Playback & Broadcast orthogonal FSMs + equal-power audio math (ADR-012)', () => {
  it('transitions dual-deck Playback FSM cleanly across load, play, crossfade, pause/resume, and shutdown', () => {
    let state = createInitialPlaybackState();
    state = reducePlaybackState(state, { type: 'LOAD_TRACK', deck: 'A', trackId: 10 });
    expect(state.decks.A).toEqual({ state: 'LOADING', trackId: 10 });

    state = reducePlaybackState(state, { type: 'CAN_PLAY', deck: 'A' });
    expect(state.decks.A.state).toBe('READY');

    state = reducePlaybackState(state, { type: 'PLAY', deck: 'A' });
    expect(state.activeDeck).toBe('A');
    expect(state.decks.A.state).toBe('PLAYING');

    // Load Deck B and crossfade A -> B
    state = reducePlaybackState(state, { type: 'LOAD_TRACK', deck: 'B', trackId: 20 });
    state = reducePlaybackState(state, { type: 'START_CROSSFADE', fromDeck: 'A', toDeck: 'B' });
    expect(state.activeDeck).toBe('B');
    expect(state.decks.A.state).toBe('FADING_OUT');
    expect(state.decks.B.state).toBe('PLAYING');

    state = reducePlaybackState(state, { type: 'FADE_COMPLETE', deck: 'A' });
    expect(state.decks.A.state).toBe('ENDED');

    // Pause / Resume
    state = reducePlaybackState(state, { type: 'PAUSE' });
    expect(state.decks.B.state).toBe('PAUSED');
    state = reducePlaybackState(state, { type: 'RESUME' });
    expect(state.decks.B.state).toBe('PLAYING');

    // Sticky shutdown state
    state = reducePlaybackState(state, { type: 'APP_SHUTDOWN' });
    expect(state.stopping).toBe(true);
    const afterShutdown = reducePlaybackState(state, { type: 'LOAD_TRACK', deck: 'A', trackId: 30 });
    expect(afterShutdown.decks.A.state).toBe('EMPTY');
  });

  it('rejects stale requestIds and guarantees duck restore on DJ interrupt or voice error', () => {
    let b = createInitialBroadcastState();
    b = reduceBroadcastState(b, { type: 'SEED_STARTED' });
    expect(b.phase).toBe('PLANNING');
    expect(b.requestId).toBe(1);

    b = reduceBroadcastState(b, { type: 'PLAN_VALID', requestId: 1 });
    b = reduceBroadcastState(b, { type: 'TTS_READY', requestId: 1 });
    b = reduceBroadcastState(b, { type: 'VOICE_CUE_TRIGGER', requestId: 1 });
    expect(b.phase).toBe('DJ_SPEAKING');
    expect(b.isDucked).toBe(true);

    // DJ button pressed mid-speech -> monotonic requestId increments & duck is immediately cleared
    b = reduceBroadcastState(b, { type: 'DJ_PRESSED' });
    expect(b.phase).toBe('SHIFT_REQUESTED');
    expect(b.requestId).toBe(2);
    expect(b.isDucked).toBe(false);

    // Late event from old requestId 1 is ignored
    const afterStale = reduceBroadcastState(b, { type: 'VOICE_CUE_TRIGGER', requestId: 1 });
    expect(afterStale).toEqual(b);

    // Voice error on current request restores duck state safely
    b = reduceBroadcastState(b, { type: 'PLAN_VALID', requestId: 2 });
    b = reduceBroadcastState(b, { type: 'VOICE_CUE_TRIGGER', requestId: 2 });
    expect(b.isDucked).toBe(true);
    b = reduceBroadcastState(b, { type: 'VOICE_ERROR', requestId: 2, reason: 'decode failure' });
    expect(b.phase).toBe('ERROR_RECOVERABLE');
    expect(b.isDucked).toBe(false);
  });

  it('clamps 4s crossfade to <= 25% of shorter track and keeps equal-power curves <= 0 dBFS', () => {
    expect(clampCrossfadeSeconds(AUDIO_DEFAULTS.CROSSFADE_SEC, 200, 180)).toBe(4);
    expect(clampCrossfadeSeconds(AUDIO_DEFAULTS.CROSSFADE_SEC, 200, 8)).toBe(2);
    expect(clampCrossfadeSeconds(AUDIO_DEFAULTS.CROSSFADE_SEC, 3, 120)).toBe(0.75);

    const { fadeOut, fadeIn } = buildEqualPowerCurves(64);
    expect(fadeOut[0]).toBe(1);
    expect(fadeOut[63]).toBe(0);
    expect(fadeIn[0]).toBe(0);
    expect(fadeIn[63]).toBe(1);

    for (let i = 0; i < 64; i++) {
      const power = fadeOut[i] * fadeOut[i] + fadeIn[i] * fadeIn[i];
      expect(power).toBeCloseTo(1.0, 5);
      expect(fadeOut[i]).toBeLessThanOrEqual(AUDIO_DEFAULTS.PEAK_CEILING_LINEAR);
      expect(fadeIn[i]).toBeLessThanOrEqual(AUDIO_DEFAULTS.PEAK_CEILING_LINEAR);
    }

    expect(dbToLinearGain(AUDIO_DEFAULTS.DUCK_DB)).toBeCloseTo(0.1995, 3);
  });
});
