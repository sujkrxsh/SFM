import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CuratedBlockRecord, DirectorStatus } from '../shared/director';
import type { TtsSidecarStatus } from '../shared/ttsFrame';
import {
  DEFAULT_HOST_DISPLAY_NAME,
  DEFAULT_ORB_PALETTE,
  DEFAULT_TTS_PACE,
  getVoiceProfileById,
  type AnyVoiceId,
  type CustomVoiceId,
  type TtsPaceMode,
  type VoiceProfileId,
} from '../shared/voices';
import type {
  AlbumSummary,
  AnimatedArtworkRecord,
  InitErrorReport,
  LibraryOverview,
  LrcDocument,
  ScanProgress,
  TrackRecord,
} from '../shared/types';
import { audioEngine, type PlayerSnapshot } from './audio/audioEngine';
import { BroadcastDirector } from './audio/broadcastDirector';
import { analyzeTrackIntroOnDemand } from './audio/introAnalyzer';
import {
  AnimatedArtworkModal,
  type AnimatedArtworkModalTarget,
} from './components/AnimatedArtworkModal';
import { HelpModal, type HelpTabId } from './components/HelpModal';
import { LibraryDrawer, type DrawerTab } from './components/LibraryDrawer';
import { MiniPlayerDock } from './components/MiniPlayerDock';
import { MissingRootsBanner } from './components/MissingRootsBanner';
import type { AppViewMode } from './components/ModeSwitcher';
import { MusicLibraryViews } from './components/MusicLibraryViews';
import { OnboardingView } from './components/OnboardingView';
import { PlayerStage } from './components/PlayerStage';
import { resolvePanelTransition, SettingsFlyout } from './components/SettingsFlyout';
import { SplashOrbMorphOverlay, SplashScreen } from './components/SplashScreen';
import {
  createInitialSplashState,
  reduceSplashState,
  SPLASH_MORPH_DURATION_MS,
  SPLASH_TARGET_BLOCKS,
  type SplashEvent,
  type SplashState,
} from './components/splashStateMachine';
import { TitleBar } from './components/TitleBar';
import { WarpedBackdrop } from './components/WarpedBackdrop';
import type { FrameBudgetSnapshot } from './visuals/frameBudget';
import {
  createMidnightFallbackPalette,
  loadPaletteFromArtworkUrl,
  type BackdropPalette,
} from './visuals/palette';

const EMPTY_SCAN: ScanProgress = {
  status: 'idle',
  rootId: null,
  filesSeen: 0,
  filesAdded: 0,
  filesChanged: 0,
  filesRemoved: 0,
  filesSkipped: 0,
  errorsCount: 0,
  libraryRevision: 1,
  message: null,
};

const INITIAL_METRICS: FrameBudgetSnapshot = {
  mode: 'webgl',
  fallbackReason: 'none',
  rollingFrameMs: 16.7,
  fps: 60,
  sustainedSlowMs: 0,
};

const INITIAL_TTS_STATUS: TtsSidecarStatus = {
  state: 'needs_setup',
  voiceReady: false,
  sampleRate: 24000,
  rssMb: 0,
  busy: false,
  restartCount: 0,
  maxRestarts: 3,
  sha256: null,
  message: null,
  activeVoiceId: null,
  provisionedVoices: [],
};

const INITIAL_DIRECTOR_STATUS: DirectorStatus = {
  activeModelId: null,
  installedModels: [],
  modelsDir: '',
  modelReady: false,
  workerState: 'idle',
  lastPlanMs: null,
  lastGpuBackend: null,
  lastFallbackReason: null,
  lastCuratorNote: null,
  copyProgress: null,
  lastError: null,
  message: null,
};

export const App: React.FC = () => {
  const [overview, setOverview] = useState<LibraryOverview | null>(null);
  const [tracks, setTracks] = useState<TrackRecord[]>([]);
  const [albums, setAlbums] = useState<AlbumSummary[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [scanProgress, setScanProgress] = useState<ScanProgress>(EMPTY_SCAN);
  const [snapshot, setSnapshot] = useState<PlayerSnapshot>(() => audioEngine.getSnapshot());
  const [lyrics, setLyrics] = useState<LrcDocument | null>(null);
  const [lyricsVisible, setLyricsVisible] = useState(true);
  const [isMaximized, setIsMaximized] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [helpTab, setHelpTab] = useState<HelpTabId>('llm');
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('library');
  const [viewMode, setViewMode] = useState<AppViewMode>('dj');
  const [tracksPerSet, setTracksPerSet] = useState(5);
  const [inOnboardingFlow, setInOnboardingFlow] = useState(false);
  const [palette, setPalette] = useState<BackdropPalette>(() => createMidnightFallbackPalette());
  const [backdropMetrics, setBackdropMetrics] = useState<FrameBudgetSnapshot>(INITIAL_METRICS);
  const [ttsStatus, setTtsStatus] = useState<TtsSidecarStatus>(INITIAL_TTS_STATUS);
  const [selectedVoiceId, setSelectedVoiceId] = useState<AnyVoiceId | null>(null);
  const [ttsPace, setTtsPace] = useState<TtsPaceMode>(DEFAULT_TTS_PACE);
  const [studioMicWarmth, setStudioMicWarmth] = useState(true);
  const [previewingVoiceId, setPreviewingVoiceId] = useState<AnyVoiceId | null>(null);
  const [animatedArtworkMap, setAnimatedArtworkMap] = useState<
    Record<string, AnimatedArtworkRecord>
  >({});
  const [animatedArtTarget, setAnimatedArtTarget] = useState<AnimatedArtworkModalTarget | null>(
    null,
  );
  const [directorStatus, setDirectorStatus] = useState<DirectorStatus>(INITIAL_DIRECTOR_STATUS);
  const [initErrors, setInitErrors] = useState<InitErrorReport[]>([]);
  const [dismissedErrorIds, setDismissedErrorIds] = useState<Set<string>>(() => new Set());
  const [errorBannerClosingId, setErrorBannerClosingId] = useState<string | null>(null);
  const [launchModeResolved, setLaunchModeResolved] = useState(false);
  const [splashState, setSplashState] = useState<SplashState>(() =>
    createInitialSplashState(false),
  );
  const [didMorphFromSplash, setDidMorphFromSplash] = useState(false);
  const [uiBusy, setUiBusy] = useState(false);
  const [uiError, setUiError] = useState<string | null>(null);
  const [toastNotice, setToastNotice] = useState<string | null>(null);
  const [toastClosing, setToastClosing] = useState(false);

  const latestRevisionRef = useRef(1);
  const voiceReadyRef = useRef(false);
  const tracksPerSetRef = useRef(5);
  const prefsHydratedRef = useRef(false);
  const splashGenStartedRef = useRef(false);
  const splashMorphStartedRef = useRef(false);
  const splashRequestIdRef = useRef<string | null>(null);

  const dispatchSplash = useCallback((action: SplashEvent) => {
    setSplashState((prev) => reduceSplashState(prev, action));
  }, []);

  // #17 Toast open/close: keep text mounted briefly during 20%-shorter exit animation
  useEffect(() => {
    if (snapshot.statusNotice) {
      setToastNotice(snapshot.statusNotice);
      setToastClosing(false);
      return;
    }
    if (!toastNotice) return;
    setToastClosing(true);
    const t = setTimeout(() => {
      setToastNotice(null);
      setToastClosing(false);
    }, 170);
    return () => clearTimeout(t);
  }, [snapshot.statusNotice, toastNotice]);

  // Avoid unnecessary App root re-renders from WebGL telemetry unless diagnostics actually changed
  const handleBackdropMetrics = useCallback((next: FrameBudgetSnapshot) => {
    setBackdropMetrics((prev) => {
      if (
        prev.mode === next.mode &&
        prev.fallbackReason === next.fallbackReason &&
        Math.abs(prev.fps - next.fps) < 2
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const readVoiceAmplitude = useCallback(() => audioEngine.getVoiceAmplitude(), []);

  latestRevisionRef.current = overview?.libraryRevision ?? 1;
  voiceReadyRef.current = ttsStatus.voiceReady;
  tracksPerSetRef.current = tracksPerSet;

  const openHelp = useCallback((tab: HelpTabId = 'llm') => {
    setHelpTab(tab);
    setHelpOpen(true);
  }, []);

  const broadcastDirector = useMemo(
    () =>
      new BroadcastDirector({
        audio: audioEngine,
        getLibraryRevision: () => latestRevisionRef.current,
        isVoiceReady: () => voiceReadyRef.current,
        getTracksPerSet: () => tracksPerSetRef.current,
        planBlock: (payload) => window.sfm.director.planBlock(payload),
        cancelPlan: (reqId) => window.sfm.director.cancelPlan(reqId),
        synthesizeTts: (reqId, phrases) => window.sfm.tts.synthesize(reqId, phrases),
        cancelTts: (reqId) => window.sfm.tts.cancel(reqId),
        getShiftBumper: (kind) => window.sfm.tts.getShiftBumper(kind),
        popBankBlock: (payload) => window.sfm.director.popBankBlock(payload),
        replenishBank: (payload) => window.sfm.director.generateBank(payload),
        analyzeIntro: (track, signal) =>
          analyzeTrackIntroOnDemand(
            track,
            {
              getCachedAnalysis: (id, ver) => window.sfm.library.getIntroAnalysis(id, ver),
              saveCachedAnalysis: (payload) => window.sfm.library.saveIntroAnalysis(payload),
              getLyrics: (id) => window.sfm.library.getLyrics(id),
              decodeMonoPrefix: (bytes) => audioEngine.decodeMonoPrefixForAnalysis(bytes),
            },
            signal,
          ),
      }),
    [],
  );

  const refreshLibrary = useCallback(async (queryStr: string) => {
    const [ovRes, trRes, albRes] = await Promise.all([
      window.sfm.library.getOverview(),
      window.sfm.library.search(queryStr, 2000, 0),
      window.sfm.library.listAlbums(queryStr, 1000, 0),
    ]);
    if (ovRes.ok) {
      setOverview(ovRes.data);
      setScanProgress(ovRes.data.lastScan);
      if (ovRes.data.roots.length === 0) {
        setInOnboardingFlow(true);
      }
    }
    if (trRes.ok) setTracks(trRes.data);
    if (albRes.ok) setAlbums(albRes.data);
  }, []);

  useEffect(() => {
    void Promise.all([
      refreshLibrary(''),
      window.sfm.app.getPreferences(),
      window.sfm.director.getBankSummary(),
      window.sfm.window.getLaunchMode(),
      window.sfm.director.getStatus(),
      window.sfm.app.getInitErrors(),
    ]).then(([, prefsRes, bankRes, launchRes, dirRes, errRes]) => {
      if (dirRes.ok) setDirectorStatus(dirRes.data);
      if (errRes.ok && errRes.data.length > 0) setInitErrors(errRes.data);

      if (prefsRes.ok) {
        setLyricsVisible(prefsRes.data.lyricsVisible);
        audioEngine.setVolume(prefsRes.data.volume);
        audioEngine.setMuted(prefsRes.data.muted);
        setSelectedVoiceId(prefsRes.data.selectedVoiceId);
        setTtsPace(prefsRes.data.ttsPace);
        setStudioMicWarmth(prefsRes.data.studioMicWarmth);
        audioEngine.setStudioMicWarmth(prefsRes.data.studioMicWarmth);
        setTracksPerSet(Math.max(3, Math.min(10, prefsRes.data.tracksPerSet ?? 5)));
        const readyBlocks = bankRes.ok ? bankRes.data.readyCount : 0;
        if (!prefsRes.data.onboardingCompleted && readyBlocks === 0) {
          setInOnboardingFlow(true);
        }
      }
      const isSplashLaunch = launchRes.ok && launchRes.data.mode === 'splash';
      const modelReadyNow = dirRes.ok ? dirRes.data.modelReady : false;
      setSplashState(
        createInitialSplashState(isSplashLaunch, {
          targetBlocks: SPLASH_TARGET_BLOCKS,
          modelInstalled: modelReadyNow,
        }),
      );
      setLaunchModeResolved(true);
      prefsHydratedRef.current = true;
    });
    void window.sfm.window.isMaximized().then((res) => {
      if (res.ok) setIsMaximized(res.data.isMaximized);
    });
    void window.sfm.tts.getStatus().then((res) => {
      if (res.ok) {
        setTtsStatus(res.data);
        if (res.data.activeVoiceId) setSelectedVoiceId(res.data.activeVoiceId);
      }
    });
    void window.sfm.artwork.listAnimated().then((res) => {
      if (res.ok) setAnimatedArtworkMap(res.data);
    });
  }, [refreshLibrary]);

  // Startup Pulsing-Orb Splash: generate 5 fresh curated radio blocks
  useEffect(() => {
    if (!launchModeResolved || splashState.phase !== 'splash' || !overview) {
      return;
    }

    const unsubBank = window.sfm.events.onBlockBankProgress((ev) => {
      if (splashRequestIdRef.current && ev.requestId !== splashRequestIdRef.current) {
        return;
      }
      dispatchSplash({ type: 'BANK_PROGRESS', event: ev });
    });

    if (!splashGenStartedRef.current) {
      splashGenStartedRef.current = true;
      const runSplashBankGen = async () => {
        if (overview.trackCount < 2) {
          await new Promise((r) => setTimeout(r, 380));
          dispatchSplash({ type: 'INSUFFICIENT_TRACKS' });
          return;
        }

        const reqId = `splash-bank-${Date.now()}`;
        splashRequestIdRef.current = reqId;
        const modelInstalled = directorStatus.modelReady;

        try {
          const res = await window.sfm.director.generateBank({
            requestId: reqId,
            targetCount: SPLASH_TARGET_BLOCKS,
            tracksPerSet: tracksPerSetRef.current,
            libraryRevision: overview.libraryRevision,
            background: false,
            replaceExisting: true,
          });
          if (!modelInstalled) {
            await new Promise((r) => setTimeout(r, 420));
            dispatchSplash({
              type: 'NO_MODEL_FALLBACK',
              readyCount: res.ok ? res.data.readyCount : 0,
            });
          } else if (!res.ok) {
            dispatchSplash({ type: 'GENERATION_FAILED' });
          } else {
            dispatchSplash({
              type: 'BANK_PROGRESS',
              event: {
                requestId: reqId,
                phase: 'completed',
                blockIndex: res.data.readyCount,
                totalBlocks: SPLASH_TARGET_BLOCKS,
                readyCount: res.data.readyCount,
                blockVibe: res.data.blocks[res.data.blocks.length - 1]?.blockVibe ?? null,
                sampleArtists: [],
                message: 'All 5 radio blocks ready',
              },
            });
          }
        } catch {
          dispatchSplash({ type: 'GENERATION_FAILED' });
        }
      };
      void runSplashBankGen();
    }

    return () => {
      unsubBank();
    };
  }, [
    launchModeResolved,
    splashState.phase,
    overview,
    directorStatus.modelReady,
    dispatchSplash,
  ]);

  // Coordinated 650 ms Window + FLIP Orb Morph (`splash` -> `morphing` -> `ready`) & Block 1 autoplay
  useEffect(() => {
    if (splashState.phase !== 'morphing' || splashMorphStartedRef.current) {
      return;
    }
    splashMorphStartedRef.current = true;
    setDidMorphFromSplash(true);

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const morphMs = reducedMotion ? 0 : SPLASH_MORPH_DURATION_MS;

    const runMorph = async () => {
      const popPromise = window.sfm.director
        .popBankBlock({ libraryRevision: latestRevisionRef.current })
        .then((popRes) => {
          if (popRes.ok && popRes.data && popRes.data.tracks.length > 0) {
            void broadcastDirector.startCuratedBlock(popRes.data);
          }
          return popRes;
        });

      const [morphRes] = await Promise.all([
        window.sfm.window.morphToFull(morphMs),
        popPromise,
        new Promise<void>((resolve) => setTimeout(resolve, morphMs)),
      ]);

      if (morphRes.ok) {
        setIsMaximized(morphRes.data.isMaximized);
      }

      dispatchSplash({ type: 'MORPH_COMPLETE' });
    };

    void runMorph();
  }, [splashState.phase, broadcastDirector, dispatchSplash]);

  useEffect(() => {
    if (!prefsHydratedRef.current) return;
    const timer = setTimeout(() => {
      void window.sfm.app.setPreferences({
        lyricsVisible,
        volume: snapshot.volume,
        muted: snapshot.muted,
        studioMicWarmth,
        tracksPerSet,
      });
    }, 220);
    return () => clearTimeout(timer);
  }, [lyricsVisible, snapshot.volume, snapshot.muted, studioMicWarmth, tracksPerSet]);

  useEffect(() => {
    if (settingsOpen) {
      void window.sfm.tts.getStatus().then((res) => {
        if (res.ok) setTtsStatus(res.data);
      });
      void window.sfm.director.getStatus().then((res) => {
        if (res.ok) setDirectorStatus(res.data);
      });
    }
  }, [settingsOpen]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void Promise.all([
        window.sfm.library.search(searchQuery, 2000, 0),
        window.sfm.library.listAlbums(searchQuery, 1000, 0),
      ]).then(([trRes, albRes]) => {
        if (trRes.ok) setTracks(trRes.data);
        if (albRes.ok) setAlbums(albRes.data);
      });
    }, 150);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    let cancelled = false;
    const artUrl = snapshot.currentTrack?.artworkUrl ?? null;
    void loadPaletteFromArtworkUrl(artUrl).then((nextPalette) => {
      if (cancelled) return;
      setPalette(nextPalette);
      document.documentElement.style.setProperty(
        '--accent-rgb',
        `${nextPalette.accent[0]}, ${nextPalette.accent[1]}, ${nextPalette.accent[2]}`,
      );
    });
    return () => {
      cancelled = true;
    };
  }, [snapshot.currentTrack?.artworkUrl]);

  useEffect(() => {
    const unsubAudio = audioEngine.subscribe(setSnapshot);
    const unsubTrack = audioEngine.subscribeTrackChange((ev) => {
      void broadcastDirector.handleTrackTransition(ev);
    });
    const unsubProgress = audioEngine.subscribeProgress((info) => {
      broadcastDirector.notifyPlaybackProgress(info);
    });
    const unsubSeek = audioEngine.subscribeSeek((remainingSec) => {
      broadcastDirector.handleUserSeek(remainingSec);
    });
    const unsubScan = window.sfm.events.onScanProgress((progress) => {
      setScanProgress(progress);
      if (progress.status === 'completed' || progress.status === 'cancelled') {
        void refreshLibrary(searchQuery);
      }
    });
    const unsubWatcher = window.sfm.events.onLibraryUpdated(() => {
      void refreshLibrary(searchQuery);
    });
    const unsubMedia = window.sfm.events.onMediaKey((action) => {
      if (action === 'play-pause') void audioEngine.togglePlayPause();
      else if (action === 'next') void audioEngine.next(true);
      else if (action === 'previous') void audioEngine.previous();
      else if (action === 'stop') audioEngine.stop();
    });
    const unsubMax = window.sfm.events.onWindowMaximizedChange(setIsMaximized);
    const unsubTts = window.sfm.events.onTtsStatusChange((status) => {
      setTtsStatus(status);
      if (status.activeVoiceId !== undefined) {
        setSelectedVoiceId(status.activeVoiceId);
      }
    });
    const unsubDirector = window.sfm.events.onDirectorStatusChange(setDirectorStatus);
    const unsubInitErr = window.sfm.events.onInitError((report) => {
      setInitErrors((prev) => [report, ...prev.filter((e) => e.code !== report.code)].slice(0, 10));
    });

    return () => {
      unsubAudio();
      unsubTrack();
      unsubProgress();
      unsubSeek();
      unsubScan();
      unsubWatcher();
      unsubMedia();
      unsubMax();
      unsubTts();
      unsubDirector();
      unsubInitErr();
    };
  }, [broadcastDirector, refreshLibrary, searchQuery]);

  useEffect(() => {
    const trackId = snapshot.currentTrack?.id;
    if (!trackId) {
      setLyrics(null);
      return;
    }
    let cancelled = false;
    void window.sfm.library.getLyrics(trackId).then((res) => {
      if (cancelled) return;
      setLyrics(res.ok ? res.data : null);
    });
    return () => {
      cancelled = true;
    };
  }, [snapshot.currentTrack?.id, overview?.libraryRevision]);

  const closeDrawer = useCallback(() => {
    const next = resolvePanelTransition({ drawerOpen, settingsOpen }, 'close-drawer');
    setDrawerOpen(next.drawerOpen);
    setSettingsOpen(next.settingsOpen);
  }, [drawerOpen, settingsOpen]);

  const openSettingsFlyout = useCallback(() => {
    const next = resolvePanelTransition({ drawerOpen, settingsOpen }, 'open-settings');
    setDrawerOpen(next.drawerOpen);
    setSettingsOpen(next.settingsOpen);
  }, [drawerOpen, settingsOpen]);

  const closeSettingsFlyout = useCallback(() => {
    const next = resolvePanelTransition({ drawerOpen, settingsOpen }, 'close-settings');
    setDrawerOpen(next.drawerOpen);
    setSettingsOpen(next.settingsOpen);
  }, [drawerOpen, settingsOpen]);

  const hasRoots = (overview?.roots.length ?? 0) > 0;
  const showOnboarding = overview !== null && (!hasRoots || inOnboardingFlow);
  const visibleInitError =
    initErrors.find((err) => !dismissedErrorIds.has(err.id)) ?? null;

  const dismissInitError = useCallback((errorId: string) => {
    setErrorBannerClosingId(errorId);
    window.setTimeout(() => {
      setDismissedErrorIds((prev) => new Set(prev).add(errorId));
      setErrorBannerClosingId((cur) => (cur === errorId ? null : cur));
    }, 170);
  }, []);

  // Keyboard shortcuts (Space, Arrows, Q, Esc, D, M, F1)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (splashState.phase === 'splash') return;
      if (e.key === 'F1') {
        e.preventDefault();
        setHelpOpen((prev) => !prev);
        return;
      }

      const target = e.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

      if (e.key === 'Escape' && (animatedArtTarget || helpOpen || settingsOpen || drawerOpen)) {
        e.preventDefault();
        setAnimatedArtTarget(null);
        setHelpOpen(false);
        setSettingsOpen(false);
        setDrawerOpen(false);
        return;
      }

      if (e.key === 'Escape' && !showOnboarding && visibleInitError) {
        e.preventDefault();
        dismissInitError(visibleInitError.id);
        return;
      }

      if (isInput || helpOpen || animatedArtTarget) return;

      if (e.key === 'q' || e.key === 'Q') {
        e.preventDefault();
        if (drawerOpen) {
          setDrawerOpen(false);
        } else {
          setSettingsOpen(false);
          setDrawerOpen(true);
        }
      } else if (e.key === ' ') {
        e.preventDefault();
        void audioEngine.togglePlayPause();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (e.shiftKey) void audioEngine.next(true);
        else audioEngine.seekRelative(5);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (e.shiftKey) void audioEngine.previous();
        else audioEngine.seekRelative(-5);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        audioEngine.setVolume(audioEngine.getSnapshot().volume + 0.05);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        audioEngine.setVolume(audioEngine.getSnapshot().volume - 0.05);
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        audioEngine.toggleMute();
      } else if (e.key === 'd' || e.key === 'D') {
        e.preventDefault();
        setViewMode('dj');
        void broadcastDirector.triggerShift();
      } else if (e.key === '1') {
        e.preventDefault();
        setViewMode('dj');
      } else if (e.key === '2') {
        e.preventDefault();
        setViewMode('albums');
      } else if (e.key === '3') {
        e.preventDefault();
        setViewMode('tracks');
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    animatedArtTarget,
    broadcastDirector,
    dismissInitError,
    drawerOpen,
    helpOpen,
    settingsOpen,
    showOnboarding,
    splashState.phase,
    visibleInitError,
  ]);

  const handleChooseFolders = async (): Promise<boolean> => {
    setUiBusy(true);
    setUiError(null);
    try {
      const res = await window.sfm.library.chooseRoots();
      if (!res.ok) {
        setUiError(res.error.message);
        return false;
      }
      if (res.data) {
        await refreshLibrary(searchQuery);
        return true;
      }
      return false;
    } finally {
      setUiBusy(false);
    }
  };

  const handleRemoveRoot = async (rootId: number) => {
    const res = await window.sfm.library.removeRoot(rootId);
    if (!res.ok) setUiError(res.error.message);
    await refreshLibrary(searchQuery);
  };

  const handleRelocateRoot = async (rootId: number) => {
    const res = await window.sfm.library.relocateRoot(rootId);
    if (!res.ok) setUiError(res.error.message);
    await refreshLibrary(searchQuery);
  };

  const handleRescan = async (rootId?: number) => {
    await window.sfm.library.scan(rootId);
    await refreshLibrary(searchQuery);
  };

  const handleResetIndex = async () => {
    audioEngine.stop();
    await window.sfm.library.resetIndex();
    await refreshLibrary('');
  };

  const handleProvisionVoice = async (voiceId: VoiceProfileId) => {
    setUiError(null);
    setSelectedVoiceId(voiceId);
    const res = await window.sfm.tts.provision(voiceId);
    if (res.ok) {
      setTtsStatus(res.data);
      if (res.data.activeVoiceId) setSelectedVoiceId(res.data.activeVoiceId);
    } else {
      setUiError(res.error.message);
    }
  };

  const handleSelectVoice = async (voiceId: AnyVoiceId) => {
    setSelectedVoiceId(voiceId);
    const res = await window.sfm.tts.selectVoice(voiceId, ttsPace);
    if (res.ok) setTtsStatus(res.data);
  };

  const handleBrowseVoiceFiles = async () => {
    setUiError(null);
    const res = await window.sfm.tts.browseVoiceFiles();
    if (!res.ok) {
      setUiError(res.error.message);
      return;
    }
    if (res.data) {
      setTtsStatus(res.data.status);
      if (res.data.status.activeVoiceId) setSelectedVoiceId(res.data.status.activeVoiceId);
    }
  };

  const handleImportVoiceFiles = async (files: File[]) => {
    setUiError(null);
    const res = await window.sfm.tts.importVoiceFiles(files);
    if (!res.ok) {
      setUiError(res.error.message);
      return;
    }
    setTtsStatus(res.data.status);
    if (res.data.status.activeVoiceId) setSelectedVoiceId(res.data.status.activeVoiceId);
  };

  const handleRemoveCustomVoice = async (voiceId: CustomVoiceId) => {
    setUiError(null);
    const res = await window.sfm.tts.removeCustomVoice(voiceId);
    if (res.ok) {
      setTtsStatus(res.data);
      setSelectedVoiceId(res.data.activeVoiceId);
    } else {
      setUiError(res.error.message);
    }
  };

  const handleClearVoiceCache = async () => {
    setUiError(null);
    const res = await window.sfm.tts.clearDownloadedVoices();
    if (res.ok) {
      setTtsStatus(res.data.status);
      setSelectedVoiceId(res.data.status.activeVoiceId);
    } else {
      setUiError(res.error.message);
    }
  };

  const handleRemoveAnimatedArtwork = useCallback(async (albumKey: string) => {
    const res = await window.sfm.artwork.removeAnimated(albumKey);
    if (res.ok) {
      setAnimatedArtworkMap((prev) => {
        const next = { ...prev };
        delete next[albumKey];
        return next;
      });
    }
  }, []);

  const handleChangeTtsPace = async (nextPace: TtsPaceMode) => {
    setTtsPace(nextPace);
    const targetId = selectedVoiceId ?? ttsStatus.activeVoiceId;
    if (!targetId) return;
    const res = await window.sfm.tts.selectVoice(targetId, nextPace);
    if (res.ok) setTtsStatus(res.data);
  };

  const handleToggleStudioMicWarmth = (enabled: boolean) => {
    setStudioMicWarmth(enabled);
    audioEngine.setStudioMicWarmth(enabled);
  };

  const handlePreviewVoice = async (voiceId: AnyVoiceId) => {
    setSelectedVoiceId(voiceId);
    setPreviewingVoiceId(voiceId);
    try {
      const res = await window.sfm.tts.previewVoice(voiceId, ttsPace);
      if (res.ok && 'payload' in res.data && !res.data.cancelled) {
        await audioEngine.playVoicePreview(res.data.payload);
      }
    } finally {
      setPreviewingVoiceId(null);
    }
  };

  const handleRestartVoice = async () => {
    const res = await window.sfm.tts.restart();
    if (res.ok) setTtsStatus(res.data);
  };

  const handleImportModelDialog = async () => {
    setUiError(null);
    const res = await window.sfm.director.importModelDialog();
    if (res.ok && res.data) setDirectorStatus(res.data);
    else if (!res.ok) setUiError(res.error.message);
  };

  const handleImportModelFile = async (file: File) => {
    setUiError(null);
    const res = await window.sfm.director.importModelFile(file);
    if (res.ok) {
      setDirectorStatus(res.data);
    } else {
      setUiError(res.error.message);
      throw new Error(res.error.message);
    }
  };

  const handleCancelModelImport = () => {
    void window.sfm.director.cancelImport();
  };

  const handleSelectModel = async (modelId: string) => {
    const res = await window.sfm.director.selectModel(modelId);
    if (res.ok) setDirectorStatus(res.data);
  };

  const handleRemoveModel = async (modelId: string) => {
    const res = await window.sfm.director.removeModel(modelId);
    if (res.ok) setDirectorStatus(res.data);
  };

  const handlePlaySeed = useCallback(
    (seed: TrackRecord) => {
      const idx = tracks.findIndex((t) => t.id === seed.id);
      const fallbackUpcoming =
        idx >= 0 ? [...tracks.slice(idx + 1), ...tracks.slice(0, idx)] : tracks;
      void broadcastDirector.startFromSeed(seed, fallbackUpcoming);
    },
    [tracks, broadcastDirector],
  );

  const handlePlayAlbumTracks = useCallback(
    (albumTitle: string, orderedTracks: TrackRecord[]) => {
      void broadcastDirector.startAlbumPlayback(albumTitle, orderedTracks);
    },
    [broadcastDirector],
  );

  const handleMoodShift = (promptText: string) => {
    audioEngine.setMoodPrompt(promptText);
    setDrawerOpen(false);
    setSettingsOpen(false);
    void broadcastDirector.triggerShift(promptText);
  };

  const handleStartArtistMix = useCallback(
    (artistName: string) => {
      audioEngine.setMoodPrompt(`${artistName} Mix`);
      setDrawerOpen(false);
      setSettingsOpen(false);
      void broadcastDirector.startArtistMix(artistName);
    },
    [broadcastDirector],
  );

  const handleChangeTracksPerSet = useCallback((count: number) => {
    setTracksPerSet(Math.max(3, Math.min(10, Math.round(count))));
  }, []);

  const resolvedActiveVoiceId = selectedVoiceId ?? ttsStatus.activeVoiceId;
  const activeCustomVoice =
    (ttsStatus.customVoices ?? []).find((v) => v.id === resolvedActiveVoiceId) ?? null;
  const activeVoiceModel = getVoiceProfileById(resolvedActiveVoiceId);
  const hostDisplayName =
    activeCustomVoice?.displayName ?? activeVoiceModel?.displayName ?? DEFAULT_HOST_DISPLAY_NAME;
  const hostOrbPalette =
    activeCustomVoice?.orbPalette ?? activeVoiceModel?.orbPalette ?? DEFAULT_ORB_PALETTE;
  const hostAvatarUrl = activeCustomVoice?.avatarUrl ?? activeVoiceModel?.avatarUrl ?? null;

  const isSpeaking = snapshot.broadcast.phase === 'DJ_SPEAKING';
  const scanBadge =
    scanProgress.status === 'scanning' ? `Scanning ${scanProgress.filesSeen}…` : null;

  const isMusicOnlyMode = !directorStatus.modelReady && !ttsStatus.voiceReady;

  const handleFinishOnboarding = useCallback(
    (firstBlock?: CuratedBlockRecord | null) => {
      setInOnboardingFlow(false);
      void window.sfm.app.setPreferences({ onboardingCompleted: true });
      void refreshLibrary('');
      if (firstBlock && firstBlock.tracks.length > 0 && (directorStatus.modelReady || ttsStatus.voiceReady)) {
        setViewMode('dj');
        setDrawerOpen(false);
        void broadcastDirector.startCuratedBlock(firstBlock);
      } else {
        setViewMode('albums');
        setDrawerOpen(false);
      }
    },
    [broadcastDirector, directorStatus.modelReady, refreshLibrary, ttsStatus.voiceReady],
  );

  const handleRunSetupAgain = useCallback(() => {
    setDrawerOpen(false);
    setSettingsOpen(false);
    setInOnboardingFlow(true);
  }, []);

  const isSplashActive = launchModeResolved && splashState.phase === 'splash' && !showOnboarding;
  const isSplashMorphing = launchModeResolved && splashState.phase === 'morphing' && !showOnboarding;
  const playerMorphStage: 'idle' | 'morphing' | 'entered' = isSplashMorphing
    ? 'morphing'
    : didMorphFromSplash
      ? 'entered'
      : 'idle';

  return (
    <>
      <WarpedBackdrop
        palette={palette}
        artworkUrl={snapshot.currentTrack?.artworkUrl ?? null}
        isPlaying={snapshot.isPlaying}
        isSpeaking={isSpeaking}
        yieldGpu={directorStatus.workerState === 'planning'}
        onMetricsChange={handleBackdropMetrics}
      />

      {!launchModeResolved ? (
        <div className="app-shell splash-boot-hold" />
      ) : isSplashActive ? (
        <SplashScreen
          state={splashState}
          palette={palette}
          voicePalette={hostOrbPalette}
          hostDisplayName={hostDisplayName}
          voiceReady={ttsStatus.voiceReady}
          getVoiceAmplitude={readVoiceAmplitude}
          onEnterNow={() => dispatchSplash({ type: 'ENTER_NOW' })}
        />
      ) : (
        <div className="app-shell">
          <TitleBar
            isMaximized={isMaximized}
            scanStatusText={scanBadge}
            pinned={showOnboarding || viewMode !== 'dj'}
            showModeSwitcher={!showOnboarding && overview !== null}
            viewMode={viewMode}
            musicOnly={isMusicOnlyMode}
            onChangeViewMode={setViewMode}
            onOpenHelp={() => openHelp('llm')}
          />

          {overview && overview.missingRoots.length > 0 && (
            <MissingRootsBanner
              missingRoots={overview.missingRoots}
              onRelocate={(id) => void handleRelocateRoot(id)}
              onRemove={(id) => void handleRemoveRoot(id)}
            />
          )}

          <main className="main-area">
            {!overview ? (
              <section className="stage-container solo">
                <p className="loading-note">Loading library…</p>
              </section>
            ) : showOnboarding ? (
              <OnboardingView
                busy={uiBusy}
                error={uiError}
                initErrors={initErrors}
                palette={palette}
                roots={overview.roots}
                trackCount={overview.trackCount}
                scanProgress={scanProgress}
                ttsStatus={ttsStatus}
                directorStatus={directorStatus}
                selectedVoiceId={selectedVoiceId}
                previewingVoiceId={previewingVoiceId}
                onChooseFolders={handleChooseFolders}
                onImportModelDialog={handleImportModelDialog}
                onImportModelFile={handleImportModelFile}
                onCancelModelImport={handleCancelModelImport}
                onSelectModel={handleSelectModel}
                onRemoveModel={handleRemoveModel}
                onSelectVoice={handleSelectVoice}
                onProvisionVoice={handleProvisionVoice}
                onPreviewVoice={handlePreviewVoice}
                onBrowseVoiceFiles={handleBrowseVoiceFiles}
                onImportVoiceFiles={handleImportVoiceFiles}
                onRemoveCustomVoice={handleRemoveCustomVoice}
                onOpenHelp={openHelp}
                onFinishOnboarding={handleFinishOnboarding}
              />
            ) : (
              <>
                {viewMode === 'dj' ? (
                  <PlayerStage
                    snapshot={snapshot}
                    palette={palette}
                    voicePalette={hostOrbPalette}
                    hostAvatarUrl={hostAvatarUrl}
                    lyrics={lyrics}
                    lyricsVisible={lyricsVisible}
                    onToggleLyrics={() => setLyricsVisible((v) => !v)}
                    trackCount={overview.trackCount}
                    isScanning={scanProgress.status === 'scanning'}
                    voiceReady={ttsStatus.voiceReady}
                    hostDisplayName={hostDisplayName}
                    drawerOpen={drawerOpen}
                    morphStage={playerMorphStage}
                    animatedArtworkMap={animatedArtworkMap}
                    onOpenAnimatedArtwork={setAnimatedArtTarget}
                    onRemoveAnimatedArtwork={(k) => void handleRemoveAnimatedArtwork(k)}
                    onDjShift={() => void broadcastDirector.triggerShift()}
                    onOpenDrawer={(tab) => {
                      if (tab === 'settings') {
                        openSettingsFlyout();
                        return;
                      }
                      setSettingsOpen(false);
                      setDrawerTab(tab);
                      setDrawerOpen((prev) => (prev && drawerTab === tab ? false : true));
                    }}
                  />
                ) : (
                  <>
                    <MusicLibraryViews
                      activeView={viewMode}
                      albums={albums}
                      tracks={tracks}
                      searchQuery={searchQuery}
                      onSearchChange={setSearchQuery}
                      snapshot={snapshot}
                      libraryRevision={overview.libraryRevision}
                      animatedArtworkMap={animatedArtworkMap}
                      onOpenAnimatedArtwork={setAnimatedArtTarget}
                      onRemoveAnimatedArtwork={(k) => void handleRemoveAnimatedArtwork(k)}
                      onPlaySeed={handlePlaySeed}
                      onPlayAlbumTracks={handlePlayAlbumTracks}
                      onSwitchToAlbums={() => setViewMode('albums')}
                      onOpenSettings={openSettingsFlyout}
                      onOpenQueue={() => {
                        setSettingsOpen(false);
                        setDrawerTab('queue');
                        setDrawerOpen(true);
                      }}
                    />
                    <MiniPlayerDock
                      snapshot={snapshot}
                      onExpandDjMode={() => setViewMode('dj')}
                      onOpenQueue={() => {
                        setSettingsOpen(false);
                        setDrawerTab('queue');
                        setDrawerOpen(true);
                      }}
                    />
                  </>
                )}

                <LibraryDrawer
                  open={drawerOpen}
                  activeTab={drawerTab}
                  onChangeTab={setDrawerTab}
                  onOpenSettings={openSettingsFlyout}
                  onClose={closeDrawer}
                  tracks={tracks}
                  albums={albums}
                  searchQuery={searchQuery}
                  onSearchChange={setSearchQuery}
                  snapshot={snapshot}
                  libraryRevision={overview.libraryRevision}
                  onPlaySeed={handlePlaySeed}
                  onPlayAlbumTracks={handlePlayAlbumTracks}
                  onSubmitMoodShift={handleMoodShift}
                  onStartArtistMix={handleStartArtistMix}
                />

                <SettingsFlyout
                  open={settingsOpen}
                  onClose={closeSettingsFlyout}
                  tracksPerSet={tracksPerSet}
                  onChangeTracksPerSet={handleChangeTracksPerSet}
                  roots={overview.roots}
                  watchingRootCount={
                    overview.watchingRootCount ??
                    overview.roots.filter((r) => r.status === 'active').length
                  }
                  scanProgress={scanProgress}
                  snapshot={snapshot}
                  libraryRevision={overview.libraryRevision}
                  trackCount={overview.trackCount}
                  backdropMetrics={backdropMetrics}
                  ttsStatus={ttsStatus}
                  directorStatus={directorStatus}
                  selectedVoiceId={selectedVoiceId}
                  previewingVoiceId={previewingVoiceId}
                  ttsPace={ttsPace}
                  studioMicWarmth={studioMicWarmth}
                  onAddFolders={() => void handleChooseFolders()}
                  onRemoveRoot={(id) => void handleRemoveRoot(id)}
                  onRelocateRoot={(id) => void handleRelocateRoot(id)}
                  onRescan={(id) => void handleRescan(id)}
                  onResetIndex={() => void handleResetIndex()}
                  onSelectVoice={(vid) => void handleSelectVoice(vid)}
                  onProvisionVoice={(vid) => void handleProvisionVoice(vid)}
                  onPreviewVoice={(vid) => void handlePreviewVoice(vid)}
                  onBrowseVoiceFiles={() => void handleBrowseVoiceFiles()}
                  onImportVoiceFiles={(files) => void handleImportVoiceFiles(files)}
                  onRemoveCustomVoice={(vid) => void handleRemoveCustomVoice(vid)}
                  onClearVoiceCache={() => void handleClearVoiceCache()}
                  onChangeTtsPace={(pace) => void handleChangeTtsPace(pace)}
                  onToggleStudioMicWarmth={handleToggleStudioMicWarmth}
                  onRestartVoice={() => void handleRestartVoice()}
                  onImportModelDialog={() => void handleImportModelDialog()}
                  onImportModelFile={(file) => void handleImportModelFile(file).catch(() => {})}
                  onSelectModel={(id) => void handleSelectModel(id)}
                  onRemoveModel={(id) => void handleRemoveModel(id)}
                  onOpenHelp={openHelp}
                  onTestHostBroadcast={() => {
                    setSettingsOpen(false);
                    void audioEngine.speakWithHost();
                  }}
                  onTriggerMockSpeech={() => {
                    setSettingsOpen(false);
                    audioEngine.playMockDjSpeech();
                  }}
                  onRunSetupAgain={handleRunSetupAgain}
                />

                {((!showOnboarding && visibleInitError) || toastNotice) && (
                  <div
                    className={`floating-notification-stack ${viewMode !== 'dj' ? 'dock-offset' : ''}`}
                    data-notification-stack="true"
                  >
                    {toastNotice && (
                      <div
                        className={`status-toast ${toastClosing ? 'closing' : ''}`}
                        role="status"
                        aria-live="polite"
                        data-status-toast="true"
                      >
                        {toastNotice}
                      </div>
                    )}
                    {!showOnboarding && visibleInitError && (
                      <div
                        key={visibleInitError.id}
                        className={`init-error-banner ${errorBannerClosingId === visibleInitError.id ? 'closing' : 'error-shake'}`}
                        role="alert"
                        data-init-error-banner="true"
                      >
                        <div className="init-error-banner-text">
                          <strong>{visibleInitError.title}:</strong> {visibleInitError.message}{' '}
                          <span className="init-error-banner-hint">
                            {visibleInitError.recoveryHint}
                          </span>
                        </div>
                        <div className="init-error-banner-actions">
                          <button
                            type="button"
                            className="btn-sheet-sm"
                            onClick={() => openHelp('troubleshooting')}
                          >
                            Help
                          </button>
                          <button
                            type="button"
                            className="btn-sheet-sm"
                            onClick={openSettingsFlyout}
                          >
                            Settings
                          </button>
                          <button
                            type="button"
                            className="btn-sheet-sm"
                            onClick={() => dismissInitError(visibleInitError.id)}
                          >
                            Dismiss
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </main>
        </div>
      )}

      <HelpModal
        open={helpOpen}
        initialTab={helpTab}
        modelsDir={directorStatus.modelsDir}
        voicesDir={ttsStatus.voicesDir}
        onClose={() => setHelpOpen(false)}
      />

      <AnimatedArtworkModal
        open={animatedArtTarget !== null}
        target={animatedArtTarget}
        currentArtwork={
          animatedArtTarget ? animatedArtworkMap[animatedArtTarget.albumKey] ?? null : null
        }
        onApplied={(record) => {
          setAnimatedArtworkMap((prev) => ({ ...prev, [record.albumKey]: record }));
        }}
        onRemoved={(albumKey) => {
          setAnimatedArtworkMap((prev) => {
            const next = { ...prev };
            delete next[albumKey];
            return next;
          });
        }}
        onClose={() => setAnimatedArtTarget(null)}
      />

      <SplashOrbMorphOverlay
        active={isSplashMorphing}
        palette={palette}
        voicePalette={hostOrbPalette}
        hostDisplayName={hostDisplayName}
        voiceReady={ttsStatus.voiceReady}
        getVoiceAmplitude={readVoiceAmplitude}
      />
    </>
  );
};
