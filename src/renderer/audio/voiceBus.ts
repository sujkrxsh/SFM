import type { TtsBinaryPayload } from '../../shared/ttsFrame';
import { AUDIO_DEFAULTS, dbToLinearGain } from './playbackFsm';

export interface AudioParamLike {
  value: number;
  cancelScheduledValues(cancelTime: number): void;
  setValueAtTime(value: number, startTime: number): void;
  linearRampToValueAtTime(value: number, endTime: number): void;
}

export interface GainNodeLike {
  gain: AudioParamLike;
}

export interface AnalyserNodeLike {
  fftSize: number;
  smoothingTimeConstant?: number;
  getByteTimeDomainData(array: Uint8Array): void;
  disconnect?(): void;
}

/**
 * Computes a normalized, noise-gated voice amplitude in [0, 1] from 8-bit unsigned time-domain
 * AnalyserNode samples (centered at 128). Pure & allocation-free for 60 fps WebGL orb rAF loops.
 */
export function computeNormalizedVoiceAmplitude(samples: Uint8Array): number {
  const len = samples.length;
  if (len === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const centered = (samples[i] - 128) / 128;
    sumSq += centered * centered;
  }
  const rms = Math.sqrt(sumSq / len);
  if (rms < 0.008) return 0;
  return Math.max(0, Math.min(1, Math.pow(rms * 3.8, 0.82)));
}

export interface BiquadFilterLike {
  type?: string;
  frequency?: AudioParamLike;
  Q?: AudioParamLike;
  gain: AudioParamLike;
  connect?(destination: unknown): unknown;
  disconnect?(): void;
}

export interface DynamicsCompressorLike {
  threshold: AudioParamLike;
  knee?: AudioParamLike;
  ratio: AudioParamLike;
  attack: AudioParamLike;
  release: AudioParamLike;
  connect?(destination: unknown): unknown;
  disconnect?(): void;
}

export interface StudioMicChain {
  lowShelf: BiquadFilterLike;
  sibilanceDip: BiquadFilterLike;
  airRollOff: BiquadFilterLike;
  presenceComp: DynamicsCompressorLike;
  input: BiquadFilterLike;
  output: DynamicsCompressorLike;
}

export interface StudioMicAudioContextLike {
  readonly currentTime: number;
  createBiquadFilter(): BiquadFilterLike;
  createDynamicsCompressor(): DynamicsCompressorLike;
}

export const STUDIO_MIC_DEFAULTS = {
  LOW_SHELF_HZ: 180,
  LOW_SHELF_DB: 2.0,
  SIBILANCE_HZ: 5500,
  SIBILANCE_Q: 1.4,
  SIBILANCE_DB: -2.5,
  AIR_LOWPASS_HZ: 11500,
  BYPASS_LOWPASS_HZ: 20000,
  COMP_THRESHOLD_DB: -18,
  COMP_RATIO: 2.5,
  COMP_ATTACK_SEC: 0.015,
  COMP_RELEASE_SEC: 0.18,
} as const;

/**
 * Builds the pure Web Audio "Warm Studio Mic" broadcast mastering chain in front of the
 * master safety limiter:
 *   voiceBusGain -> +2.0 dB lowshelf @180Hz -> -2.5 dB peaking @5500Hz (Q=1.4)
 *                -> 11500Hz lowpass -> DynamicsCompressor (-18dB, 2.5:1, 15ms/180ms) -> limiter.
 */
export function createStudioMicChain(
  ctx: StudioMicAudioContextLike,
  enabled = true,
): StudioMicChain {
  const lowShelf = ctx.createBiquadFilter();
  lowShelf.type = 'lowshelf';
  if (lowShelf.frequency) lowShelf.frequency.value = STUDIO_MIC_DEFAULTS.LOW_SHELF_HZ;

  const sibilanceDip = ctx.createBiquadFilter();
  sibilanceDip.type = 'peaking';
  if (sibilanceDip.frequency) sibilanceDip.frequency.value = STUDIO_MIC_DEFAULTS.SIBILANCE_HZ;
  if (sibilanceDip.Q) sibilanceDip.Q.value = STUDIO_MIC_DEFAULTS.SIBILANCE_Q;

  const airRollOff = ctx.createBiquadFilter();
  airRollOff.type = 'lowpass';
  if (airRollOff.Q) airRollOff.Q.value = 0.7;

  const presenceComp = ctx.createDynamicsCompressor();
  presenceComp.attack.value = STUDIO_MIC_DEFAULTS.COMP_ATTACK_SEC;
  presenceComp.release.value = STUDIO_MIC_DEFAULTS.COMP_RELEASE_SEC;
  if (presenceComp.knee) presenceComp.knee.value = 6;

  lowShelf.connect?.(sibilanceDip);
  sibilanceDip.connect?.(airRollOff);
  airRollOff.connect?.(presenceComp);

  const chain: StudioMicChain = {
    lowShelf,
    sibilanceDip,
    airRollOff,
    presenceComp,
    input: lowShelf,
    output: presenceComp,
  };
  applyStudioMicWarmth(chain, enabled, ctx.currentTime);
  return chain;
}

/**
 * Smoothly toggles the Warm Studio Mic chain on or off (transparent bypass) without restarting playback.
 */
export function applyStudioMicWarmth(
  chain: StudioMicChain,
  enabled: boolean,
  nowSec: number,
  rampSec = 0.04,
): void {
  const rampParam = (param: AudioParamLike | undefined, target: number) => {
    if (!param) return;
    param.cancelScheduledValues(nowSec);
    param.setValueAtTime(param.value, nowSec);
    param.linearRampToValueAtTime(target, nowSec + rampSec);
  };

  rampParam(chain.lowShelf.gain, enabled ? STUDIO_MIC_DEFAULTS.LOW_SHELF_DB : 0.0);
  rampParam(chain.sibilanceDip.gain, enabled ? STUDIO_MIC_DEFAULTS.SIBILANCE_DB : 0.0);
  rampParam(
    chain.airRollOff.frequency,
    enabled ? STUDIO_MIC_DEFAULTS.AIR_LOWPASS_HZ : STUDIO_MIC_DEFAULTS.BYPASS_LOWPASS_HZ,
  );
  rampParam(chain.presenceComp.threshold, enabled ? STUDIO_MIC_DEFAULTS.COMP_THRESHOLD_DB : 0.0);
  rampParam(chain.presenceComp.ratio, enabled ? STUDIO_MIC_DEFAULTS.COMP_RATIO : 1.0);
}

export interface BufferSourceLike {
  buffer: AudioBuffer | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onended: ((...args: any[]) => unknown) | null;
  connect(destination: any): unknown;
  start(when?: number): void;
  stop(when?: number): void;
  disconnect(): void;
}

export interface VoiceAudioContextLike {
  readonly currentTime: number;
  decodeAudioData(audioData: ArrayBuffer): Promise<AudioBuffer>;
  createBufferSource(): BufferSourceLike;
}

export interface VoicePlaybackCallbacks {
  isRequestCurrent: (requestId: string) => boolean;
  onStarted: (requestId: string, startAudioSec: number, bufferDurationSec: number) => void;
  onEnded: (requestId: string) => void;
  onError: (requestId: string, reason: string) => void;
}

export interface VoicePlaybackOptions {
  /**
   * When true, skips ducking the shared musicBusGain (used when the incoming deck is already
   * riding a coordinated slow fade-in to the vocal-bed ceiling, preventing double-attenuation).
   */
  skipMusicBusDuck?: boolean;
  duckDb?: number;
}

/**
 * Pure injectable controller for the independent DJ Voice Bus + Music Bus Ducking (ADR-012).
 * Handles 24 kHz WAV decode, AudioContext.currentTime sync, -14 dB ducking (180 ms / 300 ms),
 * 200 ms fade-out on interrupt, and guaranteed duck restore on completion/cancel/error.
 */
export class VoiceBusController {
  private activeSource: BufferSourceLike | null = null;
  private activeRequestId: string | null = null;
  private activeStartAudioSec: number | null = null;
  private isDucked = false;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private endWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private analyserBuffer: Uint8Array<ArrayBuffer> = new Uint8Array(256);
  private smoothedAmplitude = 0;

  constructor(
    private readonly getContext: () => VoiceAudioContextLike,
    private readonly getMusicBusGain: () => GainNodeLike | null,
    private readonly getVoiceBusGain: () => GainNodeLike | null,
    private readonly getVocalPocketFilter: () => BiquadFilterLike | null = () => null,
    private readonly getVoiceAnalyser: () => AnalyserNodeLike | null = () => null,
  ) {}

  getIsDucked(): boolean {
    return this.isDucked;
  }

  getActiveRequestId(): string | null {
    return this.activeRequestId;
  }

  /**
   * Returns a smoothed live voice amplitude in [0, 1] tapped from the voice bus AnalyserNode.
   * Returns 0 immediately when speech is silent, stopped, or the analyser is unavailable.
   */
  getVoiceAmplitude(): number {
    if (!this.activeSource) {
      this.smoothedAmplitude = 0;
      return 0;
    }
    const analyser = this.getVoiceAnalyser();
    if (!analyser) {
      this.smoothedAmplitude = 0;
      return 0;
    }
    const targetLen = Math.max(32, analyser.fftSize || 256);
    if (this.analyserBuffer.length !== targetLen) {
      this.analyserBuffer = new Uint8Array(targetLen);
    }
    analyser.getByteTimeDomainData(this.analyserBuffer);
    const raw = computeNormalizedVoiceAmplitude(this.analyserBuffer);
    if (raw === 0 && this.smoothedAmplitude < 0.01) {
      this.smoothedAmplitude = 0;
      return 0;
    }
    this.smoothedAmplitude = this.smoothedAmplitude * 0.6 + raw * 0.4;
    if (this.smoothedAmplitude < 0.004) {
      this.smoothedAmplitude = 0;
    }
    return Math.max(0, Math.min(1, this.smoothedAmplitude));
  }

  getElapsedMs(): number | null {
    if (!this.activeSource || this.activeStartAudioSec === null) return null;
    const ctx = this.getContext();
    return Math.max(0, (ctx.currentTime - this.activeStartAudioSec) * 1000);
  }

  duckMusic(
    duckDb: number = AUDIO_DEFAULTS.DUCK_DB,
    attackSec: number = AUDIO_DEFAULTS.DUCK_ATTACK_SEC,
  ): void {
    const musicBus = this.getMusicBusGain();
    if (!musicBus) return;
    const ctx = this.getContext();
    const now = ctx.currentTime;
    const target = Math.max(0.01, Math.min(1.0, dbToLinearGain(duckDb)));

    musicBus.gain.cancelScheduledValues(now);
    musicBus.gain.setValueAtTime(musicBus.gain.value, now);
    musicBus.gain.linearRampToValueAtTime(target, now + attackSec);

    const pocket = this.getVocalPocketFilter();
    if (pocket) {
      pocket.gain.cancelScheduledValues(now);
      pocket.gain.setValueAtTime(pocket.gain.value, now);
      pocket.gain.linearRampToValueAtTime(-3.0, now + attackSec);
    }

    this.isDucked = true;
  }

  private clearWatchdog(): void {
    if (this.endWatchdogTimer) {
      clearTimeout(this.endWatchdogTimer);
      this.endWatchdogTimer = null;
    }
  }

  restoreMusic(releaseSec: number = AUDIO_DEFAULTS.DUCK_RELEASE_SEC): void {
    const musicBus = this.getMusicBusGain();
    const pocket = this.getVocalPocketFilter();
    if (musicBus || pocket) {
      const ctx = this.getContext();
      const now = ctx.currentTime;
      // Only ramp musicBusGain if it was actually ducked or below unity — avoids any step during continuous curved fade-ins
      if (musicBus && (this.isDucked || musicBus.gain.value < 0.995)) {
        musicBus.gain.cancelScheduledValues(now);
        musicBus.gain.setValueAtTime(musicBus.gain.value, now);
        musicBus.gain.linearRampToValueAtTime(1.0, now + releaseSec);
      }

      if (pocket) {
        pocket.gain.cancelScheduledValues(now);
        pocket.gain.setValueAtTime(pocket.gain.value, now);
        pocket.gain.linearRampToValueAtTime(0.0, now + releaseSec);
      }
    }
    this.isDucked = false;
  }

  async playPayload(
    payload: TtsBinaryPayload,
    callbacks: VoicePlaybackCallbacks,
    options?: VoicePlaybackOptions,
  ): Promise<boolean> {
    const reqId = payload.meta.requestId;
    if (!callbacks.isRequestCurrent(reqId)) {
      return false;
    }

    const ctx = this.getContext();
    const voiceBus = this.getVoiceBusGain();
    if (!voiceBus) {
      this.restoreMusic();
      callbacks.onError(reqId, 'Voice bus unavailable');
      return false;
    }

    let decoded: AudioBuffer;
    try {
      // Copy into fresh ArrayBuffer so decodeAudioData never detaches shared backing memory
      const copy = new Uint8Array(payload.wavBytes.byteLength);
      copy.set(payload.wavBytes);
      decoded = await ctx.decodeAudioData(copy.buffer);
    } catch (err: unknown) {
      this.restoreMusic();
      callbacks.onError(reqId, err instanceof Error ? err.message : 'WAV decode failed');
      return false;
    }

    // Re-check freshness after async decode to guarantee stale speech can never start
    if (!callbacks.isRequestCurrent(reqId)) {
      this.restoreMusic();
      return false;
    }

    // Stop any previous source cleanly
    this.stopImmediate();

    const source = ctx.createBufferSource();
    source.buffer = decoded;
    source.connect(voiceBus);

    const startSec = ctx.currentTime;
    voiceBus.gain.cancelScheduledValues(startSec);
    voiceBus.gain.setValueAtTime(1.0, startSec);

    if (options?.skipMusicBusDuck) {
      // Coordinated deck intro owns volume envelope: keep musicBus at 1.0 (zero double-attenuation)
      // while gently carving the 280 Hz vocal pocket for clarity.
      const musicBus = this.getMusicBusGain();
      if (musicBus) {
        musicBus.gain.cancelScheduledValues(startSec);
        musicBus.gain.setValueAtTime(musicBus.gain.value, startSec);
        musicBus.gain.linearRampToValueAtTime(1.0, startSec + AUDIO_DEFAULTS.DUCK_ATTACK_SEC);
      }
      const pocket = this.getVocalPocketFilter();
      if (pocket) {
        pocket.gain.cancelScheduledValues(startSec);
        pocket.gain.setValueAtTime(pocket.gain.value, startSec);
        pocket.gain.linearRampToValueAtTime(-3.0, startSec + AUDIO_DEFAULTS.DUCK_ATTACK_SEC);
      }
      this.isDucked = false;
    } else {
      this.duckMusic(options?.duckDb ?? AUDIO_DEFAULTS.DUCK_DB, AUDIO_DEFAULTS.DUCK_ATTACK_SEC);
    }
    this.activeSource = source;
    this.activeRequestId = reqId;
    this.activeStartAudioSec = startSec;

    const finalizeEnded = () => {
      this.clearWatchdog();
      if (this.activeSource === source) {
        this.activeSource = null;
        this.activeRequestId = null;
        this.activeStartAudioSec = null;
        this.smoothedAmplitude = 0;
        this.restoreMusic(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
        callbacks.onEnded(reqId);
      }
      try {
        source.disconnect();
      } catch {
        // ignore
      }
    };

    source.onended = finalizeEnded;

    // Hard failsafe watchdog: guarantees voice state & captions NEVER get stuck if Web Audio drops onended
    const expectedMs = Math.max(
      payload.meta.durationMs || 0,
      Number.isFinite(decoded.duration) ? Math.round(decoded.duration * 1000) : 0,
    );
    this.clearWatchdog();
    this.endWatchdogTimer = setTimeout(() => {
      this.endWatchdogTimer = null;
      if (this.activeSource === source) {
        try {
          source.onended = null;
          source.stop();
        } catch {
          // already finished
        }
        finalizeEnded();
      }
    }, expectedMs + 1500);

    try {
      source.start(startSec);
      callbacks.onStarted(reqId, startSec, decoded.duration);
      return true;
    } catch (err: unknown) {
      this.clearWatchdog();
      this.activeSource = null;
      this.activeRequestId = null;
      this.activeStartAudioSec = null;
      this.restoreMusic(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
      callbacks.onError(reqId, err instanceof Error ? err.message : 'Voice source start failed');
      return false;
    }
  }

  /**
   * ADR-012: 200 ms smooth voice fade-out on DJ interrupt / cancel + guaranteed duck restore.
   */
  fadeOutAndStop(fadeSec: number = AUDIO_DEFAULTS.DJ_VOICE_FADE_SEC): void {
    this.clearWatchdog();
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }

    const src = this.activeSource;
    this.activeSource = null;
    this.activeRequestId = null;
    this.activeStartAudioSec = null;
    this.smoothedAmplitude = 0;
    this.restoreMusic(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);

    if (!src) return;
    src.onended = null;

    const voiceBus = this.getVoiceBusGain();
    if (voiceBus) {
      const ctx = this.getContext();
      const now = ctx.currentTime;
      voiceBus.gain.cancelScheduledValues(now);
      voiceBus.gain.setValueAtTime(voiceBus.gain.value, now);
      voiceBus.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
    }

    this.stopTimer = setTimeout(() => {
      this.stopTimer = null;
      try {
        src.stop();
        src.disconnect();
      } catch {
        // already stopped
      }
    }, Math.ceil(fadeSec * 1000) + 15);
  }

  stopImmediate(): void {
    this.clearWatchdog();
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    const src = this.activeSource;
    this.activeSource = null;
    this.activeRequestId = null;
    this.activeStartAudioSec = null;
    this.smoothedAmplitude = 0;
    if (src) {
      src.onended = null;
      try {
        src.stop();
        src.disconnect();
      } catch {
        // ignore
      }
    }
  }
}
