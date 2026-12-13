import { utilityProcess, type UtilityProcess } from 'electron';
import path from 'node:path';
import {
  CURATED_BANK_TARGET_COUNT,
  formatLocalClockLabel,
  validateRawDirectorPlan,
  type BlockBankProgressEvent,
  type BlockBankSummary,
  type CuratedBlockRecord,
  type DirectorModelTier,
  type DirectorPlanMode,
  type DirectorPlanResult,
  type DirectorStatus,
  type DirectorWorkerState,
  type SessionTrackFeedback,
} from '../../shared/director';
import type { InitErrorReport, ModelCopyProgress, TrackRecord } from '../../shared/types';
import type { LibraryDatabase } from '../db/database';
import {
  classifyDirectorRuntimeError,
  ManagedImportError,
} from '../errors/initErrors';
import { loadUserPreferences } from '../windows/windowState';
import {
  buildDiverseFallbackBankBlock,
  checkBlockBankDiversity,
  type ExistingBankBlockShape,
} from './blockBankRules';
import {
  buildDeterministicFallbackPlan,
  FOCUSED_DIRECTOR_CANDIDATES,
  selectArtistMixSlice,
  selectCandidateSlice,
  SHIFT_DIRECTOR_CANDIDATES,
} from './candidateSelector';
import { clampDirectorTrackCount } from './directorGrammar';
import type {
  WorkerArtistMixContext,
  WorkerBatchInput,
  WorkerBatchItemMessage,
  WorkerBatchMessage,
  WorkerPlanInput,
  WorkerPlanOutput,
  WorkerProbeInput,
  WorkerProbeOutput,
} from './directorWorker';
import {
  buildTwoBeatFmTransition,
  computeTrackRelationship,
  shouldIncludeStationId,
  shouldRewriteBankIntroForLiveContext,
  verifyAndRepairPlanScripts,
} from './fmTransitions';
import { DirectorModelManager } from './modelManager';

/** Compact (<2.2 GB) interactive DJ shift wall-clock timeout (15 s). */
export const DIRECTOR_TIMEOUT_MS = 15_000;
/** Compact background seed/continue wall-clock timeout (20 s). */
export const DIRECTOR_BACKGROUND_TIMEOUT_MS = 20_000;
/** Standard (2.2-6 GB) interactive DJ shift wall-clock timeout (22 s). */
export const DIRECTOR_STANDARD_TIMEOUT_MS = 22_000;
/** Standard background seed/continue wall-clock timeout (28 s). */
export const DIRECTOR_STANDARD_BACKGROUND_TIMEOUT_MS = 28_000;
/** Large (>=6 GB) interactive DJ shift wall-clock timeout (30 s). */
export const DIRECTOR_LARGE_TIMEOUT_MS = 30_000;
/** Large background seed/continue wall-clock timeout (38 s). */
export const DIRECTOR_LARGE_BACKGROUND_TIMEOUT_MS = 38_000;
const WORKER_EXIT_GRACE_MS = 1_000;
const WORKER_STDERR_MAX_CHARS = 8_192;
const WORKER_ERROR_SUMMARY_MAX_CHARS = 260;

/**
 * Extracts the meaningful headline error line from a Node.js / llama.cpp worker
 * stderr dump (e.g. `Error: ENOENT: ...`, `TypeError: ...`, `Error [ERR_...]: ...`)
 * instead of slicing trailing characters from stack frames or object dumps.
 */
export function extractMeaningfulWorkerError(stderrBuf: string): string {
  const rawLines = stderrBuf
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (rawLines.length === 0) return '';

  const normalize = (line: string): string =>
    line
      .replace(/^\[/, '')
      .replace(/\]\s*\{?$/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, WORKER_ERROR_SUMMARY_MAX_CHARS);

  const isNoiseLine = (line: string): boolean =>
    /^at\s+/.test(line) ||
    /^Node\.js v\d+/i.test(line) ||
    /^[\^~{}\[\],]+$/.test(line) ||
    /^(?:errno|code|syscall|path|dest|port|address)\s*:/.test(line);

  // 1. Prefer an explicit Node/JS error headline (e.g. `[Error: ENOENT: ...] {`, `TypeError: ...`, `Error [ERR_...]: ...`)
  const headlineRe =
    /^\[?(?:[A-Za-z0-9_$]*Error|ERR_[A-Z0-9_]+|ENOENT|EACCES|EPERM|ENOMEM|std::bad_alloc)(?:\s*\[[^\]]+\])?\s*:/;
  for (const line of rawLines) {
    if (isNoiseLine(line)) continue;
    if (headlineRe.test(line)) {
      return normalize(line);
    }
  }

  // 2. Otherwise look for a known native/runtime failure line (llama.cpp / Vulkan / OOM / module load)
  const runtimeSignalRe =
    /out of memory|bad_alloc|failed to allocate|failed to load model|unknown model architecture|invalid gguf|cannot find (?:module|package)|enoent|exception:|fatal:/i;
  for (let i = rawLines.length - 1; i >= 0; i -= 1) {
    const line = rawLines[i];
    if (isNoiseLine(line)) continue;
    if (runtimeSignalRe.test(line)) {
      return normalize(line);
    }
  }

  // 3. Fallback to the last non-noise line, or the last raw line
  for (let i = rawLines.length - 1; i >= 0; i -= 1) {
    if (!isNoiseLine(rawLines[i])) {
      return normalize(rawLines[i]);
    }
  }
  return normalize(rawLines[rawLines.length - 1]);
}

export function getDirectorTimeoutMs(tier: DirectorModelTier, mode: DirectorPlanMode): number {
  if (tier === 'large') {
    return mode === 'shift' ? DIRECTOR_LARGE_TIMEOUT_MS : DIRECTOR_LARGE_BACKGROUND_TIMEOUT_MS;
  }
  if (tier === 'standard') {
    return mode === 'shift' ? DIRECTOR_STANDARD_TIMEOUT_MS : DIRECTOR_STANDARD_BACKGROUND_TIMEOUT_MS;
  }
  return mode === 'shift' ? DIRECTOR_TIMEOUT_MS : DIRECTOR_BACKGROUND_TIMEOUT_MS;
}

export interface PlanBlockInput {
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
}

/**
 * Extracts a potential artist query from natural mood/request phrasing such as:
 * "play Miles Davis", "Daft Punk mix", "songs by Radiohead", "only Khruangbin".
 */
function extractCandidateArtistPhrases(rawPrompt: string): string[] {
  const cleaned = rawPrompt.trim();
  if (cleaned.length < 2) return [];
  const candidates = new Set<string>([cleaned]);
  const stripped = cleaned
    .replace(/^(?:play|spin|queue|give me|put on|some|more|only|just)\s+/i, '')
    .replace(/\s+(?:mix|radio|set|vibe|vibes|songs|tracks|hits|playlist|station|only)$/i, '')
    .replace(/^(?:songs|tracks|music)\s+(?:by|from|of)\s+/i, '')
    .trim();
  if (stripped.length >= 2) {
    candidates.add(stripped);
  }
  return Array.from(candidates);
}

export type WorkerRunner = (
  input: WorkerPlanInput,
  signal: AbortSignal,
  timeoutMs: number,
) => Promise<WorkerPlanOutput>;

export type BatchWorkerRunner = (
  input: WorkerBatchInput,
  signal: AbortSignal,
  timeoutMs: number,
  onItem: (item: WorkerBatchItemMessage) => void,
) => Promise<{ ok: boolean; gpuDetected: string | null; error: string | null }>;

export interface DirectorManagerOptions {
  db: LibraryDatabase;
  modelsDir: string;
  workerScriptPath: string;
  timeoutMs?: number;
  workerRunner?: WorkerRunner;
  batchWorkerRunner?: BatchWorkerRunner;
  onStatusChange?: (status: DirectorStatus) => void;
  onBankProgress?: (event: BlockBankProgressEvent) => void;
  onInitError?: (error: InitErrorReport) => void;
}

export class DirectorManager {
  public readonly models: DirectorModelManager;
  private readonly db: LibraryDatabase;
  private readonly workerScriptPath: string;
  private readonly timeoutMs?: number;
  private readonly customRunner?: WorkerRunner;
  private readonly customBatchRunner?: BatchWorkerRunner;
  private readonly onStatusChange?: (status: DirectorStatus) => void;
  private readonly onBankProgress?: (event: BlockBankProgressEvent) => void;
  private readonly onInitError?: (error: InitErrorReport) => void;

  private workerState: DirectorWorkerState = 'idle';
  private activeRequestId: string | null = null;
  private activeAbort: AbortController | null = null;
  private activeWorker: UtilityProcess | null = null;
  private lastWorkerPid: number | null = null;
  private bankGenInFlight = false;

  private lastPlanMs: number | null = null;
  private lastGpuBackend: string | null = null;
  private lastFallbackReason: string | null = null;
  private lastCuratorNote: string | null = null;
  private copyProgress: ModelCopyProgress | null = null;
  private lastError: InitErrorReport | null = null;
  private message: string | null = null;

  constructor(options: DirectorManagerOptions) {
    this.db = options.db;
    this.models = new DirectorModelManager(options.modelsDir);
    this.workerScriptPath = options.workerScriptPath;
    this.timeoutMs = options.timeoutMs;
    this.customRunner = options.workerRunner;
    this.customBatchRunner = options.batchWorkerRunner;
    this.onStatusChange = options.onStatusChange;
    this.onBankProgress = options.onBankProgress;
    this.onInitError = options.onInitError;
  }

  getStatus(): DirectorStatus {
    const installedModels = this.models.listInstalledModels();
    const activeModelId = this.models.getActiveModelId();
    const modelReady = Boolean(activeModelId && this.models.getActiveModelPath());
    return {
      activeModelId,
      installedModels,
      modelsDir: this.models.getModelsDir(),
      modelReady,
      workerState: this.workerState,
      lastPlanMs: this.lastPlanMs,
      lastGpuBackend: this.lastGpuBackend,
      lastFallbackReason: this.lastFallbackReason,
      lastCuratorNote: this.lastCuratorNote,
      copyProgress: this.copyProgress,
      lastError: this.lastError,
      message: this.message,
    };
  }

  getLastWorkerPidForSmoke(): number | null {
    return this.lastWorkerPid;
  }

  hasActiveWorker(): boolean {
    return this.activeWorker !== null;
  }

  private emitStatus(): DirectorStatus {
    const status = this.getStatus();
    this.onStatusChange?.(status);
    return status;
  }

  selectModel(modelId: string): DirectorStatus {
    const selected = this.models.selectModel(modelId);
    this.lastError = null;
    this.message = `Selected model ${selected.displayName}.`;
    return this.emitStatus();
  }

  removeModel(modelId: string): DirectorStatus {
    this.cancelPlan();
    this.models.removeModel(modelId);
    this.lastError = null;
    this.message = 'Removed local GGUF model from SFM directory.';
    return this.emitStatus();
  }

  async importModel(sourcePath: string): Promise<DirectorStatus> {
    this.workerState = 'importing';
    this.lastError = null;
    this.message = 'Validating and copying local GGUF into SFM directory...';
    this.emitStatus();
    try {
      const rec = await this.models.importLocalModel(sourcePath, (progress) => {
        this.copyProgress = progress;
        this.message =
          progress.phase === 'validating'
            ? `Validating ${progress.filename}...`
            : progress.phase === 'verifying'
              ? `Verifying ${progress.filename}...`
              : `Copying ${progress.filename} (${progress.percent}%)...`;
        this.emitStatus();
      });
      this.message = `Copied ${rec.displayName} (${Math.round(rec.bytes / (1024 * 1024))} MB) into SFM.`;
      this.lastError = null;
    } catch (err: unknown) {
      if (err instanceof ManagedImportError) {
        const report: InitErrorReport = {
          id: `llm-${err.code}-${Date.now()}`,
          subsystem: 'llm',
          code: err.code,
          title: 'LLM import failed',
          message: err.message,
          recoveryHint: err.recoveryHint,
          recoverable: true,
          timestamp: new Date().toISOString(),
        };
        this.lastError = report;
        this.message = err.message;
        this.onInitError?.(report);
      } else {
        const msg = err instanceof Error ? err.message : 'Model import failed.';
        const report = classifyDirectorRuntimeError(msg);
        this.lastError = report;
        this.message = report.message;
        this.onInitError?.(report);
      }
      throw err;
    } finally {
      this.workerState = 'idle';
      this.copyProgress = null;
      this.emitStatus();
    }
    return this.getStatus();
  }

  cancelImport(): boolean {
    return this.models.cancelImport();
  }

  cancelPlan(requestId?: string): boolean {
    if (requestId && this.activeRequestId && this.activeRequestId !== requestId) {
      return false;
    }
    const hadActive = Boolean(this.activeAbort || this.activeWorker);
    this.activeAbort?.abort();
    this.forceKillActiveWorker();
    this.activeRequestId = null;
    this.activeAbort = null;
    if (this.workerState === 'planning') {
      this.workerState = 'idle';
      this.emitStatus();
    }
    return hadActive;
  }

  private forceKillActiveWorker(): void {
    const proc = this.activeWorker;
    this.activeWorker = null;
    if (!proc) return;
    try {
      proc.kill();
    } catch {
      // ignore already exited
    }
  }

  private runInUtilityProcess(
    input: WorkerPlanInput,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<WorkerPlanOutput> {
    return new Promise((resolve) => {
      const child = utilityProcess.fork(this.workerScriptPath, [], {
        serviceName: 'sfm-llm-director',
        stdio: 'pipe',
      });
      this.activeWorker = child;
      let stderrBuf = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-WORKER_STDERR_MAX_CHARS);
      });
      if (child.pid) {
        this.lastWorkerPid = child.pid;
      }
      child.once('spawn', () => {
        if (child.pid) {
          this.lastWorkerPid = child.pid;
        }
      });

      let settled = false;
      let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let output: WorkerPlanOutput | null = null;

      const finish = (result: WorkerPlanOutput) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        signal.removeEventListener('abort', onAbort);

        // Enforce mandatory process exit within 1 s grace period (ADR-008)
        if (this.activeWorker === child) {
          exitGraceTimer = setTimeout(() => {
            if (this.activeWorker === child) {
              this.forceKillActiveWorker();
            }
          }, WORKER_EXIT_GRACE_MS);
        }
        resolve(result);
      };

      const onAbort = () => {
        this.forceKillActiveWorker();
        finish({
          requestId: input.requestId,
          ok: false,
          rawPlan: null,
          gpuDetected: null,
          loadMs: null,
          generateMs: null,
          peakRssMb: 0,
          error: 'Planning cancelled',
        });
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const hardTimer = setTimeout(() => {
        this.forceKillActiveWorker();
        const detail = extractMeaningfulWorkerError(stderrBuf);
        finish({
          requestId: input.requestId,
          ok: false,
          rawPlan: null,
          gpuDetected: null,
          loadMs: null,
          generateMs: null,
          peakRssMb: 0,
          error: `Planning exceeded ${timeoutMs} ms timeout${detail ? ` [${detail}]` : ''}`,
        });
      }, timeoutMs);

      child.on('message', (msg: unknown) => {
        output = msg as WorkerPlanOutput;
        // Resolve plan immediately; exitGraceTimer ensures worker exits cleanly within 1 s
        finish(output);
      });

      child.on('exit', (code) => {
        if (exitGraceTimer) {
          clearTimeout(exitGraceTimer);
          exitGraceTimer = null;
        }
        if (this.activeWorker === child) {
          this.activeWorker = null;
        }
        if (output) {
          finish(output);
        } else {
          const detail = extractMeaningfulWorkerError(stderrBuf);
          finish({
            requestId: input.requestId,
            ok: false,
            rawPlan: null,
            gpuDetected: null,
            loadMs: null,
            generateMs: null,
            peakRssMb: 0,
            error: `Worker exited prematurely (code ${code})${detail ? `: ${detail}` : ''}`,
          });
        }
      });

      child.postMessage(input);
    });
  }

  private buildFallbackResult(
    req: PlanBlockInput,
    seedTrack: TrackRecord | null,
    eligibleTracks: TrackRecord[],
    reason: string,
    startedAtMs: number,
    staleRejected = false,
    options?: {
      targetTrackCount?: number;
      artistMixContext?: {
        artistName: string;
        matchedCount: number;
        targetCount: number;
        pinnedTrackIds: number[];
      } | null;
    },
  ): DirectorPlanResult {
    const raw = buildDeterministicFallbackPlan(
      seedTrack,
      eligibleTracks,
      req.mode,
      req.moodPrompt,
      {
        targetTrackCount: options?.targetTrackCount,
        userRequestText: req.moodPrompt?.trim() || req.artistQuery?.trim() || undefined,
        artistMixContext: options?.artistMixContext ?? null,
      },
    );
    const trackById = new Map<number, TrackRecord>();
    for (const t of eligibleTracks) trackById.set(t.id, t);

    const tracks = raw.tracks
      .map((item) => {
        const track = trackById.get(item.id);
        return track ? { track, outroBridge: item.outro_bridge } : null;
      })
      .filter((x): x is { track: TrackRecord; outroBridge: string[] | null } => x !== null);

    const planMs = Math.round(performance.now() - startedAtMs);
    this.lastPlanMs = planMs;
    this.lastFallbackReason = reason;
    this.lastCuratorNote = raw.curator_note ?? null;
    this.message = `Deterministic fallback (${reason}).`;
    this.emitStatus();

    return {
      requestId: req.requestId,
      libraryRevision: this.db.getLibraryRevision(),
      mode: req.mode,
      source: 'fallback',
      fallbackReason: reason,
      curatorNote: raw.curator_note ?? null,
      blockVibe: raw.block_vibe,
      introScript: raw.intro_script,
      tracks,
      annotationsPersisted: 0,
      planMs,
      gpuBackend: null,
      staleRejected,
    };
  }

  private resolveEffectiveTracksPerSet(requested?: number): number {
    if (typeof requested === 'number' && Number.isFinite(requested)) {
      return clampDirectorTrackCount(requested);
    }
    try {
      const prefs = loadUserPreferences(this.db);
      return clampDirectorTrackCount(prefs.tracksPerSet);
    } catch {
      return 5;
    }
  }

  async planBlock(req: PlanBlockInput): Promise<DirectorPlanResult> {
    const t0 = performance.now();

    // Preempt any earlier in-flight planning worker
    this.cancelPlan();

    const currentRevision = this.db.getLibraryRevision();
    const allTracks = this.db.getAllAvailableTracks();
    const playableTracks = allTracks.filter((t) => !t.unsupportedCodec);
    const seedTrack =
      req.seedTrackId !== null
        ? allTracks.find((t) => t.id === req.seedTrackId) ?? null
        : null;
    const recentIds = this.db.getRecentPlayedTrackIds(15);
    const annMap = this.db.getAnnotationsForTrackIds(playableTracks.map((t) => t.id));
    const introFloorMap = this.db.getIntroFloorMap();
    const effectiveSessionHistory =
      req.sessionHistory && req.sessionHistory.length > 0
        ? req.sessionHistory.slice(-5)
        : this.db.getRecentSessionFeedback(5);

    // Detect explicit or inferred Artist Mix requests (always target 10 tracks, capped by playable pool)
    let resolvedArtistQuery = req.artistQuery?.trim() || '';
    if (!resolvedArtistQuery && req.moodPrompt?.trim()) {
      const phrases = extractCandidateArtistPhrases(req.moodPrompt);
      for (const phrase of phrases) {
        const directMatches = this.db.findTracksMatchingArtist(phrase).filter((t) => !t.unsupportedCodec);
        if (directMatches.length > 0) {
          // Avoid treating broad mood words (e.g. "love", "night") as an artist unless it matches artist/albumArtist/composer
          const qLower = phrase.toLowerCase();
          const hasArtistFieldMatch = directMatches.some(
            (t) =>
              t.displayArtist.toLowerCase().includes(qLower) ||
              (t.embeddedAlbumArtist ?? '').toLowerCase().includes(qLower) ||
              (t.embeddedComposer ?? '').toLowerCase().includes(qLower),
          );
          if (hasArtistFieldMatch) {
            resolvedArtistQuery = phrase;
            break;
          }
        }
      }
    }

    const baseTargetCount = this.resolveEffectiveTracksPerSet(req.tracksPerSet);
    const bankUsage = this.db.getCuratedBankUsage(currentRevision);

    let candidates;
    let eligibleTracks: TrackRecord[];
    let effectiveTargetCount = baseTargetCount;
    let artistMixContext:
      | {
          artistName: string;
          matchedCount: number;
          targetCount: number;
          pinnedTrackIds: number[];
        }
      | null = null;

    if (resolvedArtistQuery) {
      const mixSlice = selectArtistMixSlice(playableTracks, annMap, {
        artistQuery: resolvedArtistQuery,
        targetCount: Math.min(10, Math.max(3, playableTracks.length)),
        excludeTrackIds: req.excludeTrackIds,
        recentTrackIds: recentIds,
        maxCandidates: FOCUSED_DIRECTOR_CANDIDATES,
        introFloorByTrackId: introFloorMap,
      });
      if (mixSlice.matchedArtistTracks.length > 0) {
        candidates = mixSlice.candidates;
        eligibleTracks = mixSlice.eligibleTracks;
        effectiveTargetCount = mixSlice.targetCount;
        artistMixContext = {
          artistName: mixSlice.canonicalArtistName,
          matchedCount: mixSlice.matchedArtistTracks.length,
          targetCount: mixSlice.targetCount,
          pinnedTrackIds: mixSlice.pinnedTrackIds,
        };
      } else {
        const standard = selectCandidateSlice(playableTracks, annMap, {
          seedTrackId: req.seedTrackId,
          seedTrack,
          mode: req.mode,
          moodPrompt: req.moodPrompt,
          previousVibe: req.previousVibe,
          excludeTrackIds: req.excludeTrackIds,
          recentTrackIds: recentIds,
          sessionHistory: effectiveSessionHistory,
          bankTrackUsage: bankUsage.trackUsageCounts,
          bankOpenerIds: bankUsage.openerTrackIds,
          introFloorByTrackId: introFloorMap,
          maxCandidates:
            req.mode === 'shift' ? SHIFT_DIRECTOR_CANDIDATES : FOCUSED_DIRECTOR_CANDIDATES,
        });
        candidates = standard.candidates;
        eligibleTracks = standard.eligibleTracks;
      }
    } else {
      const standard = selectCandidateSlice(playableTracks, annMap, {
        seedTrackId: req.seedTrackId,
        seedTrack,
        mode: req.mode,
        moodPrompt: req.moodPrompt,
        previousVibe: req.previousVibe,
        excludeTrackIds: req.excludeTrackIds,
        recentTrackIds: recentIds,
        sessionHistory: effectiveSessionHistory,
        bankTrackUsage: bankUsage.trackUsageCounts,
        bankOpenerIds: bankUsage.openerTrackIds,
        introFloorByTrackId: introFloorMap,
        maxCandidates:
          req.mode === 'shift' ? SHIFT_DIRECTOR_CANDIDATES : FOCUSED_DIRECTOR_CANDIDATES,
      });
      candidates = standard.candidates;
      eligibleTracks = standard.eligibleTracks;
    }

    effectiveTargetCount = Math.min(effectiveTargetCount, Math.max(1, eligibleTracks.length));
    const fallbackOpts = { targetTrackCount: effectiveTargetCount, artistMixContext };

    // Guard 1: Stale libraryRevision at request time
    if (req.libraryRevision !== currentRevision) {
      return this.buildFallbackResult(
        req,
        seedTrack,
        eligibleTracks,
        `Stale libraryRevision (${req.libraryRevision} !== ${currentRevision})`,
        t0,
        true,
        fallbackOpts,
      );
    }

    // Guard 2: Fewer than 3 eligible tracks -> deterministic fallback immediately
    if (eligibleTracks.length < 3) {
      return this.buildFallbackResult(
        req,
        seedTrack,
        eligibleTracks,
        'Fewer than 3 eligible tracks in library',
        t0,
        false,
        fallbackOpts,
      );
    }

    // Guard 3: Model not imported -> deterministic fallback without hidden downloads
    const activeModel = this.models.getActiveModel();
    const activeModelPath = this.models.getActiveModelPath();
    if ((!activeModel || !activeModelPath) && !this.customRunner) {
      return this.buildFallbackResult(
        req,
        seedTrack,
        eligibleTracks,
        'No local GGUF model imported yet',
        t0,
        false,
        fallbackOpts,
      );
    }

    const controller = new AbortController();
    this.activeRequestId = req.requestId;
    this.activeAbort = controller;
    this.workerState = 'planning';
    this.lastFallbackReason = null;
    this.message = artistMixContext
      ? `Building ${effectiveTargetCount}-song ${artistMixContext.artistName} mix...`
      : `Planning ${effectiveTargetCount}-track set (${req.mode})...`;
    this.emitStatus();

    const effectiveWrapper = activeModel?.wrapper ?? 'auto';
    const effectiveTier: DirectorModelTier = activeModel?.tier ?? 'standard';
    const effectiveModelId = activeModel?.id ?? 'custom-runner';
    const outgoingRelHint =
      seedTrack && eligibleTracks[0]
        ? computeTrackRelationship(seedTrack, eligibleTracks[0]).summaryHint
        : '';

    const workerArtistCtx: WorkerArtistMixContext | null = artistMixContext
      ? {
          artistName: artistMixContext.artistName,
          matchedCount: artistMixContext.matchedCount,
          targetCount: artistMixContext.targetCount,
          pinnedTrackIds: artistMixContext.pinnedTrackIds,
        }
      : null;

    const workerInput: WorkerPlanInput = {
      requestId: req.requestId,
      modelPath: activeModelPath ?? path.join('mock', 'local-model.gguf'),
      wrapper: effectiveWrapper,
      tier: effectiveTier,
      mode: req.mode,
      targetTrackCount: effectiveTargetCount,
      seedTrack: seedTrack
        ? {
            id: seedTrack.id,
            title: seedTrack.displayTitle,
            artist: seedTrack.displayArtist,
            album: seedTrack.displayAlbum,
            genre: seedTrack.embeddedGenre ?? '',
            folderFile: seedTrack.relativePath,
            composer: seedTrack.embeddedComposer ?? undefined,
            year: seedTrack.embeddedYear ?? null,
            lyricSnippet: seedTrack.lyricSnippet ?? undefined,
            introFloorDb: introFloorMap.get(seedTrack.id) ?? null,
          }
        : null,
      moodPrompt: req.moodPrompt ?? (artistMixContext ? `${artistMixContext.artistName} mix` : ''),
      userRequestText: req.moodPrompt?.trim() || req.artistQuery?.trim() || undefined,
      artistMixContext: workerArtistCtx,
      outgoingRelationshipHint: outgoingRelHint || undefined,
      previousVibe: req.previousVibe ?? '',
      localClockLabel: req.localClockLabel?.trim() || formatLocalClockLabel(),
      sessionHistory: effectiveSessionHistory,
      recentHostLines: (req.recentHostLines ?? []).slice(-3),
      candidates,
    };

    // Scale timeout gently when generating larger 7-10 track sets
    const baseTimeout = this.timeoutMs ?? getDirectorTimeoutMs(effectiveTier, req.mode);
    const effectiveTimeoutMs =
      this.timeoutMs !== undefined
        ? this.timeoutMs
        : effectiveTargetCount > 5
          ? baseTimeout + (effectiveTargetCount - 5) * 1800
          : baseTimeout;

    try {
      const runner = this.customRunner ?? this.runInUtilityProcess.bind(this);
      const workerRes = await runner(workerInput, controller.signal, effectiveTimeoutMs);

      if (controller.signal.aborted || this.activeRequestId !== req.requestId) {
        return this.buildFallbackResult(
          req,
          seedTrack,
          eligibleTracks,
          'Planning cancelled',
          t0,
          false,
          fallbackOpts,
        );
      }

      // Guard 4: Re-check libraryRevision after async LLM run (reject stale plans!)
      const postRevision = this.db.getLibraryRevision();
      if (postRevision !== currentRevision) {
        return this.buildFallbackResult(
          req,
          seedTrack,
          eligibleTracks,
          `Library changed mid-plan (rev ${currentRevision} -> ${postRevision})`,
          t0,
          true,
          fallbackOpts,
        );
      }

      if (!workerRes.ok || !workerRes.rawPlan) {
        const errMsg = workerRes.error || 'LLM worker failed';
        if (errMsg !== 'Planning cancelled') {
          const report = classifyDirectorRuntimeError(errMsg);
          this.lastError = report;
          this.onInitError?.(report);
        }
        return this.buildFallbackResult(
          req,
          seedTrack,
          eligibleTracks,
          errMsg,
          t0,
          false,
          fallbackOpts,
        );
      }

      const eligibleIdSet = new Set(eligibleTracks.map((t) => t.id));
      const trackById = new Map<number, TrackRecord>();
      for (const t of eligibleTracks) trackById.set(t.id, t);

      const firstTrackId =
        typeof (workerRes.rawPlan as { tracks?: Array<{ id?: unknown }> })?.tracks?.[0]?.id ===
        'number'
          ? ((workerRes.rawPlan as { tracks: Array<{ id: number }> }).tracks[0].id as number)
          : null;
      const firstTrack = firstTrackId !== null ? trackById.get(firstTrackId) ?? null : null;
      const contextualFallbackIntro = firstTrack
        ? buildTwoBeatFmTransition(seedTrack, firstTrack, {
            userMoodRequest: req.moodPrompt?.trim() || req.artistQuery?.trim(),
            artistMixNote: artistMixContext
              ? {
                  artistName: artistMixContext.artistName,
                  matchedCount: artistMixContext.matchedCount,
                  targetCount: effectiveTargetCount,
                }
              : null,
            forceStationId: shouldIncludeStationId(firstTrack.id),
            seedOffset: firstTrack.id,
          }).join(' ')
        : 'Keeping it moving on SFM with this next stretch of tracks.';

      const validated = validateRawDirectorPlan(
        workerRes.rawPlan,
        eligibleIdSet,
        req.seedTrackId,
        contextualFallbackIntro,
        {
          minTracks: Math.min(3, effectiveTargetCount),
          maxTracks: Math.max(effectiveTargetCount, 3),
        },
      );
      if (!validated.ok) {
        return this.buildFallbackResult(
          req,
          seedTrack,
          eligibleTracks,
          `Plan validation rejected: ${validated.errors[0] ?? 'invalid schema'}`,
          t0,
          false,
          fallbackOpts,
        );
      }

      // For sparse artist mixes, guarantee ALL pinned artist tracks appear early in the plan
      const preMutationTrackIds = validated.plan.tracks.map((item) => item.id);
      let planTrackItems = [...validated.plan.tracks];
      if (artistMixContext && artistMixContext.pinnedTrackIds.length > 0) {
        const presentIds = new Set(planTrackItems.map((item) => item.id));
        const missingPinned = artistMixContext.pinnedTrackIds.filter(
          (id) => !presentIds.has(id) && trackById.has(id),
        );
        if (missingPinned.length > 0) {
          const prepend = missingPinned.map((id) => ({ id, outro_bridge: null as string[] | null }));
          planTrackItems = [...prepend, ...planTrackItems].slice(0, effectiveTargetCount);
        }
      }

      // Persist inferred vibe/energy/era tags with source = 'llm' (never overwriting 'user')
      const annotationRows: Array<{
        trackId: number;
        fieldName: string;
        value: string;
        modelId: string;
      }> = [];
      for (const tag of validated.plan.inferred_tags ?? []) {
        if (tag.vibe) {
          annotationRows.push({
            trackId: tag.track_id,
            fieldName: 'vibe',
            value: tag.vibe,
            modelId: effectiveModelId,
          });
        }
        if (tag.energy) {
          annotationRows.push({
            trackId: tag.track_id,
            fieldName: 'energy',
            value: tag.energy,
            modelId: effectiveModelId,
          });
        }
        if (tag.era) {
          annotationRows.push({
            trackId: tag.track_id,
            fieldName: 'era',
            value: tag.era,
            modelId: effectiveModelId,
          });
        }
      }
      const annotationsPersisted = this.db.upsertLlmAnnotations(annotationRows);

      const hydratedTracks = planTrackItems
        .map((item) => {
          const track = trackById.get(item.id);
          return track && !track.unsupportedCodec
            ? { track, outroBridge: item.outro_bridge }
            : null;
        })
        .filter((x): x is { track: TrackRecord; outroBridge: string[] | null } => x !== null);

      // Post-validation ground-truth script verification & array-shift repair (strictly AFTER all filtering/prepending)
      const verifiedScripts = verifyAndRepairPlanScripts({
        introScript: validated.plan.intro_script,
        tracks: hydratedTracks,
        originalTrackIds: preMutationTrackIds,
        liveOutgoingTrack: seedTrack,
        candidatePool: eligibleTracks,
        blockVibe: validated.plan.block_vibe,
        userMoodRequest: req.moodPrompt?.trim() || req.artistQuery?.trim() || null,
        artistMixNote: artistMixContext
          ? {
              artistName: artistMixContext.artistName,
              matchedCount: artistMixContext.matchedCount,
              targetCount: effectiveTargetCount,
            }
          : null,
        recentHostLines: req.recentHostLines ?? [],
      });

      const resolvedTracks = verifiedScripts.tracks;

      const planMs = Math.round(performance.now() - t0);
      this.lastPlanMs = planMs;
      this.lastGpuBackend = workerRes.gpuDetected;
      this.lastFallbackReason = null;
      this.lastCuratorNote = validated.plan.curator_note ?? null;
      this.message = `Planned ${resolvedTracks.length} tracks in ${(planMs / 1000).toFixed(1)} s (${workerRes.gpuDetected ?? 'cpu'}).`;

      return {
        requestId: req.requestId,
        libraryRevision: postRevision,
        mode: req.mode,
        source: 'llm',
        fallbackReason: null,
        curatorNote: validated.plan.curator_note ?? null,
        blockVibe: validated.plan.block_vibe,
        introScript: verifiedScripts.introScript,
        tracks: resolvedTracks,
        annotationsPersisted,
        planMs,
        gpuBackend: workerRes.gpuDetected,
      };
    } finally {
      if (this.activeRequestId === req.requestId) {
        this.activeRequestId = null;
        this.activeAbort = null;
      }
      this.workerState = 'idle';
      this.emitStatus();
    }
  }

  getBankSummary(targetCount: number = CURATED_BANK_TARGET_COUNT): BlockBankSummary {
    return this.db.getCuratedBankSummary(targetCount);
  }

  /**
   * Pops the best contrasting `'ready'` curated block from SQLite (< 20 ms, zero LLM wait)
   * and performs an instant context-aware bridge rewrite when the live outgoing track shares
   * an artist/composer/album with the incoming opener or lacks a live back-sell.
   */
  popReadyBlock(options: {
    previousVibe?: string;
    currentTrackId?: number | null;
    excludeTrackIds?: number[];
    libraryRevision?: number;
  }): CuratedBlockRecord | null {
    const block = this.db.popBestReadyCuratedBlock(options);
    if (!block) return null;

    const originalIds = block.tracks.map((entry) => entry.track.id);
    // Filter out any Chromium-unsupported codec tracks that may have been persisted earlier
    const playableEntries = block.tracks.filter((entry) => !entry.track.unsupportedCodec);
    if (playableEntries.length > 0) {
      block.tracks = playableEntries;
    }

    const incomingFirst = block.tracks[0]?.track ?? null;
    const outgoingTrack =
      typeof options.currentTrackId === 'number' && options.currentTrackId > 0
        ? this.db.getTracksByIds([options.currentTrackId])[0] ?? null
        : null;

    const needsLiveRewrite = Boolean(
      outgoingTrack &&
        incomingFirst &&
        shouldRewriteBankIntroForLiveContext(outgoingTrack, incomingFirst, block.introScript),
    );

    const verified = verifyAndRepairPlanScripts({
      introScript: block.introScript,
      tracks: block.tracks,
      originalTrackIds: originalIds,
      liveOutgoingTrack: outgoingTrack,
      candidatePool: this.db.getAllAvailableTracks(),
      blockVibe: block.blockVibe,
      forceIntroRebuild: needsLiveRewrite,
    });
    block.introScript = verified.introScript;
    block.tracks = verified.tracks;

    return block;
  }

  private runBatchInUtilityProcess(
    input: WorkerBatchInput,
    signal: AbortSignal,
    timeoutMs: number,
    onItem: (item: WorkerBatchItemMessage) => void,
  ): Promise<{ ok: boolean; gpuDetected: string | null; error: string | null }> {
    return new Promise((resolve) => {
      const child = utilityProcess.fork(this.workerScriptPath, [], {
        serviceName: 'sfm-llm-director-batch',
        stdio: 'pipe',
      });
      this.activeWorker = child;
      let stderrBuf = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-WORKER_STDERR_MAX_CHARS);
      });
      if (child.pid) this.lastWorkerPid = child.pid;
      child.once('spawn', () => {
        if (child.pid) this.lastWorkerPid = child.pid;
      });

      let settled = false;
      let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let doneResult: { ok: boolean; gpuDetected: string | null; error: string | null } | null = null;

      const finish = (res: { ok: boolean; gpuDetected: string | null; error: string | null }) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        signal.removeEventListener('abort', onAbort);
        if (this.activeWorker === child) {
          exitGraceTimer = setTimeout(() => {
            if (this.activeWorker === child) {
              this.forceKillActiveWorker();
            }
          }, WORKER_EXIT_GRACE_MS);
        }
        resolve(res);
      };

      const onAbort = () => {
        this.forceKillActiveWorker();
        finish({ ok: false, gpuDetected: null, error: 'Batch planning cancelled' });
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const hardTimer = setTimeout(() => {
        this.forceKillActiveWorker();
        const detail = extractMeaningfulWorkerError(stderrBuf);
        finish({
          ok: false,
          gpuDetected: null,
          error: `Batch planning exceeded ${timeoutMs} ms timeout${detail ? ` [${detail}]` : ''}`,
        });
      }, timeoutMs);

      child.on('message', (rawMsg: unknown) => {
        const msg = rawMsg as WorkerBatchMessage;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'batch_item') {
          onItem(msg);
        } else if (msg.type === 'batch_done') {
          doneResult = {
            ok: msg.ok,
            gpuDetected: msg.gpuDetected,
            error: msg.error,
          };
          finish(doneResult);
        }
      });

      child.on('exit', (code) => {
        if (exitGraceTimer) {
          clearTimeout(exitGraceTimer);
          exitGraceTimer = null;
        }
        if (this.activeWorker === child) {
          this.activeWorker = null;
        }
        if (doneResult) {
          finish(doneResult);
        } else {
          const detail = extractMeaningfulWorkerError(stderrBuf);
          finish({
            ok: false,
            gpuDetected: null,
            error: `Batch worker exited prematurely (code ${code})${detail ? `: ${detail}` : ''}`,
          });
        }
      });

      child.postMessage(input);
    });
  }

  /**
   * Generates or replenishes the SQLite curated block bank up to `targetCount` (default 6)
   * using a single hot-batch utilityProcess load (or deterministic diverse fallback if no GGUF
   * is installed). Streams per-block progress events and exits back to 0 MB idle VRAM.
   */
  async generateBlockBank(options: {
    requestId: string;
    targetCount?: number;
    tracksPerSet?: number;
    libraryRevision?: number;
    background?: boolean;
    replaceExisting?: boolean;
    onProgress?: (event: BlockBankProgressEvent) => void;
  }): Promise<BlockBankSummary> {
    const targetCount = Math.max(1, Math.min(12, options.targetCount ?? CURATED_BANK_TARGET_COUNT));
    const effectiveTracksPerSet = this.resolveEffectiveTracksPerSet(options.tracksPerSet);
    const emitProgress = (ev: BlockBankProgressEvent) => {
      options.onProgress?.(ev);
      this.onBankProgress?.(ev);
    };

    // Background replenishment never interrupts an active interactive shift or another running batch
    if (options.background && (this.workerState !== 'idle' || this.bankGenInFlight)) {
      return this.getBankSummary(targetCount);
    }

    if (!options.background) {
      this.cancelPlan();
    }

    const currentRevision = this.db.getLibraryRevision();
    this.db.pruneStaleCuratedBlocks(currentRevision);
    if (options.replaceExisting) {
      this.db.clearReadyCuratedBlocks();
    }
    const existingReady = this.db.getReadyCuratedBlockCount(currentRevision);
    const needed = Math.max(0, targetCount - existingReady);

    if (needed === 0) {
      const summary = this.getBankSummary(targetCount);
      emitProgress({
        requestId: options.requestId,
        phase: 'completed',
        blockIndex: targetCount,
        totalBlocks: targetCount,
        readyCount: summary.readyCount,
        blockVibe: summary.blocks[summary.blocks.length - 1]?.blockVibe ?? null,
        sampleArtists: summary.blocks[summary.blocks.length - 1]?.sampleArtists ?? [],
        message: `${summary.readyCount} curated sets ready.`,
      });
      return summary;
    }

    const allTracks = this.db.getAllAvailableTracks().filter((t) => !t.unsupportedCodec);
    if (allTracks.length < 2) {
      const summary = this.getBankSummary(targetCount);
      emitProgress({
        requestId: options.requestId,
        phase: 'completed',
        blockIndex: existingReady,
        totalBlocks: targetCount,
        readyCount: summary.readyCount,
        blockVibe: null,
        sampleArtists: [],
        message: 'Add at least 2 playable audio tracks to generate curated sets.',
      });
      return summary;
    }

    this.bankGenInFlight = true;
    const controller = new AbortController();
    this.activeRequestId = options.requestId;
    this.activeAbort = controller;
    this.workerState = 'planning';
    this.message = `Curating ${needed} radio ${needed === 1 ? 'set' : 'sets'} (${effectiveTracksPerSet} tracks each)...`;
    this.emitStatus();

    const trackById = new Map<number, TrackRecord>();
    for (const t of allTracks) trackById.set(t.id, t);
    const eligibleIdSet = new Set(allTracks.map((t) => t.id));
    const annMap = this.db.getAnnotationsForTrackIds(allTracks.map((t) => t.id));
    const introFloorMap = this.db.getIntroFloorMap();
    const recentPlayedIds = this.db.getRecentPlayedTrackIds(15);

    const usageSnapshot = this.db.getCuratedBankUsage(currentRevision);
    const liveUsageCounts = new Map<number, number>(usageSnapshot.trackUsageCounts);
    const liveOpeners = new Set<number>(usageSnapshot.openerTrackIds);
    const liveBlocks: ExistingBankBlockShape[] = [...usageSnapshot.existingBlocks];
    const liveVibes: string[] = [...usageSnapshot.existingVibes];

    const activeModel = this.models.getActiveModel();
    const activeModelPath = this.models.getActiveModelPath();
    const effectiveModelId = activeModel?.id ?? 'custom-runner';
    const effectiveWrapper = activeModel?.wrapper ?? 'auto';
    const effectiveTier: DirectorModelTier = activeModel?.tier ?? 'standard';
    const clockLabel = formatLocalClockLabel();
    const setTarget = Math.min(effectiveTracksPerSet, Math.max(2, allTracks.length));

    const persistBlockAndNotify = (
      rawPlanCandidate: unknown | null,
      slotIdx: number,
      allowFallback: boolean,
    ) => {
      let chosenPlan = null;
      if (rawPlanCandidate) {
        const validated = validateRawDirectorPlan(
          rawPlanCandidate,
          eligibleIdSet,
          null,
          undefined,
          {
            minTracks: Math.min(3, setTarget),
            maxTracks: Math.max(setTarget, 3),
          },
        );
        if (validated.ok) {
          const ids = validated.plan.tracks.map((t) => t.id);
          const diversity = checkBlockBankDiversity(ids, liveBlocks, allTracks.length);
          if (diversity.ok) {
            chosenPlan = validated.plan;
          }
        }
      }

      if (!chosenPlan && allowFallback) {
        chosenPlan = buildDiverseFallbackBankBlock(
          allTracks,
          liveBlocks,
          existingReady + slotIdx,
          setTarget,
        );
      }
      if (!chosenPlan) return;

      // Post-validation ground-truth script verification before persisting curated block to SQLite
      const hydratedForBank = chosenPlan.tracks
        .map((item) => {
          const track = trackById.get(item.id);
          return track && !track.unsupportedCodec
            ? { track, outroBridge: item.outro_bridge ?? null }
            : null;
        })
        .filter((x): x is { track: TrackRecord; outroBridge: string[] | null } => x !== null);

      const verifiedBank = verifyAndRepairPlanScripts({
        introScript: chosenPlan.intro_script,
        tracks: hydratedForBank,
        originalTrackIds: chosenPlan.tracks.map((t) => t.id),
        liveOutgoingTrack: null,
        candidatePool: allTracks,
        blockVibe: chosenPlan.block_vibe,
      });
      chosenPlan.intro_script = verifiedBank.introScript;
      chosenPlan.tracks = verifiedBank.tracks.map((entry) => ({
        id: entry.track.id,
        outro_bridge: entry.outroBridge,
      }));

      this.db.insertCuratedBlock({
        blockVibe: chosenPlan.block_vibe,
        curatorNote: chosenPlan.curator_note ?? null,
        tracks: chosenPlan.tracks,
        introScript: chosenPlan.intro_script,
        libraryRevision: currentRevision,
        status: 'ready',
      });

      // Persist any inferred LLM tags cleanly
      if (chosenPlan.inferred_tags && chosenPlan.inferred_tags.length > 0) {
        const annRows: Array<{
          trackId: number;
          fieldName: string;
          value: string;
          modelId: string;
        }> = [];
        for (const tag of chosenPlan.inferred_tags) {
          if (tag.vibe) {
            annRows.push({ trackId: tag.track_id, fieldName: 'vibe', value: tag.vibe, modelId: effectiveModelId });
          }
          if (tag.energy) {
            annRows.push({ trackId: tag.track_id, fieldName: 'energy', value: tag.energy, modelId: effectiveModelId });
          }
          if (tag.era) {
            annRows.push({ trackId: tag.track_id, fieldName: 'era', value: tag.era, modelId: effectiveModelId });
          }
        }
        if (annRows.length > 0) {
          this.db.upsertLlmAnnotations(annRows);
        }
      }

      const trackIds = chosenPlan.tracks.map((t) => t.id);
      if (trackIds[0]) liveOpeners.add(trackIds[0]);
      for (const id of trackIds) {
        liveUsageCounts.set(id, (liveUsageCounts.get(id) ?? 0) + 1);
      }
      liveBlocks.push({ blockVibe: chosenPlan.block_vibe, trackIds });
      liveVibes.push(chosenPlan.block_vibe);

      const sampleArtists = Array.from(
        new Set(
          trackIds
            .map((id) => trackById.get(id)?.displayArtist)
            .filter((a): a is string => Boolean(a && a !== 'Unknown Artist')),
        ),
      ).slice(0, 3);

      const readyNow = this.db.getReadyCuratedBlockCount(currentRevision);
      emitProgress({
        requestId: options.requestId,
        phase: 'generating',
        blockIndex: existingReady + slotIdx + 1,
        totalBlocks: targetCount,
        readyCount: readyNow,
        blockVibe: chosenPlan.block_vibe,
        sampleArtists,
        message: `Curated "${chosenPlan.block_vibe}" (${readyNow}/${targetCount})`,
      });
    };

    try {
      emitProgress({
        requestId: options.requestId,
        phase: 'starting',
        blockIndex: existingReady,
        totalBlocks: targetCount,
        readyCount: existingReady,
        blockVibe: null,
        sampleArtists: [],
        message: activeModel
          ? `Warming up ${activeModel.displayName} for ${needed} fresh sets...`
          : `Building ${needed} fresh sets from your library...`,
      });

      if ((!activeModel || !activeModelPath) && !this.customBatchRunner) {
        for (let i = 0; i < needed; i += 1) {
          if (controller.signal.aborted) break;
          persistBlockAndNotify(null, i, true);
        }
      } else {
        const VIBE_PROMPTS = [
          'warm late-night groove',
          'deep atmospheric drift',
          'upbeat kinetic pulse',
          'mellow acoustic & soulful',
          'after-hours nostalgic cuts',
          'crisp morning horizon energy',
        ];
        const jobs = Array.from({ length: needed }, (_, idx) => {
          const { candidates } = selectCandidateSlice(allTracks, annMap, {
            seedTrackId: null,
            mode: 'shift',
            moodPrompt: VIBE_PROMPTS[(existingReady + idx) % VIBE_PROMPTS.length],
            previousVibe: liveVibes[liveVibes.length - 1] ?? '',
            recentTrackIds: recentPlayedIds,
            bankTrackUsage: liveUsageCounts,
            bankOpenerIds: liveOpeners,
            introFloorByTrackId: introFloorMap,
            spreadSeed: existingReady + idx + 1,
            maxCandidates: SHIFT_DIRECTOR_CANDIDATES,
          });
          return {
            index: idx,
            total: needed,
            mode: 'shift' as DirectorPlanMode,
            targetTrackCount: setTarget,
            moodPrompt: VIBE_PROMPTS[(existingReady + idx) % VIBE_PROMPTS.length],
            previousVibe: liveVibes[liveVibes.length - 1] ?? '',
            localClockLabel: clockLabel,
            candidates,
            avoidVibes: [...liveVibes],
          };
        });

        const batchInput: WorkerBatchInput = {
          kind: 'batch',
          requestId: options.requestId,
          modelPath: activeModelPath ?? path.join('mock', 'local-model.gguf'),
          wrapper: effectiveWrapper,
          tier: effectiveTier,
          jobs,
        };

        const perBlockBudget = effectiveTier === 'large' ? 32_000 : effectiveTier === 'standard' ? 24_000 : 16_000;
        const batchTimeoutMs =
          this.timeoutMs !== undefined
            ? this.timeoutMs * Math.max(2, needed)
            : 20_000 + perBlockBudget * needed;

        const handledIndices = new Set<number>();
        const runner = this.customBatchRunner ?? this.runBatchInUtilityProcess.bind(this);
        const batchRes = await runner(batchInput, controller.signal, batchTimeoutMs, (item) => {
          if (controller.signal.aborted) return;
          if (this.db.getLibraryRevision() !== currentRevision) return;
          handledIndices.add(item.index);
          if (item.gpuDetected) this.lastGpuBackend = item.gpuDetected;
          persistBlockAndNotify(item.ok ? item.rawPlan : null, item.index, true);
        });

        // Fill any remaining slots deterministically if worker exited early without abort
        if (!controller.signal.aborted && this.db.getLibraryRevision() === currentRevision) {
          for (let i = 0; i < needed; i += 1) {
            if (!handledIndices.has(i)) {
              persistBlockAndNotify(null, i, true);
            }
          }
        }
        if (!batchRes.ok && batchRes.error && batchRes.error !== 'Batch planning cancelled') {
          const report = classifyDirectorRuntimeError(batchRes.error);
          this.lastError = report;
          this.onInitError?.(report);
        }
        if (batchRes.gpuDetected) {
          this.lastGpuBackend = batchRes.gpuDetected;
        }
      }

      const finalSummary = this.getBankSummary(targetCount);
      emitProgress({
        requestId: options.requestId,
        phase: controller.signal.aborted ? 'cancelled' : 'completed',
        blockIndex: finalSummary.readyCount,
        totalBlocks: targetCount,
        readyCount: finalSummary.readyCount,
        blockVibe: finalSummary.blocks[finalSummary.blocks.length - 1]?.blockVibe ?? null,
        sampleArtists: finalSummary.blocks[finalSummary.blocks.length - 1]?.sampleArtists ?? [],
        message: controller.signal.aborted
          ? 'Set curation paused.'
          : `${finalSummary.readyCount} curated sets ready.`,
      });
      return finalSummary;
    } finally {
      this.bankGenInFlight = false;
      if (this.activeRequestId === options.requestId) {
        this.activeRequestId = null;
        this.activeAbort = null;
      }
      this.workerState = 'idle';
      this.emitStatus();
    }
  }

  /**
   * Probes the packaged `directorWorker` utilityProcess runtime by importing
   * `node-llama-cpp` and invoking `getLlama({ build: 'never' })` without loading
   * any GGUF model, then waits for clean process exit (0 lingering workers).
   */
  probeRuntime(
    timeoutMs = 15_000,
  ): Promise<{ ok: boolean; gpuDetected: string | null; error: string | null }> {
    return new Promise((resolve) => {
      const child = utilityProcess.fork(this.workerScriptPath, [], {
        serviceName: 'sfm-llm-director-probe',
        stdio: 'pipe',
      });
      this.activeWorker = child;
      let stderrBuf = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-WORKER_STDERR_MAX_CHARS);
      });
      if (child.pid) {
        this.lastWorkerPid = child.pid;
      }
      child.once('spawn', () => {
        if (child.pid) {
          this.lastWorkerPid = child.pid;
        }
      });

      let settled = false;
      let probeOutput: { ok: boolean; gpuDetected: string | null; error: string | null } | null = null;
      let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (res: { ok: boolean; gpuDetected: string | null; error: string | null }) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        if (exitGraceTimer) {
          clearTimeout(exitGraceTimer);
          exitGraceTimer = null;
        }
        if (this.activeWorker === child) {
          this.forceKillActiveWorker();
        }
        resolve(res);
      };

      const hardTimer = setTimeout(() => {
        const detail = extractMeaningfulWorkerError(stderrBuf);
        finish({
          ok: false,
          gpuDetected: null,
          error: `Runtime probe exceeded ${timeoutMs} ms timeout${detail ? ` [${detail}]` : ''}`,
        });
      }, timeoutMs);

      child.on('message', (rawMsg: unknown) => {
        const msg = rawMsg as WorkerProbeOutput;
        if (msg && typeof msg === 'object' && msg.type === 'probe_result') {
          probeOutput = {
            ok: msg.ok,
            gpuDetected: msg.gpuDetected,
            error: msg.error,
          };
          // Give the worker a short grace window to exit naturally before resolving
          exitGraceTimer = setTimeout(() => {
            finish(probeOutput!);
          }, WORKER_EXIT_GRACE_MS);
        }
      });

      child.on('exit', (code) => {
        if (this.activeWorker === child) {
          this.activeWorker = null;
        }
        if (probeOutput) {
          finish(probeOutput);
        } else {
          const detail = extractMeaningfulWorkerError(stderrBuf);
          finish({
            ok: false,
            gpuDetected: null,
            error: `Probe worker exited prematurely (code ${code})${detail ? `: ${detail}` : ''}`,
          });
        }
      });

      const probeInput: WorkerProbeInput = {
        kind: 'probe',
        requestId: `probe-${Date.now()}`,
      };
      child.postMessage(probeInput);
    });
  }

  shutdown(): void {
    this.models.cancelImport();
    this.cancelPlan();
  }
}
