import type { BlockBankProgressEvent } from '../../shared/director';

export const SPLASH_TARGET_BLOCKS = 5;
export const SPLASH_MORPH_DURATION_MS = 650;

export type SplashPhase = 'splash' | 'morphing' | 'ready';

export interface SplashState {
  phase: SplashPhase;
  targetBlocks: number;
  readyCount: number;
  vibes: string[];
  statusMessage: string;
  canEnterNow: boolean;
  earlyExitTriggered: boolean;
  modelInstalled: boolean;
  fallbackAutoAdvanced: boolean;
}

export type SplashEvent =
  | { type: 'BANK_PROGRESS'; event: BlockBankProgressEvent }
  | { type: 'ENTER_NOW' }
  | { type: 'NO_MODEL_FALLBACK'; readyCount?: number }
  | { type: 'INSUFFICIENT_TRACKS' }
  | { type: 'GENERATION_FAILED' }
  | { type: 'MORPH_COMPLETE' }
  | { type: 'SKIP_SPLASH' };

export function createInitialSplashState(
  enabled: boolean,
  options?: { targetBlocks?: number; modelInstalled?: boolean },
): SplashState {
  const targetBlocks = Math.max(1, options?.targetBlocks ?? SPLASH_TARGET_BLOCKS);
  const modelInstalled = options?.modelInstalled ?? true;
  if (!enabled) {
    return {
      phase: 'ready',
      targetBlocks,
      readyCount: 0,
      vibes: [],
      statusMessage: '',
      canEnterNow: false,
      earlyExitTriggered: false,
      modelInstalled,
      fallbackAutoAdvanced: false,
    };
  }
  return {
    phase: 'splash',
    targetBlocks,
    readyCount: 0,
    vibes: [],
    statusMessage: modelInstalled
      ? 'Curating 5 fresh radio blocks…'
      : 'Preparing your station…',
    canEnterNow: false,
    earlyExitTriggered: false,
    modelInstalled,
    fallbackAutoAdvanced: false,
  };
}

/**
 * Pure reducer for the startup 5-block splash screen state machine:
 * `splash` -> `morphing` -> `ready`.
 */
export function reduceSplashState(state: SplashState, action: SplashEvent): SplashState {
  if (action.type === 'SKIP_SPLASH') {
    return {
      ...state,
      phase: 'ready',
    };
  }

  if (action.type === 'MORPH_COMPLETE') {
    if (state.phase !== 'morphing') return state;
    return {
      ...state,
      phase: 'ready',
    };
  }

  if (state.phase !== 'splash') {
    return state;
  }

  switch (action.type) {
    case 'BANK_PROGRESS': {
      const ev = action.event;
      const targetBlocks = Math.max(1, ev.totalBlocks || state.targetBlocks);
      const nextReady = Math.max(state.readyCount, Math.min(targetBlocks, ev.readyCount));
      const nextVibes =
        ev.blockVibe && !state.vibes.includes(ev.blockVibe)
          ? [...state.vibes, ev.blockVibe].slice(0, targetBlocks)
          : state.vibes;
      const canEnterNow = nextReady >= 1;
      const reachedGoal = ev.phase === 'completed' || nextReady >= targetBlocks;

      return {
        ...state,
        phase: reachedGoal ? 'morphing' : 'splash',
        targetBlocks,
        readyCount: nextReady,
        vibes: nextVibes,
        canEnterNow,
        statusMessage:
          ev.message ||
          (reachedGoal
            ? 'All 5 radio blocks ready'
            : `Block ${nextReady} of ${targetBlocks} locked in`),
      };
    }

    case 'ENTER_NOW': {
      if (!state.canEnterNow) {
        return state;
      }
      return {
        ...state,
        phase: 'morphing',
        earlyExitTriggered: true,
        statusMessage: 'Entering station…',
      };
    }

    case 'NO_MODEL_FALLBACK': {
      const ready = Math.max(state.readyCount, action.readyCount ?? state.readyCount);
      return {
        ...state,
        phase: 'morphing',
        readyCount: Math.min(state.targetBlocks, ready),
        modelInstalled: false,
        fallbackAutoAdvanced: true,
        statusMessage: 'Starting in local mix mode…',
      };
    }

    case 'INSUFFICIENT_TRACKS':
    case 'GENERATION_FAILED': {
      return {
        ...state,
        phase: 'morphing',
        fallbackAutoAdvanced: true,
        statusMessage: 'Opening SFM…',
      };
    }
  }
}

export function computeSplashProgressPercent(readyCount: number, targetBlocks: number): number {
  const total = Math.max(1, targetBlocks);
  const clamped = Math.max(0, Math.min(total, readyCount));
  if (clamped === 0) return 6;
  return Math.round((clamped / total) * 100);
}
