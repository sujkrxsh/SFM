import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { BackdropPalette } from '../visuals/palette';
import { AzelmaOrb } from './AzelmaOrb';
import { CloseIcon } from './Icons';
import { SfmLogo } from './SfmLogo';
import {
  computeSplashProgressPercent,
  SPLASH_MORPH_DURATION_MS,
  type SplashState,
} from './splashStateMachine';

interface SplashScreenProps {
  state: SplashState;
  palette: BackdropPalette;
  voicePalette?: readonly [string, string, string];
  hostDisplayName: string;
  voiceReady: boolean;
  getVoiceAmplitude: () => number;
  onEnterNow: () => void;
}

/**
 * Compact 420x460 dark-glass startup splash screen with centered pulsing 196 px 3D Waveform Orb,
 * Apple Music-style progress bar, 1/5 -> 5/5 counter, live vibe chips, and discreet "Enter Now"
 * early-exit pill after Block 1 completes.
 */
export const SplashScreen: React.FC<SplashScreenProps> = ({
  state,
  palette,
  voicePalette,
  hostDisplayName,
  voiceReady,
  getVoiceAmplitude,
  onEnterNow,
}) => {
  const [pulseBoost, setPulseBoost] = useState(0.28);
  const [rippleKey, setRippleKey] = useState(0);
  const prevReadyRef = useRef(0);

  // Trigger a reactive wave ripple & shader pulse boost each time a fresh block locks in
  useEffect(() => {
    if (state.readyCount > prevReadyRef.current) {
      prevReadyRef.current = state.readyCount;
      setRippleKey((k) => k + 1);
      setPulseBoost(0.78);
      const t = setTimeout(() => setPulseBoost(0.28), 520);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [state.readyCount]);

  const progressPct = computeSplashProgressPercent(state.readyCount, state.targetBlocks);
  const slots = Array.from({ length: state.targetBlocks }, (_, idx) => {
    const unlocked = idx < state.readyCount;
    const vibe = state.vibes[idx] ?? null;
    return { idx, unlocked, vibe };
  });

  return (
    <section
      className="splash-shell"
      aria-label="Preparing SFM radio blocks"
      data-splash-screen="true"
      data-splash-phase={state.phase}
    >
      <header className="splash-drag-bar">
        <span className="splash-brand" translate="no">
          <SfmLogo size={16} />
          <span>SFM</span>
        </span>
        <button
          type="button"
          className="splash-close-btn"
          aria-label="Close SFM"
          onClick={() => void window.sfm.window.close()}
        >
          <CloseIcon size={11} />
        </button>
      </header>

      <div className="splash-body">
        <div className="splash-orb-arena">
          <span className="splash-ripple splash-ripple-a" aria-hidden="true" />
          <span className="splash-ripple splash-ripple-b" aria-hidden="true" />
          {rippleKey > 0 && (
            <span
              key={rippleKey}
              className="splash-lock-burst"
              aria-hidden="true"
            />
          )}
          <AzelmaOrb
            size="splash"
            state="planning"
            palette={palette}
            voicePalette={voicePalette}
            useVoicePaletteOnly
            hostDisplayName={hostDisplayName}
            voiceReady={voiceReady}
            interactive={false}
            showCaption={false}
            pulseBoost={pulseBoost}
            getVoiceAmplitude={getVoiceAmplitude}
          />
        </div>

        <div className="splash-status-block">
          <div className="splash-counter-row">
            <span className="splash-status-label">{state.statusMessage}</span>
            <span className="splash-counter" data-splash-counter="true" aria-live="polite">
              {state.readyCount} / {state.targetBlocks}
            </span>
          </div>

          <div
            className="splash-progress-track"
            role="progressbar"
            aria-label="Curated radio block generation progress"
            aria-valuemin={0}
            aria-valuemax={state.targetBlocks}
            aria-valuenow={state.readyCount}
          >
            <div
              className="splash-progress-fill"
              style={{ width: `${progressPct}%` }}
            />
          </div>

          <div className="splash-vibe-chips" aria-label="Curated radio block vibes">
            {slots.map((slot) => (
              <span
                key={slot.idx}
                className={`splash-vibe-chip ${slot.unlocked ? 'unlocked' : ''}`}
                data-splash-chip={slot.unlocked ? 'ready' : 'pending'}
              >
                <span className="splash-chip-dot" aria-hidden="true" />
                <span className="splash-chip-text">
                  {slot.vibe ? slot.vibe : `Set ${slot.idx + 1}`}
                </span>
              </span>
            ))}
          </div>
        </div>

        <div className="splash-footer-slot">
          {state.canEnterNow && (
            <button
              type="button"
              className="splash-enter-btn"
              data-splash-enter-now="true"
              onClick={onEnterNow}
            >
              Enter Now
            </button>
          )}
        </div>
      </div>
    </section>
  );
};

interface SplashOrbMorphOverlayProps {
  active: boolean;
  palette: BackdropPalette;
  voicePalette?: readonly [string, string, string];
  hostDisplayName: string;
  voiceReady: boolean;
  getVoiceAmplitude: () => number;
}

const SPLASH_ORB_PX = 196;
const STAGE_ORB_PX = 68;

function easeOutCubic(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  const inv = 1 - c;
  return 1 - inv * inv * inv;
}

/**
 * Shared-element 650 ms FLIP Orb morph overlay:
 * Glides and scales the 196 px Hero 3D Orb smoothly from screen center down into the live
 * resting Stage Orb anchor (`[data-stage-orb-anchor="true"]`) even while Electron resizes
 * the BrowserWindow from 420x460 out to full window bounds.
 */
export const SplashOrbMorphOverlay: React.FC<SplashOrbMorphOverlayProps> = ({
  active,
  palette,
  voicePalette,
  hostDisplayName,
  voiceReady,
  getVoiceAmplitude,
}) => {
  const moverRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!active) return;
    const mover = moverRef.current;
    if (!mover) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (reducedMotion) {
      mover.style.opacity = '0';
      return;
    }

    const startTime = performance.now();
    let rafId = 0;

    const tick = (now: number) => {
      const rawT = Math.min(1, (now - startTime) / SPLASH_MORPH_DURATION_MS);
      const e = easeOutCubic(rawT);

      const startCx = window.innerWidth / 2;
      const startCy = window.innerHeight * 0.42;

      const anchor = document.querySelector('[data-stage-orb-anchor="true"] [data-dj-orb="true"]');
      let targetCx = startCx;
      let targetCy = window.innerHeight * 0.78;
      let targetSize = STAGE_ORB_PX;

      if (anchor) {
        const rect = anchor.getBoundingClientRect();
        if (rect.width > 10 && rect.height > 10) {
          targetCx = rect.left + rect.width / 2;
          targetCy = rect.top + rect.height / 2;
          targetSize = rect.width;
        }
      }

      const cx = startCx + (targetCx - startCx) * e;
      const cy = startCy + (targetCy - startCy) * e;
      const targetScale = targetSize / SPLASH_ORB_PX;
      const scale = 1 + (targetScale - 1) * e;

      mover.style.transform = `translate3d(${(cx - SPLASH_ORB_PX / 2).toFixed(2)}px, ${(cy - SPLASH_ORB_PX / 2).toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
      // Crossfade out gently over the final 12% right on top of the resting Stage Orb
      const opacity = rawT > 0.88 ? Math.max(0, 1 - (rawT - 0.88) / 0.12) : 1;
      mover.style.opacity = opacity.toFixed(3);

      if (rawT < 1) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [active]);

  if (!active) return null;

  return (
    <div
      className="splash-orb-flip-layer"
      aria-hidden="true"
      data-splash-morph-overlay="true"
    >
      <div ref={moverRef} className="splash-orb-flip-mover">
        <AzelmaOrb
          size="splash"
          state="planning"
          palette={palette}
          voicePalette={voicePalette}
          useVoicePaletteOnly
          hostDisplayName={hostDisplayName}
          voiceReady={voiceReady}
          interactive={false}
          showCaption={false}
          pulseBoost={0.45}
          getVoiceAmplitude={getVoiceAmplitude}
        />
      </div>
    </div>
  );
};
