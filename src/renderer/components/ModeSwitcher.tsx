import React, { useLayoutEffect, useRef, useState } from 'react';

export type AppViewMode = 'dj' | 'albums' | 'tracks';

interface ModeSwitcherProps {
  mode: AppViewMode;
  onChangeMode: (mode: AppViewMode) => void;
  musicOnly?: boolean;
}

const MODES: ReadonlyArray<{ id: AppViewMode; label: string }> = [
  { id: 'dj', label: 'DJ Mode' },
  { id: 'albums', label: 'Albums' },
  { id: 'tracks', label: 'Tracks' },
];

/**
 * Rule 20 (Reuse the same layoutId) + Rule 9 (Ease-in-out for moves) + Rule 13 (No bounce):
 * A single persistent sliding glass indicator pill tracks the active view tab smoothly via
 * measured offsetLeft/offsetWidth without remounting or bouncing.
 */
export const ModeSwitcher: React.FC<ModeSwitcherProps> = ({
  mode,
  onChangeMode,
  musicOnly = false,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef<Record<AppViewMode, HTMLButtonElement | null>>({
    dj: null,
    albums: null,
    tracks: null,
  });
  const [pillRect, setPillRect] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const btn = btnRefs.current[mode];
      if (!btn) return;
      setPillRect({ left: btn.offsetLeft, width: btn.offsetWidth });
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (ro && containerRef.current) ro.observe(containerRef.current);
    return () => ro?.disconnect();
  }, [mode]);

  return (
    <nav
      ref={containerRef}
      className="mode-switcher"
      role="tablist"
      aria-label="SFM view mode"
      data-mode-switcher="true"
    >
      {pillRect && (
        <span
          className="mode-switcher-pill"
          aria-hidden="true"
          style={{
            width: `${pillRect.width}px`,
            transform: `translate3d(${pillRect.left}px, 0, 0)`,
          }}
        />
      )}
      {MODES.map((item) => {
        const active = mode === item.id;
        return (
          <button
            key={item.id}
            ref={(el) => {
              btnRefs.current[item.id] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            data-view-mode-btn={item.id}
            className={`mode-switcher-btn ${active ? 'active' : ''}`}
            onClick={() => onChangeMode(item.id)}
          >
            <span>{item.label}</span>
            {item.id === 'dj' && musicOnly && (
              <span className="mode-badge-subtle" title="Running in Local Music-Only rotation">
                Local
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
};
