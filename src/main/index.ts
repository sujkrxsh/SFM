import { app, BrowserWindow, protocol, screen, session } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BlockBankProgressEvent, DirectorStatus } from '../shared/director';
import { IPC_CHANNELS } from '../shared/ipc';
import type { TtsSidecarStatus } from '../shared/ttsFrame';
import type {
  AnimatedArtworkDownloadProgress,
  InitErrorReport,
  LibraryUpdatedEvent,
  MediaKeyAction,
  ScanProgress,
} from '../shared/types';
import { AnimatedArtworkManager } from './artwork/appleAnimatedArtwork';
import { LibraryDatabase } from './db/database';
import { DirectorManager } from './director/directorManager';
import { buildInitErrorReport } from './errors/initErrors';
import { registerIpcHandlers, unregisterIpcHandlers } from './ipc/registerIpc';
import { LibraryWatcher } from './library/libraryWatcher';
import { LibraryScanner } from './library/scanner';
import { handleMediaProtocolRequest, MEDIA_SCHEME } from './protocol/mediaProtocol';
import { TtsSidecarManager } from './tts/sidecarManager';
import { VoiceAvatarCache } from './tts/voiceAvatarCache';
import { WindowsMediaControls } from './windows/mediaControls';
import {
  computeCenteredSplashBounds,
  interpolateWindowBounds,
  loadPersistedWindowBounds,
  loadUserPreferences,
  savePersistedWindowBounds,
  SPLASH_MORPH_DURATION_MS,
  SPLASH_WINDOW_HEIGHT,
  SPLASH_WINDOW_WIDTH,
  WINDOW_MIN_HEIGHT,
  WINDOW_MIN_WIDTH,
  type PersistedWindowBounds,
  type WindowRect,
} from './windows/windowState';

const customUserData = process.env.SFM_USER_DATA_DIR;
if (customUserData) {
  app.setPath('userData', customUserData);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

app.setAppUserModelId('com.sfm.radio');

protocol.registerSchemesAsPrivileged([
  {
    scheme: MEDIA_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
]);

let mainWindow: BrowserWindow | null = null;
let db: LibraryDatabase | null = null;
let scanner: LibraryScanner | null = null;
let watcher: LibraryWatcher | null = null;
let mediaControls: WindowsMediaControls | null = null;
let ttsSidecar: TtsSidecarManager | null = null;
let voiceAvatarCache: VoiceAvatarCache | null = null;
let director: DirectorManager | null = null;
let animatedArtworkManager: AnimatedArtworkManager | null = null;
let isShuttingDown = false;
let windowLaunchMode: 'splash' | 'full' = 'full';
let windowMorphState: 'splash' | 'morphing' | 'full' = 'full';
let targetFullBounds: PersistedWindowBounds | null = null;
let morphTimer: ReturnType<typeof setInterval> | null = null;
let activeMorphPromise: Promise<{ morphed: boolean; isMaximized: boolean }> | null = null;
const initErrors: InitErrorReport[] = [];

function recordInitError(report: InitErrorReport): void {
  initErrors.unshift(report);
  if (initErrors.length > 20) initErrors.length = 20;
  sendToRenderer(IPC_CHANNELS.EVENT_INIT_ERROR, report);
}

function ensureAppDirectories(): {
  dbPath: string;
  artCacheDir: string;
  voicesDir: string;
  modelsDir: string;
} {
  const userData = app.getPath('userData');
  const dbDir = path.join(userData, 'db');
  const artCacheDir = path.join(userData, 'artwork-cache');
  const modelsDir = path.join(userData, 'models');
  const voicesDir = path.join(userData, 'voices');
  const logsDir = path.join(userData, 'logs');

  for (const dir of [dbDir, artCacheDir, modelsDir, voicesDir, logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return {
    dbPath: path.join(dbDir, 'sfm.sqlite'),
    artCacheDir,
    voicesDir,
    modelsDir,
  };
}

function sendToRenderer<T>(channel: string, payload: T): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
}

function clearMorphTimer(): void {
  if (morphTimer) {
    clearInterval(morphTimer);
    morphTimer = null;
  }
}

function morphWindowToFull(
  requestedDurationMs = SPLASH_MORPH_DURATION_MS,
): Promise<{ morphed: boolean; isMaximized: boolean }> {
  const win = mainWindow;
  if (!win || win.isDestroyed()) {
    return Promise.resolve({ morphed: false, isMaximized: false });
  }
  if (windowMorphState === 'full') {
    return Promise.resolve({ morphed: true, isMaximized: win.isMaximized() });
  }
  if (activeMorphPromise) {
    return activeMorphPromise;
  }

  windowMorphState = 'morphing';
  const workAreas = screen.getAllDisplays().map((d) => d.workArea);
  const fullTarget =
    targetFullBounds ??
    (db
      ? loadPersistedWindowBounds(db, workAreas)
      : {
          x: Math.round((workAreas[0]?.x ?? 0) + ((workAreas[0]?.width ?? 1280) - 1120) / 2),
          y: Math.round((workAreas[0]?.y ?? 0) + ((workAreas[0]?.height ?? 800) - 740) / 2),
          width: 1120,
          height: 740,
          isMaximized: false,
        });
  const toRect: WindowRect = {
    x: fullTarget.x ?? 120,
    y: fullTarget.y ?? 80,
    width: fullTarget.width,
    height: fullTarget.height,
  };
  const fromBounds = win.getBounds();
  const fromRect: WindowRect = {
    x: fromBounds.x,
    y: fromBounds.y,
    width: fromBounds.width,
    height: fromBounds.height,
  };
  const durationMs = Math.max(0, Math.min(1500, Math.round(requestedDurationMs)));

  const finishMorph = (): { morphed: boolean; isMaximized: boolean } => {
    clearMorphTimer();
    activeMorphPromise = null;
    if (win.isDestroyed()) {
      windowMorphState = 'full';
      return { morphed: false, isMaximized: false };
    }
    win.setMinimumSize(WINDOW_MIN_WIDTH, WINDOW_MIN_HEIGHT);
    win.setResizable(true);
    win.setBounds(toRect, false);
    if (fullTarget.isMaximized) {
      win.maximize();
    }
    windowMorphState = 'full';
    windowLaunchMode = 'full';
    mediaControls?.updateThumbarButtons(win, false, false);
    return { morphed: true, isMaximized: win.isMaximized() };
  };

  if (durationMs <= 16) {
    return Promise.resolve(finishMorph());
  }

  activeMorphPromise = new Promise((resolve) => {
    const startMs = performance.now();
    morphTimer = setInterval(() => {
      if (win.isDestroyed() || isShuttingDown) {
        resolve(finishMorph());
        return;
      }
      const t = Math.min(1, (performance.now() - startMs) / durationMs);
      if (t >= 1) {
        resolve(finishMorph());
        return;
      }
      const stepBounds = interpolateWindowBounds(fromRect, toRect, t);
      try {
        win.setBounds(stepBounds, false);
      } catch {
        // ignore transient bounds rejection
      }
    }, 16);
  });

  return activeMorphPromise;
}

function resolveAppIconPath(): string | undefined {
  const candidates = [
    path.join(process.resourcesPath, 'build', 'icon.ico'),
    path.join(process.resourcesPath, 'build', 'icon.png'),
    path.join(__dirname, '..', 'build', 'icon.ico'),
    path.join(__dirname, '..', 'build', 'icon.png'),
    path.join(process.cwd(), 'build', 'icon.ico'),
    path.join(process.cwd(), 'build', 'icon.png'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

function createMainWindow(database: LibraryDatabase, launchInSplash: boolean): BrowserWindow {
  const workAreas = screen.getAllDisplays().map((d) => d.workArea);
  const initialBounds = loadPersistedWindowBounds(database, workAreas);
  targetFullBounds = initialBounds;

  windowLaunchMode = launchInSplash ? 'splash' : 'full';
  windowMorphState = launchInSplash ? 'splash' : 'full';

  const splashRect = computeCenteredSplashBounds(initialBounds, workAreas);
  const appIconPath = resolveAppIconPath();

  const win = new BrowserWindow({
    x: launchInSplash ? splashRect.x : initialBounds.x,
    y: launchInSplash ? splashRect.y : initialBounds.y,
    width: launchInSplash ? splashRect.width : initialBounds.width,
    height: launchInSplash ? splashRect.height : initialBounds.height,
    minWidth: launchInSplash ? Math.min(SPLASH_WINDOW_WIDTH, splashRect.width) : WINDOW_MIN_WIDTH,
    minHeight: launchInSplash ? Math.min(SPLASH_WINDOW_HEIGHT, splashRect.height) : WINDOW_MIN_HEIGHT,
    resizable: !launchInSplash,
    frame: false,
    icon: appIconPath,
    backgroundColor: '#090b11',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    if (devUrl && targetUrl.startsWith(devUrl)) return;
    event.preventDefault();
  });

  let boundsSaveTimer: ReturnType<typeof setTimeout> | null = null;
  const persistBoundsNow = () => {
    if (win.isDestroyed() || isShuttingDown || !db || windowMorphState !== 'full') return;
    const isMax = win.isMaximized();
    const b = isMax ? win.getNormalBounds() : win.getBounds();
    try {
      savePersistedWindowBounds(db, {
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
        isMaximized: isMax,
      });
    } catch {
      // ignore if DB already closed during quit
    }
  };
  const scheduleBoundsSave = () => {
    if (windowMorphState !== 'full') return;
    if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
    boundsSaveTimer = setTimeout(() => {
      boundsSaveTimer = null;
      persistBoundsNow();
    }, 250);
  };

  win.on('resize', scheduleBoundsSave);
  win.on('move', scheduleBoundsSave);
  win.on('maximize', () => {
    sendToRenderer(IPC_CHANNELS.EVENT_WINDOW_MAXIMIZED, true);
    scheduleBoundsSave();
  });
  win.on('unmaximize', () => {
    sendToRenderer(IPC_CHANNELS.EVENT_WINDOW_MAXIMIZED, false);
    scheduleBoundsSave();
  });
  win.on('close', () => {
    clearMorphTimer();
    if (boundsSaveTimer) {
      clearTimeout(boundsSaveTimer);
      boundsSaveTimer = null;
    }
    persistBoundsNow();
  });

  win.once('show', () => {
    if (!launchInSplash) {
      mediaControls?.updateThumbarButtons(win, false, false);
    }
  });

  win.once('ready-to-show', () => {
    if (!launchInSplash && initialBounds.isMaximized) {
      win.maximize();
    }
    win.show();
    if (!launchInSplash) {
      mediaControls?.updateThumbarButtons(win, false, false);
    }
  });

  win.on('closed', () => {
    clearMorphTimer();
    mainWindow = null;
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  return win;
}

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady().then(async () => {
  const { dbPath, artCacheDir, voicesDir, modelsDir } = ensureAppDirectories();

  try {
    db = new LibraryDatabase(dbPath, artCacheDir);
    db.validateRootsOnStartup();
  } catch (err: unknown) {
    // Attempt safe recovery if a corrupt SQLite file blocks startup
    const backupPath = `${dbPath}.corrupt.${Date.now()}.bak`;
    try {
      if (fs.existsSync(dbPath)) fs.renameSync(dbPath, backupPath);
    } catch {
      // ignore
    }
    db = new LibraryDatabase(dbPath, artCacheDir);
    recordInitError(
      buildInitErrorReport({
        subsystem: 'database',
        code: 'DB_RECOVERED',
        title: 'Local library index rebuilt',
        message:
          err instanceof Error
            ? `SFM recovered from a damaged database file (${err.message.slice(0, 120)}).`
            : 'SFM recovered from a damaged database file.',
        recoveryHint: 'Re-select your music folders to rebuild the index.',
      }),
    );
  }

  scanner = new LibraryScanner(db, (progress: ScanProgress) => {
    sendToRenderer(IPC_CHANNELS.EVENT_SCAN_PROGRESS, progress);
    if (
      progress.status === 'completed' &&
      db &&
      (progress.filesAdded > 0 || progress.filesChanged > 0 || progress.filesRemoved > 0)
    ) {
      sendToRenderer<LibraryUpdatedEvent>(IPC_CHANNELS.EVENT_LIBRARY_UPDATED, {
        reason: 'scan',
        added: progress.filesAdded,
        changed: progress.filesChanged,
        removed: progress.filesRemoved,
        libraryRevision: progress.libraryRevision,
        trackCount: db.getTrackCount(),
      });
    }
  });

  watcher = new LibraryWatcher(db, scanner, {
    onLibraryUpdated: (event: LibraryUpdatedEvent) => {
      sendToRenderer(IPC_CHANNELS.EVENT_LIBRARY_UPDATED, event);
    },
  });

  mediaControls = new WindowsMediaControls((action: MediaKeyAction) => {
    sendToRenderer(IPC_CHANNELS.EVENT_MEDIA_KEY, action);
  });
  try {
    mediaControls.registerGlobalMediaKeys();
  } catch {
    // Non-fatal if another app owns global media shortcuts
  }

  const savedPrefs = loadUserPreferences(db);
  voiceAvatarCache = new VoiceAvatarCache(voicesDir);
  const animatedArtworkDir = path.join(app.getPath('userData'), 'animated-artwork');
  animatedArtworkManager = new AnimatedArtworkManager({
    db,
    cacheDir: animatedArtworkDir,
  });

  const sidecarScriptPath = app.isPackaged
    ? path.join(process.resourcesPath, 'sidecar', 'tts_server.py')
    : path.resolve(__dirname, '..', 'sidecar', 'tts_server.py');

  ttsSidecar = new TtsSidecarManager({
    sidecarScriptPath,
    voicesDir,
    userDataDir: app.getPath('userData'),
    appExePath: app.getPath('exe'),
    resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
    initialVoiceId: savedPrefs.selectedVoiceId,
    initialPace: savedPrefs.ttsPace,
    onStatusChange: (status: TtsSidecarStatus) => {
      sendToRenderer(IPC_CHANNELS.EVENT_TTS_STATUS, status);
    },
    onInitError: (report) => {
      recordInitError(report);
    },
  });

  const rawWorkerPath = path.join(__dirname, 'directorWorker.mjs');
  const workerScriptPath = app.isPackaged
    ? rawWorkerPath.replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1')
    : rawWorkerPath;

  director = new DirectorManager({
    db,
    modelsDir,
    workerScriptPath,
    onStatusChange: (status: DirectorStatus) => {
      sendToRenderer(IPC_CHANNELS.EVENT_DIRECTOR_STATUS, status);
    },
    onBankProgress: (event: BlockBankProgressEvent) => {
      sendToRenderer(IPC_CHANNELS.EVENT_BLOCK_BANK_PROGRESS, event);
    },
    onInitError: (report) => {
      recordInitError(report);
    },
  });

  if (savedPrefs.activeModelId) {
    try {
      director.selectModel(savedPrefs.activeModelId);
    } catch {
      // Model removed externally — director reconciles automatically
    }
  }

  // Eagerly ensure local frosted-glass profile emblems exist for all installed LLM models,
  // all 22 curated female & male host voice presets, and any imported custom voices (0 network requests)
  for (const m of director.models.listInstalledModels()) {
    voiceAvatarCache.ensureGlassProfile(m.id, m.orbPalette, 'prism');
  }
  voiceAvatarCache.ensureAllPresetAvatars();
  for (const cv of ttsSidecar.voiceStore.listCustomVoices()) {
    voiceAvatarCache.ensureAvatarForVoice(cv.id, cv.orbPalette);
  }

  // Non-blocking speech sidecar startup (only spawns Python if a voice preset is already provisioned locally)
  if (process.env.SFM_SKIP_TTS_STARTUP !== '1') {
    void ttsSidecar.start();
  }

  protocol.handle(MEDIA_SCHEME, (request) => {
    if (isShuttingDown || !db) {
      return new Response('Shutting down', { status: 503 });
    }
    return handleMediaProtocolRequest(request, db, voiceAvatarCache, animatedArtworkDir);
  });

  registerIpcHandlers({
    db,
    scanner,
    watcher,
    mediaControls,
    ttsSidecar,
    voiceAvatarCache,
    director,
    animatedArtwork: animatedArtworkManager,
    getMainWindow: () => mainWindow,
    getLaunchMode: () => windowLaunchMode,
    morphWindowToFull: (durationMs?: number) => morphWindowToFull(durationMs),
    getInitErrors: () => [...initErrors],
    onAnimatedArtworkProgress: (progress: AnimatedArtworkDownloadProgress) => {
      sendToRenderer(IPC_CHANNELS.EVENT_ANIMATED_ARTWORK_PROGRESS, progress);
    },
  });

  const activeRoots = db.listRoots().filter((r) => r.status === 'active');
  void watcher.syncRoots(activeRoots);

  const smokeMode = process.env.SFM_SMOKE_MODE || '';
  let preWindowScanResult: ScanProgress | null = null;
  if (
    (smokeMode === 'phase5-packaged' ||
      smokeMode === 'readme-screenshots' ||
      smokeMode === 'video-captures') &&
    activeRoots.length > 0 &&
    db.getTrackCount() === 0
  ) {
    preWindowScanResult = await scanner.scan();
  }

  const shouldLaunchSplash =
    savedPrefs.onboardingCompleted === true &&
    activeRoots.length > 0 &&
    process.env.SFM_SKIP_SPLASH !== '1';

  mainWindow = createMainWindow(db, shouldLaunchSplash);

  if (activeRoots.length > 0 && process.env.SFM_SKIP_STARTUP_SCAN !== '1') {
    void scanner.scan();
  }

  // Automated packaged verification probe
  const allowSmoke =
    Boolean(process.env.SFM_SMOKE_OUTPUT) &&
    Boolean(mainWindow) &&
    (!app.isPackaged ||
      (Boolean(customUserData) &&
        (smokeMode === 'phase5-packaged' ||
          smokeMode === 'phase5-onboarding' ||
          smokeMode === 'readme-screenshots' ||
          smokeMode === 'video-captures')));

  if (allowSmoke && mainWindow) {
    const outPath = process.env.SFM_SMOKE_OUTPUT!;
    const win = mainWindow;
    const externalRequests: string[] = [];

    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      if (details.url.startsWith('http://') || details.url.startsWith('https://')) {
        externalRequests.push(details.url);
      }
      callback({});
    });

    win.webContents.once('did-finish-load', async () => {
      try {
        const screenshotDir = process.env.SFM_SMOKE_SCREENSHOT_DIR || '';
        const capturePng = async (fileName: string) => {
          if (!screenshotDir) return;
          try {
            fs.mkdirSync(screenshotDir, { recursive: true });
            const img = await win.webContents.capturePage();
            fs.writeFileSync(path.join(screenshotDir, fileName), img.toPNG());
          } catch {
            // best-effort
          }
        };

        if (smokeMode === 'phase5-onboarding') {
          await new Promise((r) => setTimeout(r, 900));
          await capturePng('sfm-onboarding.png');
          const report = await win.webContents.executeJavaScript(`
            (async () => {
              await document.fonts.ready;
              const helpBtn = document.querySelector('[data-open-help="true"]');
              if (helpBtn) helpBtn.click();
              await new Promise((r) => setTimeout(r, 250));
              const helpModalOpen = Boolean(document.querySelector('[data-help-modal="true"]'));
              return {
                hasSfmApi: typeof window.sfm === 'object' && window.sfm !== null,
                hasNodeRequire: typeof window.require !== 'undefined',
                hasOnboarding: Boolean(document.querySelector('[data-onboarding="true"]')),
                helpModalOpen,
                titleText: document.title,
              };
            })();
          `);
          await capturePng('sfm-help-modal.png');
          fs.writeFileSync(
            outPath,
            JSON.stringify({ smokeMode, isPackaged: app.isPackaged, externalRequests, report }, null, 2),
            'utf8',
          );
          return;
        }

        if (smokeMode === 'readme-screenshots') {
          const scanResult = preWindowScanResult ?? (await scanner!.scan());

          // 1. Capture Startup Pulsing-Orb Splash (420x460) BEFORE morph completes
          if (shouldLaunchSplash) {
            const waitSplashEnd = Date.now() + 4000;
            while (Date.now() < waitSplashEnd) {
              const hasSplash = await win.webContents.executeJavaScript(
                `Boolean(document.querySelector('[data-splash-screen="true"]'))`,
              );
              if (hasSplash) break;
              await new Promise((r) => setTimeout(r, 25));
            }
            await new Promise((r) => setTimeout(r, 420));
            await capturePng('splash-orb.png');

            const deadline = Date.now() + 45_000;
            while (Date.now() < deadline) {
              const done = await win.webContents.executeJavaScript(
                `Boolean(!document.querySelector('[data-splash-screen="true"]') && document.querySelector('.stage-container'))`,
              );
              if (done) break;
              await new Promise((r) => setTimeout(r, 120));
            }
            await new Promise((r) => setTimeout(r, 650));
          } else {
            await new Promise((r) => setTimeout(r, 700));
          }

          // Resize cleanly to crisp 1280x800 for desktop showcase captures
          win.setSize(1280, 800, false);
          win.center();
          await new Promise((r) => setTimeout(r, 650));

          // Start playing the hero track ("Midnight Telemetry") with Enhanced LRC karaoke lyrics
          await win.webContents.executeJavaScript(`
            (async () => {
              await document.fonts.ready;
              document.querySelectorAll('[data-init-error-banner="true"] button').forEach((b) => {
                if ((b.textContent || '').trim() === 'Dismiss') b.click();
              });
              // Switch to Tracks view (3), click Midnight Telemetry's row trigger, then return to DJ Stage (1)
              window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', bubbles: true }));
              await new Promise((r) => setTimeout(r, 450));
              const rows = Array.from(document.querySelectorAll('.full-track-row'));
              const heroRow =
                rows.find((r) => (r.textContent || '').includes('Midnight Telemetry')) || rows[0];
              if (heroRow) {
                const trigger = heroRow.querySelector('.full-track-wide-trigger') || heroRow;
                trigger.click();
              }
              await new Promise((r) => setTimeout(r, 650));
              window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
              await new Promise((r) => setTimeout(r, 550));
              // Seek into active Enhanced LRC stanza (~10.55 s) for luminous mid-word karaoke highlight
              const scrubber = document.querySelector('input[aria-label="Seek playback position"]');
              if (scrubber) {
                const nativeSetter = Object.getOwnPropertyDescriptor(
                  window.HTMLInputElement.prototype,
                  'value',
                )?.set;
                nativeSetter?.call(scrubber, '10.55');
                scrubber.dispatchEvent(new Event('input', { bubbles: true }));
                scrubber.dispatchEvent(new Event('change', { bubbles: true }));
              }
              await new Promise((r) => setTimeout(r, 900));
            })();
          `);
          await capturePng('hero-dj-stage.png');

          // 2. Albums Grid View + Mini-Player Dock
          await win.webContents.executeJavaScript(`
            (async () => {
              window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
              await new Promise((r) => setTimeout(r, 750));
            })();
          `);
          await capturePng('albums-view.png');

          // 3. Tracks Table View + Liked Heart on playing track + Equalizer + Mini-Player Dock
          await win.webContents.executeJavaScript(`
            (async () => {
              window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', bubbles: true }));
              await new Promise((r) => setTimeout(r, 600));
              const activeRow =
                document.querySelector('.full-track-row.current') ||
                document.querySelector('.full-track-row');
              const likeBtn = activeRow?.querySelector('.like-btn');
              if (likeBtn && likeBtn.getAttribute('aria-pressed') !== 'true') {
                likeBtn.click();
              }
              await new Promise((r) => setTimeout(r, 420));
            })();
          `);
          await capturePng('tracks-view.png');

          // 4. Settings Flyout open on Host Voice & Broadcast section over DJ Stage
          await win.webContents.executeJavaScript(`
            (async () => {
              window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
              await new Promise((r) => setTimeout(r, 450));
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true }));
              await new Promise((r) => setTimeout(r, 320));
              const settingsBtn = document.querySelector('button[title="Settings"]');
              if (settingsBtn) settingsBtn.click();
              await new Promise((r) => setTimeout(r, 520));
              const body = document.querySelector('.settings-flyout-body');
              const voiceCard = document.querySelector('section[aria-label="Host Voice and Station AI"]');
              if (body && voiceCard) {
                const bodyRect = body.getBoundingClientRect();
                const cardRect = voiceCard.getBoundingClientRect();
                body.scrollTop += cardRect.top - bodyRect.top - 14;
              }
              await new Promise((r) => setTimeout(r, 380));
            })();
          `);
          await capturePng('settings-voices.png');

          // 5. Animated Artwork Modal over DJ Stage
          await win.webContents.executeJavaScript(`
            (async () => {
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              await new Promise((r) => setTimeout(r, 420));
              const motionBtn = document.querySelector('[data-open-animated-art="stage"]');
              if (motionBtn) motionBtn.click();
              await new Promise((r) => setTimeout(r, 700));
            })();
          `);
          await capturePng('animated-artwork-modal.png');

          const meta = await win.webContents.executeJavaScript(`
            (() => ({
              title: document.title,
              backdropMode: document.querySelector('.backdrop-root')?.getAttribute('data-render-mode') || null,
              hasErrorBanner: Boolean(document.querySelector('[data-init-error-banner="true"]')),
              modalOpen: Boolean(document.querySelector('[data-animated-art-modal="true"]') || document.querySelector('.animated-art-backdrop')),
            }))()
          `);

          fs.writeFileSync(
            outPath,
            JSON.stringify(
              {
                smokeMode,
                isPackaged: app.isPackaged,
                externalRequests,
                scanResult,
                meta,
                hasActiveWorker: director?.hasActiveWorker() ?? false,
                sidecarPid: ttsSidecar?.getPid() ?? null,
              },
              null,
              2,
            ),
            'utf8',
          );
          return;
        }

        if (smokeMode === 'video-captures') {
          const scanResult = preWindowScanResult ?? (await scanner!.scan());
          const captureDir = process.env.SFM_VIDEO_CAPTURE_DIR || screenshotDir;
          if (!captureDir) {
            throw new Error('SFM_VIDEO_CAPTURE_DIR is required for video-captures mode.');
          }
          fs.mkdirSync(captureDir, { recursive: true });

          const recordWindowClip = async (
            fileName: string,
            durationSec: number,
            choreography?: () => Promise<void>,
          ) => {
            win.show();
            win.focus();
            win.setAlwaysOnTop(true, 'screen-saver');
            await new Promise((r) => setTimeout(r, 120));
            const rawRect = screen.dipToScreenRect(win, win.getContentBounds());
            const w = Math.max(2, Math.floor(rawRect.width / 2) * 2);
            const h = Math.max(2, Math.floor(rawRect.height / 2) * 2);
            const outFile = path.join(captureDir, fileName);

            const ff = spawn(
              'ffmpeg',
              [
                '-y',
                '-f',
                'gdigrab',
                '-framerate',
                '60',
                '-draw_mouse',
                '0',
                '-offset_x',
                String(Math.round(rawRect.x)),
                '-offset_y',
                String(Math.round(rawRect.y)),
                '-video_size',
                `${w}x${h}`,
                '-t',
                String(durationSec),
                '-i',
                'desktop',
                '-c:v',
                'libx264',
                '-preset',
                'ultrafast',
                '-crf',
                '14',
                '-pix_fmt',
                'yuv420p',
                '-movflags',
                '+faststart',
                outFile,
              ],
              { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
            );

            let stderr = '';
            ff.stderr?.on('data', (chunk) => {
              stderr += chunk.toString();
            });

            const exitPromise = new Promise<number>((resolve, reject) => {
              ff.on('error', reject);
              ff.on('close', (code) => resolve(code ?? 1));
            });

            if (choreography) {
              await new Promise((r) => setTimeout(r, 180));
              await choreography();
            }

            const code = await exitPromise;
            if (code !== 0) {
              throw new Error(`ffmpeg capture failed (${fileName}, code=${code}): ${stderr.slice(-400)}`);
            }
            return { fileName, width: w, height: h, durationSec };
          };

          const clips: Array<{ fileName: string; width: number; height: number; durationSec: number }> = [];

          // Clip 1: Startup Pulsing 3D Waveform Orb Splash (420x460 DIP)
          if (shouldLaunchSplash) {
            const waitSplashEnd = Date.now() + 4500;
            while (Date.now() < waitSplashEnd) {
              const hasSplash = await win.webContents.executeJavaScript(
                `Boolean(document.querySelector('[data-splash-screen="true"]'))`,
              );
              if (hasSplash) break;
              await new Promise((r) => setTimeout(r, 25));
            }
            await new Promise((r) => setTimeout(r, 220));
            clips.push(await recordWindowClip('splash-orb.mp4', 4.6));

            const deadline = Date.now() + 45_000;
            while (Date.now() < deadline) {
              const done = await win.webContents.executeJavaScript(
                `Boolean(!document.querySelector('[data-splash-screen="true"]') && document.querySelector('.stage-container'))`,
              );
              if (done) break;
              await new Promise((r) => setTimeout(r, 120));
            }
            await new Promise((r) => setTimeout(r, 600));
          } else {
            await new Promise((r) => setTimeout(r, 700));
          }

          // Resize cleanly to crisp 1280x800 DIP centered on primary display
          win.setSize(1280, 800, false);
          win.center();
          await new Promise((r) => setTimeout(r, 650));

          // Start Midnight Telemetry with Enhanced LRC karaoke lyrics
          await win.webContents.executeJavaScript(`
            (async () => {
              await document.fonts.ready;
              document.querySelectorAll('[data-init-error-banner="true"] button').forEach((b) => {
                if ((b.textContent || '').trim() === 'Dismiss') b.click();
              });
              window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', bubbles: true }));
              await new Promise((r) => setTimeout(r, 420));
              const rows = Array.from(document.querySelectorAll('.full-track-row'));
              const heroRow =
                rows.find((r) => (r.textContent || '').includes('Midnight Telemetry')) || rows[0];
              if (heroRow) {
                const trigger = heroRow.querySelector('.full-track-wide-trigger') || heroRow;
                trigger.click();
              }
              await new Promise((r) => setTimeout(r, 550));
              window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
              await new Promise((r) => setTimeout(r, 500));
              const scrubber = document.querySelector('input[aria-label="Seek playback position"]');
              if (scrubber) {
                const nativeSetter = Object.getOwnPropertyDescriptor(
                  window.HTMLInputElement.prototype,
                  'value',
                )?.set;
                nativeSetter?.call(scrubber, '7.8');
                scrubber.dispatchEvent(new Event('input', { bubbles: true }));
                scrubber.dispatchEvent(new Event('change', { bubbles: true }));
              }
              await new Promise((r) => setTimeout(r, 350));
            })();
          `);

          // Clip 2: Hero DJ Stage (WebGL WarpedBackdrop + 3D Waveform Orb + Word-synced Karaoke)
          clips.push(await recordWindowClip('hero-dj-stage.mp4', 8.5));

          // Clip 3: Settings Flyout -> Host Voice & sliding All | Female | Male | Custom filter pill
          clips.push(
            await recordWindowClip('voice-settings.mp4', 7.2, async () => {
              await win.webContents.executeJavaScript(`
                (async () => {
                  const settingsBtn = document.querySelector('button[title="Settings"]');
                  if (settingsBtn) settingsBtn.click();
                  await new Promise((r) => setTimeout(r, 550));
                  const body = document.querySelector('.settings-flyout-body');
                  const voiceCard = document.querySelector('section[aria-label="Host Voice and Station AI"]');
                  if (body && voiceCard) {
                    const bodyRect = body.getBoundingClientRect();
                    const cardRect = voiceCard.getBoundingClientRect();
                    body.scrollTo({ top: body.scrollTop + cardRect.top - bodyRect.top - 14, behavior: 'smooth' });
                  }
                  await new Promise((r) => setTimeout(r, 1150));
                  document.querySelector('[data-gender-filter="female"]')?.click();
                  await new Promise((r) => setTimeout(r, 1450));
                  document.querySelector('[data-gender-filter="male"]')?.click();
                  await new Promise((r) => setTimeout(r, 1450));
                  document.querySelector('[data-gender-filter="all"]')?.click();
                })();
              `);
            }),
          );

          // Close Settings cleanly and keep Midnight Telemetry active before Animated Artwork capture
          await win.webContents.executeJavaScript(`
            (async () => {
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              await new Promise((r) => setTimeout(r, 380));
              const scrubber = document.querySelector('input[aria-label="Seek playback position"]');
              if (scrubber) {
                const nativeSetter = Object.getOwnPropertyDescriptor(
                  window.HTMLInputElement.prototype,
                  'value',
                )?.set;
                nativeSetter?.call(scrubber, '8.5');
                scrubber.dispatchEvent(new Event('input', { bubbles: true }));
                scrubber.dispatchEvent(new Event('change', { bubbles: true }));
              }
              await new Promise((r) => setTimeout(r, 250));
            })();
          `);

          // Clip 4: Liquid Glass Animated Artwork Modal -> variant selection -> smooth return to stage
          clips.push(
            await recordWindowClip('animated-artwork.mp4', 7.0, async () => {
              await win.webContents.executeJavaScript(`
                (async () => {
                  await new Promise((r) => setTimeout(r, 200));
                  const motionBtn = document.querySelector('[data-open-animated-art="stage"]');
                  if (motionBtn) motionBtn.click();
                  await new Promise((r) => setTimeout(r, 2300));
                  const radios = Array.from(document.querySelectorAll('.animated-art-variants button[role="radio"]'));
                  if (radios[1]) radios[1].click();
                  await new Promise((r) => setTimeout(r, 1050));
                  if (radios[0]) radios[0].click();
                  await new Promise((r) => setTimeout(r, 1100));
                  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                })();
              `);
            }),
          );

          await new Promise((r) => setTimeout(r, 300));

          // Clip 5: Full Library ModeSwitcher (DJ Stage -> Albums 5x2 Grid + Mini-Player Dock -> Tracks + Like Heart)
          clips.push(
            await recordWindowClip('library-views.mp4', 8.5, async () => {
              await win.webContents.executeJavaScript(`
                (async () => {
                  await new Promise((r) => setTimeout(r, 280));
                  window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
                  await new Promise((r) => setTimeout(r, 3600));
                  window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', bubbles: true }));
                  await new Promise((r) => setTimeout(r, 1300));
                  const activeRow =
                    document.querySelector('.full-track-row.current') ||
                    document.querySelector('.full-track-row');
                  const likeBtn = activeRow?.querySelector('.like-btn');
                  if (likeBtn && likeBtn.getAttribute('aria-pressed') !== 'true') {
                    likeBtn.click();
                  }
                })();
              `);
            }),
          );

          win.setAlwaysOnTop(false);

          const meta = await win.webContents.executeJavaScript(`
            (() => ({
              title: document.title,
              backdropMode: document.querySelector('.backdrop-root')?.getAttribute('data-render-mode') || null,
              hasErrorBanner: Boolean(document.querySelector('[data-init-error-banner="true"]')),
            }))()
          `);

          fs.writeFileSync(
            outPath,
            JSON.stringify(
              {
                smokeMode,
                isPackaged: app.isPackaged,
                externalRequests,
                scanResult,
                clips,
                meta,
                hasActiveWorker: director?.hasActiveWorker() ?? false,
                sidecarPid: ttsSidecar?.getPid() ?? null,
              },
              null,
              2,
            ),
            'utf8',
          );
          return;
        }

        const scanResult = preWindowScanResult ?? (await scanner!.scan());
        let splashObserved = false;
        let splashInitialBounds: { width: number; height: number } | null = null;
        let morphedFullBounds: { width: number; height: number } | null = null;

        if (shouldLaunchSplash) {
          const b0 = win.getBounds();
          splashInitialBounds = { width: b0.width, height: b0.height };
          const waitSplashEnd = Date.now() + 4000;
          while (Date.now() < waitSplashEnd) {
            const hasSplash = await win.webContents.executeJavaScript(
              `Boolean(document.querySelector('[data-splash-screen="true"]'))`,
            );
            if (hasSplash) {
              splashObserved = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 80));
          }
          await new Promise((r) => setTimeout(r, 400));
          await capturePng('sfm-splash.png');

          const deadline = Date.now() + 45_000;
          while (Date.now() < deadline) {
            const done = await win.webContents.executeJavaScript(
              `Boolean(!document.querySelector('[data-splash-screen="true"]') && document.querySelector('.stage-container'))`,
            );
            if (done) break;
            await new Promise((r) => setTimeout(r, 150));
          }
          await new Promise((r) => setTimeout(r, 750));
          const b1 = win.getBounds();
          morphedFullBounds = { width: b1.width, height: b1.height };
        } else {
          await new Promise((r) => setTimeout(r, 700));
        }

        await capturePng('sfm-stage.png');

        const stageReport = await win.webContents.executeJavaScript(`
          (async () => {
            await document.fonts.ready;
            const sandboxChecks = {
              hasSfmApi: typeof window.sfm === 'object' && window.sfm !== null,
              hasNodeRequire: typeof window.require !== 'undefined',
              hasNodeProcess: typeof window.process !== 'undefined',
              hasRawIpcRenderer: typeof window.ipcRenderer !== 'undefined',
            };
            const diagRes = await window.sfm.app.getDiagnostics();
            const dirRes = await window.sfm.director.getStatus();
            const ttsRes = await window.sfm.tts.getStatus();
            const tracksRes = await window.sfm.library.search('', 50, 0);
            const tracks = tracksRes.ok ? tracksRes.data : [];

            let rangeStatus = null;
            let traversalStatus = null;
            if (tracks.length > 0) {
              const r = await fetch(tracks[0].audioUrl, { headers: { Range: 'bytes=0-511' } });
              rangeStatus = r.status;
              const bad = await fetch('sfm-media://track/..%2Fsecret');
              traversalStatus = bad.status;
            }

            // Open Help modal via TitleBar button and verify
            const helpBtn = document.querySelector('[data-open-help="true"]');
            if (helpBtn) helpBtn.click();
            await new Promise((r) => setTimeout(r, 220));
            const helpModalOpen = Boolean(document.querySelector('[data-help-modal="true"]'));
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await new Promise((r) => setTimeout(r, 150));

            const backdrop = document.querySelector('.backdrop-root');
            return {
              title: document.title,
              sandboxChecks,
              diagnostics: diagRes.ok ? diagRes.data : null,
              directorStatus: dirRes.ok ? dirRes.data : null,
              ttsStatus: ttsRes.ok ? ttsRes.data : null,
              trackCount: tracks.length,
              rangeStatus,
              traversalStatus,
              helpModalOpen,
              backdropMode: backdrop ? backdrop.getAttribute('data-render-mode') : null,
              loadedFonts: Array.from(document.fonts)
                .filter((f) => f.status === 'loaded')
                .map((f) => f.family),
            };
          })();
        `);

        const directorProbe = await director!.probeRuntime();

        fs.writeFileSync(
          outPath,
          JSON.stringify(
            {
              smokeMode,
              isPackaged: app.isPackaged,
              externalRequests,
              scanResult,
              splashObserved,
              splashInitialBounds,
              morphedFullBounds,
              stageReport,
              directorProbe,
              hasActiveWorker: director?.hasActiveWorker() ?? false,
              sidecarPid: ttsSidecar?.getPid() ?? null,
            },
            null,
            2,
          ),
          'utf8',
        );
      } catch (err) {
        fs.writeFileSync(outPath, JSON.stringify({ fatal: String(err) }, null, 2), 'utf8');
      } finally {
        setTimeout(() => app.quit(), 150);
      }
    });
  }
});

app.on('before-quit', () => {
  isShuttingDown = true;
  clearMorphTimer();
  scanner?.cancel();
  void watcher?.closeAll();
  director?.shutdown();
  animatedArtworkManager?.cancelDownload();
  void ttsSidecar?.stop();
  mediaControls?.unregisterGlobalMediaKeys();
  unregisterIpcHandlers();
  try {
    protocol.unhandle(MEDIA_SCHEME);
  } catch {
    // ignore
  }
  try {
    db?.close();
    db = null;
  } catch {
    // ignore
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
