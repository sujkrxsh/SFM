import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  computeTrackAlbumKey,
  type AnimatedArtworkRecord,
  type LrcDocument,
} from '../../shared/types';
import { audioEngine, type ClockTick, type PlayerSnapshot } from '../audio/audioEngine';
import type { BroadcastPhase } from '../audio/playbackFsm';
import type { BackdropPalette } from '../visuals/palette';
import type { AnimatedArtworkModalTarget } from './AnimatedArtworkModal';
import { AnimatedCoverMedia } from './AnimatedCoverMedia';
import { AzelmaOrb, type AzelmaOrbState } from './AzelmaOrb';
import { CrossfadeIcon } from './CrossfadeIcon';
import {
  LyricsIcon,
  MusicNoteIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PreviousIcon,
  QueueIcon,
  VolumeIcon,
} from './Icons';
import { LyricSpeechLane } from './LyricSpeechLane';

function formatElapsed(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

function formatRemaining(currentSec: number, durationSec: number): string {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return '−0:00';
  const rem = Math.max(0, Math.ceil(durationSec - currentSec));
  const mins = Math.floor(rem / 60);
  const secs = rem % 60;
  return `−${mins}:${secs.toString().padStart(2, '0')}`;
}

function getOrbState(phase: BroadcastPhase): AzelmaOrbState {
  switch (phase) {
    case 'PLANNING':
    case 'TTS_PENDING':
    case 'SHIFT_REQUESTED':
    case 'READY':
      return 'planning';
    case 'DJ_SPEAKING':
      return 'speaking';
    default:
      return 'idle';
  }
}

interface PlayerStageProps {
  snapshot: PlayerSnapshot;
  palette: BackdropPalette;
  voicePalette?: readonly [string, string, string];
  hostAvatarUrl?: string | null;
  lyrics: LrcDocument | null;
  lyricsVisible: boolean;
  onToggleLyrics: () => void;
  trackCount: number;
  isScanning?: boolean;
  voiceReady: boolean;
  hostDisplayName?: string;
  drawerOpen: boolean;
  morphStage?: 'idle' | 'morphing' | 'entered';
  animatedArtworkMap?: Readonly<Record<string, AnimatedArtworkRecord>>;
  onOpenAnimatedArtwork?: (target: AnimatedArtworkModalTarget) => void;
  onRemoveAnimatedArtwork?: (albumKey: string) => void;
  onDjShift: () => void;
  onOpenDrawer: (tab: 'queue' | 'library' | 'settings') => void;
}

export const PlayerStage: React.FC<PlayerStageProps> = ({
  snapshot,
  palette,
  voicePalette,
  hostAvatarUrl = null,
  lyrics,
  lyricsVisible,
  onToggleLyrics,
  trackCount,
  isScanning = false,
  voiceReady,
  hostDisplayName = 'SFM Host',
  drawerOpen,
  morphStage = 'idle',
  animatedArtworkMap,
  onOpenAnimatedArtwork,
  onRemoveAnimatedArtwork,
  onDjShift,
  onOpenDrawer,
}) => {
  const [clock, setClock] = useState<ClockTick>({
    currentTimeSec: 0,
    durationSec: 0,
    speechElapsedMs: null,
  });

  // Track previous artwork URL briefly for choreographed cover-dissolve + scale-bloom on track change
  const prevTrackIdRef = useRef<number | null>(null);
  const prevArtworkUrlRef = useRef<string | null>(null);
  const [dissolveOutUrl, setDissolveOutUrl] = useState<string | null>(null);
  const [scrubDragging, setScrubDragging] = useState(false);
  const [volDragging, setVolDragging] = useState(false);

  const readVoiceAmplitude = useCallback(() => audioEngine.getVoiceAmplitude(), []);

  // Subscribe locally to audio & speech clocks so App root never re-renders on every tick
  useEffect(() => {
    return audioEngine.subscribeClock(setClock);
  }, []);

  const track = snapshot.currentTrack;
  const orbState = getOrbState(snapshot.broadcast.phase);
  const trackAlbumKey = track ? computeTrackAlbumKey(track) : null;
  const activeAnimatedArt =
    trackAlbumKey && animatedArtworkMap ? animatedArtworkMap[trackAlbumKey] ?? null : null;

  useEffect(() => {
    const curId = track?.id ?? null;
    const curArt = track?.artworkUrl ?? null;
    if (prevTrackIdRef.current !== null && prevTrackIdRef.current !== curId && prevArtworkUrlRef.current) {
      setDissolveOutUrl(prevArtworkUrlRef.current);
      const t = setTimeout(() => setDissolveOutUrl(null), 460);
      prevTrackIdRef.current = curId;
      prevArtworkUrlRef.current = curArt;
      return () => clearTimeout(t);
    }
    prevTrackIdRef.current = curId;
    prevArtworkUrlRef.current = curArt;
    return undefined;
  }, [track?.id, track?.artworkUrl]);

  if (trackCount === 0 && !track) {
    return (
      <section className="stage-container solo" aria-label="Empty library" data-empty-library="true">
        <div className="empty-stage">
          <AzelmaOrb
            size="hero"
            state={isScanning ? 'planning' : 'idle'}
            palette={palette}
            voicePalette={voicePalette}
            useVoicePaletteOnly
            hostDisplayName={hostDisplayName}
            voiceReady={voiceReady}
            interactive={false}
            showCaption={false}
            getVoiceAmplitude={readVoiceAmplitude}
          />
          <h1>{isScanning ? 'Scanning Your Library…' : 'Your Library Is Empty'}</h1>
          <p>
            {isScanning
              ? 'Reading audio tags and artwork from your approved folders. Songs will appear automatically as soon as the scan finishes.'
              : 'No supported tracks were found in your approved folders yet. Add a music folder or drop MP3, FLAC, WAV, M4A, OGG, or OPUS files inside—SFM detects them automatically.'}
          </p>
          {!isScanning && (
            <button
              type="button"
              className="btn-apple-primary"
              onClick={() => onOpenDrawer('settings')}
            >
              Manage Music Folders
            </button>
          )}
        </div>
      </section>
    );
  }

  const isSpeaking =
    snapshot.broadcast.phase === 'DJ_SPEAKING' && snapshot.activeSpeechCues.length > 0;
  const hasLyrics = Boolean(lyrics && lyrics.lines.length > 0);
  const showRightLane = isSpeaking || (lyricsVisible && hasLyrics);

  const maxDuration = clock.durationSec > 0 ? clock.durationSec : (track?.durationMs ?? 0) / 1000;
  const clampedCur = Math.min(clock.currentTimeSec, maxDuration > 0 ? maxDuration : 0);
  const progressPct = maxDuration > 0 ? Math.min(100, (clampedCur / maxDuration) * 100) : 0;
  const volumePct = snapshot.muted ? 0 : Math.round(snapshot.volume * 100);

  const stageMorphClass =
    morphStage === 'morphing'
      ? 'stage-morph-entering'
      : morphStage === 'entered'
        ? 'stage-morph-entered'
        : '';

  return (
    <section
      className={`stage-container ${showRightLane ? 'split' : 'solo'} ${stageMorphClass}`}
      aria-label="Now playing"
    >
      <div className="player-column">
        {track ? (
          <div className="artwork-ambient-wrap stage-bloom-item stage-bloom-art">
            {track.artworkUrl && (
              <div
                className={`artwork-halo ${snapshot.isPlaying ? 'playing' : 'paused'}`}
                aria-hidden="true"
                data-artwork-halo="true"
              >
                <img src={track.artworkUrl} alt="" width={400} height={400} />
              </div>
            )}
            <div className={`artwork-stage ${snapshot.isPlaying ? 'playing' : 'paused'}`}>
              {dissolveOutUrl && (
                <img
                  src={dissolveOutUrl}
                  alt=""
                  aria-hidden="true"
                  width={400}
                  height={400}
                  className="artwork-dissolve-out"
                />
              )}
              {track.artworkUrl ? (
                <img
                  key={`art-${track.id}`}
                  src={track.artworkUrl}
                  alt={`${track.displayTitle} album artwork`}
                  width={400}
                  height={400}
                  className="artwork-cover-bloom"
                />
              ) : (
                <div key={`ph-${track.id}`} className="artwork-placeholder artwork-cover-bloom" aria-hidden="true">
                  <MusicNoteIcon size={44} />
                  <span>{track.displayAlbum}</span>
                </div>
              )}
              <AnimatedCoverMedia
                animatedArtwork={activeAnimatedArt}
                isPlaying={snapshot.isPlaying}
              />
              {onOpenAnimatedArtwork && trackAlbumKey && (
                <div className="artwork-motion-overlay">
                  <button
                    type="button"
                    className={`artwork-motion-btn ${activeAnimatedArt ? 'active' : ''}`}
                    aria-label={
                      activeAnimatedArt ? 'Manage Animated Artwork' : 'Add Animated Artwork'
                    }
                    title={
                      activeAnimatedArt ? 'Animated Artwork (Active)' : 'Add Animated Artwork'
                    }
                    data-open-animated-art="stage"
                    onClick={() =>
                      onOpenAnimatedArtwork({
                        albumKey: trackAlbumKey,
                        albumTitle: track.displayAlbum,
                        artistName: track.embeddedAlbumArtist || track.displayArtist,
                        staticArtworkUrl: track.artworkUrl,
                      })
                    }
                  >
                    <span className="artwork-motion-dot" aria-hidden="true" />
                    <span>{activeAnimatedArt ? 'Animated' : 'Animated Art'}</span>
                  </button>
                  {activeAnimatedArt && onRemoveAnimatedArtwork && (
                    <button
                      type="button"
                      className="artwork-motion-remove-btn"
                      aria-label="Remove Animated Artwork"
                      title="Remove Animated Artwork"
                      onClick={() => onRemoveAnimatedArtwork(trackAlbumKey)}
                    >
                      ×
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="standby-orb-stage" data-standby-beacon="true">
            <AzelmaOrb
              size="hero"
              state={orbState}
              palette={palette}
              voicePalette={voicePalette}
              useVoicePaletteOnly
              hostDisplayName={hostDisplayName}
              voiceReady={voiceReady}
              interactive={false}
              showCaption={false}
              getVoiceAmplitude={readVoiceAmplitude}
            />
            <button
              type="button"
              className="standby-library-trigger"
              onClick={() => onOpenDrawer('library')}
            >
              Browse Albums
            </button>
          </div>
        )}

        <div className="track-meta stage-bloom-item stage-bloom-meta">
          <h2 key={`title-${track?.id ?? 'none'}`} className="track-meta-bloom">
            {track ? track.displayTitle : 'Not Playing'}
          </h2>
          <p key={`sub-${track?.id ?? 'none'}`} className="track-meta-bloom">
            {track
              ? `${track.displayArtist}${track.displayAlbum !== 'Unknown Album' ? ` — ${track.displayAlbum}` : ''}`
              : 'Press Q or open Library to pick your first song'}
          </p>
        </div>

        <div className={`scrubber-row stage-bloom-item stage-bloom-controls ${scrubDragging ? 'is-dragging' : ''}`}>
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
          <div className="scrubber-times">
            <span>{formatElapsed(clampedCur)}</span>
            <span>{formatRemaining(clampedCur, maxDuration)}</span>
          </div>
        </div>

        {/* Pure borderless Apple Music transport controls sitting directly on the ambient backdrop */}
        <div className="transport-controls stage-bloom-item stage-bloom-controls" role="group" aria-label="Playback controls">
          <button
            type="button"
            className="glyph-btn"
            aria-label="Previous track"
            disabled={!track}
            onClick={() => void audioEngine.previous()}
          >
            <PreviousIcon size={24} />
          </button>
          <button
            type="button"
            className="glyph-btn play-hero"
            aria-label={snapshot.isPlaying ? 'Pause' : 'Play'}
            disabled={!track && snapshot.queue.length === 0}
            onClick={() => void audioEngine.togglePlayPause()}
          >
            <CrossfadeIcon
              active={snapshot.isPlaying}
              size={34}
              iconA={<PlayIcon size={34} />}
              iconB={<PauseIcon size={34} />}
            />
          </button>
          <button
            type="button"
            className="glyph-btn"
            aria-label="Next track"
            disabled={snapshot.queueIndex + 1 >= snapshot.queue.length}
            onClick={() => void audioEngine.next(true)}
          >
            <NextIcon size={24} />
          </button>
        </div>

        {/* Slim translucent volume track (Apple Music / Noctis proportion) */}
        <div className={`volume-row ${volDragging ? 'is-dragging' : ''}`}>
          <button
            type="button"
            className="glyph-btn-xs"
            aria-label={snapshot.muted ? 'Unmute volume' : 'Mute volume'}
            onClick={() => audioEngine.toggleMute()}
          >
            <VolumeIcon size={15} muted={snapshot.muted} level={snapshot.volume} />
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

        {/* Quiet bottom utility bar: Lyrics, Azelma Broadcast Shift, Playing Next / Library */}
        <div className="utility-bar stage-bloom-item stage-bloom-utility" role="group" aria-label="Broadcast and view controls">
          <button
            type="button"
            className={`utility-btn ${showRightLane && !isSpeaking ? 'active' : ''}`}
            aria-label={lyricsVisible ? 'Hide lyrics' : 'Show lyrics'}
            aria-pressed={lyricsVisible && hasLyrics}
            disabled={!hasLyrics && !isSpeaking}
            title={
              hasLyrics
                ? lyrics?.synced === false
                  ? 'Lyrics (static)'
                  : 'Synced lyrics'
                : 'No lyrics found for this track'
            }
            onClick={onToggleLyrics}
          >
            <LyricsIcon size={18} />
          </button>

          <div
            className={`stage-orb-anchor ${morphStage === 'morphing' ? 'orb-flip-hidden' : ''}`}
            data-stage-orb-anchor="true"
          >
            <AzelmaOrb
              size="stage"
              state={orbState}
              palette={palette}
              voicePalette={voicePalette}
              avatarUrl={hostAvatarUrl}
              hostDisplayName={hostDisplayName}
              voiceReady={voiceReady}
              disabled={trackCount === 0 && !voiceReady && !isSpeaking}
              getVoiceAmplitude={readVoiceAmplitude}
              onClick={onDjShift}
            />
          </div>

          <button
            type="button"
            className={`utility-btn ${drawerOpen ? 'active' : ''}`}
            aria-label="Open Playing Next and Library"
            aria-expanded={drawerOpen}
            title="Playing Next & Library (Q)"
            onClick={() => onOpenDrawer(snapshot.queue.length > 0 ? 'queue' : 'library')}
          >
            <QueueIcon size={18} />
          </button>
        </div>

        {snapshot.lastError && (
          <p className="inline-error" role="alert">
            {snapshot.lastError}
          </p>
        )}
      </div>

      {showRightLane && (
        <LyricSpeechLane
          lyrics={lyrics}
          currentTimeSec={clock.currentTimeSec}
          isPlaying={snapshot.isPlaying}
          isSpeaking={isSpeaking}
          hostDisplayName={hostDisplayName}
          speechKind={snapshot.activeSpeechKind}
          speechCues={snapshot.activeSpeechCues}
          speechElapsedMs={clock.speechElapsedMs}
          onSeekSec={(sec) => audioEngine.seek(sec)}
          onCancelSpeech={() => audioEngine.cancelActiveSpeech()}
        />
      )}
    </section>
  );
};
