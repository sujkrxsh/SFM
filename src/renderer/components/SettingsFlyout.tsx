import React, { useEffect, useRef, useState } from 'react';
import type { DirectorStatus } from '../../shared/director';
import type { TtsSidecarStatus } from '../../shared/ttsFrame';
import type { LibraryRoot, ScanProgress } from '../../shared/types';
import {
  DEFAULT_VOICE_PROFILE_ID,
  getVoiceProfileById,
  type AnyVoiceId,
  type CustomVoiceId,
  type TtsPaceMode,
  type VoiceProfileId,
} from '../../shared/voices';
import type { PlayerSnapshot } from '../audio/audioEngine';
import type { FrameBudgetSnapshot } from '../visuals/frameBudget';
import type { HelpTabId } from './HelpModal';
import { CloseIcon, FolderIcon } from './Icons';
import { SfmLogo } from './SfmLogo';
import {
  AnimatedCheckbox,
  LearnMoreButton,
  NumberPopIn,
} from './MicroInteractions';
import { VoicePresetPicker } from './VoicePresetPicker';

export interface PanelVisibilityState {
  drawerOpen: boolean;
  settingsOpen: boolean;
}

/**
 * Enforces strict mutual exclusion between the Library/Queue Drawer and the Settings Flyout.
 */
export function resolvePanelTransition(
  current: PanelVisibilityState,
  action: 'open-settings' | 'close-settings' | 'toggle-settings' | 'open-drawer' | 'close-drawer' | 'close-all',
): PanelVisibilityState {
  switch (action) {
    case 'open-settings':
      return { drawerOpen: false, settingsOpen: true };
    case 'close-settings':
      return { ...current, settingsOpen: false };
    case 'toggle-settings':
      return current.settingsOpen
        ? { drawerOpen: false, settingsOpen: false }
        : { drawerOpen: false, settingsOpen: true };
    case 'open-drawer':
      return { drawerOpen: true, settingsOpen: false };
    case 'close-drawer':
      return { ...current, drawerOpen: false };
    case 'close-all':
      return { drawerOpen: false, settingsOpen: false };
  }
}

function formatSizeShort(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

export interface SettingsFlyoutProps {
  open: boolean;
  onClose: () => void;
  tracksPerSet: number;
  onChangeTracksPerSet: (count: number) => void;
  roots: LibraryRoot[];
  watchingRootCount: number;
  scanProgress: ScanProgress;
  snapshot: PlayerSnapshot;
  libraryRevision: number;
  trackCount: number;
  backdropMetrics: FrameBudgetSnapshot;
  ttsStatus: TtsSidecarStatus;
  directorStatus: DirectorStatus;
  selectedVoiceId: AnyVoiceId | null;
  previewingVoiceId: AnyVoiceId | null;
  ttsPace: TtsPaceMode;
  studioMicWarmth: boolean;
  onAddFolders: () => void;
  onRemoveRoot: (rootId: number) => void;
  onRelocateRoot: (rootId: number) => void;
  onRescan: (rootId?: number) => void;
  onResetIndex: () => void;
  onSelectVoice: (voiceId: AnyVoiceId) => void;
  onProvisionVoice: (voiceId: VoiceProfileId) => void;
  onPreviewVoice: (voiceId: AnyVoiceId) => void;
  onBrowseVoiceFiles: () => void;
  onImportVoiceFiles: (files: File[]) => void;
  onRemoveCustomVoice: (voiceId: CustomVoiceId) => void;
  onClearVoiceCache: () => void;
  onChangeTtsPace: (pace: TtsPaceMode) => void;
  onToggleStudioMicWarmth: (enabled: boolean) => void;
  onRestartVoice: () => void;
  onImportModelDialog: () => void;
  onImportModelFile: (file: File) => void;
  onSelectModel: (modelId: string) => void;
  onRemoveModel: (modelId: string) => void;
  onOpenHelp: (tab?: HelpTabId) => void;
  onTestHostBroadcast: () => void;
  onTriggerMockSpeech: () => void;
  onRunSetupAgain: () => void;
}

export const SettingsFlyout: React.FC<SettingsFlyoutProps> = ({
  open,
  onClose,
  tracksPerSet,
  onChangeTracksPerSet,
  roots,
  watchingRootCount,
  scanProgress,
  snapshot,
  libraryRevision,
  trackCount,
  backdropMetrics,
  ttsStatus,
  directorStatus,
  selectedVoiceId,
  previewingVoiceId,
  ttsPace,
  studioMicWarmth,
  onAddFolders,
  onRemoveRoot,
  onRelocateRoot,
  onRescan,
  onResetIndex,
  onSelectVoice,
  onProvisionVoice,
  onPreviewVoice,
  onBrowseVoiceFiles,
  onImportVoiceFiles,
  onRemoveCustomVoice,
  onClearVoiceCache,
  onChangeTtsPace,
  onToggleStudioMicWarmth,
  onRestartVoice,
  onImportModelDialog,
  onImportModelFile,
  onSelectModel,
  onRemoveModel,
  onOpenHelp,
  onTestHostBroadcast,
  onTriggerMockSpeech,
  onRunSetupAgain,
}) => {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const [llmDragOver, setLlmDragOver] = useState(false);

  useEffect(() => {
    if (open) {
      closeBtnRef.current?.focus();
    }
  }, [open]);

  const clampedSetSize = Math.max(3, Math.min(10, Math.round(tracksPerSet)));
  const activeVoiceId = selectedVoiceId ?? ttsStatus.activeVoiceId ?? DEFAULT_VOICE_PROFILE_ID;
  const activeVoiceProfile =
    (ttsStatus.customVoices ?? []).find((v) => v.id === activeVoiceId) ??
    getVoiceProfileById(activeVoiceId);

  return (
    <>
      <div
        className={`settings-flyout-scrim ${open ? 'open' : ''}`}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        className={`settings-flyout ${open ? 'open' : ''}`}
        role="dialog"
        aria-modal={open ? 'true' : undefined}
        aria-hidden={!open}
        aria-label="SFM Settings"
        data-settings-flyout-open={open ? 'true' : 'false'}
        inert={!open}
      >
        <header className="settings-flyout-header">
          <div className="settings-flyout-brand-head">
            <SfmLogo size={24} />
            <div className="settings-flyout-title-wrap">
              <h2 className="settings-flyout-title">Settings</h2>
              <span className="settings-flyout-sub">Private · Local-First · SFM</span>
            </div>
          </div>
          <div className="settings-inline-actions">
            <button
              type="button"
              className="btn-sheet-sm"
              onClick={() => onOpenHelp('llm')}
            >
              Model Guide
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className="icon-circle-btn"
              aria-label="Close Settings"
              data-settings-close="true"
              onClick={onClose}
            >
              <CloseIcon size={13} />
            </button>
          </div>
        </header>

        <div className="settings-flyout-body">
          {/* 1. Broadcast & Playback */}
          <section className="settings-card" aria-label="Broadcast and Playback">
            <div className="settings-section-head">
              <h3 className="section-eyebrow">Broadcast &amp; Playback</h3>
              <span className="subtle-status" data-tracks-per-set-value={clampedSetSize}>
                {clampedSetSize} tracks / set
              </span>
            </div>

            <div className="set-size-control">
              <div className="set-size-head">
                <label htmlFor="tracks-per-set-range" className="set-size-label">
                  Songs per Curated Set
                </label>
                <div className="set-size-stepper" role="group" aria-label="Songs per curated set">
                  <button
                    type="button"
                    className="btn-sheet-sm"
                    aria-label="Decrease songs per set"
                    disabled={clampedSetSize <= 3}
                    onClick={() => onChangeTracksPerSet(Math.max(3, clampedSetSize - 1))}
                  >
                    −
                  </button>
                  <span className="set-size-badge" aria-live="polite">
                    <NumberPopIn value={clampedSetSize} />
                  </span>
                  <button
                    type="button"
                    className="btn-sheet-sm"
                    aria-label="Increase songs per set"
                    disabled={clampedSetSize >= 10}
                    onClick={() => onChangeTracksPerSet(Math.min(10, clampedSetSize + 1))}
                  >
                    +
                  </button>
                </div>
              </div>
              <input
                id="tracks-per-set-range"
                type="range"
                min={3}
                max={10}
                step={1}
                value={clampedSetSize}
                data-tracks-per-set-slider="true"
                className="settings-range"
                onChange={(e) => onChangeTracksPerSet(Number(e.target.value))}
              />
              <div className="set-size-scale" aria-hidden="true">
                <span>3 · Crisp</span>
                <span>5 · Default</span>
                <span>10 · Extended</span>
              </div>
            </div>
          </section>

          {/* 2. Host Voice & Station AI (Curated 22 Female & Male Local Voices) */}
          <section className="settings-card" aria-label="Host Voice and Station AI">
            <div className="settings-section-head">
              <h3 className="section-eyebrow">Host Voice &amp; Station AI</h3>
              <span className="subtle-status">
                {ttsStatus.voiceReady && activeVoiceProfile
                  ? `${activeVoiceProfile.displayName} · Ready`
                  : ttsStatus.state === 'provisioning'
                    ? 'Setting up…'
                    : '22 Built-in Voices'}
              </span>
            </div>

            <div className="voice-controls-bar">
              <div className="voice-control-group" role="group" aria-label="Delivery cadence">
                <span className="voice-control-label">Delivery</span>
                <div className="segmented-mini">
                  <button
                    type="button"
                    className={`btn-sheet-sm ${ttsPace === 'relaxed' ? 'selected' : ''}`}
                    onClick={() => onChangeTtsPace('relaxed')}
                  >
                    Calm
                  </button>
                  <button
                    type="button"
                    className={`btn-sheet-sm ${ttsPace === 'normal' ? 'selected' : ''}`}
                    onClick={() => onChangeTtsPace('normal')}
                  >
                    Expressive
                  </button>
                </div>
              </div>

              <AnimatedCheckbox
                checked={studioMicWarmth}
                onChange={onToggleStudioMicWarmth}
                label="Warm Studio Mic"
              />
            </div>

            <VoicePresetPicker
              selectedVoiceId={activeVoiceId}
              provisionedVoices={ttsStatus.provisionedVoices}
              customVoices={ttsStatus.customVoices ?? []}
              provisioningVoiceId={ttsStatus.provisioningVoiceId}
              downloadProgress={ttsStatus.downloadProgress}
              previewingVoiceId={previewingVoiceId}
              kokoroAvailable={ttsStatus.kokoroAvailable}
              layout="list"
              onSelectVoice={onSelectVoice}
              onProvisionVoice={onProvisionVoice}
              onPreviewVoice={onPreviewVoice}
              onBrowseVoiceFiles={onBrowseVoiceFiles}
              onImportVoiceFiles={onImportVoiceFiles}
              onRemoveCustomVoice={onRemoveCustomVoice}
            />

            {ttsStatus.message && <p className="settings-hint">{ttsStatus.message}</p>}

            <div className="settings-btn-row">
              {ttsStatus.voiceReady && (
                <button
                  type="button"
                  className="btn-sheet-primary"
                  data-test-live-tts="true"
                  onClick={onTestHostBroadcast}
                >
                  Test Broadcast
                </button>
              )}
              {(ttsStatus.state === 'degraded' || ttsStatus.state === 'stopped') &&
                (ttsStatus.provisionedVoices.length > 0 || (ttsStatus.customVoices?.length ?? 0) > 0) && (
                  <button type="button" className="btn-sheet" onClick={onRestartVoice}>
                    Restart Voice
                  </button>
                )}
              {ttsStatus.provisionedVoices.length > 0 && (
                <button
                  type="button"
                  className="btn-sheet btn-sheet-danger"
                  data-clear-voice-cache="true"
                  onClick={onClearVoiceCache}
                >
                  Clear Voice Cache
                </button>
              )}
              <LearnMoreButton label="Voice Guide" onClick={() => onOpenHelp('speech')} />
            </div>

            {ttsStatus.lastError && (
              <p key={ttsStatus.lastError.id} className="inline-error error-shake" role="alert">
                {ttsStatus.lastError.message} {ttsStatus.lastError.recoveryHint}
              </p>
            )}
          </section>

          {/* 3. Local Curator LLM (BYO .gguf) */}
          <section
            className={`settings-card ${llmDragOver ? 'settings-drop-active' : ''}`}
            aria-label="Your Curator LLM"
            onDragOver={(e) => {
              e.preventDefault();
              setLlmDragOver(true);
            }}
            onDragLeave={() => setLlmDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setLlmDragOver(false);
              const file = e.dataTransfer?.files?.[0];
              if (file) onImportModelFile(file);
            }}
          >
            <div className="settings-section-head">
              <h3 className="section-eyebrow">Your Curator LLM (.gguf)</h3>
              <span className="subtle-status">
                {directorStatus.modelReady ? 'Ready · 0 MB idle' : 'Local Fallback'}
              </span>
            </div>

            <p className="settings-hint">
              Drop any local instruction-tuned <code>.gguf</code> file here. SFM copies it into its
              managed models folder and exits the worker immediately after planning.
            </p>

            {directorStatus.copyProgress && (
              <p className="settings-hint">
                Copying {directorStatus.copyProgress.filename} ({directorStatus.copyProgress.percent}%)…
              </p>
            )}

            {directorStatus.installedModels.length > 0 && (
              <div className="installed-model-list">
                {directorStatus.installedModels.map((m) => {
                  const isActive = m.id === directorStatus.activeModelId;
                  return (
                    <div key={m.id} className={`installed-model-pill ${isActive ? 'active' : ''}`}>
                      <button
                        type="button"
                        className="installed-model-select installed-model-with-avatar"
                        onClick={() => onSelectModel(m.id)}
                      >
                        <span
                          className="glass-profile-avatar glass-profile-avatar-sm"
                          style={
                            {
                              '--gp-c1': m.orbPalette[0],
                              '--gp-c2': m.orbPalette[1],
                            } as React.CSSProperties
                          }
                          aria-hidden="true"
                        >
                          <img src={m.avatarUrl} alt="" width={30} height={30} decoding="async" />
                        </span>
                        <span className="installed-model-text">
                          <strong>{m.displayName}</strong>
                          <span>
                            {formatSizeShort(m.bytes)} ·{' '}
                            {m.wrapper === 'auto' ? 'Auto template' : m.wrapper}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn-sheet-sm btn-sheet-danger"
                        onClick={() => onRemoveModel(m.id)}
                      >
                        Remove
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="settings-btn-row">
              <button
                type="button"
                className="btn-sheet-primary"
                disabled={directorStatus.workerState === 'importing'}
                onClick={onImportModelDialog}
              >
                Import .gguf Model
              </button>
              <LearnMoreButton label="How to Choose" onClick={() => onOpenHelp('llm')} />
              <button
                type="button"
                className="btn-sheet"
                data-run-setup-again="true"
                onClick={onRunSetupAgain}
              >
                Run Setup Again
              </button>
            </div>

            {directorStatus.lastError && (
              <p key={directorStatus.lastError.id} className="inline-error error-shake" role="alert">
                {directorStatus.lastError.message} {directorStatus.lastError.recoveryHint}
              </p>
            )}
          </section>

          {/* 4. Music Library & Folders */}
          <section className="settings-card" aria-label="Music Library and Folders">
            <div className="settings-section-head">
              <h3 className="section-eyebrow">Music Library &amp; Folders</h3>
              {watchingRootCount > 0 && (
                <span className="subtle-status" data-watcher-active="true">
                  <span className="status-dot-live" aria-hidden="true" />
                  Auto-watching
                </span>
              )}
            </div>

            <div className="settings-btn-row">
              <button type="button" className="btn-sheet-primary" onClick={onAddFolders}>
                <FolderIcon size={14} />
                <span>Add Folders</span>
              </button>
              <button
                type="button"
                className="btn-sheet"
                disabled={scanProgress.status === 'scanning' || roots.length === 0}
                onClick={() => onRescan()}
              >
                {scanProgress.status === 'scanning' ? 'Scanning…' : 'Rescan'}
              </button>
              <button type="button" className="btn-sheet btn-sheet-danger" onClick={onResetIndex}>
                Reset
              </button>
            </div>

            {scanProgress.message && <p className="settings-hint">{scanProgress.message}</p>}

            {roots.length === 0 ? (
              <p className="settings-hint">No music folders selected yet.</p>
            ) : (
              <div className="folder-list">
                {roots.map((root) => (
                  <div key={root.id} className="folder-row">
                    <div className="list-item-main">
                      <div className="list-item-title">
                        {root.displayName}
                        {root.status !== 'active' ? ` (${root.status})` : ''}
                      </div>
                      <div className="list-item-sub" title={root.canonicalPath}>
                        {root.canonicalPath}
                      </div>
                    </div>
                    <div className="folder-row-actions">
                      {root.status !== 'active' ? (
                        <button
                          type="button"
                          className="btn-sheet-sm"
                          onClick={() => onRelocateRoot(root.id)}
                        >
                          Relocate
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn-sheet-sm"
                          onClick={() => onRescan(root.id)}
                        >
                          Scan
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-sheet-sm btn-sheet-danger"
                        onClick={() => onRemoveRoot(root.id)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 5. System & Diagnostics */}
          <details className="settings-disclosure">
            <summary className="settings-disclosure-summary">System &amp; Diagnostics</summary>
            <div className="diag-list" aria-label="Runtime diagnostics">
              <div className="diag-row">
                <span>Backdrop</span>
                <span data-diag-backdrop={backdropMetrics.mode}>
                  {backdropMetrics.mode === 'webgl'
                    ? `WebGL · ${backdropMetrics.fps} fps`
                    : `CSS (${backdropMetrics.fallbackReason})`}
                </span>
              </div>
              <div className="diag-row">
                <span>Playback</span>
                <span>
                  Deck {snapshot.playback.activeDeck} ·{' '}
                  {snapshot.playback.decks[snapshot.playback.activeDeck].state}
                </span>
              </div>
              <div className="diag-row">
                <span>Library</span>
                <span>
                  {trackCount} tracks · rev {libraryRevision}
                </span>
              </div>
              <div className="diag-row">
                <span>Speech Engine</span>
                <span data-diag-tts-state={ttsStatus.state}>
                  {ttsStatus.state} · {ttsStatus.sampleRate} Hz
                  {ttsStatus.rssMb > 0 ? ` · ${ttsStatus.rssMb} MB` : ''}
                  {ttsStatus.activeEngine === 'kokoro'
                    ? ` · torch=${ttsStatus.torchLoaded ? 'on' : 'off'}`
                    : ''}
                </span>
              </div>
              <div className="diag-row">
                <span>Last Speech</span>
                <span data-diag-speech-status={snapshot.lastSpeechStatus}>
                  {snapshot.lastSpeechStatus}
                </span>
              </div>
              <div className="diag-row">
                <span>Director Worker</span>
                <span data-diag-director-state={directorStatus.workerState}>
                  {directorStatus.workerState === 'idle'
                    ? 'idle (0 MB)'
                    : directorStatus.workerState}
                  {directorStatus.lastPlanMs !== null
                    ? ` · ${directorStatus.lastPlanMs} ms (${directorStatus.lastGpuBackend ?? 'fallback'})`
                    : ''}
                </span>
              </div>
              <div className="settings-btn-row" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="btn-sheet-sm"
                  data-test-mock-speech="true"
                  onClick={onTriggerMockSpeech}
                >
                  Preview Speech Captions
                </button>
              </div>
            </div>
          </details>
        </div>
      </aside>
    </>
  );
};
