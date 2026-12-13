import React, { useEffect, useState } from 'react';
import { audioEngine, type ClockTick, type PlayerSnapshot } from '../audio/audioEngine';
import { CrossfadeIcon } from './CrossfadeIcon';
import {
  MusicNoteIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PreviousIcon,
  QueueIcon,
  VolumeIcon,
} from './Icons';
import { LikeButton } from './MicroInteractions';
import { useFavoriteTracks } from './useFavoriteTracks';

interface MiniPlayerDockProps {
  snapshot: PlayerSnapshot;
  onExpandDjMode: () => void;
  onOpenQueue: () => void;
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Persistent Spotify / Apple Music / YT Music-style bottom Now Playing dock shown
 * when browsing Albums or Tracks views:
 * - Rule 5 (Stretch moving knobs 12%) + Rule 14 (Don't tween while held) on scrubber & volume
 * - Rule 18 (Crossfade icons + blur) on Play/Pause
 * - Rule 4 (Scale to 0.97 on press) + Rule 10/11/12/15 (Enter from bottom trigger at 0.95)
 */
export const MiniPlayerDock: React.FC<MiniPlayerDockProps> = ({
  snapshot,
  onExpandDjMode,
  onOpenQueue,
}) => {
  const [clock, setClock] = useState<ClockTick>({
    currentTimeSec: 0,
    durationSec: 0,
    speechElapsedMs: null,
  });
  const [scrubDragging, setScrubDragging] = useState(false);
  const [volDragging, setVolDragging] = useState(false);
  const { isLiked, toggleLike } = useFavoriteTracks();

  useEffect(() => audioEngine.subscribeClock(setClock), []);

  const track = snapshot.currentTrack;
  const maxDuration = clock.durationSec > 0 ? clock.durationSec : (track?.durationMs ?? 0) / 1000;
  const clampedCur = Math.min(clock.currentTimeSec, maxDuration > 0 ? maxDuration : 0);
  const progressPct = maxDuration > 0 ? Math.min(100, (clampedCur / maxDuration) * 100) : 0;
  const volumePct = snapshot.muted ? 0 : Math.round(snapshot.volume * 100);
  const thumb = track?.thumbnailUrl ?? track?.artworkUrl ?? null;

  return (
    <footer
      className="mini-player-dock"
      aria-label="Now playing dock"
      data-mini-player-dock="true"
    >
      <div className="mini-dock-left">
        <button
          type="button"
          className="mini-dock-track"
          aria-label="Return to DJ Mode and Now Playing"
          onClick={onExpandDjMode}
        >
          <span className="mini-dock-art" aria-hidden="true">
            {thumb ? (
              <img src={thumb} alt="" width={44} height={44} decoding="async" />
            ) : (
              <MusicNoteIcon size={18} />
            )}
          </span>
          <span className="mini-dock-meta">
            <strong>{track ? track.displayTitle : 'Not Playing'}</strong>
            <span>{track ? track.displayArtist : 'Pick any album or song to start'}</span>
          </span>
        </button>
        {track && (
          <LikeButton
            liked={isLiked(track.id)}
            label={track.displayTitle}
            onToggle={() => toggleLike(track.id)}
          />
        )}
      </div>

      <div className="mini-dock-center">
        <div className="mini-dock-controls" role="group" aria-label="Playback controls">
          <button
            type="button"
            className="mini-dock-btn"
            aria-label="Previous track"
            disabled={!track}
            onClick={() => void audioEngine.previous()}
          >
            <PreviousIcon size={16} />
          </button>
          <button
            type="button"
            className="mini-dock-btn mini-dock-play"
            aria-label={snapshot.isPlaying ? 'Pause' : 'Play'}
            disabled={!track && snapshot.queue.length === 0}
            onClick={() => void audioEngine.togglePlayPause()}
          >
            <CrossfadeIcon
              active={snapshot.isPlaying}
              size={18}
              iconA={<PlayIcon size={18} />}
              iconB={<PauseIcon size={18} />}
            />
          </button>
          <button
            type="button"
            className="mini-dock-btn"
            aria-label="Next track"
            disabled={snapshot.queueIndex + 1 >= snapshot.queue.length}
            onClick={() => void audioEngine.next(true)}
          >
            <NextIcon size={16} />
          </button>
        </div>

        <div className={`mini-dock-scrubber ${scrubDragging ? 'is-dragging' : ''}`}>
          <span className="mini-dock-time">{formatTime(clampedCur)}</span>
          <div className="scrubber-track-wrap">
            <div className="scrubber-track-visual" aria-hidden="true">
              <div className="scrubber-track-fill" style={{ width: `${progressPct}%` }} />
              <span className="slider-knob" style={{ left: `${progressPct}%` }} />
            </div>
            <input
              type="range"
              className="scrubber-native"
              aria-label="Seek playback position"
              min={0}
              max={Math.max(1, maxDuration)}
              step={0.1}
              value={clampedCur}
              disabled={!track}
              onPointerDown={() => setScrubDragging(true)}
              onPointerUp={() => setScrubDragging(false)}
              onPointerCancel={() => setScrubDragging(false)}
              onBlur={() => setScrubDragging(false)}
              onChange={(e) => audioEngine.seek(Number(e.target.value))}
            />
          </div>
          <span className="mini-dock-time">{formatTime(maxDuration)}</span>
        </div>
      </div>

      <div className="mini-dock-right">
        <div className={`mini-dock-volume ${volDragging ? 'is-dragging' : ''}`}>
          <button
            type="button"
            className="glyph-btn-xs"
            aria-label={snapshot.muted ? 'Unmute' : 'Mute'}
            onClick={() => audioEngine.toggleMute()}
          >
            <VolumeIcon size={14} muted={snapshot.muted} level={snapshot.volume} />
          </button>
          <div className="volume-track-wrap">
            <div className="volume-track-visual" aria-hidden="true">
              <div className="volume-track-fill" style={{ width: `${volumePct}%` }} />
              <span className="slider-knob" style={{ left: `${volumePct}%` }} />
            </div>
            <input
              type="range"
              className="scrubber-native"
              aria-label="Volume"
              min={0}
              max={1}
              step={0.01}
              value={snapshot.muted ? 0 : snapshot.volume}
              onPointerDown={() => setVolDragging(true)}
              onPointerUp={() => setVolDragging(false)}
              onPointerCancel={() => setVolDragging(false)}
              onBlur={() => setVolDragging(false)}
              onChange={(e) => audioEngine.setVolume(Number(e.target.value))}
            />
          </div>
        </div>

        <button
          type="button"
          className="mini-dock-btn"
          aria-label="Open Up Next queue"
          title="Up Next (Q)"
          onClick={onOpenQueue}
        >
          <QueueIcon size={16} />
        </button>
      </div>
    </footer>
  );
};
