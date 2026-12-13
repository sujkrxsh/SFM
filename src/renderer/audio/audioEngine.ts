import type { TtsBinaryPayload } from '../../shared/ttsFrame';
import type { IntroPlanDiagnostics, TrackRecord } from '../../shared/types';
import {
  getTotalSpeechDurationMs,
  MOCK_HOST_CUES,
  reorderQueue,
  type SpeechCue,
} from './captionSync';
import {
  scheduleContinuousCurvedFadeIn,
  schedulePostSpeechSwell,
  type IntroPlan,
} from './introChoreography';
import { downmixAudioBufferToMonoPrefix } from './introAnalyzer';
import {
  AUDIO_DEFAULTS,
  buildEqualPowerCurves,
  clampCrossfadeSeconds,
  createInitialBroadcastState,
  createInitialPlaybackState,
  otherDeck,
  reduceBroadcastState,
  reducePlaybackState,
  type BroadcastFsmState,
  type DeckId,
  type PlaybackCoordinatorState,
} from './playbackFsm';
import { NocturnalAirBridge } from './airBridge';
import {
  classifyPlayRejection,
  DeckLoadCoordinator,
  isSupersededLoad,
  shouldAutoSkipMediaErrorEvent,
  waitForDeckReady,
} from './playbackGuard';
import {
  applyStudioMicWarmth,
  createStudioMicChain,
  VoiceBusController,
  type StudioMicChain,
} from './voiceBus';

export type QueueMutationReason =
  | 'director_plan'
  | 'natural_advance'
  | 'user_edit'
  | 'shift'
  | 'playback_failure';

export interface QueueMutationEvent {
  queueRevision: number;
  reason: QueueMutationReason;
  committedTrackId?: number | null;
}

export type SpeechDiagnosticStatus =
  | 'idle'
  | 'played'
  | 'skipped:no_voice'
  | 'skipped:sidecar_offline'
  | 'skipped:short_track_overlap'
  | 'skipped:empty_script'
  | 'discarded:target_mismatch'
  | 'discarded:queue_mutated'
  | 'discarded:superseded';

export interface PlayerSnapshot {
  playback: PlaybackCoordinatorState;
  broadcast: BroadcastFsmState;
  currentTrack: TrackRecord | null;
  queue: TrackRecord[];
  queueIndex: number;
  queueRevision: number;
  vibeLabel: string;
  moodPrompt: string;
  activeSpeechCues: SpeechCue[];
  activeSpeechKind: 'bumper' | 'lead-in' | null;
  isPlaying: boolean;
  volume: number;
  muted: boolean;
  crossfadeSec: number;
  lastError: string | null;
  statusNotice: string | null;
  airBridgeActive: boolean;
  lastIntroDiagnostics: IntroPlanDiagnostics | null;
  lastSpeechStatus: SpeechDiagnosticStatus;
}

export interface ClockTick {
  currentTimeSec: number;
  durationSec: number;
  speechElapsedMs: number | null;
}

type SnapshotListener = (snapshot: PlayerSnapshot) => void;
type ClockListener = (tick: ClockTick) => void;
type TrackChangeListener = (event: {
  outgoingTrack: TrackRecord | null;
  incomingTrack: TrackRecord;
  queueIndex: number;
  queueLength: number;
  outgoingProgressRatio?: number | null;
}) => void;
type ProgressListener = (info: {
  currentTrack: TrackRecord | null;
  nextTrack: TrackRecord | null;
  remainingSec: number;
  durationSec: number;
}) => void;
type SeekListener = (remainingSec: number | null) => void;
type QueueMutationListener = (info: QueueMutationEvent) => void;

interface DeckNodes {
  element: HTMLAudioElement;
  source: MediaElementAudioSourceNode | null;
  gain: GainNode | null;
  track: TrackRecord | null;
  srcToken: number;
}

/**
 * Dual-Deck Web Audio Broadcast Engine (ADR-012).
 * Owns AudioContext, Deck A & Deck B elements, reused MediaElementAudioSourceNodes,
 * equal-power crossfade, -14 dB ducking bus, <= 0 dBFS peak limiter, and Media Session sync.
 */
export class DualDeckAudioEngine {
  private audioCtx: AudioContext | null = null;
  private musicBusGain: GainNode | null = null;
  private vocalPocketFilter: BiquadFilterNode | null = null;
  private voiceBusGain: GainNode | null = null;
  private voiceAnalyser: AnalyserNode | null = null;
  private studioMicChain: StudioMicChain | null = null;
  private studioMicWarmth = true;
  private ceilingLimiter: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;
  private readonly voiceBus: VoiceBusController;
  private readonly airBridge: NocturnalAirBridge;

  private readonly decks: Record<DeckId, DeckNodes>;
  private playback: PlaybackCoordinatorState = createInitialPlaybackState();
  private broadcast: BroadcastFsmState = createInitialBroadcastState();

  private queue: TrackRecord[] = [];
  private queueIndex = -1;
  private queueRevision = 0;
  private vibeLabel = 'Late-Night Local Station';
  private moodPrompt = '';
  private activeSpeechCues: SpeechCue[] = [];
  private activeSpeechKind: 'bumper' | 'lead-in' | null = null;
  private activeSpeechExpectedTargetTrackId: number | null = null;
  private activeBumperReqNum: number | null = null;
  private introScheduleTimers: Array<ReturnType<typeof setTimeout>> = [];
  private coordinatedIntroDeck: { deckId: DeckId; reqNum: number; swellSec: number } | null = null;
  private lastIntroDiagnostics: IntroPlanDiagnostics | null = null;
  private lastSpeechStatus: SpeechDiagnosticStatus = 'idle';
  private speechStartAudioSec: number | null = null;
  private speechStartPerfMs: number | null = null;
  private speechEndTimer: ReturnType<typeof setTimeout> | null = null;
  private activeTtsRequestId: string | null = null;
  private volume = 0.85;
  private muted = false;
  private crossfadeSec: number = AUDIO_DEFAULTS.CROSSFADE_SEC;
  private lastError: string | null = null;
  private statusNotice: string | null = null;
  private statusNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveMediaFailures = 0;
  private handlingFailureKey: string | null = null;

  private crossfadeScheduledForTrackKey: string | null = null;
  private readonly loadGuard = new DeckLoadCoordinator();
  private clockInterval: ReturnType<typeof setInterval> | null = null;
  private activeTrackStartedAt: string | null = null;

  private readonly snapshotListeners = new Set<SnapshotListener>();
  private readonly clockListeners = new Set<ClockListener>();
  private readonly trackChangeListeners = new Set<TrackChangeListener>();
  private readonly progressListeners = new Set<ProgressListener>();
  private readonly seekListeners = new Set<SeekListener>();
  private readonly queueMutationListeners = new Set<QueueMutationListener>();

  constructor() {
    this.voiceBus = new VoiceBusController(
      () => this.ensureAudioGraph(),
      () => this.musicBusGain,
      () => this.voiceBusGain,
      () => this.vocalPocketFilter,
      () => this.voiceAnalyser,
    );
    this.airBridge = new NocturnalAirBridge(
      () => this.audioCtx,
      () => this.ceilingLimiter,
    );
    this.decks = {
      A: this.createDeckElement('A'),
      B: this.createDeckElement('B'),
    };
    this.setupMediaSessionHandlers();
    this.startClockLoop();
  }

  private createDeckElement(deckId: DeckId): DeckNodes {
    const el = new Audio();
    el.preload = 'auto';
    el.crossOrigin = 'anonymous';

    el.addEventListener('canplay', () => {
      this.playback = reducePlaybackState(this.playback, { type: 'CAN_PLAY', deck: deckId });
      this.emitSnapshot();
    });

    el.addEventListener('ended', () => {
      const deck = this.decks[deckId];
      if (!deck.track || !el.getAttribute('src')) return;
      if (deck.srcToken !== this.loadGuard.getDeckToken(deckId)) return;
      if (this.playback.activeDeck === deckId) {
        const finishedTrack = deck.track;
        if (finishedTrack && this.activeTrackStartedAt) {
          void window.sfm?.library.recordPlayback({
            trackId: finishedTrack.id,
            startedAt: this.activeTrackStartedAt,
            endedAt: new Date().toISOString(),
            completionReason: 'completed',
          });
          this.activeTrackStartedAt = null;
        }
        this.playback = reducePlaybackState(this.playback, { type: 'TRACK_ENDED', deck: deckId });
        this.emitSnapshot();
        // Never auto-advance the old queue if a DJ Shift fade-out / bumper / planning is actively taking over
        const shiftTakingOver =
          this.activeBumperReqNum !== null ||
          this.broadcast.phase === 'SHIFT_REQUESTED' ||
          this.airBridge.isActive();
        if (!shiftTakingOver) {
          void this.advanceAfterEnd();
        }
      }
    });

    el.addEventListener('error', () => {
      const deck = this.decks[deckId];
      const currentDeckToken = this.loadGuard.getDeckToken(deckId);
      const mediaErrorCode = el.error?.code ?? null;
      const shouldSkip = shouldAutoSkipMediaErrorEvent({
        hasSrcAttr: Boolean(el.getAttribute('src')),
        expectedDeckToken: deck.srcToken,
        currentDeckToken,
        mediaErrorCode,
        isActiveDeck: this.playback.activeDeck === deckId,
      });
      if (!shouldSkip) {
        return;
      }
      const failedTrack = deck.track;
      const expectedSessionToken = this.loadGuard.getSessionToken();
      this.playback = reducePlaybackState(this.playback, { type: 'MEDIA_ERROR', deck: deckId });
      this.restoreMusicBus(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
      this.airBridge.fadeOutAndStop(0.25);
      void this.handleTrackPlaybackFailure(
        failedTrack,
        'Unavailable or corrupt audio file',
        expectedSessionToken,
      );
    });

    return { element: el, source: null, gain: null, track: null, srcToken: 0 };
  }

  /**
   * Initializes the Web Audio graph ONCE. Each HTMLAudioElement gets exactly one
   * MediaElementAudioSourceNode for its entire lifetime (AGENTS.md invariant).
   */
  private ensureAudioGraph(): AudioContext {
    if (!this.audioCtx) {
      const ctx = new AudioContext();
      this.audioCtx = ctx;

      const musicBus = ctx.createGain();
      musicBus.gain.value = 1.0;
      this.musicBusGain = musicBus;

      // Subtle low-mid vocal pocket filter (engaged -3 dB during Azelma speech)
      const pocket = ctx.createBiquadFilter();
      pocket.type = 'peaking';
      pocket.frequency.value = 280;
      pocket.Q.value = 1.1;
      pocket.gain.value = 0;
      this.vocalPocketFilter = pocket;

      const voiceBus = ctx.createGain();
      voiceBus.gain.value = 1.0;
      this.voiceBusGain = voiceBus;

      const voiceAnalyser = ctx.createAnalyser();
      voiceAnalyser.fftSize = 256;
      voiceAnalyser.smoothingTimeConstant = 0.78;
      this.voiceAnalyser = voiceAnalyser;

      // Optional (default-on) "Warm Studio Mic" broadcast mastering chain before master limiter
      const micChain = createStudioMicChain(ctx, this.studioMicWarmth);
      this.studioMicChain = micChain;

      // Brickwall safety ceiling <= 0 dBFS across summed decks + voice
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -0.5;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.05;
      this.ceilingLimiter = limiter;

      const master = ctx.createGain();
      master.gain.value = this.muted ? 0 : this.volume;
      this.masterGain = master;

      musicBus.connect(pocket);
      pocket.connect(limiter);
      voiceBus.connect(voiceAnalyser);
      voiceBus.connect(micChain.input as unknown as AudioNode);
      micChain.output.connect?.(limiter);
      limiter.connect(master);
      master.connect(ctx.destination);

      for (const id of ['A', 'B'] as const) {
        const deck = this.decks[id];
        deck.source = ctx.createMediaElementSource(deck.element);
        deck.gain = ctx.createGain();
        deck.gain.gain.value = id === this.playback.activeDeck ? 1.0 : 0.0;
        deck.source.connect(deck.gain);
        deck.gain.connect(musicBus);
      }
    }

    if (this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume();
    }
    return this.audioCtx;
  }

  private setupMediaSessionHandlers(): void {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const bind = (action: MediaSessionAction, handler: MediaSessionActionHandler) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // unsupported action in this build
      }
    };

    bind('play', () => void this.resume());
    bind('pause', () => this.pause());
    bind('previoustrack', () => void this.previous());
    bind('nexttrack', () => void this.next(true));
    bind('seekto', (details) => {
      if (typeof details.seekTime === 'number' && Number.isFinite(details.seekTime)) {
        this.seek(details.seekTime);
      }
    });
  }

  private updateMediaSessionMetadata(): void {
    const current = this.getCurrentTrack();
    const isPlaying = this.isPlaying();

    void window.sfm?.playback.syncShellState(isPlaying, current !== null);

    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;

    if (!current) {
      ms.metadata = null;
      ms.playbackState = 'none';
      try {
        ms.setPositionState();
      } catch {
        // ignore
      }
      return;
    }

    try {
      ms.metadata = new MediaMetadata({
        title: current.displayTitle,
        artist: current.displayArtist,
        album: current.displayAlbum,
        artwork: current.artworkUrl ? [{ src: current.artworkUrl }] : [],
      });
      ms.playbackState = isPlaying ? 'playing' : 'paused';
    } catch {
      // ignore
    }
  }

  private updateMediaSessionPosition(currentTimeSec: number, durationSec: number): void {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (!Number.isFinite(durationSec) || durationSec <= 0 || !Number.isFinite(currentTimeSec)) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: durationSec,
        playbackRate: 1,
        position: Math.min(Math.max(0, currentTimeSec), durationSec),
      });
    } catch {
      // ignore invalid position updates
    }
  }

  private getSpeechElapsedMs(): number | null {
    if (this.broadcast.phase !== 'DJ_SPEAKING' || this.activeSpeechCues.length === 0) {
      return null;
    }
    const realElapsed = this.voiceBus.getElapsedMs();
    if (realElapsed !== null) {
      return realElapsed;
    }
    if (this.audioCtx && this.speechStartAudioSec !== null) {
      return Math.max(0, (this.audioCtx.currentTime - this.speechStartAudioSec) * 1000);
    }
    if (this.speechStartPerfMs !== null) {
      return Math.max(0, performance.now() - this.speechStartPerfMs);
    }
    return null;
  }

  private startClockLoop(): void {
    if (this.clockInterval) clearInterval(this.clockInterval);
    this.clockInterval = setInterval(() => {
      const activeDeck = this.decks[this.playback.activeDeck];
      const el = activeDeck.element;
      const durationSec = Number.isFinite(el.duration) ? el.duration : (activeDeck.track?.durationMs ?? 0) / 1000;
      const currentTimeSec = Number.isFinite(el.currentTime) ? el.currentTime : 0;
      const speechElapsedMs = this.getSpeechElapsedMs();

      for (const listener of this.clockListeners) {
        listener({ currentTimeSec, durationSec, speechElapsedMs });
      }

      if (this.isPlaying() && durationSec > 0) {
        this.updateMediaSessionPosition(currentTimeSec, durationSec);
        this.maybeTriggerAutoCrossfade(currentTimeSec, durationSec);
        const remainingSec = Math.max(0, durationSec - currentTimeSec);
        const nextTrack = this.queue[this.queueIndex + 1] ?? null;
        for (const listener of this.progressListeners) {
          listener({
            currentTrack: activeDeck.track,
            nextTrack,
            remainingSec,
            durationSec,
          });
        }
      }
    }, 35);
  }

  getRemainingSec(): number | null {
    const activeDeck = this.decks[this.playback.activeDeck];
    const el = activeDeck.element;
    const durationSec = Number.isFinite(el.duration)
      ? el.duration
      : (activeDeck.track?.durationMs ?? 0) / 1000;
    if (!Number.isFinite(durationSec) || durationSec <= 0) return null;
    const currentTimeSec = Number.isFinite(el.currentTime) ? el.currentTime : 0;
    return Math.max(0, durationSec - currentTimeSec);
  }

  /**
   * High-resolution live playback clock in milliseconds for 60-120 FPS word-by-word karaoke.
   * Reads the active HTMLAudioElement directly without triggering React state updates.
   */
  getLivePlaybackTimeMs(): number {
    const activeDeck = this.decks[this.playback.activeDeck];
    const el = activeDeck.element;
    return Number.isFinite(el.currentTime) ? el.currentTime * 1000 : 0;
  }

  subscribeProgress(listener: ProgressListener): () => void {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }

  subscribeSeek(listener: SeekListener): () => void {
    this.seekListeners.add(listener);
    return () => this.seekListeners.delete(listener);
  }

  getQueueRevision(): number {
    return this.queueRevision;
  }

  subscribeQueueMutation(listener: QueueMutationListener): () => void {
    this.queueMutationListeners.add(listener);
    return () => this.queueMutationListeners.delete(listener);
  }

  setLastSpeechStatus(status: SpeechDiagnosticStatus): void {
    if (this.lastSpeechStatus === status) return;
    this.lastSpeechStatus = status;
    this.emitSnapshot();
  }

  getLastSpeechStatus(): SpeechDiagnosticStatus {
    return this.lastSpeechStatus;
  }

  private bumpQueueRevision(
    reason: QueueMutationReason,
    committedTrackId?: number | null,
  ): number {
    if (reason !== 'natural_advance') {
      this.queueRevision += 1;
    }
    const rev = this.queueRevision;
    for (const listener of this.queueMutationListeners) {
      listener({ queueRevision: rev, reason, committedTrackId });
    }
    return rev;
  }

  /**
   * Phase-aware ground-truth target check:
   * - `'pre_roll'` (before incoming deck loads, e.g. `pre-intro-lead` DJ shift): validates against
   *   the committed queue track at `queue[queueIndex]` rather than the fading-out old deck.
   * - `'active_track'` (post-switch, after incoming deck is active): validates against `getCurrentTrack()`.
   */
  private isTargetTrackLocked(
    expectedTargetTrackId: number,
    targetPhase: 'pre_roll' | 'active_track' = 'active_track',
  ): boolean {
    if (targetPhase === 'pre_roll') {
      const queuedId = this.queue[this.queueIndex]?.id ?? null;
      return queuedId === null || queuedId === expectedTargetTrackId;
    }
    const currentId = this.getCurrentTrack()?.id ?? null;
    return currentId === null || currentId === expectedTargetTrackId;
  }

  private setStatusNotice(message: string | null, durationMs = 5000): void {
    if (this.statusNoticeTimer) {
      clearTimeout(this.statusNoticeTimer);
      this.statusNoticeTimer = null;
    }
    this.statusNotice = message;
    if (message && durationMs > 0) {
      this.statusNoticeTimer = setTimeout(() => {
        this.statusNoticeTimer = null;
        this.statusNotice = null;
        this.emitSnapshot();
      }, durationMs);
    }
    this.emitSnapshot();
  }

  private async handleTrackPlaybackFailure(
    failedTrack: TrackRecord | null,
    reason: string,
    expectedSessionToken?: number,
  ): Promise<void> {
    if (
      expectedSessionToken !== undefined &&
      expectedSessionToken !== this.loadGuard.getSessionToken()
    ) {
      return;
    }
    const failureKey = `${this.queueIndex}:${failedTrack?.id ?? 'none'}:${this.loadGuard.getSessionToken()}`;
    if (this.handlingFailureKey === failureKey) {
      return;
    }
    this.handlingFailureKey = failureKey;
    const sessionAtFailure = this.loadGuard.getSessionToken();
    try {
      const label = failedTrack ? failedTrack.displayTitle : 'track';
      // Immediately abort any active or scheduled announcement for the failing track BEFORE auto-skipping
      this.abortActiveSpeechImmediate();
      this.lastError = `${reason}: ${label}`;
      this.setStatusNotice(`Skipped unavailable track: ${label}`);
      this.consecutiveMediaFailures += 1;

      if (failedTrack) {
        void window.sfm?.library.recordPlayback({
          trackId: failedTrack.id,
          startedAt: this.activeTrackStartedAt ?? new Date().toISOString(),
          endedAt: new Date().toISOString(),
          completionReason: 'error',
        });
        this.activeTrackStartedAt = null;
      }

      if (sessionAtFailure !== this.loadGuard.getSessionToken()) {
        return;
      }

      // Prevent infinite skip loops if every remaining track in queue is missing/unplayable
      if (
        this.queueIndex + 1 < this.queue.length &&
        this.consecutiveMediaFailures < this.queue.length
      ) {
        const nextIdx = this.queueIndex + 1;
        this.queueIndex = nextIdx;
        const nextTrack = this.queue[nextIdx];
        this.bumpQueueRevision('playback_failure', nextTrack?.id ?? null);
        await this.loadAndPlayImmediate(nextTrack);
      } else {
        this.airBridge.fadeOutAndStop(0.25);
        this.restoreMusicBus(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
        this.playback = reducePlaybackState(this.playback, { type: 'PAUSE' });
        this.updateMediaSessionMetadata();
        this.emitSnapshot();
      }
    } finally {
      if (this.handlingFailureKey === failureKey) {
        this.handlingFailureKey = null;
      }
    }
  }

  private prebufferNextTrack(nextTrack: TrackRecord): void {
    const idleId = otherDeck(this.playback.activeDeck);
    const idle = this.decks[idleId];
    // Never disturb a deck that is actively fading out or already buffered for this exact track
    if (this.playback.decks[idleId].state === 'FADING_OUT') return;
    if (idle.track?.id === nextTrack.id && Boolean(idle.element.getAttribute('src'))) return;

    this.loadGuard.cancelDeckCleanup(idleId);
    const token = this.loadGuard.invalidateDeck(idleId);
    idle.srcToken = token;
    idle.track = nextTrack;
    idle.element.preload = 'auto';
    idle.element.src = `${nextTrack.audioUrl}?pre=1`;
    idle.element.currentTime = 0;
    if (idle.gain && this.audioCtx) {
      idle.gain.gain.setValueAtTime(0, this.audioCtx.currentTime);
    }
    idle.element.load();
  }

  private maybeTriggerAutoCrossfade(currentTimeSec: number, durationSec: number): void {
    const nextTrack = this.queue[this.queueIndex + 1];
    if (!nextTrack) return;

    const remaining = durationSec - currentTimeSec;
    // Zero-gap pre-buffering: load & decode the incoming track onto the idle deck 25 s ahead
    if (remaining <= 25 && remaining > 0.25) {
      this.prebufferNextTrack(nextTrack);
    }

    const incomingDurSec = nextTrack.durationMs ? nextTrack.durationMs / 1000 : null;
    const effectiveFade = clampCrossfadeSeconds(this.crossfadeSec, durationSec, incomingDurSec);
    if (effectiveFade <= 0.1) return;

    const key = `${this.queueIndex}:${this.decks[this.playback.activeDeck].track?.id}`;
    if (remaining <= effectiveFade && remaining > 0.05 && this.crossfadeScheduledForTrackKey !== key) {
      this.crossfadeScheduledForTrackKey = key;
      void this.transitionToIndex(this.queueIndex + 1, effectiveFade, false, true);
    }
  }

  private clearFadeTimers(): void {
    this.loadGuard.cancelAllCleanups();
  }

  private releaseDeckBuffer(deckId: DeckId, invalidateToken = true): void {
    if (invalidateToken) {
      this.loadGuard.invalidateDeck(deckId);
    } else {
      this.loadGuard.cancelDeckCleanup(deckId);
    }
    const deck = this.decks[deckId];
    deck.srcToken = 0;
    deck.track = null;
    deck.element.pause();
    deck.element.currentTime = 0;
    deck.element.removeAttribute('src');
    deck.element.load();
    if (deck.gain && this.audioCtx) {
      deck.gain.gain.setValueAtTime(0, this.audioCtx.currentTime);
    }
  }

  private cancelDeckRamps(ctx: AudioContext): void {
    const now = ctx.currentTime;
    for (const id of ['A', 'B'] as const) {
      const gain = this.decks[id].gain?.gain;
      if (gain) {
        gain.cancelScheduledValues(now);
      }
    }
  }

  /**
   * Starts a seed track immediately (zero AI delay, PLY-001) and sets the remaining queue.
   */
  async playSeed(track: TrackRecord, upcomingQueue: TrackRecord[] = []): Promise<void> {
    this.airBridge.fadeOutAndStop(0.35);
    this.consecutiveMediaFailures = 0;
    this.queue = [track, ...upcomingQueue.filter((t) => t.id !== track.id)];
    this.queueIndex = 0;
    this.bumpQueueRevision('user_edit', track.id);
    this.broadcast = reduceBroadcastState(this.broadcast, { type: 'SEED_STARTED' });
    await this.loadAndPlayImmediate(track);
  }

  setQueue(tracks: TrackRecord[], startIndex = 0): void {
    this.queue = [...tracks];
    this.queueIndex = Math.min(Math.max(0, startIndex), tracks.length - 1);
    this.bumpQueueRevision('user_edit', this.queue[this.queueIndex]?.id ?? null);
    this.emitSnapshot();
  }

  enqueueTrack(track: TrackRecord): void {
    this.queue = [...this.queue, track];
    if (this.queueIndex === -1) {
      this.queueIndex = 0;
    }
    this.bumpQueueRevision('user_edit', this.queue[this.queueIndex + 1]?.id ?? track.id);
    this.emitSnapshot();
  }

  moveQueueItem(fromIndex: number, toIndex: number): void {
    const result = reorderQueue(this.queue, this.queueIndex, fromIndex, toIndex);
    if (result.activeIndex === this.queueIndex && result.queue.every((t, i) => t === this.queue[i])) {
      return;
    }
    this.queue = result.queue;
    this.queueIndex = result.activeIndex;
    this.bumpQueueRevision('user_edit', this.queue[this.queueIndex + 1]?.id ?? null);
    this.emitSnapshot();
  }

  setMoodPrompt(prompt: string): void {
    this.moodPrompt = prompt.slice(0, 180);
    if (this.moodPrompt.trim()) {
      this.vibeLabel = this.moodPrompt.trim();
    } else {
      this.vibeLabel = 'Late-Night Local Station';
    }
    this.emitSnapshot();
  }

  private clearSpeechTimers(): void {
    if (this.speechEndTimer) {
      clearTimeout(this.speechEndTimer);
      this.speechEndTimer = null;
    }
    this.speechStartAudioSec = null;
    this.speechStartPerfMs = null;
  }

  /**
   * Phase 2 dev/test cue preview: drives Broadcast FSM DJ_SPEAKING, ducks music bus (-14 dB, 180 ms),
   * syncs captions to AudioContext clock, and cleanly restores music bus (300 ms) on end/cancel.
   */
  playMockDjSpeech(cues: readonly SpeechCue[] = MOCK_HOST_CUES): number {
    this.clearSpeechTimers();
    this.broadcast = reduceBroadcastState(this.broadcast, { type: 'DJ_PRESSED' });
    const reqId = this.broadcast.requestId;
    this.broadcast = reduceBroadcastState(this.broadcast, { type: 'PLAN_VALID', requestId: reqId });
    this.broadcast = reduceBroadcastState(this.broadcast, { type: 'TTS_READY', requestId: reqId });
    this.broadcast = reduceBroadcastState(this.broadcast, {
      type: 'VOICE_CUE_TRIGGER',
      requestId: reqId,
    });

    this.activeSpeechCues = [...cues];
    if (this.audioCtx) {
      this.duckMusicBus(AUDIO_DEFAULTS.DUCK_DB, AUDIO_DEFAULTS.DUCK_ATTACK_SEC);
      this.speechStartAudioSec = this.audioCtx.currentTime;
    }
    this.speechStartPerfMs = performance.now();

    const totalMs = getTotalSpeechDurationMs(this.activeSpeechCues);
    this.speechEndTimer = setTimeout(() => {
      if (this.broadcast.requestId !== reqId) return;
      this.clearSpeechTimers();
      this.activeSpeechCues = [];
      this.restoreMusicBus(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
      this.broadcast = reduceBroadcastState(this.broadcast, {
        type: 'VOICE_ENDED',
        requestId: reqId,
      });
      this.emitSnapshot();
    }, totalMs + 30);

    this.emitSnapshot();
    return reqId;
  }

  /**
   * Live Phase 3 Azelma synthesis over Main IPC + 24 kHz WAV Voice Bus + -14 dB ducking.
   */
  async speakWithHost(phrases?: string[]): Promise<{ ok: boolean; cancelled?: boolean; sampleRate?: number }> {
    const previousTtsId = this.activeTtsRequestId;
    if (previousTtsId) {
      void window.sfm?.tts.cancel(previousTtsId);
    }
    this.clearSpeechTimers();
    this.voiceBus.fadeOutAndStop(AUDIO_DEFAULTS.DJ_VOICE_FADE_SEC);

    this.broadcast = reduceBroadcastState(this.broadcast, { type: 'DJ_PRESSED' });
    const reqNum = this.broadcast.requestId;
    const reqId = `req-${reqNum}`;
    this.activeTtsRequestId = reqId;
    this.broadcast = reduceBroadcastState(this.broadcast, { type: 'PLAN_VALID', requestId: reqNum });
    this.emitSnapshot();

    const current = this.getCurrentTrack();
    const nextTrack = this.queue[this.queueIndex + 1];
    const defaultPhrases = current
      ? [
          `Easing through the late hours with ${current.displayTitle} by ${current.displayArtist}.`,
          nextTrack
            ? `Coming up next on SFM, ${nextTrack.displayTitle}.`
            : 'Stay right here with your local radio station.',
        ]
      : [...MOCK_HOST_CUES.map((c) => c.text).slice(0, 2)];

    const targetPhrases = (phrases && phrases.length > 0 ? phrases : defaultPhrases).map((p) =>
      p.trim().slice(0, 200),
    );

    try {
      const res = await window.sfm?.tts.synthesize(reqId, targetPhrases);
      if (!res || !res.ok) {
        if (this.broadcast.requestId === reqNum) {
          this.voiceBus.restoreMusic(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
          this.broadcast = reduceBroadcastState(this.broadcast, {
            type: 'TTS_FAILED_OR_SKIPPED',
            requestId: reqNum,
          });
          this.emitSnapshot();
        }
        return { ok: false };
      }

      if (res.data.cancelled || this.broadcast.requestId !== reqNum) {
        this.voiceBus.restoreMusic(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
        return { ok: false, cancelled: true };
      }

      const payload: TtsBinaryPayload = res.data.payload;
      return await this.playRealVoicePayload(reqNum, payload);
    } catch {
      if (this.broadcast.requestId === reqNum) {
        this.voiceBus.restoreMusic(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
        this.broadcast = reduceBroadcastState(this.broadcast, {
          type: 'VOICE_ERROR',
          requestId: reqNum,
          reason: 'TTS synthesis error',
        });
        this.emitSnapshot();
      }
      return { ok: false };
    } finally {
      if (this.activeTtsRequestId === reqId) {
        this.activeTtsRequestId = null;
      }
    }
  }

  private async playRealVoicePayload(
    reqNum: number,
    payload: TtsBinaryPayload,
    kind: 'bumper' | 'lead-in' = 'lead-in',
    options?: {
      skipMusicBusDuck?: boolean;
      expectedTargetTrackId?: number | null;
      targetPhase?: 'pre_roll' | 'active_track';
    },
  ): Promise<{ ok: boolean; cancelled?: boolean; sampleRate?: number }> {
    // Commit-time ground-truth gate (phase-aware: pre_roll checks committed queue target; active_track checks active deck)
    if (
      kind === 'lead-in' &&
      options?.expectedTargetTrackId != null &&
      !this.isTargetTrackLocked(options.expectedTargetTrackId, options.targetPhase ?? 'active_track')
    ) {
      this.setLastSpeechStatus('discarded:target_mismatch');
      return { ok: false, cancelled: true };
    }

    const reqId = payload.meta.requestId;
    this.clearSpeechTimers();
    this.broadcast = reduceBroadcastState(this.broadcast, { type: 'TTS_READY', requestId: reqNum });
    this.activeSpeechCues = payload.meta.cues;
    this.activeSpeechKind = kind;
    this.activeSpeechExpectedTargetTrackId =
      kind === 'lead-in' ? (options?.expectedTargetTrackId ?? null) : null;
    this.activeBumperReqNum = kind === 'bumper' ? reqNum : null;
    this.emitSnapshot();

    // Note: Continuous curved fade-in already glides the deck smoothly from 0.001 -> 1.0 without a flat bed,
    // so finishing speech ONLY clears the tracking ref & restores the -3 dB vocal pocket (ZERO volume jump!).
    const finishCoordinatedTracking = (fastCancel = false) => {
      if (this.coordinatedIntroDeck && this.coordinatedIntroDeck.reqNum === reqNum) {
        const { deckId } = this.coordinatedIntroDeck;
        this.coordinatedIntroDeck = null;
        if (fastCancel && this.audioCtx) {
          const deck = this.decks[deckId];
          if (deck.gain && deck.gain.gain.value < 0.96) {
            schedulePostSpeechSwell(
              deck.gain.gain,
              this.audioCtx.currentTime,
              AUDIO_DEFAULTS.DUCK_RELEASE_SEC,
            );
          }
        }
      }
    };

    const finishSpeechOnce = (isError: boolean, reason?: string) => {
      this.clearSpeechTimers();
      if (this.broadcast.requestId !== reqNum) return;
      const wasBumper = this.activeBumperReqNum === reqNum && kind === 'bumper';
      this.activeSpeechCues = [];
      this.activeSpeechKind = null;
      this.activeSpeechExpectedTargetTrackId = null;
      if (wasBumper) {
        this.activeBumperReqNum = null;
        this.broadcast = {
          ...this.broadcast,
          phase: 'PLANNING',
          isDucked: false,
        };
      } else {
        finishCoordinatedTracking(isError);
        this.broadcast = reduceBroadcastState(
          this.broadcast,
          isError
            ? { type: 'VOICE_ERROR', requestId: reqNum, reason: reason ?? 'Voice error' }
            : { type: 'VOICE_ENDED', requestId: reqNum },
        );
      }
      this.emitSnapshot();
    };

    const started = await this.voiceBus.playPayload(
      payload,
      {
        isRequestCurrent: (id) => id === reqId && this.broadcast.requestId === reqNum,
        onStarted: (_id, _startSec, bufferDurationSec) => {
          this.broadcast = reduceBroadcastState(this.broadcast, {
            type: 'VOICE_CUE_TRIGGER',
            requestId: reqNum,
          });
          // Hard failsafe watchdog on renderer side: clears speech lane even if Web Audio drops onended
          const exactMs = Math.max(
            payload.meta.durationMs || 0,
            Number.isFinite(bufferDurationSec) ? Math.round(bufferDurationSec * 1000) : 0,
            getTotalSpeechDurationMs(payload.meta.cues),
          );
          this.clearSpeechTimers();
          this.speechEndTimer = setTimeout(() => {
            this.speechEndTimer = null;
            if (this.broadcast.requestId === reqNum && this.activeSpeechCues.length > 0) {
              this.voiceBus.stopImmediate();
              this.voiceBus.restoreMusic(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
              finishSpeechOnce(false);
            }
          }, exactMs + 1500);
          this.emitSnapshot();
        },
        onEnded: () => {
          finishSpeechOnce(false);
        },
        onError: (_id, reason) => {
          finishSpeechOnce(true, reason);
        },
      },
      options,
    );

    if (!started) {
      this.clearSpeechTimers();
      if (this.broadcast.requestId === reqNum) {
        this.activeSpeechCues = [];
        this.activeSpeechKind = null;
        this.activeSpeechExpectedTargetTrackId = null;
        this.activeBumperReqNum = null;
      }
      finishCoordinatedTracking(true);
      this.emitSnapshot();
    }

    if (started && kind === 'lead-in') {
      this.setLastSpeechStatus('played');
    }
    return { ok: started, sampleRate: payload.meta.sampleRate };
  }

  private clearActiveSpeechState(preserveBumper = false): void {
    const isBumperActive = this.activeBumperReqNum === this.broadcast.requestId;
    if (preserveBumper && isBumperActive) {
      return;
    }
    const pendingTtsId = this.activeTtsRequestId;
    if (pendingTtsId) {
      this.activeTtsRequestId = null;
      void window.sfm?.tts.cancel(pendingTtsId);
    }
    this.activeBumperReqNum = null;
    this.clearSpeechTimers();
    const hadSpeech =
      this.activeSpeechCues.length > 0 ||
      this.activeSpeechKind !== null ||
      this.broadcast.phase === 'DJ_SPEAKING';
    this.activeSpeechCues = [];
    this.activeSpeechKind = null;
    this.activeSpeechExpectedTargetTrackId = null;
    this.voiceBus.fadeOutAndStop(AUDIO_DEFAULTS.DJ_VOICE_FADE_SEC);
    if (hadSpeech && this.broadcast.phase === 'DJ_SPEAKING') {
      this.broadcast = reduceBroadcastState(this.broadcast, {
        type: 'VOICE_ENDED',
        requestId: this.broadcast.requestId,
      });
    }
  }

  /**
   * Hard immediate abort used on auto-skip / fatal media failure so an in-progress
   * announcement for a failed track NEVER bleeds over the next track.
   */
  private abortActiveSpeechImmediate(): void {
    const pendingTtsId = this.activeTtsRequestId;
    if (pendingTtsId) {
      this.activeTtsRequestId = null;
      void window.sfm?.tts.cancel(pendingTtsId);
    }
    this.clearCoordinatedIntro(false);
    this.clearSpeechTimers();
    this.activeBumperReqNum = null;
    const hadSpeech =
      this.activeSpeechCues.length > 0 ||
      this.activeSpeechKind !== null ||
      this.broadcast.phase === 'DJ_SPEAKING';
    this.activeSpeechCues = [];
    this.activeSpeechKind = null;
    this.activeSpeechExpectedTargetTrackId = null;
    this.voiceBus.stopImmediate();
    this.voiceBus.restoreMusic(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
    if (hadSpeech && this.broadcast.phase === 'DJ_SPEAKING') {
      this.broadcast = reduceBroadcastState(this.broadcast, {
        type: 'VOICE_ENDED',
        requestId: this.broadcast.requestId,
      });
    }
  }

  private clearCoordinatedIntro(fastRestoreDeckGain: boolean): void {
    while (this.introScheduleTimers.length > 0) {
      const timer = this.introScheduleTimers.pop();
      if (timer !== undefined) clearTimeout(timer);
    }
    const coord = this.coordinatedIntroDeck;
    this.coordinatedIntroDeck = null;
    if (coord && fastRestoreDeckGain && this.audioCtx) {
      const deck = this.decks[coord.deckId];
      if (deck.gain && deck.gain.gain.value < 0.96) {
        schedulePostSpeechSwell(
          deck.gain.gain,
          this.audioCtx.currentTime,
          AUDIO_DEFAULTS.DUCK_RELEASE_SEC,
        );
      }
    }
  }

  /**
   * Low-RAM intro analyzer decoder: spins up a dedicated short-lived AudioContext, decodes,
   * extracts only the 45 s mono Float32Array prefix, and IMMEDIATELY closes the temporary
   * AudioContext in `finally` so Chromium frees the large PCM buffer right away.
   */
  async decodeMonoPrefixForAnalysis(
    audioBytes: ArrayBuffer,
  ): Promise<{ mono: Float32Array; sampleRate: number; durationMs: number }> {
    const tempCtx = new AudioContext();
    try {
      const copy = audioBytes.slice(0);
      const decoded = await tempCtx.decodeAudioData(copy);
      const { mono, sampleRate } = downmixAudioBufferToMonoPrefix(decoded);
      const durationMs = Math.round(decoded.duration * 1000);
      return { mono, sampleRate, durationMs };
    } finally {
      try {
        await tempCtx.close();
      } catch {
        // ignore close errors
      }
    }
  }

  /**
   * Retained compatibility wrapper for decoding raw audio bytes.
   */
  async decodeAudioForAnalysis(audioBytes: ArrayBuffer): Promise<AudioBuffer> {
    const ctx = this.ensureAudioGraph();
    const copy = audioBytes.slice(0);
    return ctx.decodeAudioData(copy);
  }

  cancelActiveSpeech(): void {
    const pendingTtsId = this.activeTtsRequestId;
    if (pendingTtsId) {
      this.activeTtsRequestId = null;
      void window.sfm?.tts.cancel(pendingTtsId);
    }
    const wasBumper = this.activeBumperReqNum === this.broadcast.requestId;
    this.activeBumperReqNum = null;
    this.clearCoordinatedIntro(true);
    this.clearSpeechTimers();
    this.activeSpeechCues = [];
    this.activeSpeechKind = null;
    this.voiceBus.fadeOutAndStop(AUDIO_DEFAULTS.DJ_VOICE_FADE_SEC);
    if (wasBumper) {
      // Skipping a neutral shift bumper keeps the pending LLM shift alive on the quiet air bridge
      this.broadcast = {
        ...this.broadcast,
        phase: 'PLANNING',
        isDucked: false,
      };
    } else {
      this.airBridge.fadeOutAndStop(0.3);
      this.broadcast = reduceBroadcastState(this.broadcast, {
        type: 'VOICE_ENDED',
        requestId: this.broadcast.requestId,
      });
    }
    this.emitSnapshot();
  }

  async playQueueIndex(index: number): Promise<void> {
    if (index < 0 || index >= this.queue.length) return;
    const isSequentialNext = index === this.queueIndex + 1;
    if (this.isPlaying() && index !== this.queueIndex) {
      await this.transitionToIndex(index, Math.min(1.2, this.crossfadeSec), false, isSequentialNext);
    } else {
      this.queueIndex = index;
      this.bumpQueueRevision(isSequentialNext ? 'natural_advance' : 'user_edit', this.queue[index]?.id ?? null);
      await this.loadAndPlayImmediate(this.queue[index]);
    }
  }

  private async loadAndPlayImmediate(
    track: TrackRecord,
    options?: {
      initialGain?: number;
      preserveCoordinatedIntro?: boolean;
      preserveActiveSpeech?: boolean;
    },
  ): Promise<void> {
    const ctx = this.ensureAudioGraph();
    if (!options?.preserveCoordinatedIntro) {
      this.clearCoordinatedIntro(false);
    }
    if (!options?.preserveCoordinatedIntro && !options?.preserveActiveSpeech) {
      this.clearActiveSpeechState(false);
    }
    this.clearFadeTimers();
    this.cancelDeckRamps(ctx);
    this.crossfadeScheduledForTrackKey = null;
    this.lastError = null;

    if (track.unsupportedCodec) {
      const codecLabel = track.audioCodec || 'ALAC';
      const msg = `${codecLabel} lossless (.m4a) isn't natively supported in Chromium: ${track.displayTitle} — convert to FLAC or AAC to play.`;
      this.abortActiveSpeechImmediate();
      this.lastError = msg;
      this.setStatusNotice(msg, 7500);
      this.airBridge.fadeOutAndStop(0.25);
      this.restoreMusicBus(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
      this.playback = reducePlaybackState(this.playback, { type: 'PAUSE' });
      this.updateMediaSessionMetadata();
      this.emitSnapshot();
      return;
    }

    const activeId = this.playback.activeDeck;
    const idleId = otherDeck(activeId);

    // Stop idle deck cleanly and invalidate its token before clearing its decoded media buffer
    this.releaseDeckBuffer(idleId, true);

    const active = this.decks[activeId];
    const { deckToken, sessionToken } = this.loadGuard.beginDeckLoad(activeId);
    active.srcToken = deckToken;
    active.track = track;
    this.playback = reducePlaybackState(this.playback, {
      type: 'LOAD_TRACK',
      deck: activeId,
      trackId: track.id,
    });

    active.element.src = `${track.audioUrl}?ts=${Date.now()}`;
    active.element.currentTime = 0;
    if (active.gain) {
      active.gain.gain.setValueAtTime(options?.initialGain ?? 1.0, ctx.currentTime);
    }

    try {
      await active.element.play();
      if (
        isSupersededLoad(
          deckToken,
          this.loadGuard.getDeckToken(activeId),
          sessionToken,
          this.loadGuard.getSessionToken(),
        )
      ) {
        return;
      }
      this.consecutiveMediaFailures = 0;
      this.activeTrackStartedAt = new Date().toISOString();
      this.playback = reducePlaybackState(this.playback, { type: 'PLAY', deck: activeId });
      this.updateMediaSessionMetadata();
      this.emitSnapshot();
    } catch (err: unknown) {
      const decision = classifyPlayRejection(err, {
        expectedDeckToken: deckToken,
        currentDeckToken: this.loadGuard.getDeckToken(activeId),
        expectedSessionToken: sessionToken,
        currentSessionToken: this.loadGuard.getSessionToken(),
        mediaErrorCode: active.element.error?.code ?? null,
      });
      if (decision === 'ignore_superseded') {
        return;
      }
      this.playback = reducePlaybackState(this.playback, { type: 'MEDIA_ERROR', deck: activeId });
      const msg = err instanceof Error ? err.message : 'Unable to start audio playback.';
      await this.handleTrackPlaybackFailure(track, msg, sessionToken);
    }
  }

  private async transitionToIndex(
    targetIndex: number,
    fadeDurationSec: number,
    isDjShift: boolean,
    isNaturalAdvance = false,
  ): Promise<void> {
    if (targetIndex < 0 || targetIndex >= this.queue.length) return;
    const ctx = this.ensureAudioGraph();
    this.clearCoordinatedIntro(false);
    this.clearActiveSpeechState(false);
    this.clearFadeTimers();
    this.cancelDeckRamps(ctx);

    const outgoingId = this.playback.activeDeck;
    const incomingId = otherDeck(outgoingId);
    const outgoing = this.decks[outgoingId];
    const incoming = this.decks[incomingId];
    const outgoingTrack = outgoing.track;
    const outgoingToken = this.loadGuard.getDeckToken(outgoingId);
    const nextTrack = this.queue[targetIndex];

    const outgoingDur = Number.isFinite(outgoing.element.duration)
      ? outgoing.element.duration
      : (outgoing.track?.durationMs ?? 0) / 1000;
    const outgoingPos = Number.isFinite(outgoing.element.currentTime)
      ? outgoing.element.currentTime
      : 0;
    const outgoingProgressRatio =
      outgoingDur > 0 ? Math.max(0, Math.min(1, outgoingPos / outgoingDur)) : null;
    const incomingDur = nextTrack.durationMs ? nextTrack.durationMs / 1000 : null;
    const actualFade = isDjShift
      ? Math.min(fadeDurationSec, outgoingDur > 0 ? outgoingDur * 0.5 : fadeDurationSec)
      : clampCrossfadeSeconds(fadeDurationSec, outgoingDur, incomingDur);

    this.queueIndex = targetIndex;
    this.bumpQueueRevision(
      isDjShift ? 'shift' : isNaturalAdvance ? 'natural_advance' : 'user_edit',
      nextTrack.id,
    );
    this.crossfadeScheduledForTrackKey = null;
    this.lastError = null;

    const alreadyPrebuffered =
      incoming.track?.id === nextTrack.id &&
      Boolean(incoming.element.getAttribute('src')) &&
      incoming.element.error === null;

    const { deckToken: incomingToken, sessionToken } = this.loadGuard.beginDeckLoad(incomingId);
    incoming.srcToken = incomingToken;
    incoming.track = nextTrack;
    this.playback = reducePlaybackState(this.playback, {
      type: 'LOAD_TRACK',
      deck: incomingId,
      trackId: nextTrack.id,
    });

    if (!alreadyPrebuffered) {
      incoming.element.preload = 'auto';
      incoming.element.src = `${nextTrack.audioUrl}?ts=${Date.now()}`;
      incoming.element.currentTime = 0;
      incoming.element.load();
    } else if (incoming.element.currentTime > 0.05) {
      incoming.element.currentTime = 0;
    }

    const now = ctx.currentTime;
    if (incoming.gain) {
      incoming.gain.gain.setValueAtTime(actualFade > 0.05 ? 0 : 1, now);
    }

    // Zero-gap guarantee: wait for HAVE_FUTURE_DATA (bounded at 2 s) BEFORE fading outgoing deck down
    const readyOutcome = await waitForDeckReady(
      incoming.element,
      2000,
      () =>
        !isSupersededLoad(
          incomingToken,
          this.loadGuard.getDeckToken(incomingId),
          sessionToken,
          this.loadGuard.getSessionToken(),
        ),
    );
    if (
      readyOutcome === 'aborted' ||
      isSupersededLoad(
        incomingToken,
        this.loadGuard.getDeckToken(incomingId),
        sessionToken,
        this.loadGuard.getSessionToken(),
      )
    ) {
      return;
    }

    try {
      await incoming.element.play();
      if (
        isSupersededLoad(
          incomingToken,
          this.loadGuard.getDeckToken(incomingId),
          sessionToken,
          this.loadGuard.getSessionToken(),
        )
      ) {
        return;
      }
      this.consecutiveMediaFailures = 0;
    } catch (err: unknown) {
      const decision = classifyPlayRejection(err, {
        expectedDeckToken: incomingToken,
        currentDeckToken: this.loadGuard.getDeckToken(incomingId),
        expectedSessionToken: sessionToken,
        currentSessionToken: this.loadGuard.getSessionToken(),
        mediaErrorCode: incoming.element.error?.code ?? null,
      });
      if (decision === 'ignore_superseded') {
        return;
      }
      this.playback = reducePlaybackState(this.playback, { type: 'MEDIA_ERROR', deck: incomingId });
      const msg = err instanceof Error ? err.message : 'Crossfade playback failed.';
      await this.handleTrackPlaybackFailure(nextTrack, msg, sessionToken);
      return;
    }

    this.activeTrackStartedAt = new Date().toISOString();
    this.playback = reducePlaybackState(this.playback, {
      type: isDjShift ? 'DJ_SHIFT_FADE' : 'START_CROSSFADE',
      fromDeck: outgoingId,
      toDeck: incomingId,
    });

    const fadeStartNow = ctx.currentTime;
    if (actualFade > 0.05 && outgoing.gain && incoming.gain) {
      const { fadeOut, fadeIn } = buildEqualPowerCurves(64);
      outgoing.gain.gain.setValueCurveAtTime(fadeOut, fadeStartNow, actualFade);
      incoming.gain.gain.setValueCurveAtTime(fadeIn, fadeStartNow, actualFade);

      this.loadGuard.scheduleDeckCleanup(
        outgoingId,
        outgoingToken,
        Math.ceil(actualFade * 1000) + 40,
        () => {
          this.releaseDeckBuffer(outgoingId, true);
          this.playback = reducePlaybackState(this.playback, {
            type: 'FADE_COMPLETE',
            deck: outgoingId,
          });
          this.emitSnapshot();
        },
      );
    } else {
      this.releaseDeckBuffer(outgoingId, true);
      if (incoming.gain) incoming.gain.gain.setValueAtTime(1, fadeStartNow);
      this.playback = reducePlaybackState(this.playback, {
        type: 'FADE_COMPLETE',
        deck: outgoingId,
      });
    }

    this.updateMediaSessionMetadata();
    this.emitSnapshot();
    this.emitTrackChange(outgoingTrack, nextTrack, outgoingProgressRatio);
  }

  private async advanceAfterEnd(): Promise<void> {
    if (this.queueIndex + 1 < this.queue.length) {
      const prevTrack = this.decks[this.playback.activeDeck].track;
      this.queueIndex += 1;
      const nextTrack = this.queue[this.queueIndex];
      this.bumpQueueRevision('natural_advance', nextTrack.id);
      const speechMatchesIncoming = this.activeSpeechExpectedTargetTrackId === nextTrack.id;
      await this.loadAndPlayImmediate(nextTrack, { preserveActiveSpeech: speechMatchesIncoming });
      this.emitTrackChange(prevTrack, nextTrack, 1.0);
    } else {
      this.updateMediaSessionMetadata();
      this.emitSnapshot();
    }
  }

  private emitTrackChange(
    outgoingTrack: TrackRecord | null,
    incomingTrack: TrackRecord,
    outgoingProgressRatio: number | null = null,
  ): void {
    for (const listener of this.trackChangeListeners) {
      listener({
        outgoingTrack,
        incomingTrack,
        queueIndex: this.queueIndex,
        queueLength: this.queue.length,
        outgoingProgressRatio,
      });
    }
  }

  subscribeTrackChange(listener: TrackChangeListener): () => void {
    this.trackChangeListeners.add(listener);
    return () => this.trackChangeListeners.delete(listener);
  }

  /**
   * Populates or appends planned upcoming tracks behind the currently playing track
   * without interrupting active playback (Start-From-Song & Lookahead Continuation).
   */
  applyPlannedUpcoming(vibeLabel: string, plannedTracks: TrackRecord[], append = false): void {
    this.vibeLabel = vibeLabel;
    if (append) {
      const existingIds = new Set(this.queue.map((t) => t.id));
      const fresh = plannedTracks.filter((t) => !existingIds.has(t.id));
      this.queue = [...this.queue, ...fresh];
    } else {
      const prefix = this.queueIndex >= 0 ? this.queue.slice(0, this.queueIndex + 1) : [];
      const prefixIds = new Set(prefix.map((t) => t.id));
      const fresh = plannedTracks.filter((t) => !prefixIds.has(t.id));
      this.queue = [...prefix, ...fresh];
    }
    this.bumpQueueRevision('director_plan', this.queue[this.queueIndex + 1]?.id ?? null);
    this.emitSnapshot();
  }

  /**
   * Smoothly fades out active music over 4.0 s (equal-power taper) and any active voice over 200 ms
   * when a DJ Shift interrupt begins planning, then gently brings up the whisper-quiet
   * nocturnal procedural air bridge (<= -28 dB) if the ephemeral LLM still needs a moment.
   */
  fadeOutForDjShift(fadeSec: number = AUDIO_DEFAULTS.DJ_MUSIC_FADE_SEC): number {
    this.ensureAudioGraph();
    this.clearCoordinatedIntro(false);
    this.clearFadeTimers();
    this.clearSpeechTimers();
    this.activeSpeechCues = [];
    this.activeSpeechKind = null;
    this.activeBumperReqNum = null;
    this.voiceBus.fadeOutAndStop(AUDIO_DEFAULTS.DJ_VOICE_FADE_SEC);

    this.broadcast = reduceBroadcastState(this.broadcast, { type: 'DJ_PRESSED' });
    const reqNum = this.broadcast.requestId;

    const activeId = this.playback.activeDeck;
    const active = this.decks[activeId];
    const activeToken = this.loadGuard.getDeckToken(activeId);
    const hasPlayingAudio = Boolean(this.audioCtx && active.gain && !active.element.paused);
    if (hasPlayingAudio && this.audioCtx && active.gain) {
      const now = this.audioCtx.currentTime;
      const startVal = Math.max(0.0001, active.gain.gain.value);
      const { fadeOut } = buildEqualPowerCurves(64);
      const scaledCurve = new Float32Array(fadeOut.length);
      for (let i = 0; i < fadeOut.length; i++) {
        scaledCurve[i] = Math.max(0.0001, fadeOut[i] * startVal);
      }
      active.gain.gain.cancelScheduledValues(now);
      active.gain.gain.setValueAtTime(startVal, now);
      active.gain.gain.setValueCurveAtTime(scaledCurve, now, fadeSec);
      this.loadGuard.scheduleDeckCleanup(
        activeId,
        activeToken,
        Math.ceil(fadeSec * 1000) + 30,
        () => {
          active.element.pause();
          active.element.currentTime = 0;
          if (active.gain && this.audioCtx) {
            active.gain.gain.setValueAtTime(0, this.audioCtx.currentTime);
          }
        },
      );
    }

    // Bring up whisper-quiet nocturnal air bridge near the end of the 4.0 s fade-out
    this.airBridge.start({
      delaySec: hasPlayingAudio ? Math.max(1.2, fadeSec * 0.65) : 0.05,
      fadeInSec: 0.9,
      targetDb: -30,
    });

    this.emitSnapshot();
    return reqNum;
  }

  /**
   * Immediately plays a strictly neutral pre-compiled shift bumper (< 50 ms) over the 4.0 s
   * music fade-out while the ephemeral LLM plans the next block in parallel.
   */
  async playShiftBumper(
    reqNum: number,
    payload: TtsBinaryPayload,
  ): Promise<{ ok: boolean; cancelled?: boolean; sampleRate?: number }> {
    if (this.broadcast.requestId !== reqNum) {
      return { ok: false, cancelled: true };
    }
    if (this.broadcast.phase === 'PLANNING' || this.broadcast.phase === 'SHIFT_REQUESTED') {
      this.broadcast = reduceBroadcastState(this.broadcast, {
        type: 'PLAN_VALID',
        requestId: reqNum,
      });
    }
    return this.playRealVoicePayload(reqNum, payload, 'bumper');
  }

  /**
   * Starts a freshly planned DJ-shift block: cleanly ends any still-playing neutral bumper,
   * fades out the air bridge, and smoothly fades Track 1 in (~1.2 s) underneath Azelma's LLM lead-in.
   */
  async startPlannedShiftBlock(
    vibeLabel: string,
    tracks: TrackRecord[],
    fadeInSec: number = AUDIO_DEFAULTS.DJ_TRACK_FADE_IN_SEC,
  ): Promise<void> {
    this.vibeLabel = vibeLabel;
    this.airBridge.fadeOutAndStop(0.45);
    if (this.activeBumperReqNum !== null) {
      this.activeBumperReqNum = null;
      this.activeSpeechCues = [];
      this.activeSpeechKind = null;
      this.voiceBus.fadeOutAndStop(AUDIO_DEFAULTS.DJ_VOICE_FADE_SEC);
      if (this.broadcast.phase === 'DJ_SPEAKING') {
        this.broadcast = {
          ...this.broadcast,
          phase: 'PLANNING',
          isDucked: false,
        };
      }
    }
    if (tracks.length === 0) {
      this.emitSnapshot();
      return;
    }
    this.consecutiveMediaFailures = 0;
    this.queue = [...tracks];
    this.queueIndex = 0;
    this.bumpQueueRevision('shift', tracks[0].id);
    await this.loadAndPlayImmediate(tracks[0], { preserveActiveSpeech: true });

    // Smooth ~1.2 s equal-power fade-in on Track 1 entering underneath Azelma's LLM lead-in
    const active = this.decks[this.playback.activeDeck];
    if (fadeInSec > 0.05 && this.audioCtx && active.gain && !active.element.paused) {
      const now = this.audioCtx.currentTime;
      const { fadeIn } = buildEqualPowerCurves(64);
      active.gain.gain.cancelScheduledValues(now);
      active.gain.gain.setValueAtTime(0.0001, now);
      active.gain.gain.setValueCurveAtTime(fadeIn, now, fadeInSec);
    }
  }

  /**
   * Starts a freshly planned DJ-shift block using acoustic/lyric-analyzed intro choreography:
   * - Coordinates the incoming deck's slow fade-in (0.001 -> dynamic vocal bed) directly on the
   *   deck gain node without double-attenuating through musicBusGain.
   * - Supports `hit-the-post`, `slow-bed-swell`, and `pre-intro-lead` timing strategies.
   * - Swells smoothly from the vocal bed up to 0 dB (1.2 s - 1.8 s) as Azelma finishes speaking.
   */
  async startPlannedShiftBlockWithIntro(
    vibeLabel: string,
    tracks: TrackRecord[],
    voiceReqNum: number,
    voicePayload: TtsBinaryPayload | null,
    introPlan: IntroPlan | null,
    diagnostics: IntroPlanDiagnostics | null = null,
    expectedTargetTrackId?: number | null,
  ): Promise<void> {
    if (diagnostics) {
      this.lastIntroDiagnostics = diagnostics;
    }
    const targetId = expectedTargetTrackId ?? tracks[0]?.id ?? null;
    if (expectedTargetTrackId != null && tracks[0] && tracks[0].id !== expectedTargetTrackId) {
      // Mismatched intro voice for committed Track 0: drop stale voice and start music cleanly
      this.setLastSpeechStatus('discarded:target_mismatch');
      await this.startPlannedShiftBlock(vibeLabel, tracks, AUDIO_DEFAULTS.DJ_TRACK_FADE_IN_SEC);
      this.markBroadcastIdle(voiceReqNum);
      return;
    }
    if (!voicePayload || !introPlan || tracks.length === 0) {
      await this.startPlannedShiftBlock(vibeLabel, tracks, AUDIO_DEFAULTS.DJ_TRACK_FADE_IN_SEC);
      if (voicePayload && tracks[0]) {
        void this.playPreparedVoice(voiceReqNum, voicePayload, {
          expectedTargetTrackId: targetId,
        });
      } else {
        this.markBroadcastIdle(voiceReqNum);
      }
      return;
    }

    this.vibeLabel = vibeLabel;
    this.clearCoordinatedIntro(false);
    this.airBridge.fadeOutAndStop(0.45);
    if (this.activeBumperReqNum !== null) {
      this.activeBumperReqNum = null;
      this.activeSpeechCues = [];
      this.activeSpeechKind = null;
      this.activeSpeechExpectedTargetTrackId = null;
      this.voiceBus.fadeOutAndStop(AUDIO_DEFAULTS.DJ_VOICE_FADE_SEC);
      if (this.broadcast.requestId === voiceReqNum) {
        this.broadcast = {
          ...this.broadcast,
          phase: 'PLANNING',
          isDucked: false,
        };
      }
    }
    this.consecutiveMediaFailures = 0;
    this.queue = [...tracks];
    this.queueIndex = 0;
    this.bumpQueueRevision('shift', tracks[0].id);

    const fadeInSec = Math.max(0.5, introPlan.fadeInDurationMs / 1000);
    const swellSec = Math.max(0.6, introPlan.swellDurationMs / 1000);

    // Strategy A: `pre-intro-lead` -> Azelma starts first (pre-roll phase), incoming track blooms softly near her tail
    if (introPlan.trackStartDelayFromVoiceMs > 40) {
      void this.playPreparedVoice(voiceReqNum, voicePayload, {
        skipMusicBusDuck: true,
        expectedTargetTrackId: targetId,
        targetPhase: 'pre_roll',
      }).then((res) => {
        if (!res.ok && this.broadcast.requestId === voiceReqNum) {
          this.markBroadcastIdle(voiceReqNum);
        }
      });

      const startTrackTimer = setTimeout(() => {
        if (this.broadcast.requestId !== voiceReqNum || this.playback.stopping) return;
        if (this.queue[this.queueIndex]?.id !== tracks[0].id) return;
        void (async () => {
          await this.loadAndPlayImmediate(tracks[0], {
            initialGain: 0.001,
            preserveCoordinatedIntro: true,
          });
          if (this.broadcast.requestId !== voiceReqNum || !this.audioCtx) return;
          const activeId = this.playback.activeDeck;
          const active = this.decks[activeId];
          if (active.gain && !active.element.paused && active.track?.id === tracks[0].id) {
            this.coordinatedIntroDeck = { deckId: activeId, reqNum: voiceReqNum, swellSec };
            // Single continuous smooth curved fade-in (0.001 -> 1.0) with ZERO post-speech volume jump
            scheduleContinuousCurvedFadeIn(
              active.gain.gain,
              this.audioCtx.currentTime,
              fadeInSec,
              0.001,
            );
          }
        })();
      }, introPlan.trackStartDelayFromVoiceMs);

      this.introScheduleTimers.push(startTrackTimer);
      this.emitSnapshot();
      return;
    }

    // Strategy B: `hit-the-post` or `slow-bed-swell` -> Track 1 glides continuously from 0.001 -> 1.0
    // along an S-curve over 6.5 s - 10.0 s while Azelma speaks over the gentle lower-to-mid slope.
    await this.loadAndPlayImmediate(tracks[0], {
      initialGain: 0.001,
      preserveCoordinatedIntro: true,
    });

    if (this.broadcast.requestId !== voiceReqNum) return;
    // If tracks[0] failed and auto-skipped to another song, NEVER fire voice for tracks[0]
    if (this.getCurrentTrack()?.id !== tracks[0].id) return;

    const activeId = this.playback.activeDeck;
    const active = this.decks[activeId];
    if (this.audioCtx && active.gain && !active.element.paused) {
      this.coordinatedIntroDeck = { deckId: activeId, reqNum: voiceReqNum, swellSec };
      scheduleContinuousCurvedFadeIn(
        active.gain.gain,
        this.audioCtx.currentTime,
        fadeInSec,
        0.001,
      );
    }

    const triggerVoice = () => {
      if (this.broadcast.requestId !== voiceReqNum || this.playback.stopping) return;
      if (targetId !== null && this.getCurrentTrack()?.id !== targetId) return;
      void this.playPreparedVoice(voiceReqNum, voicePayload, {
        skipMusicBusDuck: true,
        expectedTargetTrackId: targetId,
      });
    };

    if (introPlan.voiceDelayFromTrackStartMs <= 40) {
      triggerVoice();
    } else {
      const voiceTimer = setTimeout(triggerVoice, introPlan.voiceDelayFromTrackStartMs);
      this.introScheduleTimers.push(voiceTimer);
    }
    this.emitSnapshot();
  }

  /**
   * Coordinates a slow fade-in + analyzed Azelma entry on an incoming track that just started
   * via a natural block transition or mid-block bridge (replaces standard incoming 0->1 ramp
   * without double-attenuation through musicBusGain).
   */
  async applyCoordinatedTrackTransitionIntro(
    reqNum: number,
    voicePayload: TtsBinaryPayload,
    introPlan: IntroPlan,
    diagnostics: IntroPlanDiagnostics | null = null,
    expectedTargetTrackId?: number | null,
  ): Promise<{ ok: boolean; cancelled?: boolean; sampleRate?: number }> {
    if (expectedTargetTrackId != null && this.getCurrentTrack()?.id !== expectedTargetTrackId) {
      this.setLastSpeechStatus('discarded:target_mismatch');
      return { ok: false, cancelled: true };
    }
    if (diagnostics) {
      this.lastIntroDiagnostics = diagnostics;
    }
    this.clearCoordinatedIntro(false);
    this.airBridge.fadeOutAndStop(0.45);

    let activeReqNum = reqNum;
    if (this.broadcast.phase === 'IDLE' || this.broadcast.phase === 'ERROR_RECOVERABLE') {
      this.broadcast = reduceBroadcastState(this.broadcast, { type: 'SEED_STARTED' });
      activeReqNum = this.broadcast.requestId;
    } else if (this.broadcast.requestId !== reqNum) {
      return { ok: false, cancelled: true };
    }

    const activeId = this.playback.activeDeck;
    const active = this.decks[activeId];
    const fadeInSec = Math.max(0.5, introPlan.fadeInDurationMs / 1000);
    const swellSec = Math.max(0.6, introPlan.swellDurationMs / 1000);

    if (this.audioCtx && active.gain && !active.element.paused) {
      this.coordinatedIntroDeck = { deckId: activeId, reqNum: activeReqNum, swellSec };
      // Continuous smooth S-curve fade-in (0.001 -> 1.0) with zero abrupt volume step when voice ends
      scheduleContinuousCurvedFadeIn(
        active.gain.gain,
        this.audioCtx.currentTime,
        fadeInSec,
        Math.min(0.08, Math.max(0.001, active.gain.gain.value || 0.001)),
      );
    }

    const delayMs = introPlan.voiceDelayFromTrackStartMs;
    if (delayMs <= 40) {
      return this.playPreparedVoice(activeReqNum, voicePayload, {
        skipMusicBusDuck: true,
        expectedTargetTrackId,
      });
    }

    this.emitSnapshot();
    const timer = setTimeout(() => {
      if (this.broadcast.requestId !== activeReqNum || this.playback.stopping) return;
      if (expectedTargetTrackId != null && this.getCurrentTrack()?.id !== expectedTargetTrackId) {
        return;
      }
      void this.playPreparedVoice(activeReqNum, voicePayload, {
        skipMusicBusDuck: true,
        expectedTargetTrackId,
      });
    }, delayMs);
    this.introScheduleTimers.push(timer);
    return { ok: true, sampleRate: voicePayload.meta.sampleRate };
  }

  setBroadcastPlanning(mode: 'seed' | 'shift'): number {
    this.broadcast = reduceBroadcastState(this.broadcast, {
      type: mode === 'shift' ? 'DJ_PRESSED' : 'SEED_STARTED',
    });
    this.emitSnapshot();
    return this.broadcast.requestId;
  }

  markBroadcastIdle(reqNum: number): void {
    if (this.broadcast.requestId !== reqNum) return;
    this.airBridge.fadeOutAndStop(0.35);
    this.voiceBus.restoreMusic(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
    this.broadcast = reduceBroadcastState(this.broadcast, {
      type: 'TTS_FAILED_OR_SKIPPED',
      requestId: reqNum,
    });
    this.emitSnapshot();
  }

  async playPreparedVoice(
    reqNum: number,
    payload: TtsBinaryPayload,
    options?: {
      skipMusicBusDuck?: boolean;
      expectedTargetTrackId?: number | null;
      targetPhase?: 'pre_roll' | 'active_track';
    },
  ): Promise<{ ok: boolean; cancelled?: boolean; sampleRate?: number }> {
    const broadcastIdle =
      this.broadcast.phase === 'IDLE' || this.broadcast.phase === 'ERROR_RECOVERABLE';
    if (!broadcastIdle && this.broadcast.requestId !== reqNum) {
      this.setLastSpeechStatus('discarded:superseded');
      return { ok: false, cancelled: true };
    }
    if (
      options?.expectedTargetTrackId != null &&
      !this.isTargetTrackLocked(options.expectedTargetTrackId, options.targetPhase ?? 'active_track')
    ) {
      this.setLastSpeechStatus('discarded:target_mismatch');
      return { ok: false, cancelled: true };
    }
    this.airBridge.fadeOutAndStop(0.45);
    let activeReqNum = reqNum;
    if (broadcastIdle) {
      // Mid-block outro_bridge or continuation after previous voice returned to IDLE
      this.broadcast = reduceBroadcastState(this.broadcast, { type: 'SEED_STARTED' });
      activeReqNum = this.broadcast.requestId;
    }
    if (this.broadcast.phase === 'PLANNING' || this.broadcast.phase === 'SHIFT_REQUESTED') {
      this.broadcast = reduceBroadcastState(this.broadcast, {
        type: 'PLAN_VALID',
        requestId: activeReqNum,
      });
    }
    return this.playRealVoicePayload(activeReqNum, payload, 'lead-in', options);
  }

  async togglePlayPause(): Promise<void> {
    if (this.isPlaying()) {
      this.pause();
    } else {
      await this.resume();
    }
  }

  pause(): void {
    this.clearCoordinatedIntro(true);
    this.clearActiveSpeechState(false);
    this.clearFadeTimers();
    this.loadGuard.invalidateSession();
    this.airBridge.fadeOutAndStop(0.2);
    if (this.audioCtx) {
      this.cancelDeckRamps(this.audioCtx);
    }
    this.decks.A.element.pause();
    this.decks.B.element.pause();
    this.playback = reducePlaybackState(this.playback, { type: 'PAUSE' });
    this.updateMediaSessionMetadata();
    this.emitSnapshot();
  }

  async resume(): Promise<void> {
    const activeId = this.playback.activeDeck;
    const active = this.decks[activeId];
    if (!active.track) {
      if (this.queue.length > 0) {
        const idx = this.queueIndex >= 0 ? this.queueIndex : 0;
        this.queueIndex = idx;
        await this.loadAndPlayImmediate(this.queue[idx]);
      }
      return;
    }

    const ctx = this.ensureAudioGraph();
    this.loadGuard.cancelDeckCleanup(activeId);
    const expectedDeckToken = this.loadGuard.getDeckToken(activeId);
    const expectedSessionToken = this.loadGuard.invalidateSession();
    if (active.gain) {
      active.gain.gain.setValueAtTime(1.0, ctx.currentTime);
    }
    try {
      await active.element.play();
      if (
        isSupersededLoad(
          expectedDeckToken,
          this.loadGuard.getDeckToken(activeId),
          expectedSessionToken,
          this.loadGuard.getSessionToken(),
        )
      ) {
        return;
      }
      this.playback = reducePlaybackState(this.playback, { type: 'RESUME' });
      this.updateMediaSessionMetadata();
      this.emitSnapshot();
    } catch (err: unknown) {
      const decision = classifyPlayRejection(err, {
        expectedDeckToken,
        currentDeckToken: this.loadGuard.getDeckToken(activeId),
        expectedSessionToken,
        currentSessionToken: this.loadGuard.getSessionToken(),
        mediaErrorCode: active.element.error?.code ?? null,
      });
      if (decision === 'ignore_superseded') {
        return;
      }
      const msg = err instanceof Error ? err.message : 'Unable to resume audio playback.';
      await this.handleTrackPlaybackFailure(active.track, msg, expectedSessionToken);
    }
  }

  stop(): void {
    this.clearCoordinatedIntro(false);
    this.clearActiveSpeechState(false);
    this.clearFadeTimers();
    this.loadGuard.invalidateSession();
    this.airBridge.stopImmediate();
    if (this.audioCtx) {
      this.cancelDeckRamps(this.audioCtx);
    }
    for (const id of ['A', 'B'] as const) {
      this.releaseDeckBuffer(id, true);
    }
    this.playback = reducePlaybackState(this.playback, { type: 'STOP' });
    this.restoreMusicBus(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
    this.updateMediaSessionMetadata();
    this.emitSnapshot();
  }

  async next(useShortFade = true): Promise<void> {
    if (this.queueIndex + 1 >= this.queue.length) return;
    this.clearActiveSpeechState(false);
    if (this.isPlaying() && useShortFade) {
      await this.transitionToIndex(this.queueIndex + 1, Math.min(1.2, this.crossfadeSec), false, true);
    } else {
      this.queueIndex += 1;
      this.bumpQueueRevision('natural_advance', this.queue[this.queueIndex]?.id ?? null);
      await this.loadAndPlayImmediate(this.queue[this.queueIndex]);
    }
  }

  async previous(): Promise<void> {
    const active = this.decks[this.playback.activeDeck];
    this.clearActiveSpeechState(false);
    if (active.element.currentTime > 3) {
      this.seek(0);
      return;
    }
    if (this.queueIndex > 0) {
      this.queueIndex -= 1;
      this.bumpQueueRevision('user_edit', this.queue[this.queueIndex]?.id ?? null);
      await this.loadAndPlayImmediate(this.queue[this.queueIndex]);
    } else if (active.track) {
      this.seek(0);
    }
  }

  seek(targetSeconds: number): void {
    const active = this.decks[this.playback.activeDeck];
    if (!active.track) return;

    // Cancel any in-progress crossfade or active speech cleanly without double-playing decks
    const idleId = otherDeck(this.playback.activeDeck);
    this.clearCoordinatedIntro(true);
    this.clearActiveSpeechState(false);
    this.clearFadeTimers();
    if (this.audioCtx) {
      this.cancelDeckRamps(this.audioCtx);
    }
    this.releaseDeckBuffer(idleId, true);
    if (active.gain && this.audioCtx) {
      active.gain.gain.setValueAtTime(1.0, this.audioCtx.currentTime);
    }
    if (this.playback.decks[idleId].state !== 'EMPTY') {
      this.playback = reducePlaybackState(this.playback, { type: 'FADE_COMPLETE', deck: idleId });
    }

    const maxDur = Number.isFinite(active.element.duration)
      ? active.element.duration
      : (active.track.durationMs ?? 0) / 1000;
    const clamped = Math.max(0, Math.min(targetSeconds, Math.max(0, maxDur - 0.05)));
    active.element.currentTime = clamped;
    const remainingSec = maxDur > 0 ? Math.max(0, maxDur - clamped) : null;

    // Seeking inside the final 5 s suppresses redundant auto-crossfade double-trigger; let natural end advance cleanly
    const key = `${this.queueIndex}:${active.track.id}`;
    this.crossfadeScheduledForTrackKey = remainingSec !== null && remainingSec <= 5 ? key : null;

    for (const listener of this.seekListeners) {
      listener(remainingSec);
    }
    this.updateMediaSessionPosition(clamped, maxDur);
    this.emitSnapshot();
  }

  seekRelative(deltaSeconds: number): void {
    const active = this.decks[this.playback.activeDeck];
    if (!active.track) return;
    const current = Number.isFinite(active.element.currentTime) ? active.element.currentTime : 0;
    this.seek(current + deltaSeconds);
  }

  setVolume(nextVolume: number): void {
    this.volume = Math.max(0, Math.min(1, nextVolume));
    if (this.volume > 0 && this.muted) {
      this.muted = false;
    }
    if (this.masterGain && this.audioCtx) {
      this.masterGain.gain.setTargetAtTime(
        this.muted ? 0 : this.volume,
        this.audioCtx.currentTime,
        0.015,
      );
    }
    this.emitSnapshot();
  }

  setMuted(muted: boolean): void {
    if (this.muted === muted) return;
    this.muted = muted;
    if (this.masterGain && this.audioCtx) {
      this.masterGain.gain.setTargetAtTime(
        this.muted ? 0 : this.volume,
        this.audioCtx.currentTime,
        0.015,
      );
    }
    this.emitSnapshot();
  }

  toggleMute(): void {
    this.setMuted(!this.muted);
  }

  /**
   * Toggles the "Warm Studio Mic" mastering chain live without restarting playback.
   */
  setStudioMicWarmth(enabled: boolean): void {
    this.studioMicWarmth = enabled;
    if (this.studioMicChain && this.audioCtx) {
      applyStudioMicWarmth(this.studioMicChain, enabled, this.audioCtx.currentTime);
    }
  }

  getStudioMicWarmth(): boolean {
    return this.studioMicWarmth;
  }

  /**
   * Plays a short Settings voice audition clip or Onboarding narration line cleanly through
   * the Voice Bus (+ Warm Studio Mic + AnalyserNode for live 3D Orb animation) without
   * disturbing the active music queue.
   */
  async playVoicePreview(
    payload: TtsBinaryPayload,
    callbacks?: { onStarted?: () => void; onEnded?: () => void },
  ): Promise<boolean> {
    this.ensureAudioGraph();
    const reqId = payload.meta.requestId;
    return this.voiceBus.playPayload(payload, {
      isRequestCurrent: (id) => id === reqId,
      onStarted: () => {
        callbacks?.onStarted?.();
      },
      onEnded: () => {
        callbacks?.onEnded?.();
      },
      onError: () => {
        callbacks?.onEnded?.();
      },
    });
  }

  stopVoicePreview(): void {
    this.voiceBus.fadeOutAndStop(AUDIO_DEFAULTS.DJ_VOICE_FADE_SEC);
  }

  /**
   * Returns live voice bus amplitude in [0, 1] directly from the Voice Bus AnalyserNode
   * (zero React re-renders; designed to be polled inside the 3D waveform orb's rAF loop).
   */
  getVoiceAmplitude(): number {
    const live = this.voiceBus.getVoiceAmplitude();
    if (live > 0) return live;
    // Gentle cadence envelope when dev/settings mock speech preview is running without PCM
    if (
      this.broadcast.phase === 'DJ_SPEAKING' &&
      this.speechStartPerfMs !== null &&
      this.voiceBus.getActiveRequestId() === null
    ) {
      const t = (performance.now() - this.speechStartPerfMs) * 0.001;
      const env = 0.36 + 0.24 * Math.sin(t * 7.2) + 0.16 * Math.sin(t * 13.5 + 1.1);
      return Math.max(0.08, Math.min(0.88, env));
    }
    return 0;
  }

  /**
   * Exposes the independent voice bus GainNode for Phase 3 AudioBufferSourceNode playback.
   */
  getVoiceBusGain(): GainNode {
    this.ensureAudioGraph();
    return this.voiceBusGain!;
  }

  /**
   * ADR-012: 200 ms voice fade-out on DJ interrupt if voice is speaking.
   */
  fadeOutVoiceBus(fadeSec: number = AUDIO_DEFAULTS.DJ_VOICE_FADE_SEC): void {
    if (!this.voiceBusGain || !this.audioCtx) return;
    const now = this.audioCtx.currentTime;
    this.voiceBusGain.gain.cancelScheduledValues(now);
    this.voiceBusGain.gain.setValueAtTime(this.voiceBusGain.gain.value, now);
    this.voiceBusGain.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
  }

  /**
   * Ready for Phase 3/4 TTS voice bus ducking (-14 dB, 180 ms attack).
   */
  duckMusicBus(
    duckDb: number = AUDIO_DEFAULTS.DUCK_DB,
    attackSec: number = AUDIO_DEFAULTS.DUCK_ATTACK_SEC,
  ): void {
    this.ensureAudioGraph();
    this.voiceBus.duckMusic(duckDb, attackSec);
  }

  /**
   * Guaranteed duck restore (300 ms release).
   */
  restoreMusicBus(releaseSec: number = AUDIO_DEFAULTS.DUCK_RELEASE_SEC): void {
    this.voiceBus.restoreMusic(releaseSec);
  }

  isMusicDucked(): boolean {
    return this.voiceBus.getIsDucked();
  }

  /**
   * ADR-012 DJ button behavior (Phase 3):
   * - If Azelma is currently speaking or synthesizing: immediate interrupt (200 ms voice fade,
   *   cancel sidecar request, 1.2 s music fade, guaranteed duck restore).
   * - Otherwise: trigger live Azelma broadcast intro over active playback (if sidecar is warm)
   *   or music-only 1.2 s shift fallback.
   */
  async triggerDjInterrupt(voiceReady = false): Promise<void> {
    const busyWithBroadcast =
      this.broadcast.phase === 'DJ_SPEAKING' ||
      this.broadcast.phase === 'TTS_PENDING' ||
      this.broadcast.phase === 'PLANNING' ||
      this.activeTtsRequestId !== null;

    if (busyWithBroadcast) {
      const oldId = this.activeTtsRequestId;
      this.activeTtsRequestId = null;
      if (oldId) {
        void window.sfm?.tts.cancel(oldId);
      }
      this.clearSpeechTimers();
      this.activeSpeechCues = [];
      this.broadcast = reduceBroadcastState(this.broadcast, { type: 'DJ_PRESSED' });
      this.voiceBus.fadeOutAndStop(AUDIO_DEFAULTS.DJ_VOICE_FADE_SEC);
      this.emitSnapshot();

      if (this.queue.length > 1) {
        const nextIdx = (this.queueIndex + 1) % this.queue.length;
        await this.transitionToIndex(nextIdx, AUDIO_DEFAULTS.DJ_MUSIC_FADE_SEC, true);
      }
      this.broadcast = reduceBroadcastState(this.broadcast, {
        type: 'TTS_FAILED_OR_SKIPPED',
        requestId: this.broadcast.requestId,
      });
      this.emitSnapshot();
      return;
    }

    if (voiceReady) {
      void this.speakWithHost();
      return;
    }

    this.broadcast = reduceBroadcastState(this.broadcast, { type: 'DJ_PRESSED' });
    this.voiceBus.restoreMusic(AUDIO_DEFAULTS.DUCK_RELEASE_SEC);
    this.emitSnapshot();

    if (this.queue.length > 1) {
      const nextIdx = (this.queueIndex + 1) % this.queue.length;
      await this.transitionToIndex(nextIdx, AUDIO_DEFAULTS.DJ_MUSIC_FADE_SEC, true);
    }
    this.broadcast = reduceBroadcastState(this.broadcast, {
      type: 'TTS_FAILED_OR_SKIPPED',
      requestId: this.broadcast.requestId,
    });
    this.emitSnapshot();
  }

  isPlaying(): boolean {
    return this.playback.decks[this.playback.activeDeck].state === 'PLAYING';
  }

  getCurrentTrack(): TrackRecord | null {
    return this.decks[this.playback.activeDeck].track ?? this.queue[this.queueIndex] ?? null;
  }

  getSnapshot(): PlayerSnapshot {
    return {
      playback: this.playback,
      broadcast: this.broadcast,
      currentTrack: this.getCurrentTrack(),
      queue: this.queue,
      queueIndex: this.queueIndex,
      queueRevision: this.queueRevision,
      vibeLabel: this.vibeLabel,
      moodPrompt: this.moodPrompt,
      activeSpeechCues: this.activeSpeechCues,
      activeSpeechKind: this.activeSpeechKind,
      isPlaying: this.isPlaying(),
      volume: this.volume,
      muted: this.muted,
      crossfadeSec: this.crossfadeSec,
      lastError: this.lastError,
      statusNotice: this.statusNotice,
      airBridgeActive: this.airBridge.isActive(),
      lastIntroDiagnostics: this.lastIntroDiagnostics,
      lastSpeechStatus: this.lastSpeechStatus,
    };
  }

  subscribe(listener: SnapshotListener): () => void {
    this.snapshotListeners.add(listener);
    listener(this.getSnapshot());
    return () => this.snapshotListeners.delete(listener);
  }

  subscribeClock(listener: ClockListener): () => void {
    this.clockListeners.add(listener);
    return () => this.clockListeners.delete(listener);
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot();
    for (const l of this.snapshotListeners) {
      l(snap);
    }
  }

  async dispose(): Promise<void> {
    this.clearCoordinatedIntro(false);
    this.clearFadeTimers();
    this.loadGuard.invalidateSession();
    this.clearSpeechTimers();
    if (this.statusNoticeTimer) {
      clearTimeout(this.statusNoticeTimer);
      this.statusNoticeTimer = null;
    }
    this.airBridge.stopImmediate();
    this.voiceBus.stopImmediate();
    if (this.clockInterval) {
      clearInterval(this.clockInterval);
      this.clockInterval = null;
    }
    this.playback = reducePlaybackState(this.playback, { type: 'APP_SHUTDOWN' });
    this.decks.A.element.pause();
    this.decks.B.element.pause();
    if (this.audioCtx) {
      try {
        this.ceilingLimiter?.disconnect();
        this.vocalPocketFilter?.disconnect();
        this.musicBusGain?.disconnect();
        this.studioMicChain?.lowShelf.disconnect?.();
        this.studioMicChain?.sibilanceDip.disconnect?.();
        this.studioMicChain?.airRollOff.disconnect?.();
        this.studioMicChain?.presenceComp.disconnect?.();
        this.studioMicChain = null;
        this.voiceAnalyser?.disconnect();
        this.voiceAnalyser = null;
        this.voiceBusGain?.disconnect();
        this.masterGain?.disconnect();
        await this.audioCtx.close();
      } catch {
        // ignore
      }
      this.audioCtx = null;
    }
  }
}

export const audioEngine = new DualDeckAudioEngine();
