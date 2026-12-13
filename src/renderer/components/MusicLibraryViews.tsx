import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AlbumSummary, AnimatedArtworkRecord, TrackRecord } from '../../shared/types';
import { audioEngine, type PlayerSnapshot } from '../audio/audioEngine';
import type { AnimatedArtworkModalTarget } from './AnimatedArtworkModal';
import { AnimatedCoverMedia } from './AnimatedCoverMedia';
import {
  ChevronLeftIcon,
  MusicNoteIcon,
  PlayIcon,
  SettingsGearIcon,
  ShuffleIcon,
} from './Icons';
import {
  DissolveSearchInput,
  GooeyPlusReveal,
  LikeButton,
  MorphDropdown,
  NumberPopIn,
  SuccessCheck,
  TrackSkeletonRows,
  useTilt3D,
  type GooeyActionItem,
  type MorphDropdownOption,
} from './MicroInteractions';
import { useFavoriteTracks } from './useFavoriteTracks';
import { useRubberBand } from './useRubberBand';

export type AlbumSortKey = 'title' | 'artist' | 'year' | 'tracks';
export type TrackSortKey = 'title' | 'artist' | 'album' | 'duration';

const ALBUM_SORT_OPTIONS: readonly MorphDropdownOption<AlbumSortKey>[] = [
  { value: 'title', label: 'Title' },
  { value: 'artist', label: 'Artist' },
  { value: 'year', label: 'Year' },
  { value: 'tracks', label: 'Most Songs' },
];

const TRACK_SORT_OPTIONS: readonly MorphDropdownOption<TrackSortKey>[] = [
  { value: 'title', label: 'Title' },
  { value: 'artist', label: 'Artist' },
  { value: 'album', label: 'Album' },
  { value: 'duration', label: 'Duration' },
];

function formatDurationShort(durationMs: number | null): string {
  if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) return '—';
  const totalSec = Math.round(durationMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatAlbumTotalTime(totalDurationMs: number): string {
  if (!totalDurationMs || totalDurationMs <= 0) return '';
  const totalMin = Math.max(1, Math.round(totalDurationMs / 60_000));
  if (totalMin < 60) return `${totalMin} min`;
  const hrs = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hrs} hr ${remMin} min` : `${hrs} hr`;
}

function shuffleList<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

const EqBars: React.FC<{ playing: boolean }> = memo(({ playing }) => (
  <span className={`eq-bars ${playing ? 'playing' : 'paused'}`} aria-hidden="true">
    <span className="eq-bar eq-bar-1" />
    <span className="eq-bar eq-bar-2" />
    <span className="eq-bar eq-bar-3" />
  </span>
));

const AlbumGridCard: React.FC<{
  album: AlbumSummary;
  idx: number;
  onSelect: (album: AlbumSummary) => void;
  onQuickPlay: (album: AlbumSummary) => void;
}> = memo(({ album, idx, onSelect, onQuickPlay }) => {
  const artRef = useRef<HTMLDivElement | null>(null);
  useTilt3D(artRef, 5);
  const src = album.thumbnailUrl ?? album.artworkUrl;

  return (
    <article
      className="full-album-card stagger-row card-stack-hover"
      style={{ '--row-idx': Math.min(idx, 10) } as React.CSSProperties}
    >
      <div ref={artRef} className="full-album-card-art">
        <span className="card-stack-layer card-stack-back" aria-hidden="true" />
        <button
          type="button"
          className="full-album-card-open"
          aria-label={`Open ${album.albumTitle} by ${album.artist}`}
          onClick={() => onSelect(album)}
        >
          {src ? (
            <img
              src={src}
              alt=""
              width={220}
              height={220}
              loading="lazy"
              decoding="async"
            />
          ) : (
            <span className="album-card-placeholder" aria-hidden="true">
              <MusicNoteIcon size={32} />
            </span>
          )}
        </button>
        <button
          type="button"
          className="full-album-quick-play"
          aria-label={`Play ${album.albumTitle}`}
          title={`Play ${album.albumTitle}`}
          onClick={() => onQuickPlay(album)}
        >
          <PlayIcon size={16} />
        </button>
      </div>
      <button
        type="button"
        className="full-album-card-meta"
        onClick={() => onSelect(album)}
      >
        <span className="full-album-card-title">{album.albumTitle}</span>
        <span className="full-album-card-sub">
          {album.artist}
          {album.year ? ` · ${album.year}` : ''}
        </span>
      </button>
    </article>
  );
});

interface MusicLibraryViewsProps {
  activeView: 'albums' | 'tracks';
  albums: AlbumSummary[];
  tracks: TrackRecord[];
  searchQuery: string;
  onSearchChange: (q: string) => void;
  snapshot: PlayerSnapshot;
  libraryRevision: number;
  animatedArtworkMap?: Readonly<Record<string, AnimatedArtworkRecord>>;
  onOpenAnimatedArtwork?: (target: AnimatedArtworkModalTarget) => void;
  onRemoveAnimatedArtwork?: (albumKey: string) => void;
  onPlaySeed: (track: TrackRecord) => void;
  onPlayAlbumTracks: (albumTitle: string, orderedTracks: TrackRecord[]) => void;
  onSwitchToAlbums?: () => void;
  onOpenSettings: () => void;
  onOpenQueue: () => void;
}

/**
 * Full-window Spotify / Apple Music / YT Music-inspired Albums & Tracks workspace.
 * Optimized for locked 60/120fps with content-visibility, memoized cards, and composite-only motion.
 */
export const MusicLibraryViews: React.FC<MusicLibraryViewsProps> = memo(({
  activeView,
  albums,
  tracks,
  searchQuery,
  onSearchChange,
  snapshot,
  libraryRevision,
  animatedArtworkMap,
  onOpenAnimatedArtwork,
  onRemoveAnimatedArtwork,
  onPlaySeed,
  onPlayAlbumTracks,
  onSwitchToAlbums,
  onOpenSettings,
  onOpenQueue,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  useRubberBand(scrollRef);
  const { isLiked, toggleLike } = useFavoriteTracks();

  const [selectedAlbum, setSelectedAlbum] = useState<AlbumSummary | null>(null);
  const [albumTracks, setAlbumTracks] = useState<TrackRecord[]>([]);
  const [albumLoading, setAlbumLoading] = useState(false);
  const [albumSort, setAlbumSort] = useState<AlbumSortKey>('title');
  const [trackSort, setTrackSort] = useState<TrackSortKey>('title');
  const [pulsedTrackId, setPulsedTrackId] = useState<number | null>(null);

  useEffect(() => {
    if (!selectedAlbum) {
      setAlbumTracks([]);
      setAlbumLoading(false);
      return;
    }
    let cancelled = false;
    setAlbumLoading(true);
    void window.sfm.library.getAlbumTracks(selectedAlbum.albumKey).then((res) => {
      if (cancelled) return;
      setAlbumLoading(false);
      if (res.ok) {
        setAlbumTracks(res.data);
        if (res.data.length === 0) setSelectedAlbum(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedAlbum, libraryRevision]);

  const sortedAlbums = useMemo(() => {
    const copy = [...albums];
    copy.sort((a, b) => {
      if (albumSort === 'artist') return a.artist.localeCompare(b.artist) || a.albumTitle.localeCompare(b.albumTitle);
      if (albumSort === 'year') return (b.year ?? 0) - (a.year ?? 0) || a.albumTitle.localeCompare(b.albumTitle);
      if (albumSort === 'tracks') return b.trackCount - a.trackCount || a.albumTitle.localeCompare(b.albumTitle);
      return a.albumTitle.localeCompare(b.albumTitle);
    });
    return copy;
  }, [albums, albumSort]);

  const sortedTracks = useMemo(() => {
    const copy = [...tracks];
    copy.sort((a, b) => {
      if (trackSort === 'artist') return a.displayArtist.localeCompare(b.displayArtist) || a.displayTitle.localeCompare(b.displayTitle);
      if (trackSort === 'album') return a.displayAlbum.localeCompare(b.displayAlbum) || (a.trackNumber ?? 999) - (b.trackNumber ?? 999);
      if (trackSort === 'duration') return (b.durationMs ?? 0) - (a.durationMs ?? 0);
      return a.displayTitle.localeCompare(b.displayTitle);
    });
    return copy;
  }, [tracks, trackSort]);

  const handleEnqueueWithPulse = useCallback((track: TrackRecord) => {
    audioEngine.enqueueTrack(track);
    setPulsedTrackId(track.id);
    setTimeout(() => {
      setPulsedTrackId((cur) => (cur === track.id ? null : cur));
    }, 520);
  }, []);

  const handleQuickPlayAlbum = useCallback(
    (album: AlbumSummary) => {
      void window.sfm.library.getAlbumTracks(album.albumKey).then((res) => {
        if (res.ok && res.data.length > 0) {
          onPlayAlbumTracks(album.albumTitle, res.data);
        }
      });
    },
    [onPlayAlbumTracks],
  );

  const handlePlayAllTracks = useCallback(() => {
    if (sortedTracks.length === 0) return;
    onPlayAlbumTracks('All Songs', sortedTracks);
  }, [sortedTracks, onPlayAlbumTracks]);

  const handleShuffleAllTracks = useCallback(() => {
    if (sortedTracks.length === 0) return;
    onPlayAlbumTracks('Shuffled Library', shuffleList(sortedTracks));
  }, [sortedTracks, onPlayAlbumTracks]);

  const handleOpenAlbumByTitle = useCallback(
    (albumTitle: string) => {
      const match = albums.find(
        (a) => a.albumTitle.toLowerCase() === albumTitle.toLowerCase(),
      );
      if (match) {
        setSelectedAlbum(match);
        onSwitchToAlbums?.();
      }
    },
    [albums, onSwitchToAlbums],
  );

  const gooeyQuickActions = useMemo<GooeyActionItem[]>(
    () => [
      {
        id: 'shuffle-all',
        label: 'Shuffle All',
        disabled: sortedTracks.length === 0,
        onClick: handleShuffleAllTracks,
      },
      {
        id: 'play-all',
        label: 'Play All',
        disabled: sortedTracks.length === 0,
        onClick: handlePlayAllTracks,
      },
      {
        id: 'queue',
        label: `Up Next (${snapshot.queue.length})`,
        onClick: onOpenQueue,
      },
    ],
    [handlePlayAllTracks, handleShuffleAllTracks, onOpenQueue, snapshot.queue.length, sortedTracks.length],
  );

  const showingAlbumDetail = activeView === 'albums' && selectedAlbum !== null;

  return (
    <section
      className="music-view-shell"
      aria-label={activeView === 'albums' ? 'Albums library' : 'Tracks library'}
      data-music-view={activeView}
    >
      <div ref={scrollRef} className="music-view-scroll">
        {!showingAlbumDetail && (
          <header className="music-view-toolbar">
            <div className="music-view-heading">
              <h1 className="text-reveal-line">{activeView === 'albums' ? 'Albums' : 'Tracks'}</h1>
              <span className="music-view-count">
                <NumberPopIn
                  value={activeView === 'albums' ? sortedAlbums.length : sortedTracks.length}
                />{' '}
                {activeView === 'albums'
                  ? sortedAlbums.length === 1
                    ? 'album'
                    : 'albums'
                  : sortedTracks.length === 1
                    ? 'song'
                    : 'songs'}
              </span>
            </div>

            <div className="music-view-controls">
              <DissolveSearchInput
                value={searchQuery}
                onChange={onSearchChange}
                placeholder={
                  activeView === 'albums'
                    ? 'Search albums or artists…'
                    : 'Search songs, artists, albums…'
                }
              />

              {activeView === 'albums' ? (
                <MorphDropdown
                  value={albumSort}
                  options={ALBUM_SORT_OPTIONS}
                  ariaLabel="Sort albums"
                  onChange={setAlbumSort}
                />
              ) : (
                <>
                  <MorphDropdown
                    value={trackSort}
                    options={TRACK_SORT_OPTIONS}
                    ariaLabel="Sort tracks"
                    onChange={setTrackSort}
                  />
                  <button
                    type="button"
                    className="btn-sheet-primary"
                    disabled={sortedTracks.length === 0}
                    onClick={handlePlayAllTracks}
                  >
                    <PlayIcon size={12} />
                    <span>Play All</span>
                  </button>
                  <button
                    type="button"
                    className="btn-sheet"
                    disabled={sortedTracks.length === 0}
                    onClick={handleShuffleAllTracks}
                  >
                    <ShuffleIcon size={13} />
                    <span>Shuffle</span>
                  </button>
                </>
              )}

              <GooeyPlusReveal actions={gooeyQuickActions} ariaLabel="Quick playback actions" />

              <button
                type="button"
                className="icon-circle-btn"
                aria-label="Open Settings"
                title="Settings"
                onClick={onOpenSettings}
              >
                <SettingsGearIcon size={16} />
              </button>
            </div>
          </header>
        )}

        {/* ALBUMS VIEW & FULL-PAGE ALBUM DETAIL */}
        {activeView === 'albums' &&
          (selectedAlbum ? (
            <div className="full-album-detail view-enter" data-full-album-detail="true">
              <div className="full-album-topbar">
                <button
                  type="button"
                  className="album-back-btn"
                  onClick={() => setSelectedAlbum(null)}
                >
                  <ChevronLeftIcon size={16} />
                  <span>All Albums</span>
                </button>
                <button
                  type="button"
                  className="btn-sheet-sm"
                  onClick={onOpenQueue}
                >
                  Up Next (<NumberPopIn value={snapshot.queue.length} />)
                </button>
              </div>

              <div className="full-album-hero detail-settle-lead">
                <div className="full-album-cover">
                  {selectedAlbum.artworkUrl ? (
                    <img
                      src={selectedAlbum.artworkUrl}
                      alt=""
                      width={210}
                      height={210}
                      decoding="async"
                    />
                  ) : (
                    <MusicNoteIcon size={54} />
                  )}
                  <AnimatedCoverMedia
                    animatedArtwork={animatedArtworkMap?.[selectedAlbum.albumKey] ?? null}
                    isPlaying
                  />
                  {onOpenAnimatedArtwork && (
                    <div className="artwork-motion-overlay">
                      <button
                        type="button"
                        className={`artwork-motion-btn ${
                          animatedArtworkMap?.[selectedAlbum.albumKey] ? 'active' : ''
                        }`}
                        aria-label="Animated Artwork"
                        data-open-animated-art="album"
                        onClick={() =>
                          onOpenAnimatedArtwork({
                            albumKey: selectedAlbum.albumKey,
                            albumTitle: selectedAlbum.albumTitle,
                            artistName: selectedAlbum.artist,
                            staticArtworkUrl: selectedAlbum.artworkUrl,
                          })
                        }
                      >
                        <span className="artwork-motion-dot" aria-hidden="true" />
                        <span>
                          {animatedArtworkMap?.[selectedAlbum.albumKey] ? 'Animated' : 'Animated Art'}
                        </span>
                      </button>
                      {animatedArtworkMap?.[selectedAlbum.albumKey] && onRemoveAnimatedArtwork && (
                        <button
                          type="button"
                          className="artwork-motion-remove-btn"
                          aria-label="Remove Animated Artwork"
                          title="Remove Animated Artwork"
                          onClick={() => onRemoveAnimatedArtwork(selectedAlbum.albumKey)}
                        >
                          ×
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <div className="full-album-meta">
                  <span className="section-eyebrow">Album</span>
                  <h2 className="full-album-title text-reveal-line">{selectedAlbum.albumTitle}</h2>
                  <p className="full-album-artist">{selectedAlbum.artist}</p>
                  <p className="full-album-stats">
                    {[
                      selectedAlbum.year ? String(selectedAlbum.year) : null,
                      `${albumTracks.length || selectedAlbum.trackCount} ${
                        (albumTracks.length || selectedAlbum.trackCount) === 1 ? 'song' : 'songs'
                      }`,
                      formatAlbumTotalTime(selectedAlbum.totalDurationMs) || null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                  <div className="full-album-actions detail-settle-support">
                    <button
                      type="button"
                      className="btn-apple-primary"
                      disabled={albumTracks.length === 0}
                      onClick={() => onPlayAlbumTracks(selectedAlbum.albumTitle, albumTracks)}
                    >
                      <PlayIcon size={15} />
                      <span>Play</span>
                    </button>
                    <button
                      type="button"
                      className="btn-sheet"
                      disabled={albumTracks.length === 0}
                      onClick={() =>
                        onPlayAlbumTracks(selectedAlbum.albumTitle, shuffleList(albumTracks))
                      }
                    >
                      <ShuffleIcon size={14} />
                      <span>Shuffle</span>
                    </button>
                    {onOpenAnimatedArtwork && (
                      <button
                        type="button"
                        className="btn-sheet"
                        data-album-hero-animated-art="true"
                        onClick={() =>
                          onOpenAnimatedArtwork({
                            albumKey: selectedAlbum.albumKey,
                            albumTitle: selectedAlbum.albumTitle,
                            artistName: selectedAlbum.artist,
                            staticArtworkUrl: selectedAlbum.artworkUrl,
                          })
                        }
                      >
                        {animatedArtworkMap?.[selectedAlbum.albumKey]
                          ? 'Animated Art ✓'
                          : 'Animated Art'}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {albumLoading && albumTracks.length === 0 ? (
                <TrackSkeletonRows count={7} />
              ) : (
                <div className="full-track-table detail-settle-list reveal-from-skeleton" role="list">
                  {albumTracks.map((track, idx) => {
                    const isCurrent = snapshot.currentTrack?.id === track.id;
                    const isPulsed = pulsedTrackId === track.id;
                    return (
                      <div
                        key={track.id}
                        role="listitem"
                        className={`full-track-row stagger-row ${isCurrent ? 'current' : ''} ${isPulsed ? 'success-pulse' : ''}`}
                        style={{ '--row-idx': Math.min(idx, 10) } as React.CSSProperties}
                      >
                        <button
                          type="button"
                          className="full-track-main-btn"
                          onClick={() =>
                            onPlayAlbumTracks(selectedAlbum.albumTitle, albumTracks.slice(idx))
                          }
                        >
                          <span className="full-track-num" aria-hidden="true">
                            {isCurrent ? <EqBars playing={snapshot.isPlaying} /> : track.trackNumber ?? idx + 1}
                          </span>
                          <span className="full-track-titles">
                            <span className="full-track-name">{track.displayTitle}</span>
                            {track.displayArtist !== selectedAlbum.artist && (
                              <span className="full-track-sub">{track.displayArtist}</span>
                            )}
                          </span>
                          <span className="full-track-dur">{formatDurationShort(track.durationMs)}</span>
                        </button>
                        <LikeButton
                          liked={isLiked(track.id)}
                          label={track.displayTitle}
                          onToggle={() => toggleLike(track.id)}
                        />
                        <button
                          type="button"
                          className={`row-icon-btn ${isPulsed ? 'success-pulse-btn' : ''}`}
                          aria-label={`Add ${track.displayTitle} to Up Next`}
                          title="Add to Up Next"
                          onClick={() => handleEnqueueWithPulse(track)}
                        >
                          {isPulsed ? <SuccessCheck size={14} /> : '+'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : sortedAlbums.length === 0 ? (
            <div className="music-empty-state">
              <MusicNoteIcon size={36} />
              <h2>No Albums Found</h2>
              <p>Add a music folder in Settings or clear your search filter.</p>
            </div>
          ) : (
            <div className="full-album-grid view-enter" data-full-album-grid="true">
              {sortedAlbums.map((album, idx) => (
                <AlbumGridCard
                  key={album.albumKey}
                  album={album}
                  idx={idx}
                  onSelect={setSelectedAlbum}
                  onQuickPlay={handleQuickPlayAlbum}
                />
              ))}
            </div>
          ))}

        {/* TRACKS VIEW (Spotify / YT Music-style Songs Table) */}
        {activeView === 'tracks' &&
          (sortedTracks.length === 0 ? (
            <div className="music-empty-state">
              <MusicNoteIcon size={36} />
              <h2>No Tracks Found</h2>
              <p>Add a music folder in Settings or clear your search query.</p>
            </div>
          ) : (
            <div className="full-tracks-container view-enter" data-full-tracks-table="true">
              <div className="full-tracks-header full-tracks-header-like" aria-hidden="true">
                <span>#</span>
                <span>Title</span>
                <span>Album</span>
                <span>Time</span>
                <span />
                <span />
              </div>
              <div className="full-track-table" role="list">
                {sortedTracks.map((track, idx) => {
                  const isCurrent = snapshot.currentTrack?.id === track.id;
                  const isPulsed = pulsedTrackId === track.id;
                  const thumb = track.thumbnailUrl ?? track.artworkUrl;
                  return (
                    <div
                      key={track.id}
                      role="listitem"
                      className={`full-track-row full-track-row-wide-like stagger-row ${isCurrent ? 'current' : ''} ${isPulsed ? 'success-pulse' : ''}`}
                      style={{ '--row-idx': Math.min(idx, 10) } as React.CSSProperties}
                    >
                      <button
                        type="button"
                        className="full-track-wide-trigger"
                        onClick={() => onPlaySeed(track)}
                      >
                        <span className="full-track-num" aria-hidden="true">
                          {isCurrent ? <EqBars playing={snapshot.isPlaying} /> : idx + 1}
                        </span>
                        <span className="full-track-identity">
                          <span className="full-track-thumb" aria-hidden="true">
                            {thumb ? (
                              <img src={thumb} alt="" width={40} height={40} loading="lazy" decoding="async" />
                            ) : (
                              <MusicNoteIcon size={16} />
                            )}
                          </span>
                          <span className="full-track-titles">
                            <span className="full-track-name">{track.displayTitle}</span>
                            <span className="full-track-sub">{track.displayArtist}</span>
                          </span>
                        </span>
                      </button>

                      <button
                        type="button"
                        className="full-track-album-link"
                        title={track.displayAlbum}
                        onClick={() => handleOpenAlbumByTitle(track.displayAlbum)}
                      >
                        {track.displayAlbum}
                      </button>

                      <span className="full-track-dur">{formatDurationShort(track.durationMs)}</span>

                      <LikeButton
                        liked={isLiked(track.id)}
                        label={track.displayTitle}
                        onToggle={() => toggleLike(track.id)}
                      />

                      <button
                        type="button"
                        className={`row-icon-btn ${isPulsed ? 'success-pulse-btn' : ''}`}
                        aria-label={`Add ${track.displayTitle} to Up Next`}
                        title="Add to Up Next"
                        onClick={() => handleEnqueueWithPulse(track)}
                      >
                        {isPulsed ? <SuccessCheck size={14} /> : '+'}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
      </div>
    </section>
  );
});
