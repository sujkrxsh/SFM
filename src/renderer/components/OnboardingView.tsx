import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CURATED_BANK_TARGET_COUNT,
  type BlockBankProgressEvent,
  type CuratedBlockRecord,
  type DirectorStatus,
} from '../../shared/director';
import type { TtsSidecarStatus } from '../../shared/ttsFrame';
import type { InitErrorReport, LibraryRoot, ScanProgress } from '../../shared/types';
import {
  DEFAULT_HOST_DISPLAY_NAME,
  DEFAULT_ORB_PALETTE,
  DEFAULT_VOICE_PROFILE_ID,
  filterVoiceProfiles,
  getVoiceProfileById,
  type AnyVoiceId,
  type CustomVoiceId,
  type VoiceEngineKind,
  type VoiceProfileId,
} from '../../shared/voices';
import { audioEngine } from '../audio/audioEngine';
import {
  buildCompletionNarration,
  buildMidGenerationNarration,
  buildScanSummaryNarration,
  buildStartNarration,
  computeStage3ProgressPercent,
  OnboardingNarrationSequencer,
} from '../onboarding/onboardingNarration';
import type { BackdropPalette } from '../visuals/palette';
import { AzelmaOrb } from './AzelmaOrb';
import type { HelpTabId } from './HelpModal';
import { FolderIcon } from './Icons';
import { SfmLogo } from './SfmLogo';
import {
  AvatarGroupHover,
  ConfettiBurst,
  LearnMoreButton,
  NumberPopIn,
  SuccessCheck,
  TextStateSwap,
  useTilt3D,
  type AvatarClusterItem,
} from './MicroInteractions';
import { VoicePresetPicker } from './VoicePresetPicker';

export type OnboardingStage = 1 | 2 | 3 | 4;
export type TtsProviderChoice = VoiceEngineKind | 'music-only';

interface OnboardingViewProps {
  busy: boolean;
  error: string | null;
  initErrors: InitErrorReport[];
  palette: BackdropPalette;
  roots: LibraryRoot[];
  trackCount: number;
  scanProgress: ScanProgress;
  ttsStatus: TtsSidecarStatus;
  directorStatus: DirectorStatus;
  selectedVoiceId: AnyVoiceId | null;
  previewingVoiceId: AnyVoiceId | null;
  onChooseFolders: () => Promise<boolean>;
  onImportModelDialog: () => Promise<void>;
  onImportModelFile: (file: File) => Promise<void>;
  onCancelModelImport: () => void;
  onSelectModel: (modelId: string) => Promise<void>;
  onRemoveModel: (modelId: string) => Promise<void>;
  onSelectVoice: (voiceId: AnyVoiceId) => Promise<void>;
  onProvisionVoice: (voiceId: VoiceProfileId) => Promise<void>;
  onPreviewVoice: (voiceId: AnyVoiceId) => Promise<void>;
  onBrowseVoiceFiles: () => Promise<void>;
  onImportVoiceFiles: (files: File[]) => Promise<void>;
  onRemoveCustomVoice: (voiceId: CustomVoiceId) => Promise<void>;
  onOpenHelp: (tab?: HelpTabId) => void;
  onFinishOnboarding: (firstBlock?: CuratedBlockRecord | null) => void;
}

function formatBytesMb(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

const ProviderTiltCard: React.FC<{
  providerId: TtsProviderChoice;
  title: string;
  badge: string;
  description: string;
  avatars?: readonly AvatarClusterItem[];
  extraCount?: number;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
}> = ({
  providerId,
  title,
  badge,
  description,
  avatars,
  extraCount = 0,
  selected,
  disabled = false,
  onSelect,
}) => {
  const cardRef = useRef<HTMLButtonElement | null>(null);
  useTilt3D(cardRef, 4.5);

  return (
    <button
      ref={cardRef}
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      data-tts-provider-card={providerId}
      className={`provider-choice-card card-stack-hover ${selected ? 'selected' : ''}`}
      onClick={onSelect}
    >
      <span className="card-stack-layer card-stack-back" aria-hidden="true" />
      <span className="provider-card-top">
        <span className="provider-card-title-row">
          <strong>{title}</strong>
          <span className="provider-card-badge">{badge}</span>
        </span>
        {selected && <SuccessCheck size={16} />}
      </span>
      <span className="provider-card-desc">{description}</span>
      {avatars && avatars.length > 0 && (
        <span className="provider-card-footer">
          <AvatarGroupHover avatars={avatars} extraCount={extraCount} />
          <span className="provider-card-hint">Choose voice in next step →</span>
        </span>
      )}
    </button>
  );
};

export const OnboardingView: React.FC<OnboardingViewProps> = ({
  busy,
  error,
  initErrors,
  palette,
  roots,
  trackCount,
  scanProgress,
  ttsStatus,
  directorStatus,
  selectedVoiceId,
  previewingVoiceId,
  onChooseFolders,
  onImportModelDialog,
  onImportModelFile,
  onCancelModelImport,
  onSelectModel,
  onRemoveModel,
  onSelectVoice,
  onProvisionVoice,
  onPreviewVoice,
  onBrowseVoiceFiles,
  onImportVoiceFiles,
  onRemoveCustomVoice,
  onOpenHelp,
  onFinishOnboarding,
}) => {
  const [stage, setStage] = useState<OnboardingStage>(1);
  const [providerChoice, setProviderChoice] = useState<TtsProviderChoice>('kokoro');
  const [llmDragActive, setLlmDragActive] = useState(false);
  const [localDropError, setLocalDropError] = useState<{
    title: string;
    message: string;
    hint?: string;
    key: number;
  } | null>(null);
  const [confettiKey, setConfettiKey] = useState(0);

  const [scanDone, setScanDone] = useState(false);
  const [blocksReady, setBlocksReady] = useState(0);
  const [curatedVibes, setCuratedVibes] = useState<string[]>([]);
  const [stage4Status, setStage4Status] = useState('Preparing your station…');
  const [stage4Error, setStage4Error] = useState<string | null>(null);
  const [stage4Complete, setStage4Complete] = useState(false);
  const [narrationMuted, setNarrationMuted] = useState(false);
  const [isNarrating, setIsNarrating] = useState(false);
  const [spokenLine, setSpokenLine] = useState<string | null>(null);

  const narratorRef = useRef<OnboardingNarrationSequencer | null>(null);
  const stage4StartedRef = useRef(false);
  const voiceReadyRef = useRef(ttsStatus.voiceReady);
  const prevProvisionCountRef = useRef(ttsStatus.provisionedVoices.length);
  voiceReadyRef.current = ttsStatus.voiceReady;

  // Trigger a celebratory confetti burst whenever a voice preset finishes provisioning
  useEffect(() => {
    if (ttsStatus.provisionedVoices.length > prevProvisionCountRef.current) {
      setConfettiKey((k) => k + 1);
    }
    prevProvisionCountRef.current = ttsStatus.provisionedVoices.length;
  }, [ttsStatus.provisionedVoices.length]);

  const kokoroAvatars = useMemo<AvatarClusterItem[]>(() => {
    return filterVoiceProfiles('all', 'kokoro')
      .slice(0, 4)
      .map((v) => ({
        id: v.id,
        name: v.displayName,
        avatarUrl: v.avatarUrl,
        palette: v.orbPalette,
      }));
  }, []);

  const pocketAvatars = useMemo<AvatarClusterItem[]>(() => {
    return filterVoiceProfiles('all', 'pocket')
      .slice(0, 4)
      .map((v) => ({
        id: v.id,
        name: v.displayName,
        avatarUrl: v.avatarUrl,
        palette: v.orbPalette,
      }));
  }, []);

  const defaultVoiceForProvider: VoiceProfileId =
    providerChoice === 'kokoro' ? 'kokoro:velvet_blend' : DEFAULT_VOICE_PROFILE_ID;
  const rawVoiceId = selectedVoiceId ?? ttsStatus.activeVoiceId;
  const candidatePreset = getVoiceProfileById(rawVoiceId);
  const candidateCustom =
    (ttsStatus.customVoices ?? []).find((v) => v.id === rawVoiceId) ?? null;
  const effectiveVoiceId: AnyVoiceId =
    candidateCustom
      ? candidateCustom.id
      : providerChoice !== 'music-only' && candidatePreset && candidatePreset.engine === providerChoice
        ? candidatePreset.id
        : defaultVoiceForProvider;
  const activePreset = getVoiceProfileById(effectiveVoiceId);
  const activeCustom =
    (ttsStatus.customVoices ?? []).find((v) => v.id === effectiveVoiceId) ?? null;
  const hostDisplayName =
    activeCustom?.displayName ?? activePreset?.displayName ?? DEFAULT_HOST_DISPLAY_NAME;
  const activeOrbPalette =
    activeCustom?.orbPalette ?? activePreset?.orbPalette ?? DEFAULT_ORB_PALETTE;
  const readVoiceAmplitude = useCallback(() => audioEngine.getVoiceAmplitude(), []);

  useEffect(() => {
    const seq = new OnboardingNarrationSequencer({
      isVoiceReady: () => voiceReadyRef.current,
      synthesizeTts: (reqId, phrases) => window.sfm.tts.synthesize(reqId, phrases),
      playVoice: (payload, cbs) => audioEngine.playVoicePreview(payload, cbs),
      stopVoice: () => audioEngine.stopVoicePreview(),
      onSpeakingChange: (speaking, line) => {
        setIsNarrating(speaking);
        setSpokenLine(line);
      },
    });
    narratorRef.current = seq;
    return () => {
      seq.dispose();
      narratorRef.current = null;
    };
  }, []);

  useEffect(() => {
    narratorRef.current?.setMuted(narrationMuted);
  }, [narrationMuted]);

  const handleLlmDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setLlmDragActive(false);
    setLocalDropError(null);

    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) {
      setLocalDropError({
        title: 'No file detected',
        message: 'Drag a local .gguf file from File Explorer into this box, or use Browse.',
        key: Date.now(),
      });
      return;
    }
    try {
      await onImportModelFile(files[0]);
      setConfettiKey((k) => k + 1);
    } catch (err: unknown) {
      setLocalDropError({
        title: 'Could not import LLM model',
        message: err instanceof Error ? err.message : 'Model import failed.',
        hint: 'Ensure the dropped file is a complete .gguf instruction model.',
        key: Date.now(),
      });
    }
  };

  const startLaunchPipeline = useCallback(async () => {
    if (stage4StartedRef.current) return;
    stage4StartedRef.current = true;
    setStage4Error(null);
    setScanDone(false);
    setBlocksReady(0);
    setCuratedVibes([]);
    setStage4Complete(false);
    setStage4Status('Scanning your music folders…');

    const narrator = narratorRef.current;
    if (ttsStatus.voiceReady) {
      void narrator?.speakBeat(buildStartNarration(hostDisplayName));
    }

    let unsubBank: (() => void) | null = null;
    try {
      const scanRes = await window.sfm.library.scan();
      setScanDone(true);

      const [ovRes, albRes] = await Promise.all([
        window.sfm.library.getOverview(),
        window.sfm.library.listAlbums('', 30, 0),
      ]);
      const foundTracks = ovRes.ok ? ovRes.data.trackCount : trackCount;
      const topAlbums = albRes.ok ? albRes.data.map((a) => a.albumTitle).slice(0, 3) : [];
      const topArtists = albRes.ok
        ? Array.from(new Set(albRes.data.map((a) => a.artist))).slice(0, 3)
        : [];

      if (ttsStatus.voiceReady) {
        void narrator?.speakBeat(buildScanSummaryNarration(foundTracks, topArtists, topAlbums));
      }

      if (!scanRes.ok) {
        setStage4Error(`Library scan notice: ${scanRes.error.message}`);
      }

      const vibesSeen: string[] = [];
      let midBeatSpoken = false;
      const bankReqId = `onboard-bank-${Date.now()}`;

      unsubBank = window.sfm.events.onBlockBankProgress((ev: BlockBankProgressEvent) => {
        if (ev.requestId !== bankReqId) return;
        setBlocksReady(ev.readyCount);
        if (ev.blockVibe && !vibesSeen.includes(ev.blockVibe)) {
          vibesSeen.push(ev.blockVibe);
          setCuratedVibes([...vibesSeen]);
        }
        if (ev.message) setStage4Status(ev.message);

        if (!midBeatSpoken && ev.readyCount >= 2 && ttsStatus.voiceReady) {
          midBeatSpoken = true;
          void narrator?.speakBeat(buildMidGenerationNarration(vibesSeen));
        }
      });

      setStage4Status(
        directorStatus.modelReady
          ? `Curating ${CURATED_BANK_TARGET_COUNT} radio sets with your local LLM…`
          : `Building ${CURATED_BANK_TARGET_COUNT} local radio sets…`,
      );

      const bankRes = await window.sfm.director.generateBank({
        requestId: bankReqId,
        targetCount: CURATED_BANK_TARGET_COUNT,
        libraryRevision: ovRes.ok ? ovRes.data.libraryRevision : undefined,
        background: false,
      });

      if (bankRes.ok) {
        setBlocksReady(bankRes.data.readyCount);
        const finalVibes = bankRes.data.blocks.map((b) => b.blockVibe);
        if (finalVibes.length > 0) setCuratedVibes(finalVibes);
        setStage4Complete(true);
        setConfettiKey((k) => k + 1);
        setStage4Status('Your SFM station is ready.');

        if (ttsStatus.voiceReady) {
          await narrator?.speakBeat(buildCompletionNarration(finalVibes[0] ?? null), { force: true });
        }

        const popRes = await window.sfm.director.popBankBlock({
          libraryRevision: bankRes.data.libraryRevision,
        });
        onFinishOnboarding(popRes.ok ? popRes.data : null);
      } else {
        setStage4Error(
          `Set curation hit an issue (${bankRes.error.message}). You can still enter SFM immediately in Music-Only mode.`,
        );
        setStage4Complete(true);
      }
    } catch (err: unknown) {
      setStage4Error(
        err instanceof Error
          ? `Initiation notice: ${err.message}. Playback still works normally.`
          : 'Initiation encountered an error. You can still enter SFM and play your music.',
      );
      setStage4Complete(true);
    } finally {
      unsubBank?.();
    }
  }, [
    directorStatus.modelReady,
    hostDisplayName,
    onFinishOnboarding,
    trackCount,
    ttsStatus.voiceReady,
  ]);

  const handleEnterLaunch = () => {
    setStage(4);
    stage4StartedRef.current = false;
    void startLaunchPipeline();
  };

  const handleContinueFromStage2 = () => {
    if (providerChoice === 'music-only') {
      handleEnterLaunch();
      return;
    }
    setStage(3);
  };

  const progressPct = computeStage3ProgressPercent({
    scanDone,
    scanSeen: scanProgress.filesSeen,
    scanProcessed: scanProgress.filesAdded + scanProgress.filesChanged + scanProgress.filesSkipped,
    blocksReady,
    targetBlocks: CURATED_BANK_TARGET_COUNT,
    completed: stage4Complete,
  });

  const activeDirectorError = directorStatus.lastError;
  const activeTtsError = ttsStatus.lastError;
  const isCopyingLlm = directorStatus.workerState === 'importing' || Boolean(directorStatus.copyProgress);
  const isProvisioningVoice = ttsStatus.state === 'provisioning';
  const stage3OrbState = previewingVoiceId
    ? 'speaking'
    : isProvisioningVoice
      ? 'planning'
      : 'idle';

  const errorBannerKey =
    localDropError?.key ??
    activeDirectorError?.id ??
    activeTtsError?.id ??
    error ??
    'none';

  return (
    <section
      className="onboarding-shell"
      aria-label="Welcome to SFM"
      data-onboarding="true"
      data-onboarding-stage={stage}
    >
      <div className="onboarding-card onboarding-card-wide">
        <div className="onboarding-confetti-anchor">
          <ConfettiBurst triggerKey={confettiKey} />
        </div>

        <div className="onboarding-brand-row">
          <SfmLogo size={20} />
          <span translate="no">SFM</span>
        </div>

        <div className="onboarding-stepper" aria-label={`Setup step ${stage} of 4`}>
          {([1, 2, 3, 4] as const).map((s) => (
            <span
              key={s}
              className={`stepper-pill ${stage === s ? 'active' : stage > s ? 'done' : ''}`}
            >
              {s === 1
                ? '1 · Music'
                : s === 2
                  ? '2 · Engine & AI'
                  : s === 3
                    ? '3 · Choose Voice'
                    : '4 · Launch'}
            </span>
          ))}
        </div>

        {/* STAGE 1: Music Library Folders */}
        {stage === 1 && (
          <div className="onboarding-stage view-enter">
            <AzelmaOrb
              size="hero"
              state="idle"
              palette={palette}
              voicePalette={activeOrbPalette}
              useVoicePaletteOnly
              hostDisplayName={hostDisplayName}
              voiceReady={ttsStatus.voiceReady}
              interactive={false}
              showCaption={false}
              getVoiceAmplitude={readVoiceAmplitude}
            />

            <h1 className="onboarding-title text-reveal-line">Welcome to SFM</h1>
            <p className="onboarding-copy">
              A private, local-first desktop radio player. Select your music folders — SFM reads
              your library in place without modifying or uploading any files.
            </p>

            <div className="onboarding-folder-box">
              <button
                type="button"
                className="btn-apple-primary"
                disabled={busy}
                data-onboard-choose-folders="true"
                onClick={() => void onChooseFolders()}
              >
                <FolderIcon size={16} />
                <TextStateSwap
                  text={roots.length > 0 ? 'Add Another Folder' : 'Choose Music Folders'}
                />
              </button>

              {roots.length > 0 && (
                <ul className="onboarding-root-list" aria-label="Selected music folders">
                  {roots.map((r) => (
                    <li key={r.id} className="onboarding-root-item stagger-row">
                      <strong>{r.displayName}</strong>
                      <span title={r.canonicalPath}>{r.canonicalPath}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {error && (
              <p key={error} className="inline-error error-shake" role="alert">
                {error}
              </p>
            )}

            <div className="onboarding-footer-row">
              <LearnMoreButton label="Privacy & Help" onClick={() => onOpenHelp('storage')} />
              <button
                type="button"
                className="btn-apple-primary"
                disabled={roots.length === 0 || busy}
                data-onboard-next="stage2"
                onClick={() => setStage(2)}
              >
                Next: Speech Engine &amp; AI
              </button>
            </div>
          </div>
        )}

        {/* STAGE 2: Choose TTS Provider (NO individual voice list yet) + BYO Curator LLM (.gguf) */}
        {stage === 2 && (
          <div className="onboarding-stage onboarding-stage-compact view-enter">
            <h1 className="onboarding-title text-reveal-line">Choose Speech Engine &amp; AI Brain</h1>
            <p className="onboarding-copy">
              Select your preferred local speech engine first — you&apos;ll pick your female or male
              host voice in the next step. Optionally drop your own <code>.gguf</code> curator LLM.
            </p>

            <div className="byo-drop-grid onboarding-split-grid">
              {/* Panel 1: TTS Provider Selection ONLY */}
              <div className="model-dropzone provider-picker-panel" data-panel="tts-providers">
                <div className="dropzone-head">
                  <h3>1. Speech Provider</h3>
                  <span className="dropzone-badge">
                    <TextStateSwap
                      text={
                        providerChoice === 'kokoro'
                          ? 'Kokoro-82M · 14 Voices'
                          : providerChoice === 'pocket'
                            ? 'Pocket TTS · 8 Voices'
                            : 'Music-Only Mode'
                      }
                    />
                  </span>
                </div>

                <div className="provider-cards-stack" role="radiogroup" aria-label="Speech engine provider">
                  <ProviderTiltCard
                    providerId="kokoro"
                    title="Kokoro-82M ONNX"
                    badge="14 Voices · Low RAM"
                    description="Apache-2.0 CPU-friendly engine with Velvet & Midnight FM blends. Never loads PyTorch."
                    avatars={kokoroAvatars}
                    extraCount={10}
                    selected={providerChoice === 'kokoro'}
                    disabled={ttsStatus.kokoroAvailable === false}
                    onSelect={() => setProviderChoice('kokoro')}
                  />

                  <ProviderTiltCard
                    providerId="pocket"
                    title="Pocket TTS"
                    badge="8 Voices · Expressive"
                    description="Warm 24 kHz studio voice synthesis with Calm (0.66) and Expressive (0.78) pacing."
                    avatars={pocketAvatars}
                    extraCount={4}
                    selected={providerChoice === 'pocket'}
                    onSelect={() => setProviderChoice('pocket')}
                  />

                  <ProviderTiltCard
                    providerId="music-only"
                    title="Music-Only (No Host Voice)"
                    badge="0 MB Sidecar"
                    description="Pure Albums & Tracks desktop player with synced lyrics and on-screen captions."
                    selected={providerChoice === 'music-only'}
                    onSelect={() => setProviderChoice('music-only')}
                  />
                </div>

                <div className="dropzone-actions">
                  <LearnMoreButton label="Compare Speech Engines" onClick={() => onOpenHelp('speech')} />
                </div>
              </div>

              {/* Panel 2: BYO Local LLM (.gguf) Drag-and-Drop */}
              <div
                className={`model-dropzone ${llmDragActive ? 'drag-active' : ''} ${directorStatus.modelReady ? 'installed' : ''}`}
                data-dropzone="llm"
                onDragOver={(e) => {
                  e.preventDefault();
                  setLlmDragActive(true);
                }}
                onDragLeave={() => setLlmDragActive(false)}
                onDrop={(e) => void handleLlmDrop(e)}
              >
                <div className="dropzone-head">
                  <h3>2. Curator LLM</h3>
                  <span className={`dropzone-badge ${directorStatus.modelReady ? 'ready' : ''}`}>
                    {directorStatus.modelReady ? (
                      <>
                        <SuccessCheck size={12} /> Copied &amp; Ready
                      </>
                    ) : (
                      'Optional · .gguf'
                    )}
                  </span>
                </div>
                <p className="dropzone-desc">
                  Drag &amp; drop any instruction-tuned <code>.gguf</code> model (Gemma, Qwen,
                  Llama, Mistral). SFM copies it locally and releases VRAM to <strong>0 MB</strong>{' '}
                  when idle.
                </p>

                {isCopyingLlm && directorStatus.copyProgress && (
                  <div className="copy-progress-box" aria-live="polite">
                    <div className="copy-progress-row">
                      <span className="shimmer-text">
                        {directorStatus.copyProgress.phase === 'verifying'
                          ? 'Verifying checksum…'
                          : `Copying ${directorStatus.copyProgress.filename}`}
                      </span>
                      <strong>
                        <NumberPopIn value={`${directorStatus.copyProgress.percent}%`} />
                      </strong>
                    </div>
                    <div className="onboard-progress-track">
                      <div
                        className="onboard-progress-fill"
                        style={{ width: `${directorStatus.copyProgress.percent}%` }}
                      />
                    </div>
                    <button
                      type="button"
                      className="btn-sheet-sm"
                      onClick={onCancelModelImport}
                    >
                      Cancel Copy
                    </button>
                  </div>
                )}

                {directorStatus.installedModels.length > 0 && (
                  <div className="installed-model-list">
                    {directorStatus.installedModels.map((m) => {
                      const active = m.id === directorStatus.activeModelId;
                      return (
                        <div key={m.id} className={`installed-model-pill ${active ? 'active' : ''}`}>
                          <button
                            type="button"
                            className="installed-model-select installed-model-with-avatar"
                            onClick={() => void onSelectModel(m.id)}
                          >
                            <span
                              className="glass-profile-avatar"
                              style={
                                {
                                  '--gp-c1': m.orbPalette[0],
                                  '--gp-c2': m.orbPalette[1],
                                } as React.CSSProperties
                              }
                              aria-hidden="true"
                            >
                              <img src={m.avatarUrl} alt="" width={34} height={34} decoding="async" />
                            </span>
                            <span className="installed-model-text">
                              <strong>{m.displayName}</strong>
                              <span>
                                {formatBytesMb(m.bytes)} ·{' '}
                                {m.wrapper === 'auto' ? 'Auto template' : m.wrapper}
                              </span>
                            </span>
                          </button>
                          <button
                            type="button"
                            className="btn-sheet-sm btn-sheet-danger"
                            aria-label={`Remove ${m.displayName}`}
                            onClick={() => void onRemoveModel(m.id)}
                          >
                            Remove
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="dropzone-actions">
                  <button
                    type="button"
                    className="btn-sheet-primary"
                    disabled={isCopyingLlm}
                    data-browse-llm="true"
                    onClick={() => void onImportModelDialog()}
                  >
                    {directorStatus.modelReady ? 'Add Another .gguf' : 'Browse .gguf File'}
                  </button>
                  <LearnMoreButton
                    label="LLM Guide"
                    dataAttr="data-onboard-open-help"
                    onClick={() => onOpenHelp('llm')}
                  />
                </div>
              </div>
            </div>

            {(localDropError || activeDirectorError || activeTtsError || error) && (
              <div
                key={String(errorBannerKey)}
                className="init-error-card error-shake"
                role="alert"
                data-init-error="true"
              >
                <div className="init-error-main">
                  <strong>
                    {localDropError?.title ??
                      activeDirectorError?.title ??
                      activeTtsError?.title ??
                      'Setup Notice'}
                  </strong>
                  <p>
                    {localDropError?.message ??
                      activeDirectorError?.message ??
                      activeTtsError?.message ??
                      error}
                  </p>
                  {(localDropError?.hint ??
                    activeDirectorError?.recoveryHint ??
                    activeTtsError?.recoveryHint) && (
                    <p className="init-error-hint">
                      {localDropError?.hint ??
                        activeDirectorError?.recoveryHint ??
                        activeTtsError?.recoveryHint}
                    </p>
                  )}
                </div>
                <div className="init-error-actions">
                  <button
                    type="button"
                    className="btn-sheet-sm"
                    onClick={() => onOpenHelp('troubleshooting')}
                  >
                    Troubleshoot
                  </button>
                  <button
                    type="button"
                    className="btn-sheet-sm"
                    onClick={() => setLocalDropError(null)}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            <div className="onboarding-footer-row">
              <button type="button" className="btn-sheet" onClick={() => setStage(1)}>
                Back
              </button>
              <div className="onboarding-footer-right">
                <button
                  type="button"
                  className="btn-sheet"
                  disabled={isCopyingLlm}
                  data-onboard-skip-models="true"
                  onClick={handleEnterLaunch}
                >
                  Skip (Music-Only Mode)
                </button>
                <button
                  type="button"
                  className="btn-apple-primary"
                  disabled={isCopyingLlm}
                  data-onboard-next="stage3"
                  onClick={handleContinueFromStage2}
                >
                  <TextStateSwap
                    text={
                      providerChoice === 'music-only'
                        ? 'Launch Music-Only Mode'
                        : 'Next: Choose Voice'
                    }
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* STAGE 3: Choose Voice Strictly for the Selected TTS Provider */}
        {stage === 3 && providerChoice !== 'music-only' && (
          <div className="onboarding-stage onboarding-stage-compact view-enter">
            <div className="onboarding-stage2-orb-row">
              <AzelmaOrb
                size="stage"
                state={stage3OrbState}
                palette={palette}
                voicePalette={activeOrbPalette}
                useVoicePaletteOnly
                hostDisplayName={hostDisplayName}
                voiceReady={ttsStatus.voiceReady}
                interactive={false}
                showCaption={false}
                getVoiceAmplitude={readVoiceAmplitude}
              />
              <div className="onboarding-stage2-heading">
                <h1 className="onboarding-title text-reveal-line">
                  Choose Your {providerChoice === 'kokoro' ? 'Kokoro-82M' : 'Pocket TTS'} Host
                </h1>
                <p className="onboarding-copy">
                  {providerChoice === 'kokoro'
                    ? 'Click Setup on any voice once to download the offline Kokoro-82M pack — unlocking all 14 female & male voices immediately.'
                    : 'Click Setup on any Pocket TTS preset to cache it locally, then tap Preview to hear it live through the Orb.'}
                </p>
              </div>
            </div>

            <div className="model-dropzone voice-picker-panel voice-picker-full" data-panel="voice-roster">
              <div className="dropzone-head">
                <h3>{providerChoice === 'kokoro' ? 'Kokoro-82M Voices' : 'Pocket TTS Voices'}</h3>
                <span className={`dropzone-badge ${ttsStatus.voiceReady ? 'ready' : ''}`}>
                  {ttsStatus.voiceReady ? (
                    <>
                      <SuccessCheck size={12} /> {hostDisplayName} · Ready
                    </>
                  ) : isProvisioningVoice ? (
                    <span className="shimmer-text">Setting up…</span>
                  ) : providerChoice === 'kokoro' ? (
                    '14 Curated Voices'
                  ) : (
                    '8 Curated Voices'
                  )}
                </span>
              </div>

              <VoicePresetPicker
                selectedVoiceId={effectiveVoiceId}
                provisionedVoices={ttsStatus.provisionedVoices}
                customVoices={ttsStatus.customVoices ?? []}
                provisioningVoiceId={ttsStatus.provisioningVoiceId}
                downloadProgress={ttsStatus.downloadProgress}
                previewingVoiceId={previewingVoiceId}
                kokoroAvailable={ttsStatus.kokoroAvailable}
                engineFilter={providerChoice}
                layout="grid"
                onSelectVoice={(id) => void onSelectVoice(id)}
                onProvisionVoice={(id) => void onProvisionVoice(id)}
                onPreviewVoice={(id) => void onPreviewVoice(id)}
                onBrowseVoiceFiles={() => void onBrowseVoiceFiles()}
                onImportVoiceFiles={(files) => void onImportVoiceFiles(files)}
                onRemoveCustomVoice={(id) => void onRemoveCustomVoice(id)}
              />

              {ttsStatus.message && (
                <p
                  className={`dropzone-status-note ${isProvisioningVoice ? 'shimmer-text' : ''}`}
                  aria-live="polite"
                >
                  {ttsStatus.message}
                </p>
              )}
            </div>

            {activeTtsError && (
              <div
                key={activeTtsError.id}
                className="init-error-card error-shake"
                role="alert"
                data-init-error="true"
              >
                <div className="init-error-main">
                  <strong>{activeTtsError.title}</strong>
                  <p>{activeTtsError.message}</p>
                  {activeTtsError.recoveryHint && (
                    <p className="init-error-hint">{activeTtsError.recoveryHint}</p>
                  )}
                </div>
                <div className="init-error-actions">
                  <button
                    type="button"
                    className="btn-sheet-sm"
                    onClick={() => onOpenHelp('troubleshooting')}
                  >
                    Troubleshoot
                  </button>
                </div>
              </div>
            )}

            <div className="onboarding-footer-row">
              <button
                type="button"
                className="btn-sheet"
                disabled={isProvisioningVoice}
                onClick={() => setStage(2)}
              >
                Change Provider
              </button>
              <div className="onboarding-footer-right">
                <button
                  type="button"
                  className="btn-sheet"
                  disabled={isProvisioningVoice}
                  onClick={handleEnterLaunch}
                >
                  Skip Voice
                </button>
                <button
                  type="button"
                  className="btn-apple-primary"
                  disabled={isProvisioningVoice}
                  data-onboard-start-station="true"
                  onClick={handleEnterLaunch}
                >
                  Build My Station
                </button>
              </div>
            </div>
          </div>
        )}

        {/* STAGE 4: Scan, Curate Initial Sets & Resilient Launch */}
        {stage === 4 && (
          <div className="onboarding-stage view-enter">
            <AzelmaOrb
              size="hero"
              state={isNarrating ? 'speaking' : 'planning'}
              palette={palette}
              voicePalette={activeOrbPalette}
              useVoicePaletteOnly
              hostDisplayName={hostDisplayName}
              voiceReady={ttsStatus.voiceReady}
              interactive={false}
              showCaption={false}
              getVoiceAmplitude={readVoiceAmplitude}
            />

            <h1 className="onboarding-title text-reveal-line">
              {stage4Complete ? 'Your SFM Station Is Ready' : 'Preparing Your SFM Station'}
            </h1>
            <p
              className={`onboarding-status-line ${!stage4Complete ? 'shimmer-text' : ''}`}
              aria-live="polite"
            >
              {spokenLine ?? stage4Status}
            </p>

            <div className="onboard-progress-wrap">
              <div className="onboard-progress-track">
                <div className="onboard-progress-fill" style={{ width: `${progressPct}%` }} />
              </div>
              <div className="onboard-progress-meta">
                <span>
                  {scanDone ? (
                    <>
                      Sets ready: <NumberPopIn value={blocksReady} /> / {CURATED_BANK_TARGET_COUNT}
                    </>
                  ) : (
                    <>
                      Scanned <NumberPopIn value={scanProgress.filesSeen} /> files…
                    </>
                  )}
                </span>
                <NumberPopIn value={`${progressPct}%`} />
              </div>
            </div>

            {curatedVibes.length > 0 && (
              <div className="onboard-vibe-chips" aria-label="Curated sets locked in">
                {curatedVibes.map((v) => (
                  <span key={v} className="onboard-vibe-chip">
                    <SuccessCheck size={12} />
                    <span>{v}</span>
                  </span>
                ))}
              </div>
            )}

            {(stage4Error || initErrors.length > 0) && (
              <div className="init-error-card error-shake" role="alert">
                <div className="init-error-main">
                  <strong>{initErrors[0]?.title ?? 'Initiation Notice'}</strong>
                  <p>{stage4Error ?? initErrors[0]?.message}</p>
                  {initErrors[0]?.recoveryHint && (
                    <p className="init-error-hint">{initErrors[0].recoveryHint}</p>
                  )}
                </div>
                <div className="init-error-actions">
                  <button type="button" className="btn-sheet-sm" onClick={() => setStage(2)}>
                    Change Engine / LLM
                  </button>
                  <button
                    type="button"
                    className="btn-sheet-sm"
                    onClick={() => onOpenHelp('troubleshooting')}
                  >
                    Help
                  </button>
                </div>
              </div>
            )}

            <div className="onboarding-footer-row">
              {ttsStatus.voiceReady ? (
                <button
                  type="button"
                  className="btn-sheet"
                  onClick={() => setNarrationMuted((m) => !m)}
                >
                  <TextStateSwap text={narrationMuted ? 'Unmute Host' : 'Mute Host'} />
                </button>
              ) : (
                <span className="subtle-status">Music-Only / Captions ready</span>
              )}

              <button
                type="button"
                className="btn-apple-primary"
                data-onboard-enter-now="true"
                onClick={() => {
                  narratorRef.current?.stop();
                  onFinishOnboarding(null);
                }}
              >
                Enter SFM Now
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
