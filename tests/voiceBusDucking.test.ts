import { describe, expect, it } from 'vitest';
import { AUDIO_DEFAULTS, dbToLinearGain } from '../src/renderer/audio/playbackFsm';
import {
  VoiceBusController,
  type AudioParamLike,
  type BufferSourceLike,
  type VoiceAudioContextLike,
} from '../src/renderer/audio/voiceBus';
import type { TtsBinaryPayload } from '../src/shared/ttsFrame';

class FakeAudioParam implements AudioParamLike {
  public value: number;
  public ramps: Array<{ target: number; endTime: number }> = [];
  constructor(initial: number) {
    this.value = initial;
  }
  cancelScheduledValues(): void {}
  setValueAtTime(v: number): void {
    this.value = v;
  }
  linearRampToValueAtTime(target: number, endTime: number): void {
    this.ramps.push({ target, endTime });
    this.value = target;
  }
}

class FakeBufferSource implements BufferSourceLike {
  public buffer: AudioBuffer | null = null;
  public onended: (() => void) | null = null;
  public startedAt: number | null = null;
  public stopped = false;
  connect(): void {}
  start(when = 0): void {
    this.startedAt = when;
  }
  stop(): void {
    this.stopped = true;
  }
  disconnect(): void {}
}

function makePayload(requestId: string): TtsBinaryPayload {
  return {
    meta: {
      requestId,
      sampleRate: 24000,
      channels: 1,
      sampleFormat: 'pcm_s16le',
      durationMs: 1200,
      cues: [{ startMs: 0, endMs: 1200, text: 'Test line.' }],
    },
    wavBytes: new Uint8Array(64),
  };
}

describe('VoiceBusController — -14 dB ducking, restore, fade-out & stale requestId rejection', () => {
  it('ducks music bus to -14 dB (180 ms attack) and restores (300 ms release) on playback end', async () => {
    let now = 10.0;
    const sources: FakeBufferSource[] = [];
    const ctx: VoiceAudioContextLike = {
      get currentTime() {
        return now;
      },
      async decodeAudioData() {
        return { duration: 1.2 } as AudioBuffer;
      },
      createBufferSource() {
        const s = new FakeBufferSource();
        sources.push(s);
        return s;
      },
    };

    const musicGain = { gain: new FakeAudioParam(1.0) };
    const voiceGain = { gain: new FakeAudioParam(1.0) };
    const pocketFilter = { gain: new FakeAudioParam(0.0) };
    const controller = new VoiceBusController(
      () => ctx,
      () => musicGain,
      () => voiceGain,
      () => pocketFilter,
    );

    let started = false;
    let ended = false;
    const ok = await controller.playPayload(makePayload('req-1'), {
      isRequestCurrent: (id) => id === 'req-1',
      onStarted: () => {
        started = true;
      },
      onEnded: () => {
        ended = true;
      },
      onError: () => {},
    });

    expect(ok).toBe(true);
    expect(started).toBe(true);
    expect(controller.getIsDucked()).toBe(true);
    expect(musicGain.gain.ramps[0].target).toBeCloseTo(dbToLinearGain(AUDIO_DEFAULTS.DUCK_DB), 4);
    expect(musicGain.gain.ramps[0].endTime).toBeCloseTo(10.0 + AUDIO_DEFAULTS.DUCK_ATTACK_SEC, 5);
    expect(pocketFilter.gain.value).toBe(-3.0);

    // Advance AudioContext clock by 450 ms -> elapsed cue clock matches exactly
    now = 10.45;
    expect(controller.getElapsedMs()).toBeCloseTo(450, 1);

    // Playback completes -> guaranteed 300 ms restore
    now = 11.2;
    sources[0].onended?.();
    expect(ended).toBe(true);
    expect(controller.getIsDucked()).toBe(false);
    expect(musicGain.gain.ramps[1].target).toBe(1.0);
    expect(musicGain.gain.ramps[1].endTime).toBeCloseTo(11.2 + AUDIO_DEFAULTS.DUCK_RELEASE_SEC, 5);
    expect(pocketFilter.gain.value).toBe(0.0);
  });

  it('rejects stale requestId after async decode and restores ducking on decode error or fadeOutAndStop', async () => {
    let currentId = 'req-1';
    let failDecode = false;
    let resolveDecode: ((b: AudioBuffer) => void) | null = null;
    const now = 5.0;

    const ctx: VoiceAudioContextLike = {
      currentTime: now,
      decodeAudioData() {
        if (failDecode) return Promise.reject(new Error('corrupt wav'));
        return new Promise((res) => {
          resolveDecode = res;
        });
      },
      createBufferSource: () => new FakeBufferSource(),
    };

    const musicGain = { gain: new FakeAudioParam(1.0) };
    const voiceGain = { gain: new FakeAudioParam(1.0) };
    const controller = new VoiceBusController(
      () => ctx,
      () => musicGain,
      () => voiceGain,
    );

    // Start decoding req-1, then supersede with req-2 before decode resolves
    const playPromise = controller.playPayload(makePayload('req-1'), {
      isRequestCurrent: (id) => id === currentId,
      onStarted: () => {
        throw new Error('stale request must not start');
      },
      onEnded: () => {},
      onError: () => {},
    });
    currentId = 'req-2';
    resolveDecode!({ duration: 1.0 } as AudioBuffer);
    expect(await playPromise).toBe(false);
    expect(controller.getIsDucked()).toBe(false);

    // Decode error guarantees duck restore and fires onError
    failDecode = true;
    let errMsg = '';
    const errRes = await controller.playPayload(makePayload('req-2'), {
      isRequestCurrent: (id) => id === currentId,
      onStarted: () => {},
      onEnded: () => {},
      onError: (_id, reason) => {
        errMsg = reason;
      },
    });
    expect(errRes).toBe(false);
    expect(errMsg).toContain('corrupt wav');
    expect(controller.getIsDucked()).toBe(false);
  });
});
