import type { DeckId } from './playbackFsm';

export interface PlayRejectionContext {
  expectedDeckToken: number;
  currentDeckToken: number;
  expectedSessionToken: number;
  currentSessionToken: number;
  mediaErrorCode?: number | null;
}

export interface MediaErrorEventContext {
  hasSrcAttr: boolean;
  expectedDeckToken: number;
  currentDeckToken: number;
  mediaErrorCode: number | null;
  isActiveDeck: boolean;
}

export type PlayRejectionDecision = 'ignore_superseded' | 'genuine_media_error';

/**
 * Standard HTMLMediaElement MediaError.MEDIA_ERR_ABORTED numeric code (1).
 */
export const MEDIA_ERR_ABORTED = 1;

/**
 * Detects Chromium / WHATWG play() AbortError rejections caused when a new load(),
 * src assignment, or pause() supersedes an in-flight play() promise.
 */
export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const maybe = err as { name?: unknown; message?: unknown };
  if (maybe.name === 'AbortError') return true;
  if (typeof maybe.message === 'string') {
    const msg = maybe.message;
    if (
      /play\(\)\s+request\s+was\s+interrupted\s+by\s+a\s+new\s+load\s+request/i.test(msg) ||
      /play\(\)\s+request\s+was\s+interrupted\s+by\s+a\s+call\s+to\s+pause/i.test(msg) ||
      /the\s+operation\s+was\s+aborted/i.test(msg)
    ) {
      return true;
    }
  }
  return false;
}

export function isSupersededLoad(
  expectedDeckToken: number,
  currentDeckToken: number,
  expectedSessionToken: number,
  currentSessionToken: number,
): boolean {
  return expectedDeckToken !== currentDeckToken || expectedSessionToken !== currentSessionToken;
}

/**
 * Classifies an HTMLMediaElement.play() rejection into either:
 * - 'ignore_superseded': benign AbortError or stale generation token (NEVER toast or auto-skip)
 * - 'genuine_media_error': real decode/network/404/403/unsupported error for the current load
 */
export function classifyPlayRejection(
  err: unknown,
  ctx: PlayRejectionContext,
): PlayRejectionDecision {
  if (
    isSupersededLoad(
      ctx.expectedDeckToken,
      ctx.currentDeckToken,
      ctx.expectedSessionToken,
      ctx.currentSessionToken,
    )
  ) {
    return 'ignore_superseded';
  }
  if (isAbortError(err)) {
    return 'ignore_superseded';
  }
  if (ctx.mediaErrorCode === MEDIA_ERR_ABORTED) {
    return 'ignore_superseded';
  }
  return 'genuine_media_error';
}

/**
 * Determines whether a DOM <audio> `error` event should trigger missing/corrupt track auto-skip.
 */
export function shouldAutoSkipMediaErrorEvent(ctx: MediaErrorEventContext): boolean {
  if (!ctx.hasSrcAttr) return false;
  if (!ctx.isActiveDeck) return false;
  if (ctx.expectedDeckToken !== ctx.currentDeckToken) return false;
  if (ctx.mediaErrorCode === MEDIA_ERR_ABORTED) return false;
  return true;
}

/**
 * Per-deck monotonic load generation token & isolated cleanup-timer coordinator.
 * Prevents an older fade-out / buffer-release timer on deck A or B from ever clearing
 * or pausing a newer track that was subsequently loaded onto the same deck.
 */
export class DeckLoadCoordinator {
  private readonly tokens: Record<DeckId, number> = { A: 0, B: 0 };
  private readonly timers: Record<DeckId, ReturnType<typeof setTimeout> | null> = {
    A: null,
    B: null,
  };
  private sessionToken = 0;

  getDeckToken(deckId: DeckId): number {
    return this.tokens[deckId];
  }

  getSessionToken(): number {
    return this.sessionToken;
  }

  /**
   * Cancels any pending fade-out or buffer-release timeout targeting `deckId`.
   */
  cancelDeckCleanup(deckId: DeckId): boolean {
    const existing = this.timers[deckId];
    if (existing !== null) {
      clearTimeout(existing);
      this.timers[deckId] = null;
      return true;
    }
    return false;
  }

  cancelAllCleanups(): void {
    this.cancelDeckCleanup('A');
    this.cancelDeckCleanup('B');
  }

  /**
   * Begins a new load on `deckId`, immediately cancelling any stale cleanup timer on that deck
   * and advancing both the deck's generation token and the global session token.
   */
  beginDeckLoad(deckId: DeckId): { deckToken: number; sessionToken: number } {
    this.cancelDeckCleanup(deckId);
    const deckToken = ++this.tokens[deckId];
    const sessionToken = ++this.sessionToken;
    return { deckToken, sessionToken };
  }

  /**
   * Advances only `deckId`'s generation token (e.g., when releasing/clearing an idle deck)
   * without invalidating another deck's active load session.
   */
  invalidateDeck(deckId: DeckId): number {
    this.cancelDeckCleanup(deckId);
    return ++this.tokens[deckId];
  }

  /**
   * Invalidates all in-flight sessions (e.g., on explicit stop/pause/dispose).
   */
  invalidateSession(): number {
    return ++this.sessionToken;
  }

  /**
   * Schedules a cleanup callback for `deckId` bound to `expectedDeckToken`.
   * If `deckId` begins a new load before the timer fires, the callback is cancelled and
   * double-checked against `expectedDeckToken` so it can never touch the new track.
   */
  scheduleDeckCleanup(
    deckId: DeckId,
    expectedDeckToken: number,
    delayMs: number,
    callback: () => void,
  ): void {
    this.cancelDeckCleanup(deckId);
    this.timers[deckId] = setTimeout(() => {
      this.timers[deckId] = null;
      if (this.tokens[deckId] !== expectedDeckToken) {
        return;
      }
      callback();
    }, delayMs);
  }
}

export interface ReadyStateMediaLike {
  readonly readyState: number;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

/** HTMLMediaElement.HAVE_FUTURE_DATA (3) */
export const HAVE_FUTURE_DATA = 3;

export type DeckReadyWaitResult = 'ready' | 'timeout' | 'aborted' | 'error';

/**
 * Waits until an incoming <audio> deck reaches `HAVE_FUTURE_DATA` (`readyState >= 3`),
 * bounded by `maxWaitMs` (default 2000 ms), so the outgoing deck never fades down before
 * FLAC/MP3/M4A decoding is buffered and ready to play with zero dead-air gap.
 */
export function waitForDeckReady(
  element: ReadyStateMediaLike,
  maxWaitMs = 2000,
  isStillCurrent: () => boolean = () => true,
): Promise<DeckReadyWaitResult> {
  if (!isStillCurrent()) {
    return Promise.resolve('aborted');
  }
  if (element.readyState >= HAVE_FUTURE_DATA) {
    return Promise.resolve('ready');
  }

  return new Promise<DeckReadyWaitResult>((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      element.removeEventListener('canplay', onReady);
      element.removeEventListener('canplaythrough', onReady);
      element.removeEventListener('loadeddata', onMaybeReady);
      element.removeEventListener('error', onError);
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const finish = (outcome: DeckReadyWaitResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const onReady = () => {
      if (!isStillCurrent()) {
        finish('aborted');
        return;
      }
      if (element.readyState >= HAVE_FUTURE_DATA) {
        finish('ready');
      }
    };

    const onMaybeReady = () => {
      if (!isStillCurrent()) {
        finish('aborted');
        return;
      }
      if (element.readyState >= HAVE_FUTURE_DATA) {
        finish('ready');
      }
    };

    const onError = () => {
      finish(isStillCurrent() ? 'error' : 'aborted');
    };

    element.addEventListener('canplay', onReady);
    element.addEventListener('canplaythrough', onReady);
    element.addEventListener('loadeddata', onMaybeReady);
    element.addEventListener('error', onError);

    pollTimer = setInterval(() => {
      if (!isStillCurrent()) {
        finish('aborted');
      } else if (element.readyState >= HAVE_FUTURE_DATA) {
        finish('ready');
      }
    }, 50);

    timeoutTimer = setTimeout(() => {
      finish(isStillCurrent() ? 'timeout' : 'aborted');
    }, Math.max(50, maxWaitMs));
  });
}
