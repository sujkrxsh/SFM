import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { CrossfadeIcon } from './CrossfadeIcon';
import { SearchIcon } from './Icons';

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * #1 3D tilt: direct rAF style write (zero React re-renders, zero inherited CSS vars).
 */
export function useTilt3D<T extends HTMLElement>(
  ref: React.RefObject<T | null>,
  maxDeg = 5.5,
): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || prefersReducedMotion()) return;

    let rafId = 0;
    let nextX = 0;
    let nextY = 0;

    const apply = () => {
      rafId = 0;
      el.style.transform = `perspective(720px) rotateX(${nextX.toFixed(2)}deg) rotateY(${nextY.toFixed(2)}deg) translate3d(0, -1px, 0)`;
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const px = (e.clientX - rect.left) / rect.width - 0.5;
      const py = (e.clientY - rect.top) / rect.height - 0.5;
      nextY = px * maxDeg * 2;
      nextX = -py * maxDeg * 2;
      el.style.transition = 'none';
      if (!rafId) rafId = requestAnimationFrame(apply);
    };

    const onLeave = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      el.style.transition = 'transform 220ms cubic-bezier(0.23, 1, 0.32, 1)';
      el.style.transform = 'perspective(720px) rotateX(0deg) rotateY(0deg) translate3d(0, 0, 0)';
    };

    el.addEventListener('pointermove', onMove, { passive: true });
    el.addEventListener('pointerleave', onLeave, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerleave', onLeave);
      el.style.transform = '';
      el.style.transition = '';
    };
  }, [ref, maxDeg]);
}

/** #2 Number pop-in */
export const NumberPopIn: React.FC<{ value: number | string; className?: string }> = ({
  value,
  className = '',
}) => (
  <span key={String(value)} className={`number-pop-in ${className}`.trim()}>
    {value}
  </span>
);

/** #3 Text state swaps */
export const TextStateSwap: React.FC<{ text: string; className?: string }> = ({
  text,
  className = '',
}) => (
  <span className={`text-state-swap-wrap ${className}`.trim()}>
    <span key={text} className="text-state-swap-inner">
      {text}
    </span>
  </span>
);

/** #4 Confetti burst (pure composite transform + opacity, auto-cleans) */
const CONFETTI_PARTICLES: ReadonlyArray<{
  dx: number;
  dy: number;
  rot: number;
  color: string;
  delay: number;
}> = [
  { dx: -52, dy: -46, rot: -140, color: '#a8d8ff', delay: 0 },
  { dx: -34, dy: -60, rot: 95, color: '#f3c6ff', delay: 20 },
  { dx: -12, dy: -66, rot: -80, color: '#86efac', delay: 10 },
  { dx: 14, dy: -64, rot: 120, color: '#fde68a', delay: 15 },
  { dx: 38, dy: -56, rot: -110, color: '#f9a8d4', delay: 5 },
  { dx: 56, dy: -40, rot: 150, color: '#7dd3fc', delay: 25 },
  { dx: 62, dy: -12, rot: -70, color: '#c4b5fd', delay: 10 },
  { dx: -60, dy: -14, rot: 130, color: '#fed7aa', delay: 18 },
  { dx: -44, dy: 24, rot: -95, color: '#67e8f9', delay: 30 },
  { dx: 46, dy: 22, rot: 105, color: '#f5b7e8', delay: 22 },
  { dx: -20, dy: -42, rot: 60, color: '#ffffff', delay: 0 },
  { dx: 24, dy: -40, rot: -65, color: '#99f6e4', delay: 12 },
];

export const ConfettiBurst: React.FC<{ triggerKey: number }> = ({ triggerKey }) => {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (triggerKey <= 0 || prefersReducedMotion()) return;
    setVisible(true);
    const t = setTimeout(() => setVisible(false), 780);
    return () => clearTimeout(t);
  }, [triggerKey]);

  if (!visible) return null;

  return (
    <span className="confetti-burst" aria-hidden="true">
      {CONFETTI_PARTICLES.map((p, i) => (
        <span
          key={i}
          className="confetti-piece"
          style={
            {
              '--cf-x': `${p.dx}px`,
              '--cf-y': `${p.dy}px`,
              '--cf-r': `${p.rot}deg`,
              '--cf-c': p.color,
              animationDelay: `${p.delay}ms`,
            } as React.CSSProperties
          }
        />
      ))}
    </span>
  );
};

/** #5 Gooey plus reveal */
export interface GooeyActionItem {
  id: string;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

export const GooeyPlusReveal: React.FC<{
  actions: readonly GooeyActionItem[];
  ariaLabel?: string;
}> = ({ actions, ariaLabel = 'Quick actions' }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onEsc);
    };
  }, [open]);

  return (
    <div ref={rootRef} className={`gooey-plus-wrap ${open ? 'open' : ''}`}>
      <div className="gooey-plus-tray" aria-hidden={!open}>
        {actions.map((act, idx) => (
          <button
            key={act.id}
            type="button"
            className="gooey-plus-item"
            tabIndex={open ? 0 : -1}
            disabled={act.disabled}
            style={{ '--g-idx': idx } as React.CSSProperties}
            onClick={() => {
              setOpen(false);
              act.onClick();
            }}
          >
            {act.label}
          </button>
        ))}
      </div>
      <button
        type="button"
        className={`gooey-plus-trigger ${open ? 'open' : ''}`}
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="gooey-plus-glyph" aria-hidden="true">
          +
        </span>
      </button>
    </div>
  );
};

/** #7 Success check (animated SVG stroke draw) */
export const SuccessCheck: React.FC<{ size?: number; className?: string }> = ({
  size = 16,
  className = '',
}) => (
  <svg
    className={`success-check-svg ${className}`.trim()}
    width={size}
    height={size}
    viewBox="0 0 20 20"
    fill="none"
    aria-hidden="true"
  >
    <circle cx="10" cy="10" r="8.5" className="success-check-ring" />
    <path d="M6.2 10.4L8.8 13L14 7.4" className="success-check-tick" />
  </svg>
);

/** #8 Avatar group hover */
export interface AvatarClusterItem {
  id: string;
  name: string;
  avatarUrl: string;
  palette: readonly [string, string, string];
}

export const AvatarGroupHover: React.FC<{
  avatars: readonly AvatarClusterItem[];
  extraCount?: number;
}> = ({ avatars, extraCount = 0 }) => (
  <div className="avatar-group-hover" aria-hidden="true">
    {avatars.map((av, idx) => (
      <span
        key={av.id}
        className="avatar-group-item"
        style={
          {
            '--ag-idx': idx,
            '--vc-c1': av.palette[0],
            '--vc-c2': av.palette[1],
          } as React.CSSProperties
        }
        title={av.name}
      >
        <img src={av.avatarUrl} alt="" width={30} height={30} decoding="async" />
      </span>
    ))}
    {extraCount > 0 && <span className="avatar-group-more">+{extraCount}</span>}
  </div>
);

/** #11 Input clear with dissolve */
export const DissolveSearchInput: React.FC<{
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  ariaLabel?: string;
}> = ({ value, onChange, placeholder, ariaLabel = 'Filter library' }) => {
  const [dissolving, setDissolving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleClear = useCallback(() => {
    if (!value) return;
    if (prefersReducedMotion()) {
      onChange('');
      inputRef.current?.focus();
      return;
    }
    setDissolving(true);
    timerRef.current = setTimeout(() => {
      onChange('');
      setDissolving(false);
      inputRef.current?.focus();
    }, 150);
  }, [value, onChange]);

  return (
    <div className={`music-search-wrap ${dissolving ? 'dissolving' : ''}`}>
      <SearchIcon size={14} />
      <input
        ref={inputRef}
        type="text"
        className="music-search-input"
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {value.length > 0 && (
        <button
          type="button"
          className="search-clear-btn"
          aria-label="Clear search"
          onClick={handleClear}
        >
          ×
        </button>
      )}
    </div>
  );
};

/** #12 Skeleton loader & #15 Organic shimmer */
export const TrackSkeletonRows: React.FC<{ count?: number }> = ({ count = 6 }) => (
  <div className="skeleton-list" aria-busy="true" aria-label="Loading tracks">
    {Array.from({ length: count }, (_, i) => (
      <div key={i} className="skeleton-track-row">
        <span className="skeleton-box skeleton-num organic-shimmer" />
        <span className="skeleton-box skeleton-title organic-shimmer" style={{ width: `${46 + (i % 3) * 14}%` }} />
        <span className="skeleton-box skeleton-dur organic-shimmer" />
      </div>
    ))}
  </div>
);

/** #16 Dropdown menu morph */
export interface MorphDropdownOption<T extends string> {
  value: T;
  label: string;
}

export function MorphDropdown<T extends string>({
  value,
  options,
  prefix = 'Sort:',
  ariaLabel,
  onChange,
}: {
  value: T;
  options: readonly MorphDropdownOption<T>[];
  prefix?: string;
  ariaLabel: string;
  onChange: (val: T) => void;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();
  const active = options.find((o) => o.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onEsc);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className={`morph-dropdown ${open ? 'open' : ''}`}>
      <button
        type="button"
        className="morph-dropdown-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={ariaLabel}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="morph-dropdown-prefix">{prefix}</span>
        <TextStateSwap text={active.label} />
        <span className="morph-dropdown-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      <div
        id={menuId}
        role="listbox"
        aria-label={ariaLabel}
        className={`morph-dropdown-menu ${open ? 'open' : ''}`}
      >
        {options.map((opt) => {
          const selected = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              role="option"
              aria-selected={selected}
              className={`morph-dropdown-option ${selected ? 'selected' : ''}`}
              tabIndex={open ? 0 : -1}
              onClick={() => {
                onChange(opt.value);
                setOpen(false);
              }}
            >
              <span>{opt.label}</span>
              {selected && <span aria-hidden="true">✓</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** #18 Like button (tactile heart + burst ring + #6 Icon swap) */
const HeartOutlineSvg: React.FC<{ size?: number }> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 20.4l-1.3-1.2C5.4 14.5 2 11.4 2 7.6 2 4.5 4.4 2.2 7.4 2.2c1.8 0 3.5.9 4.6 2.2 1.1-1.3 2.8-2.2 4.6-2.2 3 0 5.4 2.3 5.4 5.4 0 3.8-3.4 6.9-8.7 11.6L12 20.4z" />
  </svg>
);

const HeartFilledSvg: React.FC<{ size?: number }> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
    <path d="M12 21.1l-1.35-1.23C5.2 15 1.8 11.9 1.8 7.8 1.8 4.6 4.3 2.1 7.4 2.1c1.85 0 3.6.9 4.6 2.3 1-1.4 2.75-2.3 4.6-2.3 3.1 0 5.6 2.5 5.6 5.7 0 4.1-3.4 7.2-8.85 12.07L12 21.1z" />
  </svg>
);

export const LikeButton: React.FC<{
  liked: boolean;
  onToggle: () => void;
  size?: number;
  label?: string;
}> = ({ liked, onToggle, size = 15, label = 'Favorite track' }) => {
  const [bursting, setBursting] = useState(false);

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!liked && !prefersReducedMotion()) {
      setBursting(true);
      setTimeout(() => setBursting(false), 420);
    }
    onToggle();
  };

  return (
    <button
      type="button"
      className={`like-btn ${liked ? 'liked' : ''} ${bursting ? 'bursting' : ''}`}
      aria-label={liked ? `Remove ${label} from favorites` : `Add ${label} to favorites`}
      aria-pressed={liked}
      onClick={handleClick}
    >
      <CrossfadeIcon
        active={liked}
        size={size}
        iconA={<HeartOutlineSvg size={size} />}
        iconB={<HeartFilledSvg size={size} />}
      />
    </button>
  );
};

/** #19 Learn more hover */
export const LearnMoreButton: React.FC<{
  label: string;
  onClick: () => void;
  dataAttr?: string;
}> = ({ label, onClick, dataAttr }) => (
  <button
    type="button"
    className="learn-more-btn"
    {...(dataAttr ? { [dataAttr]: 'true' } : {})}
    onClick={onClick}
  >
    <span className="learn-more-text">{label}</span>
    <span className="learn-more-arrow" aria-hidden="true">
      →
    </span>
  </button>
);

/** #20 Checkbox check (animated SVG checkmark checkbox) */
export const AnimatedCheckbox: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}> = ({ checked, onChange, label }) => {
  const id = useId();
  return (
    <label htmlFor={id} className="animated-checkbox-label">
      <input
        id={id}
        type="checkbox"
        className="animated-checkbox-input"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className={`animated-checkbox-box ${checked ? 'checked' : ''}`} aria-hidden="true">
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
          <path d="M3.2 8.4L6.5 11.6L12.8 4.8" className="animated-checkbox-tick" />
        </svg>
      </span>
      <span>{label}</span>
    </label>
  );
};
