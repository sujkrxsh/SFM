import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  filterVoiceProfiles,
  type AnyVoiceId,
  type CustomVoiceId,
  type CustomVoiceProfile,
  type VoiceDownloadProgress,
  type VoiceEngineKind,
  type VoiceGenderFilter,
  type VoiceProfileId,
} from '../../shared/voices';
import { SuccessCheck, TextStateSwap } from './MicroInteractions';

interface VoicePresetPickerProps {
  selectedVoiceId: AnyVoiceId | null;
  provisionedVoices: readonly VoiceProfileId[];
  customVoices?: readonly CustomVoiceProfile[];
  provisioningVoiceId?: VoiceProfileId | null;
  downloadProgress?: VoiceDownloadProgress | null;
  previewingVoiceId: AnyVoiceId | null;
  kokoroAvailable?: boolean;
  engineFilter?: VoiceEngineKind;
  layout?: 'grid' | 'list';
  onSelectVoice: (voiceId: AnyVoiceId) => void;
  onProvisionVoice: (voiceId: VoiceProfileId) => void;
  onPreviewVoice: (voiceId: AnyVoiceId) => void;
  onBrowseVoiceFiles?: () => void;
  onImportVoiceFiles?: (files: File[]) => void;
  onRemoveCustomVoice?: (voiceId: CustomVoiceId) => void;
}

const GENDER_TABS: ReadonlyArray<{ id: VoiceGenderFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'female', label: 'Female' },
  { id: 'male', label: 'Male' },
  { id: 'custom', label: 'Custom' },
];

function formatMbShort(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  return `${Math.max(0.1, bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Curated local radio host picker (22 downloadable Female & Male voices + user-imported Custom voices)
 * with a sliding-pill All | Female | Male | Custom filter, live upstream download progress,
 * compact custom voice dropzone/import bar, and 1-click Preview / Setup / Delete.
 */
export const VoicePresetPicker: React.FC<VoicePresetPickerProps> = ({
  selectedVoiceId,
  provisionedVoices,
  customVoices = [],
  provisioningVoiceId = null,
  downloadProgress = null,
  previewingVoiceId,
  kokoroAvailable = true,
  engineFilter,
  layout = 'grid',
  onSelectVoice,
  onProvisionVoice,
  onPreviewVoice,
  onBrowseVoiceFiles,
  onImportVoiceFiles,
  onRemoveCustomVoice,
}) => {
  const [genderFilter, setGenderFilter] = useState<VoiceGenderFilter>('all');
  const [voiceDragOver, setVoiceDragOver] = useState(false);
  const filterRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Record<VoiceGenderFilter, HTMLButtonElement | null>>({
    all: null,
    female: null,
    male: null,
    custom: null,
  });
  const [pillRect, setPillRect] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const btn = tabRefs.current[genderFilter];
      if (!btn) return;
      setPillRect({ left: btn.offsetLeft, width: btn.offsetWidth });
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (ro && filterRef.current) ro.observe(filterRef.current);
    return () => ro?.disconnect();
  }, [genderFilter, customVoices.length]);

  const provisionedSet = useMemo(() => new Set<string>(provisionedVoices), [provisionedVoices]);
  const allForEngine = useMemo(() => filterVoiceProfiles('all', engineFilter), [engineFilter]);
  const femaleCount = useMemo(
    () => allForEngine.filter((v) => v.gender === 'female').length,
    [allForEngine],
  );
  const maleCount = useMemo(
    () => allForEngine.filter((v) => v.gender === 'male').length,
    [allForEngine],
  );
  const visibleCurated = useMemo(
    () => filterVoiceProfiles(genderFilter, engineFilter),
    [genderFilter, engineFilter],
  );
  const visibleCustom = useMemo(() => {
    if (genderFilter === 'female' || genderFilter === 'male') return [];
    return customVoices;
  }, [genderFilter, customVoices]);

  const isBusyProvisioning = provisioningVoiceId !== null;
  const showImportBar = Boolean(onBrowseVoiceFiles || onImportVoiceFiles);

  return (
    <div className={`voice-preset-picker layout-${layout}`} data-voice-picker="true">
      <div
        ref={filterRef}
        className="gender-filter-bar"
        role="tablist"
        aria-label="Filter host voices"
        data-gender-filter-bar="true"
      >
        {pillRect && (
          <span
            className="gender-filter-pill"
            aria-hidden="true"
            style={{
              width: `${pillRect.width}px`,
              transform: `translate3d(${pillRect.left}px, 0, 0)`,
            }}
          />
        )}
        {GENDER_TABS.map((tab) => {
          const active = genderFilter === tab.id;
          const count =
            tab.id === 'all'
              ? allForEngine.length + customVoices.length
              : tab.id === 'female'
                ? femaleCount
                : tab.id === 'male'
                  ? maleCount
                  : customVoices.length;
          return (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[tab.id] = el;
              }}
              type="button"
              role="tab"
              aria-selected={active}
              data-gender-filter={tab.id}
              className={`gender-filter-btn ${active ? 'active' : ''}`}
              onClick={() => setGenderFilter(tab.id)}
            >
              <span>{tab.label}</span>
              <span className="gender-filter-count">{count}</span>
            </button>
          );
        })}
      </div>

      {downloadProgress && (
        <div className="copy-progress-box voice-dl-progress" aria-live="polite">
          <div className="copy-progress-row">
            <span className="shimmer-text">
              {downloadProgress.phase === 'verifying'
                ? `Verifying ${downloadProgress.filename}…`
                : `Downloading ${downloadProgress.filename}…`}
            </span>
            <strong>
              {downloadProgress.totalBytes > 0
                ? `${downloadProgress.percent}%`
                : formatMbShort(downloadProgress.receivedBytes)}
            </strong>
          </div>
          <div className="onboard-progress-track">
            <div
              className="onboard-progress-fill"
              style={{ width: `${Math.max(4, downloadProgress.percent)}%` }}
            />
          </div>
        </div>
      )}

      {showImportBar && (
        <div
          className={`custom-voice-import-bar ${voiceDragOver ? 'drag-active' : ''}`}
          data-custom-voice-dropzone="true"
          onDragOver={(e) => {
            e.preventDefault();
            setVoiceDragOver(true);
          }}
          onDragLeave={() => setVoiceDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setVoiceDragOver(false);
            const dropped = Array.from(e.dataTransfer?.files ?? []);
            if (dropped.length > 0) {
              onImportVoiceFiles?.(dropped);
            }
          }}
        >
          <span className="custom-voice-import-copy">
            Drop or import your own voice (<code>.wav</code>, <code>.safetensors</code>,{' '}
            <code>.zip</code>, or Kokoro <code>.onnx</code> + <code>.bin</code>)
          </span>
          {onBrowseVoiceFiles && (
            <button
              type="button"
              className="btn-sheet-sm"
              data-browse-custom-voice="true"
              onClick={onBrowseVoiceFiles}
            >
              Import Voice
            </button>
          )}
        </div>
      )}

      <div
        className={layout === 'grid' ? 'onboarding-voice-grid' : 'settings-voice-scroll'}
        role="list"
        aria-label="Host voices"
      >
        {visibleCustom.map((cv, idx) => {
          const isSelected = selectedVoiceId === cv.id;
          const isPreviewing = previewingVoiceId === cv.id;
          return (
            <div
              key={cv.id}
              role="listitem"
              data-voice-card={cv.id}
              data-voice-custom="true"
              data-voice-engine={cv.engine}
              className={`voice-profile-card stagger-row provisioned ${isSelected ? 'selected' : ''}`}
              style={{ '--row-idx': Math.min(idx, 10) } as React.CSSProperties}
            >
              <button
                type="button"
                className="voice-profile-select"
                aria-pressed={isSelected}
                onClick={() => onSelectVoice(cv.id)}
              >
                <span
                  className="voice-glass-avatar"
                  style={
                    {
                      '--vc-c1': cv.orbPalette[0],
                      '--vc-c2': cv.orbPalette[1],
                    } as React.CSSProperties
                  }
                  aria-hidden="true"
                >
                  <img
                    src={cv.avatarUrl}
                    alt=""
                    width={layout === 'grid' ? 40 : 32}
                    height={layout === 'grid' ? 40 : 32}
                    decoding="async"
                  />
                </span>
                <span className="voice-profile-meta">
                  <span className="voice-profile-head">
                    <span className="voice-profile-name">{cv.displayName}</span>
                    <span className={`voice-engine-pill engine-${cv.engine}`}>
                      Custom · {cv.format === 'kokoro_pack' ? 'Kokoro' : cv.format.toUpperCase()}
                    </span>
                  </span>
                  <span className="voice-profile-sub">
                    Local imported voice · {formatMbShort(cv.bytes)}
                  </span>
                </span>
              </button>

              <div className="voice-card-actions">
                <button
                  type="button"
                  className={`voice-preview-chip ${isPreviewing ? 'active' : ''}`}
                  disabled={isPreviewing || isBusyProvisioning}
                  data-voice-preview={cv.id}
                  onClick={() => onPreviewVoice(cv.id)}
                >
                  <SuccessCheck size={13} />
                  <TextStateSwap text={isPreviewing ? 'Playing…' : 'Preview'} />
                </button>
                {onRemoveCustomVoice && (
                  <button
                    type="button"
                    className="btn-sheet-sm btn-sheet-danger"
                    aria-label={`Remove custom voice ${cv.displayName}`}
                    data-voice-remove={cv.id}
                    onClick={() => onRemoveCustomVoice(cv.id)}
                  >
                    Delete
                  </button>
                )}
              </div>
            </div>
          );
        })}

        {genderFilter === 'custom' && visibleCustom.length === 0 && (
          <p className="settings-hint custom-voice-empty">
            No custom voices imported yet. Drop a <code>.wav</code> clip, <code>.safetensors</code>{' '}
            state, or <code>.zip</code> voice pack above.
          </p>
        )}

        {visibleCurated.map((profile, idx) => {
          const isSelected = selectedVoiceId === profile.id;
          const isProvisioned = provisionedSet.has(profile.id);
          const isThisProvisioning = provisioningVoiceId === profile.id;
          const isPreviewing = previewingVoiceId === profile.id;
          const kokoroBlocked = profile.engine === 'kokoro' && !kokoroAvailable;

          return (
            <div
              key={profile.id}
              role="listitem"
              data-voice-card={profile.id}
              data-voice-gender={profile.gender}
              data-voice-engine={profile.engine}
              className={`voice-profile-card stagger-row ${isSelected ? 'selected' : ''} ${
                isProvisioned ? 'provisioned' : ''
              }`}
              style={{ '--row-idx': Math.min(idx + visibleCustom.length, 10) } as React.CSSProperties}
            >
              <button
                type="button"
                className="voice-profile-select"
                aria-pressed={isSelected}
                onClick={() => onSelectVoice(profile.id)}
              >
                <span
                  className="voice-glass-avatar"
                  style={
                    {
                      '--vc-c1': profile.orbPalette[0],
                      '--vc-c2': profile.orbPalette[1],
                    } as React.CSSProperties
                  }
                  aria-hidden="true"
                >
                  <img
                    src={profile.avatarUrl}
                    alt=""
                    width={layout === 'grid' ? 40 : 32}
                    height={layout === 'grid' ? 40 : 32}
                    decoding="async"
                  />
                </span>
                <span className="voice-profile-meta">
                  <span className="voice-profile-head">
                    <span className="voice-profile-name">{profile.displayName}</span>
                    <span className={`voice-engine-pill engine-${profile.engine}`}>
                      {profile.engine === 'kokoro' ? 'Kokoro' : 'Pocket'}
                    </span>
                  </span>
                  <span className="voice-profile-sub" title={profile.tagline}>
                    {profile.tagline}
                  </span>
                </span>
              </button>

              {isProvisioned ? (
                <button
                  type="button"
                  className={`voice-preview-chip ${isPreviewing ? 'active' : ''}`}
                  disabled={isPreviewing || isBusyProvisioning}
                  data-voice-preview={profile.id}
                  onClick={() => onPreviewVoice(profile.id)}
                >
                  <SuccessCheck size={13} />
                  <TextStateSwap text={isPreviewing ? 'Playing…' : 'Preview'} />
                </button>
              ) : (
                <button
                  type="button"
                  className={`voice-setup-chip ${isThisProvisioning ? 'shimmer-text' : ''}`}
                  disabled={isBusyProvisioning || kokoroBlocked}
                  title={
                    kokoroBlocked
                      ? 'kokoro-onnx is not installed in the Python sidecar'
                      : profile.engine === 'kokoro'
                        ? 'Download Kokoro-82M from GitHub releases (unlocks all 14 Kokoro voices offline)'
                        : `Download ${profile.displayName} preset from Kyutai Hugging Face for offline playback`
                  }
                  data-voice-setup={profile.id}
                  onClick={() => onProvisionVoice(profile.id)}
                >
                  <TextStateSwap
                    text={
                      isThisProvisioning
                        ? downloadProgress && downloadProgress.totalBytes > 0
                          ? `${downloadProgress.percent}%`
                          : 'Downloading…'
                        : kokoroBlocked
                          ? 'Unavailable'
                          : 'Download'
                    }
                  />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
