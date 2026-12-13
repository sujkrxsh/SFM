import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TtsPreviewVoiceIpcResponse, TtsSynthesizeIpcResponse } from '../../shared/ipc';
import {
  parseTtsBinaryFrame,
  type TtsBinaryPayload,
  type TtsSidecarStatus,
  type TtsStatusState,
} from '../../shared/ttsFrame';
import type { InitErrorReport, ModelCopyProgress } from '../../shared/types';
import {
  DEFAULT_TTS_PACE,
  getVoiceProfileById,
  isAllowedVoiceProfileId,
  isAnyValidVoiceId,
  isCustomVoiceId,
  normalizeVoiceId,
  type AnyVoiceId,
  type CustomVoiceId,
  type CustomVoiceProfile,
  type TtsPaceMode,
  type VoiceDownloadProgress,
  type VoiceEngineKind,
  type VoiceProfileId,
} from '../../shared/voices';
import { classifyTtsRuntimeError, ManagedImportError } from '../errors/initErrors';
import { BumperCache, type ShiftBumperKind } from './bumperCache';
import { VoicePresetStore } from './voiceModelManager';

const MAX_AUTO_RESTARTS = 3;
const STARTUP_TIMEOUT_MS = 25_000;
const HEALTH_TIMEOUT_MS = 4_000;
const SYNTH_TIMEOUT_MS = 35_000;
const PROVISION_TIMEOUT_MS = 300_000;

export interface TtsSidecarOptions {
  sidecarScriptPath: string;
  voicesDir: string;
  userDataDir?: string;
  appExePath?: string;
  resourcesPath?: string;
  pythonExecutable?: string;
  initialVoiceId?: AnyVoiceId | null;
  initialPace?: TtsPaceMode;
  onStatusChange?: (status: TtsSidecarStatus) => void;
  onInitError?: (error: InitErrorReport) => void;
}

interface SidecarHealthResponse {
  status: string;
  voiceReady: boolean;
  sampleRate: number;
  rssMb: number;
  busy: boolean;
  sha256: string | null;
  activeVoiceId?: string | null;
  activeEngine?: VoiceEngineKind | null;
  pace?: TtsPaceMode;
  torchLoaded?: boolean;
  kokoroAvailable?: boolean;
  kokoroBlocker?: string | null;
  provisionedVoices?: string[];
  error?: string | null;
}

function buildPreviewPhrase(displayName: string): string {
  return `Hey, this is ${displayName} on SFM. Everything is running locally on your machine.`;
}

function computeBumperPaceParam(
  profile: { engine: VoiceEngineKind; defaultSpeed?: number },
  pace: TtsPaceMode,
): string {
  if (profile.engine === 'pocket') {
    return `temp=${pace === 'relaxed' ? '0.66' : '0.78'}`;
  }
  if (profile.defaultSpeed !== undefined) {
    return `speed=${pace === 'relaxed' ? profile.defaultSpeed.toFixed(2) : '0.98'}`;
  }
  return `speed=${pace === 'relaxed' ? '0.92' : '1.00'}`;
}

function extractMeaningfulPythonError(stderrBuf: string): string {
  const lines = stderrBuf
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return 'check Python runtime';
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/Error:|Exception:|not found|No module named/i.test(lines[i])) {
      return lines[i];
    }
  }
  return lines[lines.length - 1];
}

function resolvePythonExecutable(options: {
  explicit?: string;
  sidecarScriptPath: string;
  userDataDir?: string;
  appExePath?: string;
  resourcesPath?: string;
}): string {
  const isWin = process.platform === 'win32';
  const venvRel = isWin ? path.join('.venv', 'Scripts', 'python.exe') : path.join('.venv', 'bin', 'python');
  const managedVenvRel = isWin
    ? path.join('sidecar-venv', 'Scripts', 'python.exe')
    : path.join('sidecar-venv', 'bin', 'python');

  const candidates: Array<string | undefined> = [
    options.explicit,
    process.env.SFM_PYTHON_PATH,
    options.userDataDir ? path.join(options.userDataDir, managedVenvRel) : undefined,
    options.resourcesPath ? path.join(options.resourcesPath, 'sidecar', venvRel) : undefined,
    path.resolve(path.dirname(options.sidecarScriptPath), venvRel),
    // When running packaged `release/win-unpacked/SFM.exe` inside a dev checkout, find `<repo>/sidecar/.venv`
    options.appExePath
      ? path.resolve(path.dirname(options.appExePath), '..', '..', 'sidecar', venvRel)
      : undefined,
    path.resolve(process.cwd(), 'sidecar', venvRel),
  ];

  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) {
      return cand;
    }
  }

  return isWin ? 'python' : 'python3';
}

/**
 * Supervised local speech sidecar manager for SFM's 22 curated female & male voice presets.
 * - Explicit user-triggered provisioning ONLY (`provisionVoice`); never downloads at startup.
 * - Never spawns Python if no preset is provisioned locally (0 idle RAM, 0 external requests).
 * - Isolates precompiled `BumperCache` entries by `(voiceProfileId | engineVersion | sha256 | paceParam | text)`.
 */
export class TtsSidecarManager {
  public readonly voiceStore: VoicePresetStore;
  private readonly sidecarScriptPath: string;
  private readonly voicesDir: string;
  private readonly pythonExecutable: string;
  private readonly onStatusChange?: (status: TtsSidecarStatus) => void;
  private readonly onInitError?: (error: InitErrorReport) => void;
  private readonly bumperCache: BumperCache;

  private proc: ChildProcess | null = null;
  private port: number | null = null;
  private authToken: string = '';
  private stopping = false;
  private startPromise: Promise<TtsSidecarStatus> | null = null;

  private state: TtsStatusState = 'needs_setup';
  private voiceReady = false;
  private sampleRate = 24000;
  private rssMb = 0;
  private busy = false;
  private restartCount = 0;
  private sha256: string | null = null;
  private message: string | null = null;
  private activeVoiceId: AnyVoiceId | null = null;
  private activeEngine: VoiceEngineKind | null = null;
  private pace: TtsPaceMode = DEFAULT_TTS_PACE;
  private torchLoaded = false;
  private provisioningVoiceId: VoiceProfileId | null = null;
  private downloadProgress: VoiceDownloadProgress | null = null;
  private copyProgress: ModelCopyProgress | null = null;
  private lastError: InitErrorReport | null = null;
  private kokoroAvailable = true;
  private kokoroBlocker: string | null = null;

  constructor(options: TtsSidecarOptions) {
    this.sidecarScriptPath = options.sidecarScriptPath;
    this.voicesDir = options.voicesDir;
    this.pythonExecutable = resolvePythonExecutable({
      explicit: options.pythonExecutable,
      sidecarScriptPath: options.sidecarScriptPath,
      userDataDir: options.userDataDir,
      appExePath: options.appExePath,
      resourcesPath: options.resourcesPath,
    });
    this.onStatusChange = options.onStatusChange;
    this.onInitError = options.onInitError;
    this.pace = options.initialPace ?? DEFAULT_TTS_PACE;

    this.voiceStore = new VoicePresetStore(this.voicesDir);
    const validInitial = normalizeVoiceId(options.initialVoiceId);
    const initialResolved = validInitial
      ? this.resolveVoiceMeta(validInitial)
      : this.resolveFirstProvisionedVoiceMeta();

    this.activeVoiceId = initialResolved?.id ?? null;
    this.activeEngine = initialResolved?.engine ?? null;

    this.bumperCache = new BumperCache({
      bumpersDir: path.join(this.voicesDir, 'bumpers'),
      adapter: {
        synthesizeBackground: (requestId, phrases) => this.synthesizeBackground(requestId, phrases),
        cancelBackground: (requestId) => this.cancel(requestId),
        isReady: () => this.state === 'warm' && this.voiceReady && !this.stopping,
      },
    });
  }

  private recordError(report: InitErrorReport): void {
    this.lastError = report;
    this.message = report.message;
    this.onInitError?.(report);
  }

  private resolveVoiceMeta(
    voiceId: AnyVoiceId,
  ): { id: AnyVoiceId; displayName: string; engine: VoiceEngineKind; defaultSpeed?: number } | null {
    if (isCustomVoiceId(voiceId)) {
      const custom = this.voiceStore.getCustomVoiceById(voiceId);
      if (!custom) return null;
      return {
        id: custom.id,
        displayName: custom.displayName,
        engine: custom.engine,
      };
    }
    const preset = getVoiceProfileById(voiceId);
    if (!preset) return null;
    return {
      id: preset.id,
      displayName: preset.displayName,
      engine: preset.engine,
      defaultSpeed: preset.defaultSpeed,
    };
  }

  private resolveFirstProvisionedVoiceMeta(): {
    id: AnyVoiceId;
    displayName: string;
    engine: VoiceEngineKind;
    defaultSpeed?: number;
  } | null {
    const preset = this.voiceStore.getFirstProvisionedVoice();
    if (preset) {
      return {
        id: preset.id,
        displayName: preset.displayName,
        engine: preset.engine,
        defaultSpeed: preset.defaultSpeed,
      };
    }
    const custom = this.voiceStore.listCustomVoices()[0];
    if (custom) {
      return {
        id: custom.id,
        displayName: custom.displayName,
        engine: custom.engine,
      };
    }
    return null;
  }

  getStatusSnapshot(): TtsSidecarStatus {
    const provisionedVoices = this.voiceStore.listProvisionedVoiceIds();
    const customVoices = this.voiceStore.listCustomVoices();
    return {
      state: this.state,
      voiceReady: this.voiceReady,
      sampleRate: this.sampleRate,
      rssMb: this.rssMb,
      busy: this.busy,
      restartCount: this.restartCount,
      maxRestarts: MAX_AUTO_RESTARTS,
      sha256: this.sha256,
      message: this.message,
      activeVoiceId: this.activeVoiceId,
      activeEngine: this.activeEngine,
      pace: this.pace,
      torchLoaded: this.torchLoaded,
      provisionedVoices,
      customVoices,
      provisioningVoiceId: this.provisioningVoiceId,
      downloadProgress: this.downloadProgress,
      copyProgress: this.copyProgress,
      voicesDir: this.voicesDir,
      lastError: this.lastError,
      kokoroAvailable: this.kokoroAvailable,
      kokoroBlocker: this.kokoroBlocker,
    };
  }

  getPid(): number | null {
    return this.proc?.pid ?? null;
  }

  private emitStatus(): TtsSidecarStatus {
    const snap = this.getStatusSnapshot();
    this.onStatusChange?.(snap);
    return snap;
  }

  private getBaseUrl(): string {
    if (!this.port) throw new Error('Speech sidecar is not running');
    return `http://127.0.0.1:${this.port}`;
  }

  private getAuthHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.authToken}`,
      ...(extra ?? {}),
    };
  }

  private triggerBumperPrecompile(profile: {
    id: AnyVoiceId;
    engine: VoiceEngineKind;
    defaultSpeed?: number;
  }): void {
    if (!this.voiceReady || !this.sha256) return;
    this.bumperCache.startBackgroundPrecompile({
      voiceProfileId: profile.id,
      engineVersion: profile.engine === 'kokoro' ? 'kokoro-onnx-v1.0' : 'pocket-v1',
      voiceSha256: this.sha256,
      paceParam: computeBumperPaceParam(profile, this.pace),
    });
  }

  private applyHealth(h: SidecarHealthResponse): void {
    this.voiceReady = Boolean(h.voiceReady);
    this.sampleRate = h.sampleRate || 24000;
    this.rssMb = h.rssMb || 0;
    this.busy = Boolean(h.busy);
    this.sha256 = h.sha256 ?? null;
    this.torchLoaded = Boolean(h.torchLoaded);
    this.kokoroAvailable = h.kokoroAvailable !== false;
    this.kokoroBlocker = h.kokoroBlocker ?? null;
    this.state = this.voiceReady ? 'warm' : 'needs_setup';
  }

  private async activateVoiceOnSidecar(profile: {
    id: AnyVoiceId;
    displayName: string;
    engine: VoiceEngineKind;
    defaultSpeed?: number;
  }): Promise<TtsSidecarStatus> {
    if (!this.proc || !this.port) {
      await this.startProcess();
    }
    if (!this.proc || !this.port) {
      return this.emitStatus();
    }

    const res = await fetch(`${this.getBaseUrl()}/select-voice`, {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        voiceProfileId: profile.id,
        pace: this.pace,
      }),
      signal: AbortSignal.timeout(SYNTH_TIMEOUT_MS),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => `HTTP ${res.status}`);
      let parsedMsg = detail;
      try {
        const j = JSON.parse(detail) as { detail?: string };
        if (j?.detail) parsedMsg = j.detail;
      } catch {
        // raw
      }
      this.voiceReady = false;
      this.state = res.status === 404 ? 'needs_setup' : 'degraded';
      if (res.status !== 404) {
        this.recordError(classifyTtsRuntimeError(parsedMsg));
      } else {
        this.message = `${profile.displayName} needs one-time offline Setup.`;
      }
      return this.emitStatus();
    }

    const health = (await res.json()) as SidecarHealthResponse;
    this.applyHealth(health);
    this.activeVoiceId = profile.id;
    this.activeEngine = profile.engine;
    this.lastError = null;
    this.message = `Voice ready (${profile.displayName}).`;
    this.triggerBumperPrecompile(profile);
    return this.emitStatus();
  }

  private async startProcess(): Promise<TtsSidecarStatus> {
    if (this.proc && this.port) {
      return this.emitStatus();
    }

    if (!fs.existsSync(this.sidecarScriptPath)) {
      this.state = 'degraded';
      this.voiceReady = false;
      this.recordError(
        classifyTtsRuntimeError(`Speech sidecar script missing at ${this.sidecarScriptPath}`),
      );
      return this.emitStatus();
    }

    this.stopping = false;
    this.state = 'starting';
    this.message = 'Starting local speech engine...';
    this.emitStatus();

    this.authToken = crypto.randomBytes(32).toString('hex');
    const args = [
      this.sidecarScriptPath,
      '--voices-dir',
      this.voicesDir,
      '--parent-pid',
      String(process.pid),
    ];

    try {
      const child = spawn(this.pythonExecutable, args, {
        env: {
          ...process.env,
          SFM_TTS_TOKEN: this.authToken,
          PYTHONUNBUFFERED: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      this.proc = child;
      let stderrBuf = '';

      const port = await new Promise<number>((resolve, reject) => {
        let settled = false;
        let stdoutBuf = '';

        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error('Local speech sidecar startup timed out.'));
        }, STARTUP_TIMEOUT_MS);

        child.stdout?.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          const lines = stdoutBuf.split(/\r?\n/);
          stdoutBuf = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('{')) continue;
            try {
              const msg = JSON.parse(trimmed) as {
                event?: string;
                port?: number;
                kokoroAvailable?: boolean;
              };
              if (msg.event === 'ready' && typeof msg.port === 'number' && msg.port > 0) {
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  if (typeof msg.kokoroAvailable === 'boolean') {
                    this.kokoroAvailable = msg.kokoroAvailable;
                  }
                  resolve(msg.port);
                }
              }
            } catch {
              // ignore non-json line
            }
          }
        });

        child.stderr?.on('data', (chunk: Buffer) => {
          stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-1500);
        });

        child.once('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        });

        child.once('exit', (code, signal) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const conciseErr = extractMeaningfulPythonError(stderrBuf);
          reject(
            new Error(
              `Speech sidecar exited (code=${code}, signal=${signal}): ${conciseErr}`,
            ),
          );
        });
      });

      this.port = port;

      child.on('exit', (code, signal) => {
        if (this.proc === child) {
          this.proc = null;
          this.port = null;
        }
        if (this.stopping) {
          this.state = 'stopped';
          this.voiceReady = false;
          this.emitStatus();
          return;
        }
        this.voiceReady = false;
        this.restartCount += 1;
        if (this.restartCount <= MAX_AUTO_RESTARTS) {
          this.state = 'starting';
          this.message = `Speech engine restarted (${this.restartCount}/${MAX_AUTO_RESTARTS})...`;
          this.emitStatus();
          setTimeout(() => {
            if (!this.stopping) {
              void this.start();
            }
          }, 800 * this.restartCount);
        } else {
          this.state = 'degraded';
          this.recordError(
            classifyTtsRuntimeError(
              `Speech sidecar exited repeatedly (code=${code}, signal=${signal}) and hit restart limit.`,
            ),
          );
          this.emitStatus();
        }
      });

      const waitDeadline = Date.now() + 8_000;
      while (Date.now() < waitDeadline) {
        try {
          const res = await fetch(`${this.getBaseUrl()}/health`, {
            headers: this.getAuthHeaders(),
            signal: AbortSignal.timeout(1500),
          });
          if (res.ok) {
            const h = (await res.json()) as SidecarHealthResponse;
            this.applyHealth(h);
            break;
          }
        } catch {
          await new Promise((r) => setTimeout(r, 150));
        }
      }

      return this.emitStatus();
    } catch (err: unknown) {
      this.killProcessSync();
      this.state = 'degraded';
      this.voiceReady = false;
      const msg = err instanceof Error ? err.message : String(err);
      this.recordError(classifyTtsRuntimeError(msg));
      return this.emitStatus();
    }
  }

  async start(): Promise<TtsSidecarStatus> {
    const candidateId =
      this.activeVoiceId && this.voiceStore.isVoiceProvisioned(this.activeVoiceId)
        ? this.activeVoiceId
        : this.resolveFirstProvisionedVoiceMeta()?.id ?? null;

    // Never spawn Python or trigger downloads when no host voice is provisioned locally yet
    if (!candidateId) {
      this.state = 'needs_setup';
      this.voiceReady = false;
      this.lastError = null;
      this.message = 'Choose a host voice and click Setup (or import a custom voice) to enable spoken radio breaks.';
      return this.emitStatus();
    }

    const profile = this.resolveVoiceMeta(candidateId);
    if (!profile) {
      this.state = 'needs_setup';
      this.voiceReady = false;
      return this.emitStatus();
    }

    this.activeVoiceId = profile.id;
    this.activeEngine = profile.engine;

    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      await this.startProcess();
      if (!this.proc || !this.port) return this.emitStatus();
      return await this.activateVoiceOnSidecar(profile);
    })().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async getStatus(): Promise<TtsSidecarStatus> {
    if (this.proc && this.port) {
      try {
        const res = await fetch(`${this.getBaseUrl()}/health`, {
          headers: this.getAuthHeaders(),
          signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
        });
        if (res.ok) {
          const h = (await res.json()) as SidecarHealthResponse;
          this.applyHealth(h);
        }
      } catch {
        // Keep last known snapshot
      }
    }
    return this.getStatusSnapshot();
  }

  /**
   * Explicit user-triggered provisioning for one of the 22 predetermined host voices:
   * - Downloads directly from official upstream sources into `%APPDATA%/SFM/voices/` with
   *   live byte-progress events, SHA-256 verification, and atomic `.tmp -> final` rename.
   * - Kokoro-82M ONNX: downloads `kokoro-v1.0.onnx` + `voices-v1.0.bin` into `voices/kokoro/`.
   * - Pocket TTS: downloads `<preset>.safetensors` directly into `voices/pocket/` (falling back
   *   to sidecar `/provision` export if upstream direct fetch fails).
   */
  async provisionVoice(voiceProfileId: VoiceProfileId): Promise<TtsSidecarStatus> {
    if (!isAllowedVoiceProfileId(voiceProfileId)) {
      throw new ManagedImportError(
        'INVALID_VOICE_ID',
        'That voice ID is not in SFM’s curated 22-voice host roster.',
        'Pick one of the built-in female or male voices in Onboarding or Settings.',
      );
    }
    const profile = getVoiceProfileById(voiceProfileId)!;
    this.state = 'provisioning';
    this.provisioningVoiceId = profile.id;
    this.downloadProgress = null;
    this.activeVoiceId = profile.id;
    this.activeEngine = profile.engine;
    this.lastError = null;
    this.message =
      profile.engine === 'kokoro'
        ? `Downloading Kokoro-82M offline voice pack for ${profile.displayName}…`
        : `Downloading ${profile.displayName} preset from upstream…`;
    this.emitStatus();

    try {
      let downloadedDirectly = false;
      try {
        await this.voiceStore.downloadCuratedVoiceAssets(profile.id, {
          onProgress: (progress) => {
            this.downloadProgress = progress;
            this.message =
              progress.phase === 'verifying'
                ? `Verifying ${progress.filename}…`
                : progress.totalBytes > 0
                  ? `Downloading ${progress.filename} (${progress.percent}%)…`
                  : `Downloading ${progress.filename} (${Math.max(1, Math.round(progress.receivedBytes / (1024 * 1024)))} MB)…`;
            this.emitStatus();
          },
        });
        downloadedDirectly = this.voiceStore.isVoiceProvisioned(profile.id);
      } catch (dlErr: unknown) {
        // For Kokoro, propagate direct download errors cleanly; for Pocket, allow sidecar fallback
        if (profile.engine === 'kokoro') {
          throw dlErr;
        }
      } finally {
        this.downloadProgress = null;
      }

      if (!this.proc || !this.port) {
        await this.startProcess();
      }
      if (!this.proc || !this.port) {
        this.provisioningVoiceId = null;
        return this.emitStatus();
      }

      if (downloadedDirectly) {
        this.provisioningVoiceId = null;
        const status = await this.activateVoiceOnSidecar(profile);
        if (status.voiceReady) {
          this.restartCount = 0;
          this.message =
            profile.engine === 'kokoro'
              ? `Kokoro-82M ready — all 14 Kokoro voices unlocked offline (${profile.displayName} active).`
              : `${profile.displayName} is ready offline.`;
          return this.emitStatus();
        }
        return status;
      }

      const res = await fetch(`${this.getBaseUrl()}/provision`, {
        method: 'POST',
        headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ voiceProfileId: profile.id }),
        signal: AbortSignal.timeout(PROVISION_TIMEOUT_MS),
      });

      if (!res.ok) {
        const detail = await res.text().catch(() => `HTTP ${res.status}`);
        let parsedMsg = detail;
        try {
          const j = JSON.parse(detail) as { detail?: string };
          if (j?.detail) parsedMsg = j.detail;
        } catch {
          // raw
        }
        this.provisioningVoiceId = null;
        this.voiceReady = false;
        this.state = 'degraded';
        this.recordError(classifyTtsRuntimeError(parsedMsg));
        return this.emitStatus();
      }

      const health = (await res.json()) as SidecarHealthResponse;
      this.provisioningVoiceId = null;
      this.applyHealth(health);
      this.activeVoiceId = profile.id;
      this.activeEngine = profile.engine;
      this.lastError = null;
      this.restartCount = 0;
      this.message =
        profile.engine === 'kokoro'
          ? `Kokoro-82M ready — all 14 Kokoro voices unlocked offline (${profile.displayName} active).`
          : `${profile.displayName} is ready offline.`;
      this.triggerBumperPrecompile(profile);
      return this.emitStatus();
    } catch (err: unknown) {
      this.provisioningVoiceId = null;
      this.downloadProgress = null;
      this.voiceReady = false;
      this.state = 'degraded';
      const msg = err instanceof Error ? err.message : 'Voice setup failed.';
      this.recordError(classifyTtsRuntimeError(msg));
      return this.emitStatus();
    }
  }

  async importCustomVoiceFiles(sourcePaths: readonly string[]): Promise<{
    imported: CustomVoiceProfile[];
    status: TtsSidecarStatus;
  }> {
    this.lastError = null;
    this.copyProgress = null;
    this.message = 'Importing custom voice file(s)…';
    this.emitStatus();
    try {
      const imported = await this.voiceStore.importCustomVoiceFiles(sourcePaths, (progress) => {
        this.copyProgress = progress;
        this.message =
          progress.phase === 'validating'
            ? `Validating ${progress.filename}…`
            : progress.phase === 'verifying'
              ? `Verifying ${progress.filename}…`
              : `Copying ${progress.filename} (${progress.percent}%)…`;
        this.emitStatus();
      });
      this.copyProgress = null;

      const newest = imported[0];
      if (newest) {
        const status = await this.selectVoice(newest.id, this.pace);
        return { imported, status };
      }
      return { imported, status: this.emitStatus() };
    } catch (err: unknown) {
      this.copyProgress = null;
      if (err instanceof ManagedImportError) {
        const report: InitErrorReport = {
          id: `tts-${err.code}-${Date.now()}`,
          subsystem: 'tts',
          code: err.code,
          title: 'Custom voice import failed',
          message: err.message,
          recoveryHint: err.recoveryHint,
          recoverable: true,
          timestamp: new Date().toISOString(),
        };
        this.recordError(report);
      } else {
        const msg = err instanceof Error ? err.message : 'Custom voice import failed.';
        this.recordError(classifyTtsRuntimeError(msg));
      }
      this.emitStatus();
      throw err;
    }
  }

  async removeCustomVoice(voiceId: CustomVoiceId): Promise<TtsSidecarStatus> {
    const wasActive = this.activeVoiceId === voiceId;
    this.voiceStore.removeCustomVoice(voiceId);
    if (wasActive) {
      const fallback = this.resolveFirstProvisionedVoiceMeta();
      this.activeVoiceId = fallback?.id ?? null;
      this.activeEngine = fallback?.engine ?? null;
      if (fallback) {
        return await this.activateVoiceOnSidecar(fallback);
      }
      this.voiceReady = false;
      this.state = 'needs_setup';
      this.message = 'Custom voice removed.';
    } else {
      this.message = 'Custom voice removed.';
    }
    return this.emitStatus();
  }

  async clearDownloadedVoiceCache(): Promise<{
    removedBytes: number;
    removedFiles: number;
    status: TtsSidecarStatus;
  }> {
    const activeWasCurated = Boolean(this.activeVoiceId && isAllowedVoiceProfileId(this.activeVoiceId));
    if (activeWasCurated && this.proc) {
      await this.stop();
    }
    const res = this.voiceStore.clearDownloadedVoiceCache();
    if (activeWasCurated) {
      const fallbackCustom = this.voiceStore.listCustomVoices()[0] ?? null;
      this.activeVoiceId = fallbackCustom?.id ?? null;
      this.activeEngine = fallbackCustom?.engine ?? null;
      this.voiceReady = false;
      this.sha256 = null;
      this.state = 'needs_setup';
    }
    const mb = (res.removedBytes / (1024 * 1024)).toFixed(1);
    this.message =
      res.removedFiles > 0
        ? `Cleared ${res.removedFiles} downloaded voice file(s) (${mb} MB freed).`
        : 'Downloaded voice cache is already empty.';
    return { ...res, status: this.emitStatus() };
  }

  async selectVoice(voiceProfileId: AnyVoiceId, pace?: TtsPaceMode): Promise<TtsSidecarStatus> {
    if (!isAnyValidVoiceId(voiceProfileId)) {
      throw new ManagedImportError(
        'INVALID_VOICE_ID',
        'That voice ID is not recognized by SFM.',
        'Pick one of the built-in voices or an imported custom voice.',
      );
    }
    if (pace) this.pace = pace;
    const profile = this.resolveVoiceMeta(voiceProfileId);
    if (!profile) {
      throw new ManagedImportError(
        'VOICE_NOT_FOUND',
        'That voice is not available locally.',
        'Re-import the custom voice or pick a curated voice.',
      );
    }
    this.activeVoiceId = profile.id;
    this.activeEngine = profile.engine;
    this.lastError = null;

    if (!this.voiceStore.isVoiceProvisioned(profile.id)) {
      this.voiceReady = false;
      this.state = 'needs_setup';
      this.message = `Click Setup on ${profile.displayName} to enable this voice offline.`;
      return this.emitStatus();
    }

    return await this.activateVoiceOnSidecar(profile);
  }

  async previewVoice(
    voiceProfileId: AnyVoiceId,
    pace?: TtsPaceMode,
  ): Promise<TtsPreviewVoiceIpcResponse> {
    if (!isAnyValidVoiceId(voiceProfileId)) {
      return { cancelled: true };
    }
    const profile = this.resolveVoiceMeta(voiceProfileId);
    if (!profile || !this.voiceStore.isVoiceProvisioned(profile.id)) {
      return { needsSetup: true, voiceProfileId };
    }
    if (pace) this.pace = pace;
    const status = await this.activateVoiceOnSidecar(profile);
    if (!status.voiceReady) {
      return { needsSetup: true, voiceProfileId: profile.id };
    }
    const synth = await this.synthesize(
      `preview-${Date.now()}`,
      [buildPreviewPhrase(profile.displayName)],
      profile.id,
    );
    if (synth.cancelled) return { cancelled: true };
    return { cancelled: false, payload: synth.payload, voiceProfileId: profile.id };
  }

  async synthesize(
    requestId: string,
    phrases: string[],
    voiceProfileId?: AnyVoiceId,
  ): Promise<TtsSynthesizeIpcResponse> {
    const targetId = voiceProfileId ?? this.activeVoiceId;
    if (!targetId || !isAnyValidVoiceId(targetId)) {
      return { cancelled: true };
    }
    if (!this.voiceStore.isVoiceProvisioned(targetId)) {
      return { cancelled: true };
    }

    if (!this.proc || !this.port || !this.voiceReady) {
      const started = await this.start();
      if (!started.voiceReady || !this.port) {
        return { cancelled: true };
      }
    }

    await this.bumperCache.beginLiveRequest();
    try {
      const res = await fetch(`${this.getBaseUrl()}/synthesize`, {
        method: 'POST',
        headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          requestId,
          phrases,
          voiceProfileId: targetId,
          pace: this.pace,
        }),
        signal: AbortSignal.timeout(SYNTH_TIMEOUT_MS),
      });

      if (res.status === 409) {
        return { cancelled: true };
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => `HTTP ${res.status}`);
        throw new Error(`Speech synthesis failed: ${detail.slice(0, 180)}`);
      }
      const arr = new Uint8Array(await res.arrayBuffer());
      const payload = parseTtsBinaryFrame(arr);
      return { cancelled: false, payload };
    } finally {
      this.bumperCache.endLiveRequest();
    }
  }

  private async synthesizeBackground(
    requestId: string,
    phrases: string[],
  ): Promise<{ cancelled: true } | { cancelled: false; payload: TtsBinaryPayload }> {
    const targetId = this.activeVoiceId;
    if (!targetId || !this.proc || !this.port || !this.voiceReady) {
      return { cancelled: true };
    }
    const res = await fetch(`${this.getBaseUrl()}/synthesize`, {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        requestId,
        phrases,
        voiceProfileId: targetId,
        pace: this.pace,
      }),
      signal: AbortSignal.timeout(SYNTH_TIMEOUT_MS),
    });
    if (res.status === 409 || !res.ok) {
      return { cancelled: true };
    }
    const arr = new Uint8Array(await res.arrayBuffer());
    return { cancelled: false, payload: parseTtsBinaryFrame(arr) };
  }

  async cancel(requestId: string): Promise<boolean> {
    if (!this.proc || !this.port) return false;
    try {
      const res = await fetch(`${this.getBaseUrl()}/cancel`, {
        method: 'POST',
        headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ requestId }),
        signal: AbortSignal.timeout(2_000),
      });
      if (!res.ok) return false;
      const body = (await res.json()) as { cancelled?: boolean };
      return Boolean(body.cancelled);
    } catch {
      return false;
    }
  }

  getShiftBumper(kind: ShiftBumperKind): TtsBinaryPayload | null {
    return this.bumperCache.getShiftBumper(kind);
  }

  async restart(): Promise<TtsSidecarStatus> {
    await this.stop();
    this.restartCount = 0;
    this.lastError = null;
    return await this.start();
  }

  private killProcessSync(): void {
    const child = this.proc;
    this.proc = null;
    this.port = null;
    if (!child || !child.pid) return;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } else {
        child.kill('SIGKILL');
      }
    } catch {
      // already exited
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.bumperCache.stop();
    if (this.proc && this.port) {
      try {
        await fetch(`${this.getBaseUrl()}/shutdown`, {
          method: 'POST',
          headers: this.getAuthHeaders(),
          signal: AbortSignal.timeout(800),
        });
      } catch {
        // fallback to hard kill below
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    this.killProcessSync();
    this.state = 'stopped';
    this.voiceReady = false;
  }
}
