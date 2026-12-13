import React, { useEffect, useRef, useState } from 'react';
import type { AnimatedArtworkRecord } from '../../shared/types';

export interface AnimatedCoverMediaProps {
  animatedArtwork: AnimatedArtworkRecord | null | undefined;
  isPlaying: boolean;
  className?: string;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Apple Music-style looping animated cover overlay.
 * - Crossfades smoothly (320 ms) over the static cover once decoded.
 * - Automatically pauses on `document.hidden`, when playback is paused, or when
 *   `prefers-reduced-motion: reduce` is active.
 * - Falls back cleanly to the static cover with zero flicker on decode error.
 */
export const AnimatedCoverMedia: React.FC<AnimatedCoverMediaProps> = ({
  animatedArtwork,
  isPlaying,
  className = '',
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => prefersReducedMotion());
  const [docHidden, setDocHidden] = useState<boolean>(
    () => typeof document !== 'undefined' && document.hidden,
  );

  useEffect(() => {
    setReady(false);
    setFailed(false);
  }, [animatedArtwork?.mediaUrl]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReducedMotion(mq.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVis = () => setDocHidden(document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const isImageAnim =
    animatedArtwork?.mimeType === 'image/gif' || animatedArtwork?.mimeType === 'image/webp';
  const shouldPlay = Boolean(animatedArtwork && !failed && !reducedMotion && !docHidden && isPlaying);

  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || isImageAnim) return;
    if (shouldPlay) {
      const p = vid.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          // Autoplay or codec fallback handled cleanly by static cover underneath
        });
      }
    } else {
      try {
        vid.pause();
      } catch {
        // ignore
      }
    }
  }, [shouldPlay, isImageAnim, animatedArtwork?.mediaUrl]);

  if (!animatedArtwork || failed || reducedMotion) {
    return null;
  }

  if (isImageAnim) {
    return (
      <img
        key={animatedArtwork.mediaUrl}
        src={animatedArtwork.mediaUrl}
        alt=""
        aria-hidden="true"
        className={`animated-cover-layer ${ready ? 'ready' : ''} ${className}`}
        onLoad={() => setReady(true)}
        onError={() => setFailed(true)}
      />
    );
  }

  return (
    <video
      ref={videoRef}
      key={animatedArtwork.mediaUrl}
      src={animatedArtwork.mediaUrl}
      className={`animated-cover-layer ${ready ? 'ready' : ''} ${className}`}
      autoPlay={shouldPlay}
      loop
      muted
      playsInline
      preload="auto"
      aria-hidden="true"
      data-animated-cover-video="true"
      onLoadedData={() => setReady(true)}
      onCanPlay={() => setReady(true)}
      onError={() => setFailed(true)}
    />
  );
};
