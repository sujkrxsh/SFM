import { dbToLinearGain } from './playbackFsm';

/** Maximum air-bridge gain: -28 dB (~0.0398 linear) so it stays whisper-quiet. */
export const AIR_BRIDGE_MAX_DB = -28;
export const AIR_BRIDGE_MAX_GAIN = dbToLinearGain(AIR_BRIDGE_MAX_DB);
export const AIR_BRIDGE_LOWPASS_HZ = 320;

export interface AirBridgeParamLike {
  value: number;
  cancelScheduledValues(cancelTime: number): void;
  setValueAtTime(value: number, startTime: number): void;
  linearRampToValueAtTime(value: number, endTime: number): void;
}

export interface AirBridgeNodeLike {
  connect(dest: unknown): unknown;
  disconnect(): void;
}

export interface AirBridgeGainLike extends AirBridgeNodeLike {
  gain: AirBridgeParamLike;
}

export interface AirBridgeFilterLike extends AirBridgeNodeLike {
  type: BiquadFilterType;
  frequency: { value: number };
  Q: { value: number };
}

export interface AirBridgeOscillatorLike extends AirBridgeNodeLike {
  type: OscillatorType;
  frequency: { value: number };
  start(when?: number): void;
  stop(when?: number): void;
}

export interface AirBridgeBufferSourceLike extends AirBridgeNodeLike {
  buffer: AudioBuffer | null;
  loop: boolean;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface AirBridgeAudioContextLike {
  readonly currentTime: number;
  readonly sampleRate: number;
  createGain(): AirBridgeGainLike;
  createBiquadFilter(): AirBridgeFilterLike;
  createOscillator(): AirBridgeOscillatorLike;
  createBuffer?(channels: number, length: number, sampleRate: number): AudioBuffer;
  createBufferSource?(): AirBridgeBufferSourceLike;
}

/**
 * Whisper-quiet procedural nocturnal pad + warm room-tone air bridge (<= -28 dB, soft low-pass)
 * that breathes softly during DJ-shift planning after the 1.2 s music fade-out completes,
 * then fades out seamlessly as Azelma's voice and Track 1 enter.
 */
export class NocturnalAirBridge {
  private active = false;
  private busGain: AirBridgeGainLike | null = null;
  private filter: AirBridgeFilterLike | null = null;
  private oscillators: AirBridgeOscillatorLike[] = [];
  private noiseSource: AirBridgeBufferSourceLike | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private targetGain = AIR_BRIDGE_MAX_GAIN;

  constructor(
    private readonly getContext: () => AirBridgeAudioContextLike | null,
    private readonly getDestination: () => unknown | null,
  ) {}

  isActive(): boolean {
    return this.active;
  }

  getTargetGain(): number {
    return this.targetGain;
  }

  /**
   * Starts (or smoothly keeps alive) the procedural nocturnal pad + room-tone bridge.
   * Clamps target level strictly to <= -28 dB (AIR_BRIDGE_MAX_GAIN).
   */
  start(options?: { delaySec?: number; fadeInSec?: number; targetDb?: number }): boolean {
    const ctx = this.getContext();
    const dest = this.getDestination();
    if (!ctx || !dest) return false;

    const clampedDb = Math.min(AIR_BRIDGE_MAX_DB, options?.targetDb ?? -30);
    const linearTarget = Math.min(AIR_BRIDGE_MAX_GAIN, Math.max(0.0005, dbToLinearGain(clampedDb)));
    this.targetGain = linearTarget;

    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }

    const now = ctx.currentTime;
    const delaySec = Math.max(0, options?.delaySec ?? 0.65);
    const fadeInSec = Math.max(0.1, options?.fadeInSec ?? 0.9);

    if (this.active && this.busGain) {
      this.busGain.gain.cancelScheduledValues(now);
      this.busGain.gain.setValueAtTime(this.busGain.gain.value, now);
      this.busGain.gain.linearRampToValueAtTime(linearTarget, now + 0.35);
      return true;
    }

    this.teardownNodes();

    const bus = ctx.createGain();
    bus.gain.setValueAtTime(0.0001, now);

    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = AIR_BRIDGE_LOWPASS_HZ;
    lowpass.Q.value = 0.7;

    lowpass.connect(bus);
    bus.connect(dest);

    // Warm nocturnal fifth chord (D2 + A2 + subtle detuned F#3 whisper)
    const freqs = [73.42, 110.0, 147.1];
    const oscs: AirBridgeOscillatorLike[] = [];
    for (let i = 0; i < freqs.length; i += 1) {
      const osc = ctx.createOscillator();
      osc.type = i === 0 ? 'sine' : 'triangle';
      osc.frequency.value = freqs[i];
      const voiceGain = ctx.createGain();
      voiceGain.gain.value = i === 0 ? 0.55 : i === 1 ? 0.3 : 0.15;
      osc.connect(voiceGain);
      voiceGain.connect(lowpass);
      osc.start(now + delaySec * 0.5);
      oscs.push(osc);
    }

    // Subtle filtered warm room-tone brown noise (optional when AudioContext supports createBuffer)
    let noise: AirBridgeBufferSourceLike | null = null;
    if (ctx.createBuffer && ctx.createBufferSource) {
      try {
        const sr = Math.max(8000, ctx.sampleRate || 44100);
        const len = Math.floor(sr * 2);
        const buf = ctx.createBuffer(1, len, sr);
        const data = buf.getChannelData(0);
        let lastOut = 0;
        for (let i = 0; i < len; i += 1) {
          const white = Math.random() * 2 - 1;
          lastOut = (lastOut + 0.02 * white) / 1.02;
          data[i] = lastOut * 0.65;
        }
        noise = ctx.createBufferSource();
        noise.buffer = buf;
        noise.loop = true;
        const noiseGain = ctx.createGain();
        noiseGain.gain.value = 0.22;
        noise.connect(noiseGain);
        noiseGain.connect(lowpass);
        noise.start(now + delaySec * 0.5);
      } catch {
        noise = null;
      }
    }

    bus.gain.setValueAtTime(0.0001, now + delaySec);
    bus.gain.linearRampToValueAtTime(linearTarget, now + delaySec + fadeInSec);

    this.busGain = bus;
    this.filter = lowpass;
    this.oscillators = oscs;
    this.noiseSource = noise;
    this.active = true;
    return true;
  }

  /**
   * Smoothly fades out the procedural air bridge and disconnects all audio nodes.
   */
  fadeOutAndStop(fadeSec = 0.45): void {
    if (!this.active && !this.busGain) return;
    this.active = false;

    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }

    const ctx = this.getContext();
    if (ctx && this.busGain && fadeSec > 0.02) {
      const now = ctx.currentTime;
      this.busGain.gain.cancelScheduledValues(now);
      this.busGain.gain.setValueAtTime(this.busGain.gain.value, now);
      this.busGain.gain.linearRampToValueAtTime(0.0001, now + fadeSec);

      this.stopTimer = setTimeout(() => {
        this.stopTimer = null;
        this.teardownNodes();
      }, Math.ceil(fadeSec * 1000) + 30);
    } else {
      this.teardownNodes();
    }
  }

  stopImmediate(): void {
    this.active = false;
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    this.teardownNodes();
  }

  private teardownNodes(): void {
    for (const osc of this.oscillators) {
      try {
        osc.stop();
        osc.disconnect();
      } catch {
        // already stopped
      }
    }
    this.oscillators = [];

    if (this.noiseSource) {
      try {
        this.noiseSource.stop();
        this.noiseSource.disconnect();
      } catch {
        // already stopped
      }
      this.noiseSource = null;
    }

    if (this.filter) {
      try {
        this.filter.disconnect();
      } catch {
        // ignore
      }
      this.filter = null;
    }

    if (this.busGain) {
      try {
        this.busGain.disconnect();
      } catch {
        // ignore
      }
      this.busGain = null;
    }
  }
}
