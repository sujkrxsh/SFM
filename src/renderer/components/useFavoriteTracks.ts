import { useCallback, useEffect, useState } from 'react';

const FAVORITES_STORAGE_KEY = 'sfm:favorite-track-ids:v1';

function readStoredFavorites(): Set<number> {
  try {
    const raw = window.localStorage.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)));
  } catch {
    return new Set();
  }
}

function writeStoredFavorites(ids: Set<number>): void {
  try {
    window.localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // ignore quota errors
  }
}

const listeners = new Set<() => void>();
let sharedFavorites: Set<number> | null = null;

function getSharedFavorites(): Set<number> {
  if (!sharedFavorites) {
    sharedFavorites = readStoredFavorites();
  }
  return sharedFavorites;
}

export function useFavoriteTracks(): {
  isLiked: (trackId: number | null | undefined) => boolean;
  toggleLike: (trackId: number) => void;
} {
  const [, setTick] = useState(0);

  useEffect(() => {
    const onSync = () => setTick((t) => t + 1);
    listeners.add(onSync);
    return () => {
      listeners.delete(onSync);
    };
  }, []);

  const isLiked = useCallback((trackId: number | null | undefined): boolean => {
    if (typeof trackId !== 'number') return false;
    return getSharedFavorites().has(trackId);
  }, []);

  const toggleLike = useCallback((trackId: number) => {
    const cur = getSharedFavorites();
    const next = new Set(cur);
    if (next.has(trackId)) next.delete(trackId);
    else next.add(trackId);
    sharedFavorites = next;
    writeStoredFavorites(next);
    for (const fn of listeners) fn();
  }, []);

  return { isLiked, toggleLike };
}
