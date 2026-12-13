import type { TtsSynthesizeIpcResponse } from '../../shared/ipc';
import type { IpcResult } from '../../shared/types';
import type { TtsBinaryPayload } from '../../shared/ttsFrame';

export function buildStartNarration(hostShortName: string): string {
  return `Hey, ${hostShortName} here. I'm scanning through your music folder now so we can get your station dialed in.`;
}

export function buildScanSummaryNarration(
  trackCount: number,
  topArtists: readonly string[],
  topAlbums: readonly string[],
): string {
  if (trackCount <= 0) {
    return "Looks like that folder didn't have any audio files yet—you can add another folder anytime from Settings.";
  }
  const cleanArtists = topArtists
    .map((a) => a.trim())
    .filter((a) => a.length > 0 && a.toLowerCase() !== 'unknown artist')
    .slice(0, 2);
  const cleanAlbums = topAlbums
    .map((a) => a.trim())
    .filter((a) => a.length > 0 && a.toLowerCase() !== 'unknown album' && a.toLowerCase() !== 'singles & unsorted')
    .slice(0, 2);

  if (cleanArtists.length >= 2) {
    return `Alright, found ${trackCount} tracks in here—plenty of ${cleanArtists[0]} and ${cleanArtists[1]} to work with. Let me start lining up your first few sets.`;
  }
  if (cleanArtists.length === 1) {
    return `Alright, found ${trackCount} tracks in here with a nice stretch of ${cleanArtists[0]}. Let me start building your first few sets.`;
  }
  if (cleanAlbums.length >= 1) {
    return `Alright, pulled in ${trackCount} tracks including ${cleanAlbums[0]}. Let me start curating your first few sets right now.`;
  }
  return `Alright, found ${trackCount} tracks in your library. Let me start putting together your first few radio sets.`;
}

export function buildMidGenerationNarration(blockVibes: readonly string[]): string {
  const clean = blockVibes.map((v) => v.trim()).filter(Boolean);
  if (clean.length >= 2) {
    return `First couple sets are locking in nicely—got a ${clean[0]} lane and some ${clean[1]} ready to go. Finishing the last few now.`;
  }
  if (clean.length === 1) {
    return `Just locked in a ${clean[0]} set. Building out a few contrasting moods next so shifts feel effortless.`;
  }
  return 'Shaping a few contrasting sets right now so every station shift lands cleanly.';
}

export function buildCompletionNarration(firstBlockVibe: string | null): string {
  if (firstBlockVibe && firstBlockVibe.trim()) {
    return `Everything's lined up. Starting us off with ${firstBlockVibe.trim()}—let's get this going.`;
  }
  return "Everything's lined up. Let's get this going.";
}

export function computeStage3ProgressPercent(options: {
  scanDone: boolean;
  scanSeen: number;
  scanProcessed: number;
  blocksReady: number;
  targetBlocks: number;
  completed: boolean;
}): number {
  if (options.completed) return 100;
  // Scan occupies 0..32%, curated block generation occupies 32..98%
  if (!options.scanDone) {
    if (options.scanSeen <= 0) return 10;
    const ratio = Math.max(0, Math.min(1, options.scanProcessed / options.scanSeen));
    return Math.round(10 + ratio * 22);
  }
  const target = Math.max(1, options.targetBlocks);
  const blockRatio = Math.max(0, Math.min(1, options.blocksReady / target));
  return Math.round(32 + blockRatio * 66);
}

export interface OnboardingNarratorDeps {
  isVoiceReady: () => boolean;
  synthesizeTts: (
    requestId: string,
    phrases: string[],
  ) => Promise<IpcResult<TtsSynthesizeIpcResponse>>;
  playVoice: (
    payload: TtsBinaryPayload,
    callbacks: { onStarted: () => void; onEnded: () => void },
  ) => Promise<boolean>;
  stopVoice: () => void;
  onSpeakingChange: (speaking: boolean, line: string | null) => void;
}

/**
 * Non-blocking live narration sequencer for Onboarding Stage 3.
 * Yields gracefully if a previous narration beat is still speaking so voice never stalls
 * folder scanning or hot-batch LLM block generation, and supports instant mute/cancel.
 */
export class OnboardingNarrationSequencer {
  private muted = false;
  private disposed = false;
  private speaking = false;
  private counter = 0;

  constructor(private readonly deps: OnboardingNarratorDeps) {}

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.stop();
    }
  }

  isMuted(): boolean {
    return this.muted;
  }

  isSpeaking(): boolean {
    return this.speaking;
  }

  /**
   * Speaks a conversational beat if voice is ready, not muted, and not busy (unless `force` is set
   * for the final handoff line). Never throws or blocks caller progress.
   */
  async speakBeat(line: string, options?: { force?: boolean }): Promise<boolean> {
    if (this.disposed || this.muted || !this.deps.isVoiceReady()) {
      return false;
    }
    if (this.speaking && !options?.force) {
      return false;
    }
    if (options?.force && this.speaking) {
      this.deps.stopVoice();
      this.speaking = false;
    }

    const reqId = `onboard-narration-${++this.counter}`;
    try {
      const res = await this.deps.synthesizeTts(reqId, [line]);
      if (this.disposed || this.muted || !res.ok || res.data.cancelled) {
        return false;
      }
      const payload = res.data.payload;
      if (this.speaking && !options?.force) {
        return false;
      }

      return await new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          this.speaking = false;
          this.deps.onSpeakingChange(false, null);
          resolve(ok);
        };

        this.speaking = true;
        this.deps.onSpeakingChange(true, line);
        void this.deps
          .playVoice(payload, {
            onStarted: () => {
              if (!this.disposed && !this.muted) {
                this.speaking = true;
                this.deps.onSpeakingChange(true, line);
              }
            },
            onEnded: () => done(true),
          })
          .then((started) => {
            if (!started) done(false);
          })
          .catch(() => done(false));
      });
    } catch {
      this.speaking = false;
      this.deps.onSpeakingChange(false, null);
      return false;
    }
  }

  stop(): void {
    this.speaking = false;
    this.deps.stopVoice();
    this.deps.onSpeakingChange(false, null);
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }
}
