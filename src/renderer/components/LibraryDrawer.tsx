import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { AlbumSummary, ArtistSearchMatch, TrackRecord } from '../../shared/types';
import { audioEngine, type PlayerSnapshot } from '../audio/audioEngine';
import {
  ArrowUpIcon,
  ChevronLeftIcon,
  CloseIcon,
  MusicNoteIcon,
  PlayIcon,
  SearchIcon,
  SettingsGearIcon,
  ShuffleIcon,
} from './Icons';

export type DrawerTab = 'queue' | 'library';
export type LibrarySubView = 'albums' | 'songs';

interface LibraryDrawerProps {
  open: boolean;
  activeTab: DrawerTab;
  onChangeTab: (tab: DrawerTab) => void;
  onOpenSettings: () => void;
  onClose: () => void;
  tracks: TrackRecord[];
  albums: AlbumSummary[];
  searchQuery: string;
  onSearchChange: (q: string) => void;
  snapshot: PlayerSnapshot;
  libraryRevision: number;
  onPlaySeed: (track: TrackRecord) => void;
  onPlayAlbumTracks: (albumTitle: string, orderedTracks: TrackRecord[]) => void;
  onSubmitMoodShift: (moodPrompt: string) => void;
  onStartArtistMix: (artistName: string) => void;
}

function formatDurationShort(durationMs: number | null): string {
  if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) return '';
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

function shuffleTracks(items: readonly TrackRecord[]): TrackRecord[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

const EqualizerBars: React.FC<{ playing: boolean }> = memo(({ playing }) => (
  <span
    className={`eq-bars ${playing ? 'playing' : 'paused'}`}
    aria-hidden="true"
    data-eq-bars="true"
  >
    <span className="eq-bar eq-bar-1" />
    <span className="eq-bar eq-bar-2" />
    <span className="eq-bar eq-bar-3" />
  </span>
));

const TrackThumb: React.FC<{ track: TrackRecord; activePlaying?: boolean; isCurrent?: boolean }> = memo(
  ({ track, activePlaying = false, isCurrent = false }) => {
    const src = track.thumbnailUrl ?? track.artworkUrl;
    return (
      <div className={`track-thumb ${isCurrent ? 'is-current' : ''}`} aria-hidden="true">
        {src ? (
          <img src={src} alt="" width={40} height={40} loading="lazy" decoding="async" />
        ) : (
          <MusicNoteIcon size={16} />
        )}
        {isCurrent && (
          <span className="track-thumb-eq-overlay">
            <EqualizerBars playing={activePlaying} />
          </span>
        )}
      </div>
    );
  },
);

const AlbumCard: React.FC<{
  album: AlbumSummary;
  onSelect: (album: AlbumSummary) => void;
  onQuickPlay: (album: AlbumSummary) => void;
}> = memo(({ album, onSelect, onQuickPlay }) => {
  const src = album.thumbnailUrl ?? album.artworkUrl;
  return (
    <div className="album-card" data-album-card={album.albumKey}>
      <div className="album-card-art-wrap">
        <button
          type="button"
          className="album-card-cover-btn"
          aria-label={`Open album ${album.albumTitle} by ${album.artist}`}
          onClick={() => onSelect(album)}
        >
          {src ? (
            <img
              src={src}
              alt=""
              width={180}
              height={180}
              loading="lazy"
              decoding="async"
            />
          ) : (
            <span className="album-card-placeholder" aria-hidden="true">
              <MusicNoteIcon size={28} />
            </span>
          )}
        </button>
        <button
          type="button"
          className="album-card-play-btn"
          aria-label={`Play album ${album.albumTitle}`}
          title={`Play ${album.albumTitle}`}
          onClick={(e) => {
            e.stopPropagation();
            onQuickPlay(album);
          }}
        >
          <PlayIcon size={14} />
        </button>
      </div>
      <button
        type="button"
        className="album-card-meta-btn"
        onClick={() => onSelect(album)}
      >
        <span className="album-card-title">{album.albumTitle}</span>
        <span className="album-card-sub">
          {album.artist} · {album.trackCount} {album.trackCount === 1 ? 'song' : 'songs'}
        </span>
      </button>
    </div>
  );
});

const AlbumTrackRow: React.FC<{
  track: TrackRecord;
  index: number;
  albumArtist: string;
  isCurrent: boolean;
  isPlaying: boolean;
  onPlayFromHere: (index: number) => void;
  onEnqueue: (track: TrackRecord) => void;
}> = memo(({ track, index, albumArtist, isCurrent, isPlaying, onPlayFromHere, onEnqueue }) => {
  const num = track.trackNumber ?? index + 1;
  const showArtist =
    track.displayArtist !== 'Unknown Artist' &&
    track.displayArtist.toLowerCase() !== albumArtist.toLowerCase();
  const dur = formatDurationShort(track.durationMs);

  return (
    <div className={`album-track-row ${isCurrent ? 'current' : ''}`}>
      <button
        type="button"
        className="album-track-trigger"
        onClick={() => onPlayFromHere(index)}
      >
        <span className="album-track-num" aria-hidden="true">
          {isCurrent ? <EqualizerBars playing={isPlaying} /> : num}
        </span>
        <span className="album-track-main">
          <span className="list-item-title">
            {track.displayTitle}
            {track.unsupportedCodec && (
              <span className="codec-warn-pill" title={`${track.audioCodec ?? 'ALAC'} isn't supported by Chromium`}>
                {track.audioCodec || 'ALAC'}
              </span>
            )}
          </span>
          {showArtist && <span className="list-item-sub">{track.displayArtist}</span>}
        </span>
        {dur && <span className="album-track-dur">{dur}</span>}
      </button>
      <button
        type="button"
        className="row-icon-btn"
        aria-label={`Add ${track.displayTitle} to Playing Next`}
        title="Add to Playing Next"
        onClick={() => onEnqueue(track)}
      >
        +
      </button>
    </div>
  );
});

const SongRow: React.FC<{
  track: TrackRecord;
  isCurrent: boolean;
  isPlaying: boolean;
  onPlaySeed: (track: TrackRecord) => void;
  onEnqueue: (track: TrackRecord) => void;
}> = memo(({ track, isCurrent, isPlaying, onPlaySeed, onEnqueue }) => (
  <div className={`list-item ${isCurrent ? 'current' : ''}`}>
    <div className="list-item-row-static">
      <TrackThumb track={track} isCurrent={isCurrent} activePlaying={isPlaying} />
      <div className="list-item-main">
        <div className="list-item-title">
          {track.displayTitle}
          {track.unsupportedCodec && (
            <span className="codec-warn-pill" title={`${track.audioCodec ?? 'ALAC'} isn't supported by Chromium`}>
              {track.audioCodec || 'ALAC'}
            </span>
          )}
        </div>
        <div className="list-item-sub">
          {track.displayArtist}
          {track.displayAlbum !== 'Unknown Album' ? ` — ${track.displayAlbum}` : ''}
        </div>
      </div>
    </div>
    <div className="list-item-actions library-actions">
      <button type="button" className="row-play-btn" onClick={() => onPlaySeed(track)}>
        Play
      </button>
      <button
        type="button"
        className="row-icon-btn"
        aria-label={`Add ${track.displayTitle} to Playing Next`}
        title="Add to Playing Next"
        onClick={() => onEnqueue(track)}
      >
        +
      </button>
    </div>
  </div>
));

export const LibraryDrawer: React.FC<LibraryDrawerProps> = ({
  open,
  activeTab,
  onChangeTab,
  onOpenSettings,
  onClose,
  tracks,
  albums,
  searchQuery,
  onSearchChange,
  snapshot,
  libraryRevision,
  onPlaySeed,
  onPlayAlbumTracks,
  onSubmitMoodShift,
  onStartArtistMix,
}) => {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const [libraryView, setLibraryView] = useState<LibrarySubView>('albums');
  const [selectedAlbum, setSelectedAlbum] = useState<AlbumSummary | null>(null);
  const [albumTracks, setAlbumTracks] = useState<TrackRecord[]>([]);
  const [albumTracksLoading, setAlbumTracksLoading] = useState(false);
  const [artistMatches, setArtistMatches] = useState<ArtistSearchMatch[]>([]);

  useEffect(() => {
    if (open) {
      closeBtnRef.current?.focus();
    }
  }, [open]);

  // Live artist-match discovery when searching in Library (offers instant 10-song Artist Mix)
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!open || activeTab !== 'library' || trimmed.length < 2) {
      setArtistMatches([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void window.sfm.library.searchArtists(trimmed, 4).then((res) => {
        if (!cancelled && res.ok) {
          setArtistMatches(res.data);
        }
      });
    }, 140);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, activeTab, searchQuery, libraryRevision]);

  // Fetch (and live-refresh on libraryRevision updates) tracks for the open Album Detail view
  useEffect(() => {
    if (!selectedAlbum) {
      setAlbumTracks([]);
      setAlbumTracksLoading(false);
      return;
    }
    let cancelled = false;
    setAlbumTracksLoading(true);
    void window.sfm.library.getAlbumTracks(selectedAlbum.albumKey).then((res) => {
      if (cancelled) return;
      setAlbumTracksLoading(false);
      if (res.ok) {
        setAlbumTracks(res.data);
        if (res.data.length === 0) {
          setSelectedAlbum(null);
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedAlbum, libraryRevision]);

  const handleEnqueueTrack = useCallback((track: TrackRecord) => {
    audioEngine.enqueueTrack(track);
  }, []);

  const handleSelectAlbum = useCallback((album: AlbumSummary) => {
    setSelectedAlbum(album);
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

  const handlePlayAlbumFromIndex = useCallback(
    (startIndex: number) => {
      if (!selectedAlbum || albumTracks.length === 0) return;
      onPlayAlbumTracks(selectedAlbum.albumTitle, albumTracks.slice(startIndex));
    },
    [selectedAlbum, albumTracks, onPlayAlbumTracks],
  );

  const handleShuffleAlbum = useCallback(() => {
    if (!selectedAlbum || albumTracks.length === 0) return;
    onPlayAlbumTracks(selectedAlbum.albumTitle, shuffleTracks(albumTracks));
  }, [selectedAlbum, albumTracks, onPlayAlbumTracks]);

  return (
    <>
      <div
        className={`drawer-scrim ${open ? 'open' : ''}`}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        className={`drawer-sheet ${open ? 'open' : ''}`}
        role="dialog"
        aria-modal={open ? 'true' : undefined}
        aria-hidden={!open}
        aria-label="Playing Next and Library"
        data-drawer-open={open ? 'true' : 'false'}
        inert={!open}
      >
        <div className="drawer-header">
          <div className="segmented-control" role="tablist" aria-label="Sheet views">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'queue'}
              className={`seg-btn ${activeTab === 'queue' ? 'active' : ''}`}
              onClick={() => onChangeTab('queue')}
            >
              Up Next
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'library'}
              className={`seg-btn ${activeTab === 'library' ? 'active' : ''}`}
              onClick={() => onChangeTab('library')}
            >
              Library
            </button>
          </div>

          <div className="drawer-header-actions">
            <button
              type="button"
              data-tab="settings"
              className="icon-circle-btn"
              aria-label="Open Settings Flyout"
              title="Settings"
              onClick={onOpenSettings}
            >
              <SettingsGearIcon size={16} />
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className="icon-circle-btn"
              aria-label="Close panel"
              onClick={onClose}
            >
              <CloseIcon size={13} />
            </button>
          </div>
        </div>

        {activeTab === 'queue' && (
          <div className="drawer-body">
            <div className="vibe-strip">
              <div className="vibe-strip-head">
                <span className="section-eyebrow">Playing Next</span>
                <span className="vibe-name" data-vibe-label="true">
                  {snapshot.vibeLabel}
                </span>
              </div>
              <form
                className="mood-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  onSubmitMoodShift(snapshot.moodPrompt);
                }}
              >
                <input
                  type="text"
                  className="sheet-input mood-input"
                  data-mood-input="true"
                  aria-label="Ask for a mood or artist mix and press Enter"
                  placeholder="Ask for a mood or artist mix…"
                  value={snapshot.moodPrompt}
                  onChange={(e) => audioEngine.setMoodPrompt(e.target.value)}
                />
                <button
                  type="submit"
                  className="mood-submit-btn"
                  data-mood-submit="true"
                  aria-label="Shift station mood"
                  title="Shift station mood"
                >
                  <ArrowUpIcon size={14} />
                </button>
              </form>
            </div>

            {snapshot.queue.length === 0 ? (
              <div className="empty-list-note">
                <p>Nothing queued yet.</p>
                <button
                  type="button"
                  className="text-link-btn"
                  onClick={() => onChangeTab('library')}
                >
                  Choose a song from Library
                </button>
              </div>
            ) : (
              <div className="track-list">
                {snapshot.queue.map((track, idx) => {
                  const isCurrent = idx === snapshot.queueIndex;
                  return (
                    <div
                      key={`${track.id}-${idx}`}
                      draggable
                      onDragStart={() => setDragFromIdx(idx)}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragOverIdx(idx);
                      }}
                      onDragLeave={() => {
                        if (dragOverIdx === idx) setDragOverIdx(null);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (dragFromIdx !== null && dragFromIdx !== idx) {
                          audioEngine.moveQueueItem(dragFromIdx, idx);
                        }
                        setDragFromIdx(null);
                        setDragOverIdx(null);
                      }}
                      onDragEnd={() => {
                        setDragFromIdx(null);
                        setDragOverIdx(null);
                      }}
                      className={`list-item ${isCurrent ? 'current' : ''} ${dragOverIdx === idx ? 'drag-over' : ''}`}
                    >
                      <button
                        type="button"
                        className="list-item-trigger"
                        onClick={() => void audioEngine.playQueueIndex(idx)}
                      >
                        <TrackThumb track={track} isCurrent={isCurrent} activePlaying={snapshot.isPlaying} />
                        <div className="list-item-main">
                          <div className="list-item-title">{track.displayTitle}</div>
                          <div className="list-item-sub">
                            {track.displayArtist}
                            {isCurrent ? ' · Now Playing' : ''}
                          </div>
                        </div>
                      </button>
                      <div className="list-item-actions">
                        <button
                          type="button"
                          className="row-icon-btn"
                          aria-label={`Move ${track.displayTitle} up`}
                          disabled={idx === 0}
                          onClick={() => audioEngine.moveQueueItem(idx, idx - 1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="row-icon-btn"
                          aria-label={`Move ${track.displayTitle} down`}
                          disabled={idx === snapshot.queue.length - 1}
                          onClick={() => audioEngine.moveQueueItem(idx, idx + 1)}
                        >
                          ↓
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {activeTab === 'library' && (
          <div className="drawer-body">
            {!(libraryView === 'albums' && selectedAlbum) && (
              <>
                <div className="search-field">
                  <SearchIcon size={14} />
                  <input
                    type="search"
                    className="sheet-input search-input-bare"
                    aria-label="Search local library"
                    placeholder={
                      libraryView === 'albums'
                        ? 'Search albums, artists, songs…'
                        : 'Search songs, artists, albums…'
                    }
                    value={searchQuery}
                    onChange={(e) => onSearchChange(e.target.value)}
                  />
                  <span className="search-count" aria-hidden="true">
                    {libraryView === 'albums' ? albums.length : tracks.length}
                  </span>
                </div>

                {artistMatches.length > 0 && (
                  <div className="artist-mix-strip" aria-label="Artist mix shortcuts">
                    {artistMatches.map((match) => (
                      <div key={match.name} className="artist-mix-pill">
                        <div className="artist-mix-meta">
                          <span className="artist-mix-name">{match.name}</span>
                          <span className="artist-mix-sub">
                            {match.trackCount} {match.trackCount === 1 ? 'track' : 'tracks'} in library
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn-sheet-primary artist-mix-btn"
                          data-start-artist-mix={match.name}
                          onClick={() => onStartArtistMix(match.name)}
                        >
                          Start 10-Song Mix
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="library-subbar">
                  <div
                    className="segmented-control library-sub-toggle"
                    role="tablist"
                    aria-label="Library view mode"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={libraryView === 'albums'}
                      data-library-view="albums"
                      className={`seg-btn seg-btn-sm ${libraryView === 'albums' ? 'active' : ''}`}
                      onClick={() => {
                        setLibraryView('albums');
                        setSelectedAlbum(null);
                      }}
                    >
                      Albums
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={libraryView === 'songs'}
                      data-library-view="songs"
                      className={`seg-btn seg-btn-sm ${libraryView === 'songs' ? 'active' : ''}`}
                      onClick={() => setLibraryView('songs')}
                    >
                      Songs
                    </button>
                  </div>
                </div>
              </>
            )}

            {libraryView === 'albums' ? (
              selectedAlbum ? (
                <div className="album-detail" data-album-detail="true">
                  <button
                    type="button"
                    className="album-back-btn"
                    data-album-back="true"
                    onClick={() => setSelectedAlbum(null)}
                  >
                    <ChevronLeftIcon size={15} />
                    <span>Albums</span>
                  </button>

                  <div className="album-detail-hero">
                    <div className="album-detail-art" aria-hidden="true">
                      {selectedAlbum.artworkUrl ? (
                        <img
                          src={selectedAlbum.artworkUrl}
                          alt=""
                          width={88}
                          height={88}
                          decoding="async"
                        />
                      ) : (
                        <MusicNoteIcon size={28} />
                      )}
                    </div>
                    <div className="album-detail-info">
                      <h3 className="album-detail-title">{selectedAlbum.albumTitle}</h3>
                      <p className="album-detail-artist">{selectedAlbum.artist}</p>
                      <p className="album-detail-meta">
                        {[
                          selectedAlbum.year ? String(selectedAlbum.year) : null,
                          `${albumTracks.length || selectedAlbum.trackCount} ${
                            (albumTracks.length || selectedAlbum.trackCount) === 1
                              ? 'song'
                              : 'songs'
                          }`,
                          formatAlbumTotalTime(selectedAlbum.totalDurationMs) || null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    </div>
                  </div>

                  <div className="album-detail-actions">
                    <button
                      type="button"
                      className="btn-sheet-primary album-action-btn"
                      data-album-play="true"
                      disabled={albumTracks.length === 0}
                      onClick={() => handlePlayAlbumFromIndex(0)}
                    >
                      <PlayIcon size={13} />
                      <span>Play</span>
                    </button>
                    <button
                      type="button"
                      className="btn-sheet album-action-btn"
                      data-album-shuffle="true"
                      disabled={albumTracks.length === 0}
                      onClick={handleShuffleAlbum}
                    >
                      <ShuffleIcon size={13} />
                      <span>Shuffle</span>
                    </button>
                  </div>

                  {albumTracksLoading && albumTracks.length === 0 ? (
                    <div className="empty-list-note">
                      <p>Loading tracks…</p>
                    </div>
                  ) : (
                    <div className="album-track-list">
                      {albumTracks.map((track, idx) => (
                        <AlbumTrackRow
                          key={track.id}
                          track={track}
                          index={idx}
                          albumArtist={selectedAlbum.artist}
                          isCurrent={snapshot.currentTrack?.id === track.id}
                          isPlaying={snapshot.isPlaying}
                          onPlayFromHere={handlePlayAlbumFromIndex}
                          onEnqueue={handleEnqueueTrack}
                        />
                      ))}
                    </div>
                  )}
                </div>
              ) : albums.length === 0 ? (
                <div className="empty-list-note">
                  <p>No matching albums found.</p>
                </div>
              ) : (
                <div className="album-grid" data-album-grid="true">
                  {albums.map((album) => (
                    <AlbumCard
                      key={album.albumKey}
                      album={album}
                      onSelect={handleSelectAlbum}
                      onQuickPlay={handleQuickPlayAlbum}
                    />
                  ))}
                </div>
              )
            ) : tracks.length === 0 ? (
              <div className="empty-list-note">
                <p>No matching songs found.</p>
              </div>
            ) : (
              <div className="track-list" data-song-list="true">
                {tracks.map((track) => (
                  <SongRow
                    key={track.id}
                    track={track}
                    isCurrent={snapshot.currentTrack?.id === track.id}
                    isPlaying={snapshot.isPlaying}
                    onPlaySeed={onPlaySeed}
                    onEnqueue={handleEnqueueTrack}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </aside>
    </>
  );
};
