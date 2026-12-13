import {
  CURATED_BANK_TARGET_COUNT,
  formatLocalClockLabel,
  type CuratedBlockRecord,
  type DirectorPlanMode,
  type DirectorPlanResult,
  type SessionTrackFeedback,
  type SessionTrackOutcome,
} from '../../shared/director';
import {
  buildTwoBeatFmTransition,
  detectScriptLeakOrGibberish,
} from '../../shared/fmTransitions';
import type {
  IntroPlanDiagnostics,
  IpcResult,
  TrackIntroAnalysis,
  TrackRecord,
} from '../../shared/types';
import type { TtsBinaryPayload } from '../../shared/ttsFrame';
import type { TtsSynthesizeIpcResponse } from '../../shared/ipc';
import type {
  QueueMutationReason,
  SpeechDiagnosticStatus,
} from './audioEngine';
import {
  buildDefaultIntroPlan,
  planIntroChoreography,
  type IntroPlan,
} from './introChoreography';
import { AUDIO_DEFAULTS } from './playbackFsm';

/** Pre-render upcoming transition speech & pre-buffer deck ~25 s before track end for 0 ms dead air. */
export const PRE_RENDER_LEAD_SEC = 25;
/** Short tracks (< 15 s) skip overlapping mid-block outro speech when voice is already speaking. */
export const SHORT_TRACK_GUARD_SEC = 15;

export interface BroadcastAudioAdapter {
  playSeed(track: TrackRecord, upcomingQueue?: TrackRecord[]): Promise<void>;
  applyPlannedUpcoming(vibeLabel: string, plannedTracks: TrackRecord[], append?: boolean): void;
  fadeOutForDjShift(fadeSec?: number): number;
  startPlannedShiftBlock(vibeLabel: string, tracks: TrackRecord[], fadeInSec?: number): Promise<void>;
  startPlannedShiftBlockWithIntro?(
    vibeLabel: string,
    tracks: TrackRecord[],
    voiceReqNum: number,
    voicePayload: TtsBinaryPayload | null,
    introPlan: IntroPlan | null,
    diagnostics?: IntroPlanDiagnostics | null,
    expectedTargetTrackId?: number | null,
  ): Promise<void>;
  applyCoordinatedTrackTransitionIntro?(
    reqNum: number,
    voicePayload: TtsBinaryPayload,
    introPlan: IntroPlan,
    diagnostics?: IntroPlanDiagnostics | null,
    expectedTargetTrackId?: number | null,
  ): Promise<{ ok: boolean; cancelled?: boolean; sampleRate?: number }>;
  setBroadcastPlanning(mode: 'seed' | 'shift'): number;
  markBroadcastIdle(reqNum: number): void;
  playShiftBumper?(
    reqNum: number,
    payload: TtsBinaryPayload,
  ): Promise<{ ok: boolean; cancelled?: boolean; sampleRate?: number }>;
  playPreparedVoice(
    reqNum: number,
    payload: TtsBinaryPayload,
    options?: {
      skipMusicBusDuck?: boolean;
      expectedTargetTrackId?: number | null;
      targetPhase?: 'pre_roll' | 'active_track';
    },
  ): Promise<{ ok: boolean; cancelled?: boolean; sampleRate?: number }>;
  getCurrentTrack(): TrackRecord | null;
  getRemainingSec?(): number | null;
  getQueueRevision?(): number;
  subscribeQueueMutation?(
    listener: (info: {
      queueRevision: number;
      reason: QueueMutationReason | string;
      committedTrackId?: number | null;
    }) => void,
  ): () => void;
  setLastSpeechStatus?(status: SpeechDiagnosticStatus): void;
  getSnapshot(): {
    vibeLabel: string;
    moodPrompt: string;
    queue: TrackRecord[];
    queueIndex: number;
    queueRevision?: number;
    lastSpeechStatus?: SpeechDiagnosticStatus;
    broadcast: { requestId: number; phase?: string };
  };
}

export interface BroadcastDirectorDeps {
  audio: BroadcastAudioAdapter;
  getLibraryRevision: () => number;
  isVoiceReady: () => boolean;
  getTracksPerSet?: () => number;
  planBlock: (payload: {
    requestId: string;
    mode: DirectorPlanMode;
    seedTrackId: number | null;
    excludeTrackIds?: number[];
    moodPrompt?: string;
    artistQuery?: string;
    tracksPerSet?: number;
    previousVibe?: string;
    libraryRevision: number;
    localClockLabel?: string;
    sessionHistory?: SessionTrackFeedback[];
    recentHostLines?: string[];
  }) => Promise<IpcResult<DirectorPlanResult>>;
  cancelPlan: (requestId?: string) => Promise<unknown>;
  synthesizeTts: (
    requestId: string,
    phrases: string[],
  ) => Promise<IpcResult<TtsSynthesizeIpcResponse>>;
  cancelTts: (requestId: string) => Promise<unknown>;
  getShiftBumper?: (kind: 'general' | 'mood') => Promise<IpcResult<TtsBinaryPayload | null>>;
  popBankBlock?: (payload: {
    previousVibe?: string;
    currentTrackId?: number | null;
    excludeTrackIds?: number[];
    libraryRevision: number;
  }) => Promise<IpcResult<CuratedBlockRecord | null>>;
  replenishBank?: (payload: {
    targetCount?: number;
    tracksPerSet?: number;
    libraryRevision: number;
    background?: boolean;
  }) => Promise<unknown>;
  analyzeIntro?: (
    track: TrackRecord,
    signal?: AbortSignal,
  ) => Promise<{ analysis: TrackIntroAnalysis; cached: boolean } | null>;
}

interface DeferredTransitionScript {
  expectedTargetTrackId: number;
  expectedFromTrackId?: number;
  queueRevision: number;
  reqNum: number;
  phrases: string[];
  kind: 'intro' | 'bridge';
}

interface PreparedTransitionVoice {
  expectedTargetTrackId: number;
  expectedFromTrackId?: number;
  queueRevision: number;
  reqNum: number;
  payload: TtsBinaryPayload;
}

interface BoundOutroBridge {
  expectedTargetTrackId: number;
  phrases: string[];
}

/**
 * Coordinates Start-From-Song background planning, ~20 s pre-rendered Azelma Track 0 -> Track 1
 * intro speech & mid-block outro bridges (0 ms transition dead air), short-track guards,
 * automatic lookahead continuation, and rapid DJ Orb / mood shift preemption.
 */
export class BroadcastDirector {
  private activePlanReqId: string | null = null;
  private activeTtsReqId: string | null = null;
  private pendingIntroScript: DeferredTransitionScript | null = null;
  private pendingTransitionVoice: PreparedTransitionVoice | null = null;
  private preRenderInFlightKey: string | null = null;
  private preRenderInFlightTargetId: number | null = null;
  private preRenderInFlightPromise: Promise<void> | null = null;
  private outroBridgesByTrackId = new Map<number, BoundOutroBridge>();
  private continuationTriggeredForLastTrackId: number | null = null;
  private preGeneratedNextBlock: {
    plan: DirectorPlanResult;
    tracks: TrackRecord[];
  } | null = null;
  private introAnalysisCache = new Map<number, { analysis: TrackIntroAnalysis; cached: boolean }>();
  private introAnalysisInFlight = new Map<
    number,
    Promise<{ analysis: TrackIntroAnalysis; cached: boolean } | null>
  >();
  private sessionHistory: SessionTrackFeedback[] = [];
  private recentHostLines: string[] = [];
  private shiftCallSeq = 0;
  private bankReplenishTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubQueueMutation: (() => void) | null = null;
  private disruptiveMutationSeq = 0;
  private committingOwnShift = false;
  private lastSpeechStatus: SpeechDiagnosticStatus = 'idle';

  constructor(private readonly deps: BroadcastDirectorDeps) {
    this.unsubQueueMutation =
      this.deps.audio.subscribeQueueMutation?.((info) => {
        this.handleQueueMutation(info.queueRevision, info.reason, info.committedTrackId);
      }) ?? null;
  }

  getLastSpeechStatus(): SpeechDiagnosticStatus {
    return this.lastSpeechStatus;
  }

  private recordSpeechStatus(status: SpeechDiagnosticStatus): void {
    this.lastSpeechStatus = status;
    this.deps.audio.setLastSpeechStatus?.(status);
  }

  private syncSpeechPlayedFromEngine(): void {
    const engineStatus = this.deps.audio.getSnapshot().lastSpeechStatus;
    if (!engineStatus || engineStatus === 'idle' || engineStatus === 'played') {
      this.recordSpeechStatus('played');
    } else {
      this.lastSpeechStatus = engineStatus;
    }
  }

  private getCurrentQueueRevision(): number {
    if (this.deps.audio.getQueueRevision) {
      return this.deps.audio.getQueueRevision();
    }
    return this.deps.audio.getSnapshot().queueRevision ?? 0;
  }

  /**
   * Mutation-scoped invalidation guard:
   * - `'natural_advance'`: NEVER wipes `outroBridgesByTrackId` or valid matching speech when advancing
   *   normally to the expected next track.
   * - `'director_plan'`: NEVER wipes `outroBridgesByTrackId` or self-invalidates valid planned/pre-rendered
   *   speech as long as the committed target track still matches.
   * - `'shift'`: ignores our own in-flight shift commit (`committingOwnShift`), but invalidates stale state
   *   on any competing/external shift.
   * - `'user_edit'` / `'playback_failure'` (and legacy external reasons): strictly disruptive; immediately
   *   discards stale pre-rendered TTS and cancels in-flight synthesis so Song A speech can NEVER play over Song B.
   */
  handleQueueMutation(
    newQueueRevision?: number,
    reason: QueueMutationReason | string = 'user_edit',
    committedTrackId?: number | null,
  ): void {
    const rev = newQueueRevision ?? this.getCurrentQueueRevision();

    // 1. Natural playback advance to expected next track -> preserve matching speech & all outro bridges
    if (reason === 'natural_advance') {
      if (
        committedTrackId != null &&
        this.pendingTransitionVoice &&
        this.pendingTransitionVoice.expectedTargetTrackId !== committedTrackId
      ) {
        this.pendingTransitionVoice = null;
        this.recordSpeechStatus('discarded:target_mismatch');
      }
      if (
        committedTrackId != null &&
        this.preRenderInFlightKey &&
        this.preRenderInFlightTargetId !== null &&
        this.preRenderInFlightTargetId !== committedTrackId
      ) {
        if (this.activeTtsReqId && this.activeTtsReqId.startsWith('tts-')) {
          const id = this.activeTtsReqId;
          this.activeTtsReqId = null;
          void this.deps.cancelTts(id);
        }
        this.preRenderInFlightKey = null;
        this.preRenderInFlightTargetId = null;
        this.preRenderInFlightPromise = null;
      }
      return;
    }

    // 2. BroadcastDirector's own planned queue updates -> preserve bridges & matching speech (sync rev)
    if (
      reason === 'director_plan' ||
      reason === 'apply_planned_replace' ||
      reason === 'apply_planned_append'
    ) {
      const snap = this.deps.audio.getSnapshot();
      const actualNextId = snap.queue[snap.queueIndex + 1]?.id ?? null;
      const actualCurrentId = this.deps.audio.getCurrentTrack()?.id ?? snap.queue[snap.queueIndex]?.id ?? null;
      const matchesActiveOrNext = (targetId: number) =>
        (actualNextId !== null && targetId === actualNextId) ||
        (actualCurrentId !== null && targetId === actualCurrentId);

      if (this.pendingTransitionVoice) {
        if (matchesActiveOrNext(this.pendingTransitionVoice.expectedTargetTrackId)) {
          this.pendingTransitionVoice = {
            ...this.pendingTransitionVoice,
            queueRevision: rev,
          };
        } else {
          this.pendingTransitionVoice = null;
          this.recordSpeechStatus('discarded:queue_mutated');
        }
      }
      if (this.pendingIntroScript) {
        if (matchesActiveOrNext(this.pendingIntroScript.expectedTargetTrackId)) {
          this.pendingIntroScript = {
            ...this.pendingIntroScript,
            queueRevision: rev,
          };
        } else {
          this.pendingIntroScript = null;
        }
      }
      if (
        this.preRenderInFlightKey &&
        this.preRenderInFlightTargetId !== null &&
        !matchesActiveOrNext(this.preRenderInFlightTargetId)
      ) {
        if (this.activeTtsReqId && this.activeTtsReqId.startsWith('tts-')) {
          const id = this.activeTtsReqId;
          this.activeTtsReqId = null;
          void this.deps.cancelTts(id);
        }
        this.preRenderInFlightKey = null;
        this.preRenderInFlightTargetId = null;
        this.preRenderInFlightPromise = null;
      }
      return;
    }

    // 3. Own in-flight shift commit -> never self-invalidate
    if (
      (reason === 'shift' || reason === 'start_shift_block' || reason === 'start_shift_block_intro') &&
      this.committingOwnShift
    ) {
      return;
    }

    // 4. External / disruptive mutation ('user_edit', 'playback_failure', competing 'shift', etc.)
    this.disruptiveMutationSeq += 1;

    if (reason === 'shift') {
      this.outroBridgesByTrackId.clear();
    }

    if (this.pendingTransitionVoice && this.pendingTransitionVoice.queueRevision !== rev) {
      this.pendingTransitionVoice = null;
      this.recordSpeechStatus('discarded:queue_mutated');
    } else if (this.pendingTransitionVoice) {
      // Even if a mock didn't increment rev, external user_edit / playback_failure invalidates cached clip
      this.pendingTransitionVoice = null;
      this.recordSpeechStatus('discarded:queue_mutated');
    }

    // Cancel any in-flight pre-render TTS if queue changed underneath it
    if (this.preRenderInFlightKey) {
      if (this.activeTtsReqId && this.activeTtsReqId.startsWith('tts-')) {
        const id = this.activeTtsReqId;
        this.activeTtsReqId = null;
        void this.deps.cancelTts(id);
      }
      this.preRenderInFlightKey = null;
      this.preRenderInFlightTargetId = null;
      this.preRenderInFlightPromise = null;
    }

    // Verify deferred intro still matches actual next track
    if (this.pendingIntroScript && this.pendingIntroScript.queueRevision !== rev) {
      const snap = this.deps.audio.getSnapshot();
      const actualNext = snap.queue[snap.queueIndex + 1] ?? null;
      if (!actualNext || actualNext.id !== this.pendingIntroScript.expectedTargetTrackId) {
        this.pendingIntroScript = null;
        this.recordSpeechStatus('discarded:queue_mutated');
      }
    }
  }

  /**
   * Registers `outro_bridge` cues AFTER committing the queue, validating each `(tracks[i] -> tracks[i+1])`
   * pair against the committed queue adjacency when available (and strictly clearing the final track).
   */
  private registerBoundOutroBridges(
    items: ReadonlyArray<{ track: TrackRecord; outroBridge: string[] | null }>,
  ): void {
    const snap = this.deps.audio.getSnapshot();
    const committedQueue = snap.queue;
    const adjacentNextByFromId = new Map<number, number>();
    for (let i = 0; i < committedQueue.length - 1; i += 1) {
      adjacentNextByFromId.set(committedQueue[i].id, committedQueue[i + 1].id);
    }
    const useCommittedCheck = committedQueue.length >= 2;

    for (let i = 0; i < items.length - 1; i += 1) {
      const item = items[i];
      const nextItem = items[i + 1];
      if (!item.outroBridge || item.outroBridge.length === 0 || !nextItem) continue;
      if (useCommittedCheck && adjacentNextByFromId.get(item.track.id) !== nextItem.track.id) {
        continue;
      }
      this.outroBridgesByTrackId.set(item.track.id, {
        expectedTargetTrackId: nextItem.track.id,
        phrases: item.outroBridge,
      });
    }
    // Strictly guarantee the final track NEVER holds an outro_bridge
    const last = items[items.length - 1];
    if (last) {
      this.outroBridgesByTrackId.delete(last.track.id);
    }
    if (committedQueue.length > 0) {
      this.outroBridgesByTrackId.delete(committedQueue[committedQueue.length - 1].id);
    }
  }

  /**
   * Final pre-TTS leak & gibberish gate:
   * - Guarantees DJ shifts never go silent when a voice is active (rebuilds empty intros).
   * - Rejects and deterministically replaces any leaked JSON schema keys, mashed/glued
   *   candidate metadata, or abnormal spacing/mojibake BEFORE it can ever reach TTS or captions.
   */
  private guardPhrasesBeforeTts(
    rawPhrases: readonly string[],
    outgoingTrack: TrackRecord | null,
    targetTrack: TrackRecord | null,
    blockVibe: string | null,
    userMoodRequest?: string | null,
    allowEmpty = false,
  ): string[] {
    const cleaned = rawPhrases.map((s) => s.trim()).filter(Boolean);
    if (cleaned.length === 0) {
      if (allowEmpty || !targetTrack) return [];
      return buildTwoBeatFmTransition(outgoingTrack, targetTrack, {
        blockVibe,
        userMoodRequest: userMoodRequest?.trim() || null,
        recentHostLines: this.recentHostLines,
        seedOffset: targetTrack.id,
      });
    }

    const joined = cleaned.join(' ');
    const leakReason = detectScriptLeakOrGibberish(joined, outgoingTrack, targetTrack);
    if (leakReason) {
      if (!targetTrack) return [];
      return buildTwoBeatFmTransition(outgoingTrack, targetTrack, {
        blockVibe,
        userMoodRequest: userMoodRequest?.trim() || null,
        recentHostLines: this.recentHostLines,
        seedOffset: targetTrack.id,
      });
    }

    return cleaned;
  }

  private ensureShiftIntroScript(
    rawIntro: readonly string[],
    outgoingTrack: TrackRecord | null,
    firstTrack: TrackRecord | null,
    blockVibe: string | null,
    userMoodRequest?: string | null,
  ): string[] {
    return this.guardPhrasesBeforeTts(
      rawIntro,
      outgoingTrack,
      firstTrack,
      blockVibe,
      userMoodRequest,
      false,
    );
  }

  dispose(): void {
    this.unsubQueueMutation?.();
    this.unsubQueueMutation = null;
    this.cancelInFlight();
  }

  private recordSessionTrack(track: TrackRecord | null | undefined, outcome: SessionTrackOutcome): void {
    if (!track) return;
    // Avoid duplicating the exact same track back-to-back with the same outcome
    const last = this.sessionHistory[this.sessionHistory.length - 1];
    if (last && last.trackId === track.id) {
      last.outcome = outcome;
      return;
    }
    this.sessionHistory.push({
      trackId: track.id,
      title: track.displayTitle,
      artist: track.displayArtist,
      album: track.displayAlbum,
      genre: track.embeddedGenre ?? '',
      outcome,
    });
    if (this.sessionHistory.length > 5) {
      this.sessionHistory = this.sessionHistory.slice(-5);
    }
  }

  private recordHostLine(phrases: readonly string[] | null | undefined): void {
    if (!phrases || phrases.length === 0) return;
    const line = phrases
      .map((p) => p.trim())
      .filter(Boolean)
      .join(' ')
      .slice(0, 195);
    if (!line) return;
    if (this.recentHostLines[this.recentHostLines.length - 1] === line) return;
    this.recentHostLines.push(line);
    if (this.recentHostLines.length > 3) {
      this.recentHostLines = this.recentHostLines.slice(-3);
    }
  }

  getShowMemorySnapshot(): {
    sessionHistory: SessionTrackFeedback[];
    recentHostLines: string[];
  } {
    return {
      sessionHistory: [...this.sessionHistory],
      recentHostLines: [...this.recentHostLines],
    };
  }

  private prefetchIntroAnalysis(
    track: TrackRecord | null | undefined,
  ): Promise<{ analysis: TrackIntroAnalysis; cached: boolean } | null> {
    if (!track || !this.deps.analyzeIntro) return Promise.resolve(null);
    const existing = this.introAnalysisCache.get(track.id);
    if (existing && existing.analysis.mtimeMs === track.mtimeMs) {
      return Promise.resolve(existing);
    }
    const inFlight = this.introAnalysisInFlight.get(track.id);
    if (inFlight) return inFlight;

    const p = this.deps
      .analyzeIntro(track)
      .then((res) => {
        if (res) {
          this.introAnalysisCache.set(track.id, res);
          // Bound in-memory cache to 24 recent tracks
          if (this.introAnalysisCache.size > 24) {
            const oldestKey = this.introAnalysisCache.keys().next().value;
            if (oldestKey !== undefined) this.introAnalysisCache.delete(oldestKey);
          }
        }
        return res;
      })
      .catch(() => null)
      .finally(() => {
        if (this.introAnalysisInFlight.get(track.id) === p) {
          this.introAnalysisInFlight.delete(track.id);
        }
      });

    this.introAnalysisInFlight.set(track.id, p);
    return p;
  }

  private async resolveIntroPlan(
    track: TrackRecord,
    voiceDurationMs: number,
    maxWaitMs = 1800,
  ): Promise<{ plan: IntroPlan; diagnostics: IntroPlanDiagnostics }> {
    let result: { analysis: TrackIntroAnalysis; cached: boolean } | null = null;
    if (this.deps.analyzeIntro) {
      const existing = this.introAnalysisCache.get(track.id);
      if (existing && existing.analysis.mtimeMs === track.mtimeMs) {
        result = existing;
      } else {
        result = await Promise.race([
          this.prefetchIntroAnalysis(track),
          new Promise<null>((r) => setTimeout(() => r(null), maxWaitMs)),
        ]);
      }
    }

    const plan = result
      ? planIntroChoreography(result.analysis, voiceDurationMs, track.durationMs)
      : buildDefaultIntroPlan(voiceDurationMs, track.durationMs);

    const diagnostics: IntroPlanDiagnostics = {
      trackId: track.id,
      trackTitle: track.displayTitle,
      strategy: plan.strategy,
      postMs: plan.effectivePostMs,
      fadeInSec: Number((plan.fadeInDurationMs / 1000).toFixed(2)),
      voiceEntryMs: plan.voiceDelayFromTrackStartMs,
      trackStartDelayMs: plan.trackStartDelayFromVoiceMs,
      holdBedGainDb: plan.holdBedGainDb,
      cached: result?.cached ?? false,
    };

    return { plan, diagnostics };
  }

  private cancelInFlight(): void {
    if (this.bankReplenishTimer) {
      clearTimeout(this.bankReplenishTimer);
      this.bankReplenishTimer = null;
    }
    if (this.activePlanReqId) {
      const id = this.activePlanReqId;
      this.activePlanReqId = null;
      void this.deps.cancelPlan(id);
    }
    if (this.activeTtsReqId) {
      const id = this.activeTtsReqId;
      this.activeTtsReqId = null;
      void this.deps.cancelTts(id);
    }
    this.pendingIntroScript = null;
    this.pendingTransitionVoice = null;
    this.preRenderInFlightKey = null;
    this.preRenderInFlightTargetId = null;
    this.preRenderInFlightPromise = null;
  }

  /**
   * Called when user scrubs/seeks inside the active track.
   * Cancels any stale pre-render if seeking near the end so speech never strands or double-fires.
   */
  handleUserSeek(remainingSec: number | null): void {
    if (remainingSec !== null && remainingSec <= 5) {
      if (this.activeTtsReqId) {
        const id = this.activeTtsReqId;
        this.activeTtsReqId = null;
        void this.deps.cancelTts(id);
      }
      this.preRenderInFlightKey = null;
      this.preRenderInFlightTargetId = null;
      this.preRenderInFlightPromise = null;
      this.pendingTransitionVoice = null;
    }
  }

  /**
   * Hands off directly into a pre-generated curated block (used by Onboarding Stage 3
   * zero-silence transition into Block 1 Track 1, and instant bank shifts).
   */
  async startCuratedBlock(
    block: CuratedBlockRecord,
    preSynthesizedVoice?: TtsBinaryPayload | null,
  ): Promise<void> {
    if (block.tracks.length === 0) return;
    this.preGeneratedNextBlock = null;
    this.cancelInFlight();
    this.outroBridgesByTrackId.clear();
    this.continuationTriggeredForLastTrackId = null;

    const orderedTracks = block.tracks.map((t) => t.track);
    const outgoingTrack = this.deps.audio.getCurrentTrack();
    const effectiveIntroScript = this.ensureShiftIntroScript(
      block.introScript,
      outgoingTrack,
      orderedTracks[0] ?? null,
      block.blockVibe,
    );

    const reqNum = this.deps.audio.setBroadcastPlanning('shift');
    const introPrefetch = this.prefetchIntroAnalysis(orderedTracks[0]);
    let leadInVoice: TtsBinaryPayload | null = preSynthesizedVoice ?? null;

    if (!leadInVoice && !this.deps.isVoiceReady()) {
      this.recordSpeechStatus('skipped:no_voice');
    } else if (!leadInVoice && this.deps.isVoiceReady() && effectiveIntroScript.length > 0) {
      const ttsId = `tts-curated-${reqNum}`;
      this.activeTtsReqId = ttsId;
      const ttsRes = await this.deps.synthesizeTts(ttsId, effectiveIntroScript);
      if (this.activeTtsReqId === ttsId) this.activeTtsReqId = null;
      if (
        this.deps.audio.getSnapshot().broadcast.requestId === reqNum &&
        ttsRes.ok &&
        !ttsRes.data.cancelled
      ) {
        leadInVoice = ttsRes.data.payload;
      } else if (!ttsRes.ok) {
        this.recordSpeechStatus('skipped:sidecar_offline');
      }
    }

    if (this.deps.audio.getSnapshot().broadcast.requestId !== reqNum) {
      this.recordSpeechStatus('discarded:superseded');
      return;
    }
    if (leadInVoice) this.recordHostLine(effectiveIntroScript);

    this.committingOwnShift = true;
    try {
      if (leadInVoice && this.deps.audio.startPlannedShiftBlockWithIntro) {
        await Promise.race([introPrefetch, new Promise((r) => setTimeout(r, 900))]);
        const { plan: introPlan, diagnostics } = await this.resolveIntroPlan(
          orderedTracks[0],
          leadInVoice.meta.durationMs,
          400,
        );
        await this.deps.audio.startPlannedShiftBlockWithIntro(
          block.blockVibe,
          orderedTracks,
          reqNum,
          leadInVoice,
          introPlan,
          diagnostics,
          orderedTracks[0].id,
        );
        this.syncSpeechPlayedFromEngine();
      } else {
        await this.deps.audio.startPlannedShiftBlock(
          block.blockVibe,
          orderedTracks,
          AUDIO_DEFAULTS.DJ_TRACK_FADE_IN_SEC,
        );
        if (leadInVoice) {
          const playRes = await this.deps.audio.playPreparedVoice(reqNum, leadInVoice, {
            expectedTargetTrackId: orderedTracks[0].id,
          });
          if (playRes.ok) this.recordSpeechStatus('played');
        } else {
          this.deps.audio.markBroadcastIdle(reqNum);
        }
      }
    } finally {
      this.committingOwnShift = false;
    }

    // Populate outroBridgesByTrackId AFTER committing the queue
    this.registerBoundOutroBridges(block.tracks);
  }

  private scheduleBankReplenish(): void {
    if (!this.deps.replenishBank) return;
    if (this.bankReplenishTimer) {
      clearTimeout(this.bankReplenishTimer);
      this.bankReplenishTimer = null;
    }
    const rev = this.deps.getLibraryRevision();
    const tracksPerSet = this.deps.getTracksPerSet?.();
    this.bankReplenishTimer = setTimeout(() => {
      this.bankReplenishTimer = null;
      void this.deps
        .replenishBank?.({
          targetCount: CURATED_BANK_TARGET_COUNT,
          ...(tracksPerSet !== undefined ? { tracksPerSet } : {}),
          libraryRevision: rev,
          background: true,
        })
        ?.catch(() => undefined);
    }, 1500);
  }

  /**
   * Starts playing an ordered album (or shuffled album) from the selected track onward while
   * keeping the full remaining album intact in Up Next; lookahead AI continuation triggers
   * seamlessly when the final track of the album begins.
   */
  async startAlbumPlayback(
    albumTitle: string,
    orderedTracks: TrackRecord[],
  ): Promise<void> {
    if (orderedTracks.length === 0) return;
    this.cancelInFlight();
    this.outroBridgesByTrackId.clear();
    this.continuationTriggeredForLastTrackId = null;
    this.preGeneratedNextBlock = null;

    const [firstTrack, ...rest] = orderedTracks;
    await this.deps.audio.playSeed(firstTrack, rest);
    const reqNum = this.deps.audio.getSnapshot().broadcast.requestId;
    this.deps.audio.markBroadcastIdle(reqNum);
    if (albumTitle.trim()) {
      this.deps.audio.applyPlannedUpcoming(albumTitle.trim(), rest, false);
    }
  }

  /**
   * 1. Start playing seed track immediately (0 ms AI delay).
   * 2. Plan 3-5 upcoming tracks in background via ephemeral utilityProcess.
   * 3. Queue intro_script for ~20 s lead pre-render (or immediate pre-render if < 20 s remain).
   */
  async startFromSeed(
    seedTrack: TrackRecord,
    fallbackUpcoming: TrackRecord[] = [],
  ): Promise<DirectorPlanResult | null> {
    this.cancelInFlight();
    this.outroBridgesByTrackId.clear();
    this.continuationTriggeredForLastTrackId = null;

    // Zero AI delay: seed track begins immediately on Deck A
    await this.deps.audio.playSeed(seedTrack, fallbackUpcoming.slice(0, 8));

    const reqNum = this.deps.audio.setBroadcastPlanning('seed');
    const reqId = `dir-${reqNum}`;
    this.activePlanReqId = reqId;
    const rev = this.deps.getLibraryRevision();
    const moodPrompt = this.deps.audio.getSnapshot().moodPrompt;

    const tracksPerSet = this.deps.getTracksPerSet?.();
    const res = await this.deps.planBlock({
      requestId: reqId,
      mode: 'seed',
      seedTrackId: seedTrack.id,
      moodPrompt,
      ...(tracksPerSet !== undefined ? { tracksPerSet } : {}),
      previousVibe: this.deps.audio.getSnapshot().vibeLabel,
      libraryRevision: rev,
      localClockLabel: formatLocalClockLabel(),
      sessionHistory: [...this.sessionHistory],
      recentHostLines: [...this.recentHostLines],
    });

    if (this.activePlanReqId === reqId) {
      this.activePlanReqId = null;
    }
    if (this.deps.audio.getSnapshot().broadcast.requestId !== reqNum) {
      return null;
    }
    if (!res.ok || res.data.staleRejected || res.data.tracks.length === 0) {
      this.deps.audio.markBroadcastIdle(reqNum);
      return res.ok ? res.data : null;
    }

    const plan = res.data;
    const plannedTracks = plan.tracks.map((t) => t.track);

    // Commit queue FIRST, then bind outroBridgesByTrackId & introScript to post-commit queueRevision
    this.deps.audio.applyPlannedUpcoming(plan.blockVibe, plannedTracks, false);
    this.registerBoundOutroBridges(plan.tracks);
    const postApplySnap = this.deps.audio.getSnapshot();
    const postApplyQueueRev = this.getCurrentQueueRevision();
    const committedNextTrack = postApplySnap.queue[postApplySnap.queueIndex + 1] ?? null;
    if (committedNextTrack) {
      void this.prefetchIntroAnalysis(committedNextTrack);
    }

    let voiceScheduledOrReady = false;
    if (!this.deps.isVoiceReady()) {
      this.recordSpeechStatus('skipped:no_voice');
    } else if (
      plan.introScript.length > 0 &&
      plannedTracks[0] &&
      committedNextTrack &&
      committedNextTrack.id === plannedTracks[0].id
    ) {
      this.pendingIntroScript = {
        expectedTargetTrackId: plannedTracks[0].id,
        expectedFromTrackId: seedTrack.id,
        queueRevision: postApplyQueueRev,
        reqNum,
        phrases: plan.introScript,
        kind: 'intro',
      };
      const remainingSec = this.deps.audio.getRemainingSec?.() ?? null;
      // Trigger immediately if < 25 s remain (or duration unknown in tests); else wait for 25 s lead window
      if (remainingSec === null || remainingSec <= PRE_RENDER_LEAD_SEC) {
        voiceScheduledOrReady = await this.preRenderScript(this.pendingIntroScript);
      } else {
        voiceScheduledOrReady = true;
      }
    } else if (plan.introScript.length === 0) {
      this.recordSpeechStatus('skipped:empty_script');
    } else {
      this.recordSpeechStatus('discarded:target_mismatch');
    }

    if (!voiceScheduledOrReady) {
      this.deps.audio.markBroadcastIdle(reqNum);
    }

    return plan;
  }

  /**
   * Called periodically by audio engine clock to trigger Azelma TTS synthesis ~20 s
   * before the current track's outro window so transitions fire with 0 ms dead air.
   */
  notifyPlaybackProgress(info: {
    currentTrack: TrackRecord | null;
    nextTrack: TrackRecord | null;
    remainingSec: number;
    durationSec: number;
  }): void {
    if (!info.currentTrack || !info.nextTrack || !this.deps.isVoiceReady()) return;
    if (!Number.isFinite(info.remainingSec) || info.remainingSec > PRE_RENDER_LEAD_SEC || info.remainingSec <= 0.4) {
      return;
    }

    const snap = this.deps.audio.getSnapshot();
    const currentQueueRev = this.getCurrentQueueRevision();
    const isShortTrack = info.durationSec > 0 && info.durationSec < SHORT_TRACK_GUARD_SEC;
    if (isShortTrack && snap.broadcast.phase === 'DJ_SPEAKING') {
      return;
    }

    // Proactively discard any cached voice that no longer matches the committed next track or queueRevision
    if (
      this.pendingTransitionVoice &&
      (this.pendingTransitionVoice.expectedTargetTrackId !== info.nextTrack.id ||
        this.pendingTransitionVoice.queueRevision !== currentQueueRev)
    ) {
      this.pendingTransitionVoice = null;
    }

    // 1. Pre-render Track 0 -> Track 1 intro_script + analyze Track 1 intro in parallel
    if (
      this.pendingIntroScript &&
      this.pendingIntroScript.expectedTargetTrackId === info.nextTrack.id &&
      this.pendingIntroScript.queueRevision === currentQueueRev &&
      (!this.pendingIntroScript.expectedFromTrackId ||
        this.pendingIntroScript.expectedFromTrackId === info.currentTrack.id)
    ) {
      const script = this.pendingIntroScript;
      void this.prefetchIntroAnalysis(info.nextTrack);
      void this.preRenderScript(script);
      return;
    }

    // 2. Pre-render mid-block outro_bridge ONLY when bound expectedTargetTrackId === info.nextTrack.id
    if (
      this.pendingTransitionVoice?.expectedTargetTrackId === info.nextTrack.id &&
      this.pendingTransitionVoice.queueRevision === currentQueueRev
    ) {
      return;
    }
    const bridgeEntry = this.outroBridgesByTrackId.get(info.currentTrack.id);
    if (
      bridgeEntry &&
      bridgeEntry.phrases.length > 0 &&
      bridgeEntry.expectedTargetTrackId === info.nextTrack.id
    ) {
      const reqNum = snap.broadcast.requestId;
      void this.prefetchIntroAnalysis(info.nextTrack);
      void this.preRenderScript({
        expectedTargetTrackId: info.nextTrack.id,
        expectedFromTrackId: info.currentTrack.id,
        queueRevision: currentQueueRev,
        reqNum,
        phrases: bridgeEntry.phrases,
        kind: 'bridge',
      });
    }
  }

  private async preRenderScript(script: DeferredTransitionScript): Promise<boolean> {
    const key = `${script.kind}:${script.reqNum}:${script.queueRevision}:${script.expectedTargetTrackId}`;
    if (
      this.pendingTransitionVoice &&
      this.pendingTransitionVoice.expectedTargetTrackId === script.expectedTargetTrackId &&
      this.pendingTransitionVoice.queueRevision === script.queueRevision
    ) {
      return true;
    }
    if (this.preRenderInFlightKey === key && this.preRenderInFlightPromise) {
      await this.preRenderInFlightPromise;
      return true;
    }

    this.preRenderInFlightKey = key;
    this.preRenderInFlightTargetId = script.expectedTargetTrackId;
    if (script.kind === 'intro') {
      this.pendingIntroScript = null;
    }

    const ttsId = `tts-${script.kind}-${script.reqNum}-${script.expectedTargetTrackId}`;
    this.activeTtsReqId = ttsId;
    const startDisruptiveSeq = this.disruptiveMutationSeq;
    let ready = false;

    // Final pre-TTS schema-leak & gibberish gate
    const preSnap = this.deps.audio.getSnapshot();
    const targetTrack =
      preSnap.queue.find((t) => t.id === script.expectedTargetTrackId) ??
      (this.deps.audio.getCurrentTrack()?.id === script.expectedTargetTrackId
        ? this.deps.audio.getCurrentTrack()
        : null);
    const fromTrack =
      script.expectedFromTrackId != null
        ? preSnap.queue.find((t) => t.id === script.expectedFromTrackId) ??
          (this.deps.audio.getCurrentTrack()?.id === script.expectedFromTrackId
            ? this.deps.audio.getCurrentTrack()
            : null)
        : this.deps.audio.getCurrentTrack();
    const safePhrases = this.guardPhrasesBeforeTts(
      script.phrases,
      fromTrack,
      targetTrack,
      preSnap.vibeLabel,
      null,
      true,
    );
    if (safePhrases.length === 0) {
      this.preRenderInFlightKey = null;
      this.preRenderInFlightTargetId = null;
      this.preRenderInFlightPromise = null;
      this.activeTtsReqId = null;
      this.recordSpeechStatus('skipped:empty_script');
      return false;
    }

    const work = (async () => {
      try {
        const ttsRes = await this.deps.synthesizeTts(ttsId, safePhrases);
        if (this.activeTtsReqId === ttsId) this.activeTtsReqId = null;

        if (!ttsRes.ok) {
          this.recordSpeechStatus('skipped:sidecar_offline');
          return;
        }
        if (ttsRes.data.cancelled) {
          this.recordSpeechStatus('discarded:superseded');
          return;
        }

        const postSnap = this.deps.audio.getSnapshot();
        const postQueueRev = this.getCurrentQueueRevision();
        const postPhase = postSnap.broadcast.phase;
        const stillSameRequest =
          postSnap.broadcast.requestId === script.reqNum ||
          postPhase === 'IDLE' ||
          postPhase === 'ERROR_RECOVERABLE';
        const noDisruptiveMutation = this.disruptiveMutationSeq === startDisruptiveSeq;
        const postNextId = postSnap.queue[postSnap.queueIndex + 1]?.id ?? null;
        const postCurrentId =
          this.deps.audio.getCurrentTrack()?.id ?? postSnap.queue[postSnap.queueIndex]?.id ?? null;
        const targetStillInQueue =
          postSnap.queue.length === 0 ||
          postNextId === script.expectedTargetTrackId ||
          postCurrentId === script.expectedTargetTrackId;
        const stillMatchesQueue =
          noDisruptiveMutation &&
          (postQueueRev === script.queueRevision || targetStillInQueue);

        if (stillSameRequest && stillMatchesQueue) {
          this.pendingTransitionVoice = {
            expectedTargetTrackId: script.expectedTargetTrackId,
            expectedFromTrackId: script.expectedFromTrackId,
            queueRevision: postQueueRev,
            reqNum: script.reqNum,
            payload: ttsRes.data.payload,
          };
          ready = true;
        } else if (!noDisruptiveMutation) {
          this.recordSpeechStatus('discarded:queue_mutated');
        } else if (!stillSameRequest) {
          this.recordSpeechStatus('discarded:superseded');
        } else {
          this.recordSpeechStatus('discarded:target_mismatch');
        }
      } finally {
        if (this.preRenderInFlightKey === key) {
          this.preRenderInFlightKey = null;
          this.preRenderInFlightTargetId = null;
          this.preRenderInFlightPromise = null;
        }
      }
    })();

    this.preRenderInFlightPromise = work;
    await work;
    return ready;
  }

  /**
   * Called on deck track transition:
   * - Fires pre-rendered intro_script or outro_bridge over the transition with 0 ms dead air + -14 dB ducking.
   * - Guards short tracks (< 15 s) from overlapping speech collisions.
   * - Proactively plans a `mode: 'continue'` block when entering the final track of the block.
   */
  async handleTrackTransition(event: {
    outgoingTrack: TrackRecord | null;
    incomingTrack: TrackRecord;
    queueIndex: number;
    queueLength: number;
    outgoingProgressRatio?: number | null;
  }): Promise<void> {
    if (event.outgoingTrack) {
      const ratio = event.outgoingProgressRatio;
      const outcome: SessionTrackOutcome =
        typeof ratio === 'number' && Number.isFinite(ratio) && ratio < 0.35
          ? 'skipped_early'
          : 'completed';
      this.recordSessionTrack(event.outgoingTrack, outcome);
    }

    const snap = this.deps.audio.getSnapshot();
    const startDisruptiveSeq = this.disruptiveMutationSeq;
    const incomingDurSec = (event.incomingTrack.durationMs ?? 0) / 1000;
    const isShortIncoming = incomingDurSec > 0 && incomingDurSec < SHORT_TRACK_GUARD_SEC;

    // If user manually skipped while pre-render for this exact incoming track was already in flight, await it cleanly
    if (
      !this.pendingTransitionVoice &&
      this.preRenderInFlightPromise &&
      this.preRenderInFlightTargetId === event.incomingTrack.id
    ) {
      await this.preRenderInFlightPromise;
    }

    // Re-read current queue revision AFTER any awaited pre-render
    const currentQueueRev = this.getCurrentQueueRevision();

    // If user skipped Track 0 early (before the 25 s pre-render lead window), synthesize deferred intro_script now
    if (
      !this.pendingTransitionVoice &&
      this.pendingIntroScript &&
      this.pendingIntroScript.expectedTargetTrackId === event.incomingTrack.id &&
      this.disruptiveMutationSeq === startDisruptiveSeq &&
      this.deps.isVoiceReady()
    ) {
      const deferred = {
        ...this.pendingIntroScript,
        queueRevision: currentQueueRev,
      };
      await this.preRenderScript(deferred);
    }

    // Strict commit-time verification gate: discard any cached clip whose expectedTargetTrackId !== incomingTrack.id
    if (
      this.pendingTransitionVoice &&
      (this.pendingTransitionVoice.expectedTargetTrackId !== event.incomingTrack.id ||
        this.disruptiveMutationSeq !== startDisruptiveSeq ||
        (this.pendingTransitionVoice.expectedFromTrackId !== undefined &&
          event.outgoingTrack !== null &&
          this.pendingTransitionVoice.expectedFromTrackId !== event.outgoingTrack.id))
    ) {
      this.pendingTransitionVoice = null;
      this.recordSpeechStatus(
        this.disruptiveMutationSeq !== startDisruptiveSeq
          ? 'discarded:queue_mutated'
          : 'discarded:target_mismatch',
      );
    }

    // Fire pre-rendered voice with coordinated slow fade-in + analyzed entry point ONLY when target lock matches
    if (
      this.pendingTransitionVoice &&
      this.pendingTransitionVoice.expectedTargetTrackId === event.incomingTrack.id &&
      this.disruptiveMutationSeq === startDisruptiveSeq
    ) {
      const prepared = this.pendingTransitionVoice;
      this.pendingTransitionVoice = null;
      if (event.outgoingTrack) {
        this.outroBridgesByTrackId.delete(event.outgoingTrack.id);
      }
      if (isShortIncoming && snap.broadcast.phase === 'DJ_SPEAKING') {
        this.recordSpeechStatus('skipped:short_track_overlap');
      } else {
        this.recordHostLine(prepared.payload.meta.cues.map((c) => c.text));
        if (this.deps.audio.applyCoordinatedTrackTransitionIntro) {
          const { plan, diagnostics } = await this.resolveIntroPlan(
            event.incomingTrack,
            prepared.payload.meta.durationMs,
            600,
          );
          if (this.disruptiveMutationSeq === startDisruptiveSeq) {
            const res = await this.deps.audio.applyCoordinatedTrackTransitionIntro(
              prepared.reqNum,
              prepared.payload,
              plan,
              diagnostics,
              event.incomingTrack.id,
            );
            if (res.ok) this.recordSpeechStatus('played');
          } else {
            this.recordSpeechStatus('discarded:queue_mutated');
          }
        } else if (this.disruptiveMutationSeq === startDisruptiveSeq) {
          const res = await this.deps.audio.playPreparedVoice(prepared.reqNum, prepared.payload, {
            expectedTargetTrackId: event.incomingTrack.id,
          });
          if (res.ok) this.recordSpeechStatus('played');
        } else {
          this.recordSpeechStatus('discarded:queue_mutated');
        }
      }
    } else if (
      event.outgoingTrack &&
      !(isShortIncoming && snap.broadcast.phase === 'DJ_SPEAKING')
    ) {
      // Fallback: synthesize mid-block outro_bridge ONLY if bound expectedTargetTrackId === event.incomingTrack.id
      const bridgeEntry = this.outroBridgesByTrackId.get(event.outgoingTrack.id);
      if (
        bridgeEntry &&
        bridgeEntry.phrases.length > 0 &&
        bridgeEntry.expectedTargetTrackId === event.incomingTrack.id
      ) {
        if (!this.deps.isVoiceReady()) {
          this.recordSpeechStatus('skipped:no_voice');
        } else {
          this.outroBridgesByTrackId.delete(event.outgoingTrack.id);
          const safeBridgePhrases = this.guardPhrasesBeforeTts(
            bridgeEntry.phrases,
            event.outgoingTrack,
            event.incomingTrack,
            snap.vibeLabel,
            null,
            false,
          );
          const reqNum = snap.broadcast.requestId;
          const ttsId = `tts-bridge-${reqNum}-${event.outgoingTrack.id}`;
          this.activeTtsReqId = ttsId;
          const [ttsRes] = await Promise.all([
            this.deps.synthesizeTts(ttsId, safeBridgePhrases),
            this.prefetchIntroAnalysis(event.incomingTrack),
          ]);
          if (this.activeTtsReqId === ttsId) this.activeTtsReqId = null;
          if (!ttsRes.ok) {
            this.recordSpeechStatus('skipped:sidecar_offline');
          } else if (ttsRes.data.cancelled) {
            this.recordSpeechStatus('discarded:superseded');
          } else if (this.disruptiveMutationSeq !== startDisruptiveSeq) {
            this.recordSpeechStatus('discarded:queue_mutated');
          } else {
            const postSnap = this.deps.audio.getSnapshot();
            const stillValidReq =
              postSnap.broadcast.requestId === reqNum ||
              postSnap.broadcast.phase === 'IDLE' ||
              postSnap.broadcast.phase === 'ERROR_RECOVERABLE';
            if (stillValidReq) {
              this.recordHostLine(safeBridgePhrases);
              if (this.deps.audio.applyCoordinatedTrackTransitionIntro) {
                const { plan, diagnostics } = await this.resolveIntroPlan(
                  event.incomingTrack,
                  ttsRes.data.payload.meta.durationMs,
                  400,
                );
                if (this.disruptiveMutationSeq === startDisruptiveSeq) {
                  const res = await this.deps.audio.applyCoordinatedTrackTransitionIntro(
                    reqNum,
                    ttsRes.data.payload,
                    plan,
                    diagnostics,
                    event.incomingTrack.id,
                  );
                  if (res.ok) this.recordSpeechStatus('played');
                } else {
                  this.recordSpeechStatus('discarded:queue_mutated');
                }
              } else {
                const res = await this.deps.audio.playPreparedVoice(reqNum, ttsRes.data.payload, {
                  expectedTargetTrackId: event.incomingTrack.id,
                });
                if (res.ok) this.recordSpeechStatus('played');
              }
            } else {
              this.recordSpeechStatus('discarded:superseded');
            }
          }
        }
      }
    }

    // Automatic lookahead continuation on final track of the current block
    if (
      event.queueLength > 0 &&
      event.queueIndex >= event.queueLength - 1 &&
      this.continuationTriggeredForLastTrackId !== event.incomingTrack.id &&
      !this.activePlanReqId
    ) {
      this.continuationTriggeredForLastTrackId = event.incomingTrack.id;
      void this.planLookaheadContinuation(event.incomingTrack);
    }
  }

  private async planLookaheadContinuation(anchorTrack: TrackRecord): Promise<void> {
    const snap = this.deps.audio.getSnapshot();
    const reqNum = snap.broadcast.requestId;
    const reqId = `dir-cont-${reqNum}-${anchorTrack.id}`;
    this.activePlanReqId = reqId;

    const tracksPerSet = this.deps.getTracksPerSet?.();
    const res = await this.deps.planBlock({
      requestId: reqId,
      mode: 'continue',
      seedTrackId: anchorTrack.id,
      excludeTrackIds: snap.queue.slice(-8).map((t) => t.id),
      ...(tracksPerSet !== undefined ? { tracksPerSet } : {}),
      previousVibe: snap.vibeLabel,
      libraryRevision: this.deps.getLibraryRevision(),
      localClockLabel: formatLocalClockLabel(),
      sessionHistory: [...this.sessionHistory],
      recentHostLines: [...this.recentHostLines],
    });

    if (this.activePlanReqId === reqId) this.activePlanReqId = null;
    if (this.deps.audio.getSnapshot().broadcast.requestId !== reqNum) return;
    if (!res.ok || res.data.staleRejected || res.data.tracks.length === 0) return;

    const nextTracks = res.data.tracks.map((t) => t.track);
    // Commit queue FIRST, then register outroBridgesByTrackId & introScript against post-commit queue
    this.deps.audio.applyPlannedUpcoming(res.data.blockVibe, nextTracks, true);
    this.registerBoundOutroBridges(res.data.tracks);
    const postAppendSnap = this.deps.audio.getSnapshot();
    const postAppendQueueRev = this.getCurrentQueueRevision();
    const committedNextAfterAnchor = postAppendSnap.queue[postAppendSnap.queueIndex + 1] ?? null;

    this.preGeneratedNextBlock = { plan: res.data, tracks: nextTracks };
    if (committedNextAfterAnchor) {
      void this.prefetchIntroAnalysis(committedNextAfterAnchor);
    }

    // Queue continuation intro_script ONLY when nextTracks[0] is actually the committed next track in queue
    if (
      this.deps.isVoiceReady() &&
      res.data.introScript.length > 0 &&
      nextTracks[0] &&
      committedNextAfterAnchor &&
      committedNextAfterAnchor.id === nextTracks[0].id
    ) {
      this.pendingIntroScript = {
        expectedTargetTrackId: nextTracks[0].id,
        expectedFromTrackId: anchorTrack.id,
        queueRevision: postAppendQueueRev,
        reqNum,
        phrases: res.data.introScript,
        kind: 'intro',
      };
      const remainingSec = this.deps.audio.getRemainingSec?.() ?? null;
      if (remainingSec !== null && remainingSec <= PRE_RENDER_LEAD_SEC) {
        void this.preRenderScript(this.pendingIntroScript);
      }
    }
  }

  /**
   * Starts a dedicated 10-song Smart Artist Mix (from Library search or artist pill).
   */
  async startArtistMix(artistQuery: string): Promise<DirectorPlanResult | null> {
    const cleaned = artistQuery.trim();
    if (!cleaned) return null;
    return this.triggerShift(cleaned, { artistQuery: cleaned, tracksPerSet: 10 });
  }

  /**
   * DJ Orb interrupt, Artist Mix, or Up Next mood steering (`mode: 'shift'`):
   * - If a pre-generated next block is already ready (and no custom mood/artist overrides it), skips any
   *   neutral bumper and transitions directly into the LLM block + LLM lead-in.
   * - Otherwise monotonically preempts stale work, starts a 4.0 s music fade-out, kicks off
   *   ephemeral LLM planning immediately in parallel with a strictly neutral pre-compiled bumper
   *   (< 50 ms), holds the quiet air bridge if needed, then fades Track 1 in smoothly underneath
   *   Azelma's LLM-generated lead-in speech.
   */
  async triggerShift(
    moodPrompt?: string,
    options?: { artistQuery?: string; tracksPerSet?: number },
  ): Promise<DirectorPlanResult | null> {
    const myShiftSeq = ++this.shiftCallSeq;
    const snapBefore = this.deps.audio.getSnapshot();
    const effectiveMood = (moodPrompt !== undefined ? moodPrompt : snapBefore.moodPrompt).trim();
    const artistQuery = options?.artistQuery?.trim() || undefined;

    // 1. Instant < 20 ms general shift: pop pre-generated lookahead block OR SQLite curated block bank (zero LLM wait!)
    if (!effectiveMood && !artistQuery) {
      let readyPlan: DirectorPlanResult | null = null;
      let readyTracks: TrackRecord[] = [];
      let poppedFromBank = false;

      if (this.preGeneratedNextBlock && this.preGeneratedNextBlock.tracks.length > 0) {
        readyPlan = this.preGeneratedNextBlock.plan;
        readyTracks = this.preGeneratedNextBlock.tracks;
        this.preGeneratedNextBlock = null;
      } else if (this.deps.popBankBlock) {
        const currentTrack = this.deps.audio.getCurrentTrack();
        const bankRes = await this.deps.popBankBlock({
          previousVibe: snapBefore.vibeLabel,
          currentTrackId: currentTrack?.id ?? null,
          excludeTrackIds: currentTrack ? [currentTrack.id] : [],
          libraryRevision: this.deps.getLibraryRevision(),
        });
        if (this.shiftCallSeq !== myShiftSeq) {
          return null;
        }
        if (bankRes.ok && bankRes.data && bankRes.data.tracks.length > 0) {
          const bankBlock = bankRes.data;
          poppedFromBank = true;
          readyTracks = bankBlock.tracks.map((t) => t.track);
          readyPlan = {
            requestId: `bank-${bankBlock.id}`,
            libraryRevision: bankBlock.libraryRevision,
            mode: 'shift',
            source: 'llm',
            fallbackReason: null,
            curatorNote: bankBlock.curatorNote,
            blockVibe: bankBlock.blockVibe,
            introScript: bankBlock.introScript,
            tracks: bankBlock.tracks,
            annotationsPersisted: 0,
            planMs: 0,
            gpuBackend: 'curated-bank',
          };
        }
      }

      if (readyPlan && readyTracks.length > 0) {
        const readyFirstId = readyTracks[0].id;
        const currentQueueRev = this.getCurrentQueueRevision();
        const preRenderedVoice =
          this.pendingTransitionVoice &&
          this.pendingTransitionVoice.expectedTargetTrackId === readyFirstId &&
          this.pendingTransitionVoice.queueRevision === currentQueueRev
            ? this.pendingTransitionVoice.payload
            : null;

        this.cancelInFlight();
        this.outroBridgesByTrackId.clear();
        this.continuationTriggeredForLastTrackId = null;
        const currentTrack = this.deps.audio.getCurrentTrack();
        this.recordSessionTrack(currentTrack, 'shifted_away');
        const effectiveIntroScript = this.ensureShiftIntroScript(
          readyPlan.introScript,
          currentTrack,
          readyTracks[0] ?? null,
          readyPlan.blockVibe,
        );

        // Start smooth 4.0 s fade-out right away while synthesizing the bank block's LLM lead-in
        const reqNum = poppedFromBank
          ? this.deps.audio.fadeOutForDjShift(AUDIO_DEFAULTS.DJ_MUSIC_FADE_SEC)
          : this.deps.audio.setBroadcastPlanning('shift');

        let leadInVoice = preRenderedVoice;
        const introPrefetch = this.prefetchIntroAnalysis(readyTracks[0]);
        if (!leadInVoice && !this.deps.isVoiceReady()) {
          this.recordSpeechStatus('skipped:no_voice');
        } else if (!leadInVoice && this.deps.isVoiceReady() && effectiveIntroScript.length > 0) {
          const ttsId = `tts-ready-shift-${reqNum}`;
          this.activeTtsReqId = ttsId;
          const ttsRes = await this.deps.synthesizeTts(ttsId, effectiveIntroScript);
          if (this.activeTtsReqId === ttsId) this.activeTtsReqId = null;
          if (
            this.deps.audio.getSnapshot().broadcast.requestId === reqNum &&
            ttsRes.ok &&
            !ttsRes.data.cancelled
          ) {
            leadInVoice = ttsRes.data.payload;
          } else if (!ttsRes.ok) {
            this.recordSpeechStatus('skipped:sidecar_offline');
          }
        }

        if (this.deps.audio.getSnapshot().broadcast.requestId !== reqNum) {
          this.recordSpeechStatus('discarded:superseded');
          return null;
        }

        if (leadInVoice) {
          this.recordHostLine(effectiveIntroScript);
        }

        this.committingOwnShift = true;
        try {
          if (leadInVoice && this.deps.audio.startPlannedShiftBlockWithIntro) {
            await Promise.race([introPrefetch, new Promise((r) => setTimeout(r, 900))]);
            const { plan: introPlan, diagnostics } = await this.resolveIntroPlan(
              readyTracks[0],
              leadInVoice.meta.durationMs,
              400,
            );
            await this.deps.audio.startPlannedShiftBlockWithIntro(
              readyPlan.blockVibe,
              readyTracks,
              reqNum,
              leadInVoice,
              introPlan,
              diagnostics,
              readyTracks[0].id,
            );
            this.syncSpeechPlayedFromEngine();
          } else {
            await this.deps.audio.startPlannedShiftBlock(
              readyPlan.blockVibe,
              readyTracks,
              AUDIO_DEFAULTS.DJ_TRACK_FADE_IN_SEC,
            );
            if (leadInVoice) {
              const playRes = await this.deps.audio.playPreparedVoice(reqNum, leadInVoice, {
                expectedTargetTrackId: readyTracks[0].id,
              });
              if (playRes.ok) this.recordSpeechStatus('played');
            } else {
              this.deps.audio.markBroadcastIdle(reqNum);
            }
          }
        } finally {
          this.committingOwnShift = false;
        }

        // Populate outroBridgesByTrackId AFTER committing the shift queue
        this.registerBoundOutroBridges(readyPlan.tracks);

        if (poppedFromBank) {
          this.scheduleBankReplenish();
        }
        return readyPlan;
      }
    }

    this.preGeneratedNextBlock = null;
    this.cancelInFlight();
    this.outroBridgesByTrackId.clear();
    this.continuationTriggeredForLastTrackId = null;

    const currentTrack = this.deps.audio.getCurrentTrack();
    this.recordSessionTrack(currentTrack, 'shifted_away');
    const shiftFadeSec =
      effectiveMood.length > 0 ? AUDIO_DEFAULTS.DJ_MOOD_FADE_SEC : AUDIO_DEFAULTS.DJ_MUSIC_FADE_SEC;
    const reqNum = this.deps.audio.fadeOutForDjShift(shiftFadeSec);
    const reqId = `dir-shift-${reqNum}`;
    this.activePlanReqId = reqId;

    // 1. Kick off LLM shift planning IMMEDIATELY in parallel with show memory
    const tracksPerSet = options?.tracksPerSet ?? this.deps.getTracksPerSet?.();
    const planPromise = this.deps.planBlock({
      requestId: reqId,
      mode: 'shift',
      seedTrackId: currentTrack?.id ?? null,
      moodPrompt: moodPrompt ?? snapBefore.moodPrompt,
      ...(artistQuery ? { artistQuery } : {}),
      ...(tracksPerSet !== undefined ? { tracksPerSet } : {}),
      previousVibe: snapBefore.vibeLabel,
      libraryRevision: this.deps.getLibraryRevision(),
      localClockLabel: formatLocalClockLabel(),
      sessionHistory: [...this.sessionHistory],
      recentHostLines: [...this.recentHostLines],
    });

    // 2. Immediately play a strictly neutral pre-compiled shift bumper (< 50 ms) over the 4.0 s fade-out
    if (this.deps.isVoiceReady() && this.deps.getShiftBumper && this.deps.audio.playShiftBumper) {
      const bumperKind = effectiveMood.length > 0 ? 'mood' : 'general';
      void this.deps
        .getShiftBumper(bumperKind)
        .then((bumperRes) => {
          if (
            bumperRes.ok &&
            bumperRes.data &&
            this.activePlanReqId === reqId &&
            this.deps.audio.getSnapshot().broadcast.requestId === reqNum
          ) {
            void this.deps.audio.playShiftBumper!(reqNum, bumperRes.data);
          }
        })
        .catch(() => undefined);
    }

    const res = await planPromise;

    if (this.activePlanReqId === reqId) this.activePlanReqId = null;
    if (this.deps.audio.getSnapshot().broadcast.requestId !== reqNum) {
      return null;
    }

    if (!res.ok || res.data.tracks.length === 0) {
      this.deps.audio.markBroadcastIdle(reqNum);
      return res.ok ? res.data : null;
    }

    const plan = res.data;
    const nextTracks = plan.tracks.map((t) => t.track);
    const effectiveIntroScript = this.ensureShiftIntroScript(
      plan.introScript,
      currentTrack,
      nextTracks[0] ?? null,
      plan.blockVibe,
      effectiveMood || artistQuery || null,
    );

    // 3. Synthesize Azelma's LLM lead-in + analyze Track 1 intro in parallel (0 ms extra latency)
    const introPrefetch = nextTracks[0]
      ? this.prefetchIntroAnalysis(nextTracks[0])
      : Promise.resolve(null);
    let preparedVoice: TtsBinaryPayload | null = null;
    if (!this.deps.isVoiceReady()) {
      this.recordSpeechStatus('skipped:no_voice');
    } else if (effectiveIntroScript.length > 0) {
      const ttsId = `tts-shift-${reqNum}`;
      this.activeTtsReqId = ttsId;
      const ttsRes = await this.deps.synthesizeTts(ttsId, effectiveIntroScript);
      if (this.activeTtsReqId === ttsId) this.activeTtsReqId = null;

      if (
        this.deps.audio.getSnapshot().broadcast.requestId === reqNum &&
        ttsRes.ok &&
        !ttsRes.data.cancelled
      ) {
        preparedVoice = ttsRes.data.payload;
      } else if (!ttsRes.ok) {
        this.recordSpeechStatus('skipped:sidecar_offline');
      }
    }

    if (this.deps.audio.getSnapshot().broadcast.requestId !== reqNum) {
      this.recordSpeechStatus('discarded:superseded');
      return null;
    }

    // 4. Coordinate Track 1 slow fade-in + analyzed entry point underneath Azelma's LLM lead-in
    if (preparedVoice) {
      this.recordHostLine(effectiveIntroScript);
    }
    this.committingOwnShift = true;
    try {
      if (preparedVoice && nextTracks[0] && this.deps.audio.startPlannedShiftBlockWithIntro) {
        await Promise.race([introPrefetch, new Promise((r) => setTimeout(r, 900))]);
        const { plan: introPlan, diagnostics } = await this.resolveIntroPlan(
          nextTracks[0],
          preparedVoice.meta.durationMs,
          400,
        );
        await this.deps.audio.startPlannedShiftBlockWithIntro(
          plan.blockVibe,
          nextTracks,
          reqNum,
          preparedVoice,
          introPlan,
          diagnostics,
          nextTracks[0].id,
        );
        this.syncSpeechPlayedFromEngine();
      } else {
        await this.deps.audio.startPlannedShiftBlock(
          plan.blockVibe,
          nextTracks,
          AUDIO_DEFAULTS.DJ_TRACK_FADE_IN_SEC,
        );
        if (preparedVoice && nextTracks[0]) {
          const playRes = await this.deps.audio.playPreparedVoice(reqNum, preparedVoice, {
            expectedTargetTrackId: nextTracks[0].id,
          });
          if (playRes.ok) this.recordSpeechStatus('played');
        } else {
          this.deps.audio.markBroadcastIdle(reqNum);
        }
      }
    } finally {
      this.committingOwnShift = false;
    }

    // Populate outroBridgesByTrackId AFTER committing the shift queue
    this.registerBoundOutroBridges(plan.tracks);

    return plan;
  }
}
