import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AnimatedArtworkDownloadProgress,
  AnimatedArtworkRecord,
  AppleAnimatedArtworkCandidate,
  AppleAnimatedArtworkVariant,
} from '../../shared/types';
import { CloseIcon, MusicNoteIcon } from './Icons';

export interface AnimatedArtworkModalTarget {
  albumKey: string;
  albumTitle: string;
  artistName: string;
  staticArtworkUrl?: string | null;
}

export interface AnimatedArtworkModalProps {
  open: boolean;
  target: AnimatedArtworkModalTarget | null;
  currentArtwork: AnimatedArtworkRecord | null;
  onApplied: (record: AnimatedArtworkRecord) => void;
  onRemoved: (albumKey: string) => void;
  onClose: () => void;
}

export function buildInitialArtworkSearchQuery(target: AnimatedArtworkModalTarget | null): {
  album: string;
  artist: string;
} {
  if (!target) return { album: '', artist: '' };
  const rawAlbum = target.albumTitle.trim();
  const rawArtist = target.artistName.trim();
  return {
    album: rawAlbum === 'Unknown Album' || rawAlbum === 'Singles & Unsorted' ? '' : rawAlbum,
    artist: rawArtist === 'Unknown Artist' || rawArtist === 'Various Artists' ? '' : rawArtist,
  };
}

export function formatVariantSizeLabel(bytes: number, exact: boolean): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return 'Size unknown';
  const mb = bytes / (1024 * 1024);
  const formatted = mb >= 10 ? `${mb.toFixed(1)} MB` : `${mb.toFixed(2)} MB`;
  return exact ? formatted : `~${formatted}`;
}

export function formatVariantResolutionLabel(v: AppleAnimatedArtworkVariant): string {
  const aspect = v.variant === 'tall' ? 'Tall' : 'Square';
  return `${v.width}×${v.height} ${aspect}`;
}

export const AnimatedArtworkModal: React.FC<AnimatedArtworkModalProps> = ({
  open,
  target,
  currentArtwork,
  onApplied,
  onRemoved,
  onClose,
}) => {
  const [tab, setTab] = useState<'apple' | 'local'>('apple');
  const [albumInput, setAlbumInput] = useState('');
  const [artistInput, setArtistInput] = useState('');
  const [urlInput, setUrlInput] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchDone, setSearchDone] = useState(false);
  const [candidates, setCandidates] = useState<AppleAnimatedArtworkCandidate[]>([]);
  const [selectedVariantByCol, setSelectedVariantByCol] = useState<Record<number, string>>({});
  const [downloadingColId, setDownloadingColId] = useState<number | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<AnimatedArtworkDownloadProgress | null>(null);
  const [localDragOver, setLocalDragOver] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const autoSearchedKeyRef = useRef<string | null>(null);

  const runSearch = useCallback(
    async (params: { album: string; artist: string; appleMusicUrl: string }) => {
      if (!params.album.trim() && !params.artist.trim() && !params.appleMusicUrl.trim()) {
        setCandidates([]);
        setSearchDone(false);
        return;
      }
      setSearching(true);
      setSearchDone(false);
      setErrorMsg(null);
      try {
        const res = await window.sfm.artwork.searchAppleMusic({
          album: params.album.trim() || undefined,
          artist: params.artist.trim() || undefined,
          appleMusicUrl: params.appleMusicUrl.trim() || undefined,
        });
        if (!res.ok) {
          setErrorMsg(res.error.message);
          setCandidates([]);
        } else {
          setCandidates(res.data);
          const defaults: Record<number, string> = {};
          for (const c of res.data) {
            if (c.variants.length > 0) {
              defaults[c.collectionId] = c.variants[0].id;
            }
          }
          setSelectedVariantByCol(defaults);
        }
      } catch (err: unknown) {
        setErrorMsg(err instanceof Error ? err.message : 'Apple Music search failed.');
        setCandidates([]);
      } finally {
        setSearching(false);
        setSearchDone(true);
      }
    },
    [],
  );

  // Sync metadata auto-prefill & trigger automatic search whenever modal opens for a target
  useEffect(() => {
    if (!open || !target) {
      autoSearchedKeyRef.current = null;
      return;
    }
    const init = buildInitialArtworkSearchQuery(target);
    setAlbumInput(init.album);
    setArtistInput(init.artist);
    setUrlInput('');
    setTab('apple');
    setErrorMsg(null);
    setDownloadProgress(null);
    setDownloadingColId(null);
    closeBtnRef.current?.focus();

    const sig = `${target.albumKey}|${init.album}|${init.artist}`;
    if (autoSearchedKeyRef.current !== sig) {
      autoSearchedKeyRef.current = sig;
      if (init.album || init.artist) {
        void runSearch({ album: init.album, artist: init.artist, appleMusicUrl: '' });
      } else {
        setCandidates([]);
        setSearchDone(false);
      }
    }
  }, [open, target, runSearch]);

  useEffect(() => {
    if (!open) return;
    const unsub = window.sfm.events.onAnimatedArtworkProgress((ev) => {
      if (target && ev.albumKey === target.albumKey) {
        setDownloadProgress(ev);
      }
    });
    return () => unsub();
  }, [open, target]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open || !target) return null;

  const handleSubmitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    void runSearch({ album: albumInput, artist: artistInput, appleMusicUrl: urlInput });
  };

  const handleDownloadAndApply = async (candidate: AppleAnimatedArtworkCandidate) => {
    const chosenId = selectedVariantByCol[candidate.collectionId] ?? candidate.variants[0]?.id;
    const variant = candidate.variants.find((v) => v.id === chosenId) ?? candidate.variants[0];
    if (!variant) return;

    setDownloadingColId(candidate.collectionId);
    setDownloadProgress({
      albumKey: target.albumKey,
      percent: 2,
      receivedBytes: 0,
      totalBytes: variant.estimatedBytes,
      phase: 'fetching',
    });
    setErrorMsg(null);
    try {
      const res = await window.sfm.artwork.downloadAppleVariant({
        albumKey: target.albumKey,
        playlistUrl: variant.playlistUrl,
        variant: variant.variant,
        width: variant.width,
        height: variant.height,
        sourceLabel: `${candidate.albumName} — ${candidate.artistName}`,
      });
      if (!res.ok) {
        setErrorMsg(res.error.message);
      } else {
        onApplied(res.data);
        onClose();
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setDownloadingColId(null);
      setDownloadProgress(null);
    }
  };

  const handleCancelDownload = () => {
    void window.sfm.artwork.cancelDownload();
  };

  const handleBrowseLocal = async () => {
    setLocalBusy(true);
    setErrorMsg(null);
    try {
      const res = await window.sfm.artwork.browseLocalFile(target.albumKey);
      if (!res.ok) {
        setErrorMsg(res.error.message);
      } else if (res.data) {
        onApplied(res.data);
        onClose();
      }
    } finally {
      setLocalBusy(false);
    }
  };

  const handleDropLocal = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setLocalDragOver(false);
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    setLocalBusy(true);
    setErrorMsg(null);
    try {
      const res = await window.sfm.artwork.importLocalFile(target.albumKey, file);
      if (!res.ok) {
        setErrorMsg(res.error.message);
      } else {
        onApplied(res.data);
        onClose();
      }
    } finally {
      setLocalBusy(false);
    }
  };

  const handleRemoveCurrent = async () => {
    setErrorMsg(null);
    const res = await window.sfm.artwork.removeAnimated(target.albumKey);
    if (res.ok) {
      onRemoved(target.albumKey);
    } else {
      setErrorMsg(res.error.message);
    }
  };

  return (
    <div
      className="help-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className="help-modal-card animated-art-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="Animated Album Artwork"
        data-animated-artwork-modal="true"
      >
        <header className="help-modal-header">
          <div>
            <h2 className="help-modal-title">Animated Artwork</h2>
            <p className="help-modal-sub">
              {target.albumTitle} · {target.artistName} — stored strictly in SFM&apos;s local cache
              (music folders stay read-only).
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="icon-circle-btn"
            aria-label="Close Animated Artwork"
            data-animated-art-close="true"
            onClick={onClose}
          >
            <CloseIcon size={13} />
          </button>
        </header>

        <div className="help-tabs" role="tablist" aria-label="Animated artwork source">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'apple'}
            data-art-tab="apple"
            className={`help-tab-btn ${tab === 'apple' ? 'active' : ''}`}
            onClick={() => setTab('apple')}
          >
            Apple Music Search
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'local'}
            data-art-tab="local"
            className={`help-tab-btn ${tab === 'local' ? 'active' : ''}`}
            onClick={() => setTab('local')}
          >
            Local File (.mp4 / .webm / .gif)
          </button>
        </div>

        <div className="help-modal-body" role="tabpanel">
          {currentArtwork && (
            <div className="animated-art-active-banner">
              <div>
                <strong>Active Animated Cover</strong>
                <span>
                  {currentArtwork.source === 'apple_music' ? 'Apple Music' : 'Local File'}
                  {currentArtwork.width && currentArtwork.height
                    ? ` · ${currentArtwork.width}×${currentArtwork.height}`
                    : ''}
                  {` · ${formatVariantSizeLabel(currentArtwork.fileSizeBytes, true)}`}
                </span>
              </div>
              <button
                type="button"
                className="btn-sheet-sm btn-sheet-danger"
                data-animated-art-remove="true"
                onClick={() => void handleRemoveCurrent()}
              >
                Remove Current
              </button>
            </div>
          )}

          {tab === 'apple' && (
            <div className="animated-art-apple-pane">
              <form className="animated-art-search-form" onSubmit={handleSubmitSearch}>
                <div className="animated-art-input-row">
                  <label className="animated-art-field">
                    <span>Album</span>
                    <input
                      type="text"
                      value={albumInput}
                      data-art-search-album="true"
                      placeholder="Album title"
                      onChange={(e) => setAlbumInput(e.target.value)}
                    />
                  </label>
                  <label className="animated-art-field">
                    <span>Artist</span>
                    <input
                      type="text"
                      value={artistInput}
                      data-art-search-artist="true"
                      placeholder="Artist name"
                      onChange={(e) => setArtistInput(e.target.value)}
                    />
                  </label>
                </div>
                <div className="animated-art-url-row">
                  <input
                    type="url"
                    value={urlInput}
                    data-art-search-url="true"
                    placeholder="Optional: paste an Apple Music album URL (https://music.apple.com/…)"
                    onChange={(e) => setUrlInput(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn-sheet-primary"
                    disabled={searching || downloadingColId !== null}
                    data-art-search-submit="true"
                  >
                    {searching ? 'Searching…' : 'Search'}
                  </button>
                </div>
              </form>

              {downloadProgress && (
                <div className="copy-progress-box" aria-live="polite">
                  <div className="copy-progress-row">
                    <span>
                      {downloadProgress.phase === 'saving'
                        ? 'Saving local MP4…'
                        : `Downloading animated cover (${downloadProgress.percent}%)…`}
                    </span>
                    <button
                      type="button"
                      className="btn-sheet-sm"
                      onClick={handleCancelDownload}
                    >
                      Cancel
                    </button>
                  </div>
                  <div className="onboard-progress-track">
                    <div
                      className="onboard-progress-fill"
                      style={{ width: `${downloadProgress.percent}%` }}
                    />
                  </div>
                </div>
              )}

              {searching && (
                <p className="settings-hint" aria-live="polite">
                  Searching Apple Music catalogue for animated album artwork…
                </p>
              )}

              {!searching && searchDone && candidates.length === 0 && !errorMsg && (
                <p className="settings-hint">
                  No animated covers found for that query. Try simplifying the Album/Artist fields,
                  pasting an Apple Music album link, or switching to the Local File tab.
                </p>
              )}

              {candidates.length > 0 && (
                <div className="animated-art-results" role="list">
                  {candidates.map((cand) => {
                    const selectedVarId =
                      selectedVariantByCol[cand.collectionId] ?? cand.variants[0]?.id;
                    const isDownloadingThis = downloadingColId === cand.collectionId;
                    return (
                      <article
                        key={cand.collectionId}
                        role="listitem"
                        className="animated-art-result-card"
                      >
                        <div className="animated-art-result-top">
                          <div className="animated-art-thumb" aria-hidden="true">
                            {cand.artworkDataUrl ? (
                              <img src={cand.artworkDataUrl} alt="" width={60} height={60} />
                            ) : (
                              <MusicNoteIcon size={24} />
                            )}
                          </div>
                          <div className="animated-art-result-meta">
                            <strong>{cand.albumName}</strong>
                            <span>
                              {cand.artistName}
                              {cand.releaseYear ? ` · ${cand.releaseYear}` : ''}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="btn-sheet-primary"
                            disabled={downloadingColId !== null}
                            onClick={() => void handleDownloadAndApply(cand)}
                          >
                            {isDownloadingThis ? 'Downloading…' : 'Download & Apply'}
                          </button>
                        </div>

                        <div
                          className="animated-art-variants"
                          role="radiogroup"
                          aria-label={`Select resolution for ${cand.albumName}`}
                        >
                          {cand.variants.map((v) => {
                            const active = v.id === selectedVarId;
                            return (
                              <button
                                key={v.id}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                className={`animated-art-variant-pill ${active ? 'selected' : ''}`}
                                onClick={() =>
                                  setSelectedVariantByCol((prev) => ({
                                    ...prev,
                                    [cand.collectionId]: v.id,
                                  }))
                                }
                              >
                                <span className="variant-res">
                                  {formatVariantResolutionLabel(v)}
                                </span>
                                <span className="variant-meta">
                                  {formatVariantSizeLabel(v.estimatedBytes, v.exactBytes)} ·{' '}
                                  {v.codecFamily === 'h264'
                                    ? 'H.264'
                                    : v.codecFamily === 'hevc'
                                      ? 'HEVC'
                                      : 'MP4'}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {tab === 'local' && (
            <div
              className={`animated-art-local-dropzone ${localDragOver ? 'drag-active' : ''}`}
              data-animated-art-local-drop="true"
              onDragOver={(e) => {
                e.preventDefault();
                setLocalDragOver(true);
              }}
              onDragLeave={() => setLocalDragOver(false)}
              onDrop={(e) => void handleDropLocal(e)}
            >
              <p>
                Drag &amp; drop an animated cover video or image (<code>.mp4</code>,{' '}
                <code>.webm</code>, <code>.mov</code>, <code>.webp</code>, or <code>.gif</code>, up
                to 150 MB). SFM copies it into its private cache without touching your music folder.
              </p>
              <button
                type="button"
                className="btn-sheet-primary"
                disabled={localBusy}
                data-animated-art-browse="true"
                onClick={() => void handleBrowseLocal()}
              >
                {localBusy ? 'Importing…' : 'Browse Local File'}
              </button>
            </div>
          )}

          {errorMsg && (
            <p className="inline-error error-shake" role="alert">
              {errorMsg}
            </p>
          )}
        </div>

        <footer className="help-modal-footer">
          <span className="help-footer-note">
            Cached offline in SFM · Loops smoothly &amp; pauses when hidden
          </span>
          <button type="button" className="btn-sheet" onClick={onClose}>
            Close
          </button>
        </footer>
      </section>
    </div>
  );
};
