import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TtsBinaryPayload, TtsFrameMeta } from '../../shared/ttsFrame';

export type ShiftBumperKind = 'general' | 'mood';

export const BUMPER_TTS_TEMP = 0.66;
export const DEFAULT_ENGINE_VERSION = 'pocket-v1';

export interface BumperVoiceContext {
  voiceProfileId: string;
  engineVersion: string;
  voiceSha256: string;
  paceParam: string;
}

/**
 * 100% neutral general shift bumpers — zero artists, albums, tracks, genres, or eras.
 * Used ONLY while the ephemeral LLM has not yet finished generating the next block.
 */
export const GENERAL_SHIFT_BUMPERS: readonly string[] = [
  "Alright, let's switch lanes for a minute... give me a second to pull something different.",
  "Yeah, I feel you, let's shake this up. Let me dig through the crate real quick.",
  'Cool, letting that one drift out. Hold on, got an idea for where to take this next.',
  'Damn, alright, hard pivot. Give me a couple seconds to line up the next run.',
  'Say less. Fading this out, let me pull a whole different vibe for you.',
  'Yeah, we need a change of pace right about now. Hang tight, pulling the next few up.',
  'Okay, wiping the slate clean on that one... let me see what fits the room right now.',
  "Alright, screw it, let's flip the mood completely. Give me just a second.",
  'Heard you. Letting this track ease out while I grab something fresh.',
  'Time to switch the energy up a bit... give me a beat to set the next run.',
  "Yeah, let's take a left turn here. Digging into the folder for a second.",
  'Alright, shifting gears. Hold tight while I pull the next few tracks together.',
];

/**
 * 100% neutral mood shift bumpers — used when the user typed a mood prompt, still strictly
 * naming zero artists, albums, tracks, genres, or eras.
 */
export const MOOD_SHIFT_BUMPERS: readonly string[] = [
  'Ooh, alright, I hear you... let me dig around and find the right tracks for that.',
  'Got you. Fading this out now, give me a sec to pull something that actually fits.',
  "Say less, I know the exact lane you're talking about. Lining it up right now.",
  'Damn, good call. Let me pull a few tracks that actually match that vibe.',
  'Oh yeah, I can work with that. Letting this one fade out while I queue it up.',
  'Say no more, shifting straight into that mood. Give me just a second.',
];

export interface BumperSynthAdapter {
  synthesizeBackground: (
    requestId: string,
    phrases: string[],
  ) => Promise<{ cancelled: true } | { cancelled: false; payload: TtsBinaryPayload }>;
  cancelBackground: (requestId: string) => Promise<boolean>;
  isReady: () => boolean;
}

export interface BumperCacheOptions {
  bumpersDir: string;
  adapter: BumperSynthAdapter;
  ttsTemp?: number;
  idleGapMs?: number;
  resumeDelayMs?: number;
}

export function computeBumperCacheKey(
  scriptText: string,
  voiceSha256: string,
  ttsTemp: number = BUMPER_TTS_TEMP,
  voiceProfileId: string = 'default',
  engineVersion: string = DEFAULT_ENGINE_VERSION,
  paceParam?: string,
): string {
  const effectiveParam = paceParam ?? `temp=${ttsTemp.toFixed(2)}`;
  return crypto
    .createHash('sha256')
    .update(`${voiceProfileId}|${engineVersion}|${voiceSha256}|${effectiveParam}|${scriptText}`)
    .digest('hex')
    .slice(0, 24);
}

interface BumperEntry {
  id: string;
  kind: ShiftBumperKind;
  text: string;
}

function buildInterleavedEntries(): BumperEntry[] {
  const general: BumperEntry[] = GENERAL_SHIFT_BUMPERS.map((text, idx) => ({
    id: `general-${idx}`,
    kind: 'general',
    text,
  }));
  const mood: BumperEntry[] = MOOD_SHIFT_BUMPERS.map((text, idx) => ({
    id: `mood-${idx}`,
    kind: 'mood',
    text,
  }));
  // Interleave so both general and mood get at least 1 compiled bumper early on first launch
  const out: BumperEntry[] = [];
  const maxLen = Math.max(general.length, mood.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < general.length) out.push(general[i]);
    if (i < mood.length) out.push(mood[i]);
  }
  return out;
}

export class BumperCache {
  private readonly bumpersDir: string;
  private readonly adapter: BumperSynthAdapter;
  private readonly ttsTemp: number;
  private readonly idleGapMs: number;
  private readonly resumeDelayMs: number;
  private readonly entries: BumperEntry[];

  private voiceSha256: string | null = null;
  private voiceProfileId: string = 'default';
  private engineVersion: string = DEFAULT_ENGINE_VERSION;
  private paceParam: string | undefined = undefined;
  private liveRequestsInFlight = 0;
  private activeBgReqId: string | null = null;
  private loopRunning = false;
  private stopped = false;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPlayedKeyByKind: Record<ShiftBumperKind, string | null> = {
    general: null,
    mood: null,
  };
  private recentKeysByKind: Record<ShiftBumperKind, Set<string>> = {
    general: new Set<string>(),
    mood: new Set<string>(),
  };

  constructor(options: BumperCacheOptions) {
    this.bumpersDir = options.bumpersDir;
    this.adapter = options.adapter;
    this.ttsTemp = options.ttsTemp ?? BUMPER_TTS_TEMP;
    this.idleGapMs = options.idleGapMs ?? 450;
    this.resumeDelayMs = options.resumeDelayMs ?? 1200;
    this.entries = buildInterleavedEntries();
  }

  setVoiceSha256(sha256: string | null): void {
    this.voiceSha256 = sha256;
  }

  setVoiceContext(ctx: BumperVoiceContext | null): void {
    const prevSig = this.getActiveContextSignature();
    if (!ctx) {
      this.voiceSha256 = null;
      return;
    }
    this.voiceProfileId = ctx.voiceProfileId;
    this.engineVersion = ctx.engineVersion;
    this.voiceSha256 = ctx.voiceSha256;
    this.paceParam = ctx.paceParam;
    if (this.getActiveContextSignature() !== prevSig) {
      this.lastPlayedKeyByKind = { general: null, mood: null };
      this.recentKeysByKind = { general: new Set<string>(), mood: new Set<string>() };
    }
  }

  private getActiveContextSignature(): string {
    return `${this.voiceProfileId}|${this.engineVersion}|${this.voiceSha256 ?? ''}|${this.paceParam ?? `temp=${this.ttsTemp.toFixed(2)}`}`;
  }

  private keyForEntry(text: string, sha: string): string {
    return computeBumperCacheKey(
      text,
      sha,
      this.ttsTemp,
      this.voiceProfileId,
      this.engineVersion,
      this.paceParam,
    );
  }

  getCachePaths(key: string): { wavPath: string; metaPath: string } {
    return {
      wavPath: path.join(this.bumpersDir, `${key}.wav`),
      metaPath: path.join(this.bumpersDir, `${key}.json`),
    };
  }

  isEntryCached(text: string, voiceSha256: string): boolean {
    const key = this.keyForEntry(text, voiceSha256);
    const { wavPath, metaPath } = this.getCachePaths(key);
    return fs.existsSync(wavPath) && fs.existsSync(metaPath);
  }

  getCachedCount(voiceSha256?: string): { general: number; mood: number; total: number } {
    const sha = voiceSha256 ?? this.voiceSha256;
    if (!sha) return { general: 0, mood: 0, total: 0 };
    let general = 0;
    let mood = 0;
    for (const entry of this.entries) {
      if (this.isEntryCached(entry.text, sha)) {
        if (entry.kind === 'general') general += 1;
        else mood += 1;
      }
    }
    return { general, mood, total: general + mood };
  }

  /**
   * Loads a ready pre-compiled neutral shift bumper straight from disk (0 ms TTS wait).
   * Tracks recently played keys in memory so the host never repeats the same bumper back-to-back.
   * Returns null gracefully if none are compiled yet on first launch.
   */
  getShiftBumper(kind: ShiftBumperKind): TtsBinaryPayload | null {
    const sha = this.voiceSha256;
    if (!sha) return null;

    const ready: Array<{ entry: BumperEntry; key: string }> = [];
    for (const entry of this.entries) {
      if (entry.kind !== kind) continue;
      const key = this.keyForEntry(entry.text, sha);
      const { wavPath, metaPath } = this.getCachePaths(key);
      if (fs.existsSync(wavPath) && fs.existsSync(metaPath)) {
        ready.push({ entry, key });
      }
    }

    if (ready.length === 0) return null;

    const recent = this.recentKeysByKind[kind];
    const lastKey = this.lastPlayedKeyByKind[kind];
    let pool = ready.filter((item) => !recent.has(item.key) && item.key !== lastKey);
    if (pool.length === 0) {
      recent.clear();
      pool = ready.length > 1 ? ready.filter((item) => item.key !== lastKey) : ready;
    }

    const picked = pool[Math.floor(Math.random() * pool.length)];
    const { wavPath, metaPath } = this.getCachePaths(picked.key);

    try {
      const metaRaw = fs.readFileSync(metaPath, 'utf8');
      const meta = JSON.parse(metaRaw) as TtsFrameMeta;
      const wavBuf = fs.readFileSync(wavPath);
      if (wavBuf.byteLength < 44 || !Array.isArray(meta.cues) || meta.cues.length === 0) {
        return null;
      }

      this.lastPlayedKeyByKind[kind] = picked.key;
      recent.add(picked.key);

      return {
        meta: {
          ...meta,
          requestId: `bumper-${kind}-${Date.now()}`,
        },
        wavBytes: new Uint8Array(wavBuf.buffer, wavBuf.byteOffset, wavBuf.byteLength),
      };
    } catch {
      return null;
    }
  }

  /**
   * Called immediately when a live TTS synthesis request starts: cancels any in-flight
   * background bumper compilation so live voice never waits behind background work.
   */
  async beginLiveRequest(): Promise<void> {
    this.liveRequestsInFlight += 1;
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    const bgId = this.activeBgReqId;
    if (bgId) {
      await this.adapter.cancelBackground(bgId).catch(() => false);
    }
  }

  endLiveRequest(): void {
    this.liveRequestsInFlight = Math.max(0, this.liveRequestsInFlight - 1);
    if (this.liveRequestsInFlight === 0 && !this.stopped && this.voiceSha256) {
      if (this.resumeTimer) clearTimeout(this.resumeTimer);
      this.resumeTimer = setTimeout(() => {
        this.resumeTimer = null;
        if (!this.stopped && this.liveRequestsInFlight === 0 && this.voiceSha256) {
          this.startBackgroundPrecompile(this.voiceSha256);
        }
      }, this.resumeDelayMs);
    }
  }

  startBackgroundPrecompile(voiceShaOrContext: string | BumperVoiceContext): void {
    const prevSig = this.getActiveContextSignature();
    if (typeof voiceShaOrContext === 'string') {
      this.voiceSha256 = voiceShaOrContext;
    } else {
      this.setVoiceContext(voiceShaOrContext);
    }
    const nextSig = this.getActiveContextSignature();
    this.stopped = false;
    if (prevSig !== nextSig && this.activeBgReqId) {
      const oldId = this.activeBgReqId;
      this.activeBgReqId = null;
      void this.adapter.cancelBackground(oldId).catch(() => false);
    }
    if (this.loopRunning || this.liveRequestsInFlight > 0) return;
    if (process.env.SFM_DISABLE_BUMPER_PRECOMPILE === '1') return;

    this.loopRunning = true;
    void this.runPrecompileLoop().finally(() => {
      this.loopRunning = false;
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    const bgId = this.activeBgReqId;
    if (bgId) {
      await this.adapter.cancelBackground(bgId).catch(() => false);
    }
  }

  private async runPrecompileLoop(): Promise<void> {
    try {
      fs.mkdirSync(this.bumpersDir, { recursive: true });
    } catch {
      return;
    }

    const startedSig = this.getActiveContextSignature();
    for (const entry of this.entries) {
      if (
        this.stopped ||
        this.liveRequestsInFlight > 0 ||
        !this.adapter.isReady() ||
        this.getActiveContextSignature() !== startedSig
      ) {
        return;
      }
      const sha = this.voiceSha256;
      if (!sha) return;

      const key = this.keyForEntry(entry.text, sha);
      const { wavPath, metaPath } = this.getCachePaths(key);
      if (fs.existsSync(wavPath) && fs.existsSync(metaPath)) {
        continue;
      }

      const reqId = `bg-bumper-${key}-${Date.now()}`;
      this.activeBgReqId = reqId;
      try {
        const res = await this.adapter.synthesizeBackground(reqId, [entry.text]);
        if (this.activeBgReqId === reqId) this.activeBgReqId = null;

        if (
          this.stopped ||
          this.liveRequestsInFlight > 0 ||
          this.getActiveContextSignature() !== startedSig
        ) {
          return;
        }
        if (res.cancelled) {
          return;
        }

        // Persist atomically so readers never see partial files
        const tmpWav = `${wavPath}.tmp`;
        const tmpMeta = `${metaPath}.tmp`;
        fs.writeFileSync(tmpWav, res.payload.wavBytes);
        fs.writeFileSync(tmpMeta, JSON.stringify(res.payload.meta), 'utf8');
        fs.renameSync(tmpWav, wavPath);
        fs.renameSync(tmpMeta, metaPath);
      } catch {
        if (this.activeBgReqId === reqId) this.activeBgReqId = null;
        return;
      }

      if (this.idleGapMs > 0 && !this.stopped && this.liveRequestsInFlight === 0) {
        await new Promise((r) => setTimeout(r, this.idleGapMs));
      }
    }
  }
}
