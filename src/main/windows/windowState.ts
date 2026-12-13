import {
  DEFAULT_TTS_PACE,
  normalizeVoiceId,
  type AnyVoiceId,
  type TtsPaceMode,
} from '../../shared/voices';
import type { LibraryDatabase } from '../db/database';

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PersistedWindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized: boolean;
}

export const MIN_TRACKS_PER_SET = 3;
export const MAX_TRACKS_PER_SET = 10;
export const DEFAULT_TRACKS_PER_SET = 5;

export function clampTracksPerSet(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_TRACKS_PER_SET;
  }
  return Math.max(MIN_TRACKS_PER_SET, Math.min(MAX_TRACKS_PER_SET, Math.round(value)));
}

export interface UserPreferences {
  lyricsVisible: boolean;
  volume: number;
  muted: boolean;
  activeModelId: string | null;
  selectedVoiceId: AnyVoiceId | null;
  ttsPace: TtsPaceMode;
  studioMicWarmth: boolean;
  onboardingCompleted: boolean;
  tracksPerSet: number;
}

export const DEFAULT_WINDOW_BOUNDS: PersistedWindowBounds = {
  width: 1120,
  height: 740,
  isMaximized: false,
};

export const WINDOW_MIN_WIDTH = 720;
export const WINDOW_MIN_HEIGHT = 540;

export const SPLASH_WINDOW_WIDTH = 420;
export const SPLASH_WINDOW_HEIGHT = 460;
export const SPLASH_MORPH_DURATION_MS = 650;

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  const inv = 1 - clamped;
  return 1 - inv * inv * inv;
}

/**
 * Computes the centered 420x460 splash window rectangle on the active display
 * matching `targetFullBounds`.
 */
export function computeCenteredSplashBounds(
  targetFullBounds: PersistedWindowBounds,
  displays: readonly DisplayWorkArea[],
): WindowRect {
  const primary: DisplayWorkArea = displays[0] ?? { x: 0, y: 0, width: 1920, height: 1080 };
  let activeDisplay = primary;
  if (
    typeof targetFullBounds.x === 'number' &&
    typeof targetFullBounds.y === 'number' &&
    displays.length > 0
  ) {
    let bestArea = 0;
    for (const d of displays) {
      const area = intersectionArea(
        {
          x: targetFullBounds.x,
          y: targetFullBounds.y,
          width: Math.max(1, targetFullBounds.width),
          height: Math.max(1, targetFullBounds.height),
        },
        d,
      );
      if (area > bestArea) {
        bestArea = area;
        activeDisplay = d;
      }
    }
  }

  const width = Math.min(SPLASH_WINDOW_WIDTH, Math.max(320, activeDisplay.width));
  const height = Math.min(SPLASH_WINDOW_HEIGHT, Math.max(320, activeDisplay.height));
  const x = Math.round(activeDisplay.x + (activeDisplay.width - width) / 2);
  const y = Math.round(activeDisplay.y + (activeDisplay.height - height) / 2);
  return { x, y, width, height };
}

/**
 * Smoothly interpolates BrowserWindow bounds from `from` to `to` using an eased cubic-out curve.
 */
export function interpolateWindowBounds(from: WindowRect, to: WindowRect, progress: number): WindowRect {
  const e = easeOutCubic(progress);
  return {
    x: Math.round(from.x + (to.x - from.x) * e),
    y: Math.round(from.y + (to.y - from.y) * e),
    width: Math.round(from.width + (to.width - from.width) * e),
    height: Math.round(from.height + (to.height - from.height) * e),
  };
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  lyricsVisible: true,
  volume: 0.85,
  muted: false,
  activeModelId: null,
  selectedVoiceId: null,
  ttsPace: DEFAULT_TTS_PACE,
  studioMicWarmth: true,
  onboardingCompleted: false,
  tracksPerSet: DEFAULT_TRACKS_PER_SET,
};

const WINDOW_BOUNDS_KEY = 'window_bounds';
const USER_PREFS_KEY = 'user_preferences';

function intersectionArea(
  a: { x: number; y: number; width: number; height: number },
  b: DisplayWorkArea,
): number {
  const xOverlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const yOverlap = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return xOverlap * yOverlap;
}

/**
 * Pure, multi-monitor & DPI-change safe window bounds clamper.
 * Guarantees restored frameless windows stay inside an active display workArea
 * with at least WINDOW_MIN_WIDTH x WINDOW_MIN_HEIGHT (capped to workArea if smaller).
 */
export function clampWindowBounds(
  saved: Partial<PersistedWindowBounds> | null | undefined,
  displays: readonly DisplayWorkArea[],
  defaults: PersistedWindowBounds = DEFAULT_WINDOW_BOUNDS,
): PersistedWindowBounds {
  const primary: DisplayWorkArea = displays[0] ?? { x: 0, y: 0, width: 1920, height: 1080 };
  const rawW =
    typeof saved?.width === 'number' && Number.isFinite(saved.width) ? saved.width : defaults.width;
  const rawH =
    typeof saved?.height === 'number' && Number.isFinite(saved.height)
      ? saved.height
      : defaults.height;

  const isMaximized = Boolean(saved?.isMaximized);

  // Pick the display with greatest overlap with the saved rectangle (or primary if none/missing)
  let targetDisplay = primary;
  if (
    typeof saved?.x === 'number' &&
    Number.isFinite(saved.x) &&
    typeof saved?.y === 'number' &&
    Number.isFinite(saved.y) &&
    displays.length > 0
  ) {
    let bestArea = 0;
    for (const d of displays) {
      const area = intersectionArea(
        { x: saved.x, y: saved.y, width: Math.max(1, rawW), height: Math.max(1, rawH) },
        d,
      );
      if (area > bestArea) {
        bestArea = area;
        targetDisplay = d;
      }
    }
  }

  const maxW = Math.max(320, targetDisplay.width);
  const maxH = Math.max(240, targetDisplay.height);
  const minW = Math.min(WINDOW_MIN_WIDTH, maxW);
  const minH = Math.min(WINDOW_MIN_HEIGHT, maxH);
  const width = Math.round(Math.max(minW, Math.min(rawW, maxW)));
  const height = Math.round(Math.max(minH, Math.min(rawH, maxH)));

  if (
    typeof saved?.x !== 'number' ||
    !Number.isFinite(saved.x) ||
    typeof saved?.y !== 'number' ||
    !Number.isFinite(saved.y)
  ) {
    const centeredX = Math.round(targetDisplay.x + (targetDisplay.width - width) / 2);
    const centeredY = Math.round(targetDisplay.y + (targetDisplay.height - height) / 2);
    return { x: centeredX, y: centeredY, width, height, isMaximized };
  }

  // Clamp x/y cleanly inside targetDisplay workArea so titlebar and resize edges are reachable
  const minX = targetDisplay.x;
  const maxX = targetDisplay.x + targetDisplay.width - width;
  const minY = targetDisplay.y;
  const maxY = targetDisplay.y + targetDisplay.height - height;
  const x = Math.round(Math.max(minX, Math.min(saved.x, maxX)));
  const y = Math.round(Math.max(minY, Math.min(saved.y, maxY)));

  return { x, y, width, height, isMaximized };
}

export function loadPersistedWindowBounds(
  db: LibraryDatabase,
  displays: readonly DisplayWorkArea[],
): PersistedWindowBounds {
  const raw = db.getAppState(WINDOW_BOUNDS_KEY);
  if (!raw) return clampWindowBounds(null, displays);
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedWindowBounds>;
    return clampWindowBounds(parsed, displays);
  } catch {
    return clampWindowBounds(null, displays);
  }
}

export function savePersistedWindowBounds(
  db: LibraryDatabase,
  bounds: PersistedWindowBounds,
): void {
  db.setAppState(WINDOW_BOUNDS_KEY, JSON.stringify(bounds));
}

export function loadUserPreferences(db: LibraryDatabase): UserPreferences {
  const raw = db.getAppState(USER_PREFS_KEY);
  if (!raw) return { ...DEFAULT_USER_PREFERENCES };
  try {
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    return {
      lyricsVisible:
        typeof parsed.lyricsVisible === 'boolean'
          ? parsed.lyricsVisible
          : DEFAULT_USER_PREFERENCES.lyricsVisible,
      volume:
        typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)
          ? Math.max(0, Math.min(1, parsed.volume))
          : DEFAULT_USER_PREFERENCES.volume,
      muted: typeof parsed.muted === 'boolean' ? parsed.muted : DEFAULT_USER_PREFERENCES.muted,
      activeModelId:
        typeof parsed.activeModelId === 'string' && parsed.activeModelId.trim().length > 0
          ? parsed.activeModelId.trim()
          : null,
      selectedVoiceId: normalizeVoiceId(parsed.selectedVoiceId),
      ttsPace:
        parsed.ttsPace === 'normal' || parsed.ttsPace === 'relaxed'
          ? parsed.ttsPace
          : DEFAULT_USER_PREFERENCES.ttsPace,
      studioMicWarmth:
        typeof parsed.studioMicWarmth === 'boolean'
          ? parsed.studioMicWarmth
          : DEFAULT_USER_PREFERENCES.studioMicWarmth,
      onboardingCompleted:
        typeof parsed.onboardingCompleted === 'boolean'
          ? parsed.onboardingCompleted
          : DEFAULT_USER_PREFERENCES.onboardingCompleted,
      tracksPerSet: clampTracksPerSet(parsed.tracksPerSet),
    };
  } catch {
    return { ...DEFAULT_USER_PREFERENCES };
  }
}

export function saveUserPreferences(
  db: LibraryDatabase,
  patch: Partial<UserPreferences>,
): UserPreferences {
  const current = loadUserPreferences(db);
  const next: UserPreferences = {
    lyricsVisible: patch.lyricsVisible ?? current.lyricsVisible,
    volume:
      patch.volume !== undefined && Number.isFinite(patch.volume)
        ? Math.max(0, Math.min(1, patch.volume))
        : current.volume,
    muted: patch.muted ?? current.muted,
    activeModelId:
      patch.activeModelId !== undefined ? patch.activeModelId : current.activeModelId,
    selectedVoiceId:
      patch.selectedVoiceId !== undefined ? patch.selectedVoiceId : current.selectedVoiceId,
    ttsPace: patch.ttsPace ?? current.ttsPace,
    studioMicWarmth: patch.studioMicWarmth ?? current.studioMicWarmth,
    onboardingCompleted: patch.onboardingCompleted ?? current.onboardingCompleted,
    tracksPerSet:
      patch.tracksPerSet !== undefined
        ? clampTracksPerSet(patch.tracksPerSet)
        : current.tracksPerSet,
  };
  db.setAppState(USER_PREFS_KEY, JSON.stringify(next));
  return next;
}
