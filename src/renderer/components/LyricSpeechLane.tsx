import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LrcDocument } from '../../shared/types';
import { audioEngine } from '../audio/audioEngine';
import {
  findActiveSpeechCueIndex,
  type SpeechCue,
} from '../audio/captionSync';
import {
  computeWordProgress,
  detectActiveInterlude,
  findActiveLrcLine,
  MANUAL_SCROLL_YIELD_MS,
  resolveLaneTransition,
  shouldSnapLyricsScroll,
  SpringScrollController,
  type LaneDisplayMode,
} from './lyricScrollController';

interface LyricSpeechLaneProps {
  lyrics: LrcDocument | null;
  currentTimeSec: number;
  isPlaying: boolean;
  isSpeaking: boolean;
  hostDisplayName?: string;
  speechKind?: 'bumper' | 'lead-in' | null;
  speechCues: readonly SpeechCue[];
  speechElapsedMs: number | null;
  onSeekSec: (sec: number) => void;
  onCancelSpeech: () => void;
}

function getReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export const LyricSpeechLane: React.FC<LyricSpeechLaneProps> = ({
  lyrics,
  currentTimeSec,
  isPlaying,
  isSpeaking,
  hostDisplayName = 'SFM Host',
  speechKind = null,
  speechCues,
  speechElapsedMs,
  onSeekSec,
  onCancelSpeech,
}) => {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lineButtonMapRef = useRef<Map<number, HTMLButtonElement | null>>(new Map());
  const wordSpanMapRef = useRef<Map<number, Array<HTMLSpanElement | null>>>(new Map());
  const interludeDotRefs = useRef<Array<HTMLSpanElement | null>>([null, null, null]);
  const springRef = useRef<SpringScrollController>(new SpringScrollController());

  const prevModeRef = useRef<LaneDisplayMode | null>(null);
  const prevLyricsRef = useRef<LrcDocument | null>(null);
  const prevActiveIdxRef = useRef<number>(-1);
  const lastPaintedLineIdxRef = useRef<number>(-2);
  const prevTimeMsRef = useRef<number>(0);
  const userClickedSeekRef = useRef<boolean>(false);
  const yieldRecenterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [recenterTick, setRecenterTick] = useState(0);

  const laneMode: LaneDisplayMode = isSpeaking && speechCues.length > 0 ? 'speech' : 'lyrics';
  const isSynced = lyrics?.synced !== false;
  const isWordSynced = Boolean(isSynced && lyrics?.wordSynced);
  const currentTimeMs = currentTimeSec * 1000;

  const activeLrcIdx =
    laneMode === 'lyrics' && isSynced && lyrics
      ? findActiveLrcLine(lyrics.lines, currentTimeMs)
      : -1;

  // Detect active instrumental interlude (> 6 s intro or inter-line gap)
  const activeInterlude = useMemo(
    () =>
      isSynced && lyrics
        ? detectActiveInterlude(lyrics.lines, activeLrcIdx, currentTimeMs, laneMode === 'speech')
        : null,
    [isSynced, lyrics, activeLrcIdx, currentTimeMs, laneMode],
  );

  // Clear stale refs whenever lyrics document identity changes
  useEffect(() => {
    lineButtonMapRef.current.clear();
    wordSpanMapRef.current.clear();
    lastPaintedLineIdxRef.current = -2;
  }, [lyrics]);

  // Helper: compute centered scrollTop for the active lyric line inside container
  const computeTargetScrollTop = useCallback((lineIdx: number): number | null => {
    const container = scrollContainerRef.current;
    if (!container) return null;
    const targetEl = lineButtonMapRef.current.get(lineIdx >= 0 ? lineIdx : 0);
    if (!targetEl) return null;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    const desired = targetEl.offsetTop + targetEl.offsetHeight / 2 - container.clientHeight / 2;
    return Math.max(0, Math.min(maxScroll, desired));
  }, []);

  // Helper: sync per-word `--word-progress` (0..1) and interlude dots directly on DOM.
  // Optimized for 60/120fps: only paints the active + previous line during rAF ticks (full sweep on seek/track change).
  const paintKaraokeAndInterlude = useCallback(
    (liveMs: number, curIdx: number, reducedMotion: boolean, forceFull = false) => {
      if (isWordSynced && lyrics) {
        const lineCount = lyrics.lines.length;
        const prevPainted = lastPaintedLineIdxRef.current;
        const needFull = forceFull || prevPainted === -2 || Math.abs(curIdx - prevPainted) > 1;
        lastPaintedLineIdxRef.current = curIdx;

        const paintLine = (lineIdx: number) => {
          if (lineIdx < 0 || lineIdx >= lineCount) return;
          const words = lyrics.lines[lineIdx].words;
          const spans = wordSpanMapRef.current.get(lineIdx);
          if (!words || !spans) return;

          const isCurrentLine = lineIdx === curIdx;
          const isLinePast = curIdx >= 0 && lineIdx < curIdx;

          for (let wIdx = 0; wIdx < words.length; wIdx++) {
            const el = spans[wIdx];
            if (!el) continue;
            const res = computeWordProgress(words[wIdx], liveMs, isCurrentLine, isLinePast);
            const progStr = res.progress.toFixed(3);
            if (el.dataset.lastProg !== progStr) {
              el.dataset.lastProg = progStr;
              el.style.setProperty('--word-progress', progStr);
            }
            if (el.dataset.wordState !== res.state) {
              el.dataset.wordState = res.state;
            }

            if (res.state === 'active' && !reducedMotion) {
              const bell = Math.sin(res.progress * Math.PI);
              const liftPx = (-2.1 * bell).toFixed(2);
              const scale = (1 + 0.028 * bell).toFixed(4);
              el.style.transform = `translate3d(0, ${liftPx}px, 0) scale(${scale})`;
            } else if (el.style.transform) {
              el.style.transform = '';
            }
          }
        };

        if (needFull) {
          for (let lineIdx = 0; lineIdx < lineCount; lineIdx++) {
            paintLine(lineIdx);
          }
        } else {
          if (prevPainted >= 0 && prevPainted !== curIdx) {
            paintLine(prevPainted);
          }
          if (curIdx >= 0) {
            paintLine(curIdx);
          }
        }
      }

      const inter = activeInterludeRef.current;
      if (inter) {
        const spanMs = Math.max(1, inter.endMs - inter.startMs);
        const progress = Math.min(1, Math.max(0, (liveMs - inter.startMs) / spanMs));
        for (let d = 0; d < 3; d++) {
          const dot = interludeDotRefs.current[d];
          if (!dot) continue;
          const segStart = d / 3;
          const segEnd = (d + 1) / 3;
          const local = Math.min(1, Math.max(0, (progress - segStart) / (segEnd - segStart)));
          const opacity = 0.25 + 0.74 * local;
          const scale = reducedMotion ? 1 : 0.84 + 0.28 * Math.sin(local * Math.PI * 0.5);
          dot.style.opacity = opacity.toFixed(2);
          dot.style.transform = `scale(${scale.toFixed(3)})`;
        }
      }
    },
    [isWordSynced, lyrics],
  );

  // Refs for single rAF loop
  const activeLrcIdxRef = useRef(activeLrcIdx);
  const activeInterludeRef = useRef(activeInterlude);
  const isPlayingRef = useRef(isPlaying);
  const currentTimeMsRef = useRef(currentTimeMs);
  activeLrcIdxRef.current = activeLrcIdx;
  activeInterludeRef.current = activeInterlude;
  isPlayingRef.current = isPlaying;
  currentTimeMsRef.current = currentTimeMs;

  // Deterministic scroll target update & immediate snap vs spring glide
  useLayoutEffect(() => {
    const laneTransition = resolveLaneTransition(prevModeRef.current, laneMode);
    prevModeRef.current = laneMode;

    if (laneMode !== 'lyrics' || !isSynced || !lyrics) {
      prevActiveIdxRef.current = -1;
      prevTimeMsRef.current = currentTimeMs;
      return;
    }

    const trackChanged = prevLyricsRef.current !== lyrics;
    const timeJumpMs = currentTimeMs - prevTimeMsRef.current;
    const prevIdx = prevActiveIdxRef.current;
    const userClickedSeek = userClickedSeekRef.current;

    prevLyricsRef.current = lyrics;
    prevActiveIdxRef.current = activeLrcIdx;
    prevTimeMsRef.current = currentTimeMs;
    userClickedSeekRef.current = false;

    const targetTop = computeTargetScrollTop(activeLrcIdx);
    const container = scrollContainerRef.current;
    if (targetTop === null || !container) return;

    const reducedMotion = getReducedMotion();
    const shouldSnap = shouldSnapLyricsScroll({
      trackChanged,
      fromSpeech: laneTransition.shouldSnapLyrics,
      prevIdx,
      nextIdx: activeLrcIdx,
      timeJumpMs,
      userClickedSeek,
      reducedMotion,
    });

    const spring = springRef.current;
    const nowMs = performance.now();

    if (shouldSnap) {
      spring.clearUserYield();
      if (yieldRecenterTimerRef.current) {
        clearTimeout(yieldRecenterTimerRef.current);
        yieldRecenterTimerRef.current = null;
      }
      const snapped = spring.snapTo(targetTop);
      container.scrollTop = snapped;
    } else {
      spring.setTarget(targetTop, container.scrollTop, nowMs);
    }

    // Immediate synchronous karaoke paint when paused or on seek/track-change/line-change
    if (!isPlaying || shouldSnap) {
      const liveMs = isPlaying ? audioEngine.getLivePlaybackTimeMs() : currentTimeMs;
      paintKaraokeAndInterlude(liveMs, activeLrcIdx, reducedMotion, shouldSnap);
    }
  }, [
    laneMode,
    isSynced,
    lyrics,
    activeLrcIdx,
    currentTimeMs,
    isPlaying,
    recenterTick,
    computeTargetScrollTop,
    paintKaraokeAndInterlude,
  ]);

  // Manual user scroll detection -> yields auto-scroll for 2.5 s then smoothly re-centers
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || laneMode !== 'lyrics' || !isSynced) return;

    const registerManualScroll = () => {
      const nowMs = performance.now();
      springRef.current.onUserScroll(container.scrollTop, nowMs, MANUAL_SCROLL_YIELD_MS);
      if (yieldRecenterTimerRef.current) {
        clearTimeout(yieldRecenterTimerRef.current);
      }
      yieldRecenterTimerRef.current = setTimeout(() => {
        yieldRecenterTimerRef.current = null;
        const targetTop = computeTargetScrollTop(activeLrcIdxRef.current);
        const curContainer = scrollContainerRef.current;
        if (targetTop !== null && curContainer) {
          springRef.current.setTarget(targetTop, curContainer.scrollTop, performance.now());
          setRecenterTick((n) => n + 1);
        }
      }, MANUAL_SCROLL_YIELD_MS + 20);
    };

    container.addEventListener('wheel', registerManualScroll, { passive: true });
    container.addEventListener('touchstart', registerManualScroll, { passive: true });
    container.addEventListener('pointerdown', registerManualScroll, { passive: true });

    return () => {
      container.removeEventListener('wheel', registerManualScroll);
      container.removeEventListener('touchstart', registerManualScroll);
      container.removeEventListener('pointerdown', registerManualScroll);
      if (yieldRecenterTimerRef.current) {
        clearTimeout(yieldRecenterTimerRef.current);
        yieldRecenterTimerRef.current = null;
      }
    };
  }, [laneMode, isSynced, lyrics, computeTargetScrollTop]);

  // Single rAF loop: runs ONLY while playing (or while spring scroll is actively settling)
  useEffect(() => {
    if (laneMode !== 'lyrics' || !isSynced || !lyrics) {
      return;
    }

    const reducedMotion = getReducedMotion();
    const shouldRunLoop =
      isPlaying || (!reducedMotion && springRef.current.isAnimating());

    if (!shouldRunLoop) {
      // One crisp paint when paused so word fill matches exact paused position
      paintKaraokeAndInterlude(currentTimeMsRef.current, activeLrcIdxRef.current, reducedMotion);
      return;
    }

    let rafId = 0;
    let lastFramePerf = performance.now();
    let lastAudioMs = audioEngine.getLivePlaybackTimeMs();
    let lastAudioPerf = lastFramePerf;

    const applyFrame = (nowPerf: number) => {
      if (document.visibilityState === 'hidden') {
        lastFramePerf = nowPerf;
        rafId = requestAnimationFrame(applyFrame);
        return;
      }

      const dtMs = Math.max(1, nowPerf - lastFramePerf);
      lastFramePerf = nowPerf;

      // 1. Advance spring-damped container scroll if active and not yielded to manual user scroll
      const container = scrollContainerRef.current;
      const spring = springRef.current;
      if (container && !reducedMotion && spring.isAnimating()) {
        const nextPos = spring.step(dtMs, nowPerf, container.scrollTop);
        if (nextPos !== null) {
          container.scrollTop = nextPos;
        }
      }

      // 2. Drive per-word `--word-progress` (0..1) and interlude dots ONLY while playing
      if (isPlayingRef.current) {
        const rawAudioMs = audioEngine.getLivePlaybackTimeMs();
        let liveMs = rawAudioMs;
        if (Math.abs(rawAudioMs - lastAudioMs) > 0.5) {
          lastAudioMs = rawAudioMs;
          lastAudioPerf = nowPerf;
        } else {
          const extra = Math.min(36, Math.max(0, nowPerf - lastAudioPerf));
          liveMs = rawAudioMs + extra;
        }

        paintKaraokeAndInterlude(liveMs, activeLrcIdxRef.current, reducedMotion);
        rafId = requestAnimationFrame(applyFrame);
      } else if (!reducedMotion && spring.isAnimating()) {
        // Keep settling spring scroll cleanly even if paused after yield expires, then stop!
        rafId = requestAnimationFrame(applyFrame);
      } else {
        rafId = 0;
      }
    };

    rafId = requestAnimationFrame(applyFrame);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [
    laneMode,
    isSynced,
    isWordSynced,
    isPlaying,
    lyrics,
    activeLrcIdx,
    recenterTick,
    paintKaraokeAndInterlude,
  ]);

  if (laneMode === 'speech') {
    const elapsed = speechElapsedMs ?? 0;
    const activeCueIdx = findActiveSpeechCueIndex(speechCues, elapsed);

    return (
      <aside
        className="editorial-lane"
        aria-label="Live radio host speech"
        data-lane-mode="speech"
        data-speech-kind={speechKind ?? 'lead-in'}
      >
        <div key="speech-surface" className="editorial-lane-surface lane-crossfade-in">
          <div className="editorial-lane-head">
            <span className="azelma-label">
              <span className="azelma-live-dot" aria-hidden="true" />
              <span>{hostDisplayName}</span>
            </span>
            <button
              type="button"
              className="text-action-btn"
              aria-label="Skip host speech"
              onClick={onCancelSpeech}
            >
              Skip
            </button>
          </div>

          <div className="speech-stage" aria-live="polite">
            {speechCues.map((cue, idx) => {
              const isPast = activeCueIdx > idx || (activeCueIdx === -1 && elapsed >= cue.endMs);
              const isActive = idx === activeCueIdx;
              return (
                <p
                  key={`${cue.startMs}-${idx}`}
                  className={`speech-cue-line speech-cue-stagger ${isActive ? 'active' : isPast ? 'past' : ''}`}
                  style={{ '--cue-idx': idx } as React.CSSProperties}
                  data-cue-active={isActive ? 'true' : undefined}
                >
                  {cue.text}
                </p>
              );
            })}
          </div>
        </div>
      </aside>
    );
  }

  if (!isSynced) {
    return (
      <aside
        className="editorial-lane"
        aria-label="Lyrics"
        data-lane-mode="lyrics"
        data-lyrics-synced="false"
      >
        <div key="static-lyrics-surface" className="editorial-lane-surface lane-crossfade-in">
          <div className="lyrics-scroll lyrics-scroll-static" role="list">
            {lyrics?.lines.map((line, idx) => (
              <p key={`static-${idx}`} role="listitem" className="lyric-line-static">
                {line.text}
              </p>
            ))}
          </div>
        </div>
      </aside>
    );
  }

  const renderInterludeDots = () => (
    <div
      className="interlude-dots interlude-breathing"
      aria-label="Instrumental interlude"
      data-interlude="true"
    >
      {[0, 1, 2].map((d) => (
        <span
          key={d}
          ref={(el) => {
            interludeDotRefs.current[d] = el;
          }}
          className="interlude-dot"
          style={{ '--dot-idx': d } as React.CSSProperties}
        />
      ))}
    </div>
  );

  return (
    <aside
      className="editorial-lane"
      aria-label="Synchronized lyrics"
      data-lane-mode="lyrics"
      data-lyrics-synced="true"
      data-lyrics-word-synced={isWordSynced ? 'true' : 'false'}
    >
      <div key="synced-lyrics-surface" className="editorial-lane-surface lane-crossfade-in">
        <div ref={scrollContainerRef} className="lyrics-scroll" role="list">
          {activeInterlude?.afterLineIdx === -1 && renderInterludeDots()}

          {lyrics?.lines.map((line, idx) => {
            const isActive = idx === activeLrcIdx;
            const dist = activeLrcIdx >= 0 ? Math.abs(idx - activeLrcIdx) : 1;
            const distClass =
              isActive ? 'active' : dist === 1 ? 'dist-1' : dist === 2 ? 'dist-2' : 'dist-far';

            const hasWords = Boolean(line.words && line.words.length > 0);

            return (
              <React.Fragment key={`${line.timeMs}-${idx}`}>
                <button
                  ref={(el) => {
                    lineButtonMapRef.current.set(idx, el);
                  }}
                  type="button"
                  role="listitem"
                  className={`lyric-line-btn ${distClass} ${hasWords ? 'word-synced' : ''}`}
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => {
                    userClickedSeekRef.current = true;
                    onSeekSec(line.timeMs / 1000);
                  }}
                >
                  {hasWords
                    ? line.words!.map((word, wIdx) => {
                        const isLongToken = word.text.length > 18;
                        return (
                          <span
                            key={`${word.startMs}-${wIdx}`}
                            className={
                              isLongToken
                                ? 'karaoke-word-group karaoke-word-group--long'
                                : 'karaoke-word-group'
                            }
                            data-word-group="true"
                          >
                            <span
                              ref={(el) => {
                                let arr = wordSpanMapRef.current.get(idx);
                                if (!arr) {
                                  arr = [];
                                  wordSpanMapRef.current.set(idx, arr);
                                }
                                arr[wIdx] = el;
                              }}
                              className="karaoke-word"
                              data-word-state={idx < activeLrcIdx ? 'sung' : 'upcoming'}
                            >
                              {word.text}
                            </span>
                            {word.trailingSpace ? (
                              <span className="karaoke-word-space" aria-hidden="true">
                                {'\u00A0'}
                              </span>
                            ) : null}
                          </span>
                        );
                      })
                    : line.text}
                </button>
                {activeInterlude?.afterLineIdx === idx && renderInterludeDots()}
              </React.Fragment>
            );
          })}
        </div>
      </div>
    </aside>
  );
};
