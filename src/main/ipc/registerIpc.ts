import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import {
  AddRootsPayloadSchema,
  AppSetPrefsPayloadSchema,
  ArtworkAlbumKeyPayloadSchema,
  ArtworkDownloadApplePayloadSchema,
  ArtworkImportLocalPayloadSchema,
  ArtworkSearchApplePayloadSchema,
  DirectorCancelPlanPayloadSchema,
  DirectorGenerateBankPayloadSchema,
  DirectorImportPathPayloadSchema,
  DirectorModelIdPayloadSchema,
  DirectorPlanBlockPayloadSchema,
  DirectorPopBankBlockPayloadSchema,
  GetAlbumTracksPayloadSchema,
  GetIntroAnalysisPayloadSchema,
  GetLrcPayloadSchema,
  IPC_CHANNELS,
  ListAlbumsPayloadSchema,
  PlaybackStateSyncSchema,
  RecordPlaybackPayloadSchema,
  RelocateRootPayloadSchema,
  RemoveRootPayloadSchema,
  SaveIntroAnalysisPayloadSchema,
  ScanPayloadSchema,
  SearchArtistsPayloadSchema,
  SearchTracksPayloadSchema,
  TtsCancelPayloadSchema,
  TtsGetShiftBumperPayloadSchema,
  TtsImportVoicePathsPayloadSchema,
  TtsPreviewVoicePayloadSchema,
  TtsProvisionPayloadSchema,
  TtsRemoveCustomVoicePayloadSchema,
  TtsSelectVoicePayloadSchema,
  TtsSynthesizePayloadSchema,
  WindowMorphPayloadSchema,
} from '../../shared/ipc';
import type {
  AnimatedArtworkDownloadProgress,
  InitErrorReport,
  IpcResult,
  LibraryOverview,
  LrcDocument,
  TrackIntroAnalysis,
} from '../../shared/types';
import type { AnimatedArtworkManager } from '../artwork/appleAnimatedArtwork';
import type { LibraryDatabase } from '../db/database';
import type { DirectorManager } from '../director/directorManager';
import { ManagedImportError } from '../errors/initErrors';
import type { LibraryWatcher } from '../library/libraryWatcher';
import { resolveTrackLyrics } from '../library/lyricsExtractor';
import type { LibraryScanner } from '../library/scanner';
import type { TtsSidecarManager } from '../tts/sidecarManager';
import type { VoiceAvatarCache } from '../tts/voiceAvatarCache';
import type { WindowsMediaControls } from '../windows/mediaControls';
import { loadUserPreferences, saveUserPreferences } from '../windows/windowState';

function ok<T>(data: T): IpcResult<T> {
  return { ok: true, data };
}

function fail(code: string, message: string, recoveryHint?: string): IpcResult<never> {
  return { ok: false, error: { code, message, ...(recoveryHint ? { recoveryHint } : {}) } };
}

function isAllowedSender(event: IpcMainInvokeEvent, getMainWindow: () => BrowserWindow | null): boolean {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return false;
  if (event.sender.id !== win.webContents.id) return false;
  if (event.senderFrame && event.senderFrame !== win.webContents.mainFrame) return false;
  const url = event.senderFrame?.url || event.sender.getURL();
  return (
    url.startsWith('file://') ||
    url.startsWith('http://localhost:5173/') ||
    url === 'http://localhost:5173'
  );
}

export function registerIpcHandlers(deps: {
  db: LibraryDatabase;
  scanner: LibraryScanner;
  watcher: LibraryWatcher;
  mediaControls: WindowsMediaControls;
  ttsSidecar: TtsSidecarManager;
  voiceAvatarCache: VoiceAvatarCache;
  director: DirectorManager;
  animatedArtwork: AnimatedArtworkManager;
  getMainWindow: () => BrowserWindow | null;
  getLaunchMode: () => 'splash' | 'full';
  morphWindowToFull: (durationMs?: number) => Promise<{ morphed: boolean; isMaximized: boolean }>;
  getInitErrors: () => InitErrorReport[];
  onAnimatedArtworkProgress?: (progress: AnimatedArtworkDownloadProgress) => void;
}): void {
  const {
    db,
    scanner,
    watcher,
    mediaControls,
    ttsSidecar,
    voiceAvatarCache,
    director,
    animatedArtwork,
    getMainWindow,
    getLaunchMode,
    morphWindowToFull,
    getInitErrors,
    onAnimatedArtworkProgress,
  } = deps;

  function handle<T>(
    channel: string,
    fn: (event: IpcMainInvokeEvent, rawPayload: unknown) => Promise<IpcResult<T>> | IpcResult<T>,
  ): void {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, rawPayload) => {
      if (!isAllowedSender(event, getMainWindow)) {
        return fail('UNAUTHORIZED_SENDER', 'IPC sender rejected.');
      }
      try {
        return await fn(event, rawPayload);
      } catch (err: unknown) {
        if (err instanceof ManagedImportError) {
          return fail(err.code, err.message, err.recoveryHint);
        }
        const msg = err instanceof Error ? err.message : 'Operation failed.';
        return fail('INTERNAL_ERROR', msg.slice(0, 240));
      }
    });
  }

  handle<LibraryOverview>(IPC_CHANNELS.LIBRARY_OVERVIEW, () => {
    const roots = db.validateRootsOnStartup();
    void watcher.syncRoots(roots);
    const missingRoots = roots.filter((r) => r.status !== 'active');
    return ok({
      roots,
      missingRoots,
      trackCount: db.getTrackCount(),
      libraryRevision: db.getLibraryRevision(),
      lastScan: scanner.getLastProgress(),
      watchingRootCount: watcher.getWatchedRootCount(),
    });
  });

  handle(IPC_CHANNELS.LIBRARY_CHOOSE_ROOTS, async () => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return fail('NO_WINDOW', 'Main window unavailable.');

    const dialogResult = await dialog.showOpenDialog(win, {
      title: 'Select Music Folders for SFM',
      properties: ['openDirectory', 'multiSelections'],
    });

    if (dialogResult.canceled || dialogResult.filePaths.length === 0) {
      return ok(null);
    }

    const result = db.addApprovedRoots(dialogResult.filePaths);
    await watcher.syncRoots(result.roots);
    if (result.added.length > 0 || result.mergedChildRootIds.length > 0) {
      void scanner.scan();
    }
    return ok(result);
  });

  handle(IPC_CHANNELS.LIBRARY_ADD_ROOTS, async (_evt, rawPayload) => {
    const parsed = AddRootsPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid folder selection payload.');
    }
    const result = db.addApprovedRoots(parsed.data.paths);
    await watcher.syncRoots(result.roots);
    if (result.added.length > 0 || result.mergedChildRootIds.length > 0) {
      void scanner.scan();
    }
    return ok(result);
  });

  handle(IPC_CHANNELS.LIBRARY_REMOVE_ROOT, async (_evt, rawPayload) => {
    const parsed = RemoveRootPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid root ID.');
    }
    const res = db.removeRoot(parsed.data.rootId);
    await watcher.syncRoots(res.roots);
    return ok(res);
  });

  handle(IPC_CHANNELS.LIBRARY_RELOCATE_ROOT, async (_evt, rawPayload) => {
    const parsed = RelocateRootPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid relocate payload.');
    }

    let chosenPath = parsed.data.newPath;
    if (!chosenPath) {
      const win = getMainWindow();
      if (!win || win.isDestroyed()) return fail('NO_WINDOW', 'Main window unavailable.');
      const dialogResult = await dialog.showOpenDialog(win, {
        title: 'Relocate Missing Music Folder',
        properties: ['openDirectory'],
      });
      if (dialogResult.canceled || dialogResult.filePaths.length === 0) {
        return ok({ root: null, libraryRevision: db.getLibraryRevision() });
      }
      chosenPath = dialogResult.filePaths[0];
    }

    const relocated = db.relocateRoot(parsed.data.rootId, chosenPath);
    await watcher.syncRoots(db.listRoots());
    if (relocated.root) {
      void scanner.scan(relocated.root.id);
    }
    return ok(relocated);
  });

  handle(IPC_CHANNELS.LIBRARY_SCAN, async (_evt, rawPayload) => {
    const parsed = ScanPayloadSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid scan request.');
    }
    const progress = await scanner.scan(parsed.data.rootId);
    return ok(progress);
  });

  handle(IPC_CHANNELS.LIBRARY_CANCEL_SCAN, () => {
    return ok({ cancelled: scanner.cancel() });
  });

  handle(IPC_CHANNELS.LIBRARY_SEARCH, (_evt, rawPayload) => {
    const parsed = SearchTracksPayloadSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid search query.');
    }
    const tracks = db.searchTracks(parsed.data.query, parsed.data.limit, parsed.data.offset);
    return ok(tracks);
  });

  handle(IPC_CHANNELS.LIBRARY_LIST_ALBUMS, (_evt, rawPayload) => {
    const parsed = ListAlbumsPayloadSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid album list query.');
    }
    const albums = db.listAlbums(parsed.data.query, parsed.data.limit, parsed.data.offset);
    return ok(albums);
  });

  handle(IPC_CHANNELS.LIBRARY_GET_ALBUM_TRACKS, (_evt, rawPayload) => {
    const parsed = GetAlbumTracksPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid album key.');
    }
    const tracks = db.getAlbumTracks(parsed.data.albumKey);
    return ok(tracks);
  });

  handle(IPC_CHANNELS.LIBRARY_SEARCH_ARTISTS, (_evt, rawPayload) => {
    const parsed = SearchArtistsPayloadSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid artist search query.');
    }
    const artists = db.searchMatchingArtists(parsed.data.query, parsed.data.limit);
    return ok(artists);
  });

  handle<LrcDocument | null>(IPC_CHANNELS.LIBRARY_GET_LRC, async (_evt, rawPayload) => {
    const parsed = GetLrcPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid track ID.');
    }
    const info = db.getTrackWithRoot(parsed.data.trackId);
    if (!info || info.root.status !== 'active') {
      return ok(null);
    }

    const doc = await resolveTrackLyrics(
      info.root.canonicalPath,
      info.track.relativePath,
      info.track.lyricsRelativePath,
    );
    return ok(doc);
  });

  handle<TrackIntroAnalysis | null>(
    IPC_CHANNELS.LIBRARY_GET_INTRO_ANALYSIS,
    (_evt, rawPayload) => {
      const parsed = GetIntroAnalysisPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        return fail('INVALID_PAYLOAD', 'Invalid intro analysis lookup payload.');
      }
      const cached = db.getTrackIntroAnalysis(parsed.data.trackId, parsed.data.analyzerVersion);
      return ok(cached);
    },
  );

  handle(IPC_CHANNELS.LIBRARY_SAVE_INTRO_ANALYSIS, (_evt, rawPayload) => {
    const parsed = SaveIntroAnalysisPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid intro analysis save payload.');
    }
    const saved = db.saveTrackIntroAnalysis(parsed.data);
    return ok({ saved });
  });

  handle(IPC_CHANNELS.LIBRARY_RESET_INDEX, () => {
    scanner.cancel();
    return ok(db.resetIndex());
  });

  handle(IPC_CHANNELS.LIBRARY_RECORD_PLAYBACK, (_evt, rawPayload) => {
    const parsed = RecordPlaybackPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid playback history payload.');
    }
    db.recordPlayback(parsed.data);
    return ok({ recorded: true });
  });

  // --- Curated 22-Voice Local Host Roster ---

  handle(IPC_CHANNELS.TTS_GET_STATUS, async () => {
    const status = await ttsSidecar.getStatus();
    return ok(status);
  });

  handle(IPC_CHANNELS.TTS_PROVISION, async (_evt, rawPayload) => {
    const parsed = TtsProvisionPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid voice profile ID.');
    }
    const status = await ttsSidecar.provisionVoice(parsed.data.voiceProfileId);
    if (status.activeVoiceId) {
      saveUserPreferences(db, { selectedVoiceId: status.activeVoiceId });
    }
    return ok(status);
  });

  handle(IPC_CHANNELS.TTS_SELECT_VOICE, async (_evt, rawPayload) => {
    const parsed = TtsSelectVoicePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid voice selection request.');
    }
    saveUserPreferences(db, {
      selectedVoiceId: parsed.data.voiceProfileId,
      ...(parsed.data.pace !== undefined ? { ttsPace: parsed.data.pace } : {}),
    });
    const status = await ttsSidecar.selectVoice(parsed.data.voiceProfileId, parsed.data.pace);
    return ok(status);
  });

  handle(IPC_CHANNELS.TTS_PREVIEW_VOICE, async (_evt, rawPayload) => {
    const parsed = TtsPreviewVoicePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid voice preview request.');
    }
    const result = await ttsSidecar.previewVoice(parsed.data.voiceProfileId, parsed.data.pace);
    return ok(result);
  });

  handle(IPC_CHANNELS.TTS_SYNTHESIZE, async (_evt, rawPayload) => {
    const parsed = TtsSynthesizePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid TTS synthesis request.');
    }
    const result = await ttsSidecar.synthesize(
      parsed.data.requestId,
      parsed.data.phrases,
      parsed.data.voiceProfileId,
    );
    return ok(result);
  });

  handle(IPC_CHANNELS.TTS_CANCEL, async (_evt, rawPayload) => {
    const parsed = TtsCancelPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid TTS cancel request.');
    }
    const cancelled = await ttsSidecar.cancel(parsed.data.requestId);
    return ok({ cancelled });
  });

  handle(IPC_CHANNELS.TTS_RESTART, async () => {
    const status = await ttsSidecar.restart();
    return ok(status);
  });

  handle(IPC_CHANNELS.TTS_GET_SHIFT_BUMPER, (_evt, rawPayload) => {
    const parsed = TtsGetShiftBumperPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid shift bumper kind.');
    }
    return ok(ttsSidecar.getShiftBumper(parsed.data.kind));
  });

  handle(IPC_CHANNELS.TTS_BROWSE_VOICE_FILES, async () => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return fail('NO_WINDOW', 'Main window unavailable.');

    const pick = await dialog.showOpenDialog(win, {
      title: 'Import Custom Voice Files for SFM',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Voice Files', extensions: ['wav', 'safetensors', 'onnx', 'bin', 'zip'] },
      ],
    });
    if (pick.canceled || pick.filePaths.length === 0) {
      return ok(null);
    }
    const res = await ttsSidecar.importCustomVoiceFiles(pick.filePaths);
    for (const cv of res.imported) {
      voiceAvatarCache.ensureAvatarForVoice(cv.id, cv.orbPalette);
    }
    if (res.status.activeVoiceId) {
      saveUserPreferences(db, { selectedVoiceId: res.status.activeVoiceId });
    }
    return ok(res);
  });

  handle(IPC_CHANNELS.TTS_IMPORT_VOICE_PATHS, async (_evt, rawPayload) => {
    const parsed = TtsImportVoicePathsPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid custom voice import paths.');
    }
    const res = await ttsSidecar.importCustomVoiceFiles(parsed.data.paths);
    for (const cv of res.imported) {
      voiceAvatarCache.ensureAvatarForVoice(cv.id, cv.orbPalette);
    }
    if (res.status.activeVoiceId) {
      saveUserPreferences(db, { selectedVoiceId: res.status.activeVoiceId });
    }
    return ok(res);
  });

  handle(IPC_CHANNELS.TTS_REMOVE_CUSTOM_VOICE, async (_evt, rawPayload) => {
    const parsed = TtsRemoveCustomVoicePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid custom voice ID.');
    }
    const status = await ttsSidecar.removeCustomVoice(parsed.data.voiceId);
    saveUserPreferences(db, { selectedVoiceId: status.activeVoiceId });
    return ok(status);
  });

  handle(IPC_CHANNELS.TTS_CLEAR_CACHE, async () => {
    const res = await ttsSidecar.clearDownloadedVoiceCache();
    saveUserPreferences(db, { selectedVoiceId: res.status.activeVoiceId });
    return ok(res);
  });

  // --- Animated Artwork (Managed Local Cache + User-Triggered Apple Music Search) ---

  handle(IPC_CHANNELS.ARTWORK_LIST_ANIMATED, () => {
    return ok(db.listAnimatedArtworkMap());
  });

  handle(IPC_CHANNELS.ARTWORK_GET_ANIMATED, (_evt, rawPayload) => {
    const parsed = ArtworkAlbumKeyPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid album key.');
    return ok(db.getAnimatedArtwork(parsed.data.albumKey));
  });

  handle(IPC_CHANNELS.ARTWORK_BROWSE_LOCAL, async (_evt, rawPayload) => {
    const parsed = ArtworkAlbumKeyPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid album key.');
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return fail('NO_WINDOW', 'Main window unavailable.');

    const pick = await dialog.showOpenDialog(win, {
      title: 'Select Animated Album Artwork',
      properties: ['openFile'],
      filters: [
        { name: 'Animated Artwork', extensions: ['mp4', 'webm', 'mov', 'webp', 'gif'] },
      ],
    });
    if (pick.canceled || pick.filePaths.length === 0) {
      return ok(null);
    }
    const saved = animatedArtwork.importLocalFile(parsed.data.albumKey, pick.filePaths[0]);
    return ok(saved);
  });

  handle(IPC_CHANNELS.ARTWORK_IMPORT_LOCAL, (_evt, rawPayload) => {
    const parsed = ArtworkImportLocalPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid local animated artwork payload.');
    const saved = animatedArtwork.importLocalFile(parsed.data.albumKey, parsed.data.sourcePath);
    return ok(saved);
  });

  handle(IPC_CHANNELS.ARTWORK_SEARCH_APPLE, async (_evt, rawPayload) => {
    const parsed = ArtworkSearchApplePayloadSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid Apple Music search payload.');
    if (
      (process.env.SFM_SMOKE_MODE === 'readme-screenshots' ||
        process.env.SFM_SMOKE_MODE === 'video-captures') &&
      Boolean(process.env.SFM_USER_DATA_DIR)
    ) {
      const tracks = db.getAllAvailableTracks();
      const hero =
        tracks.find((t) => t.displayAlbum.toLowerCase().includes('midnight telemetry')) ?? tracks[0];
      const second =
        tracks.find((t) => t.displayAlbum.toLowerCase().includes('glass horizon')) ?? tracks[1] ?? hero;
      return ok([
        {
          collectionId: 9001001,
          albumName: hero?.displayAlbum || 'Midnight Telemetry',
          artistName: hero?.displayArtist || 'Nova Pulse',
          releaseYear: 2026,
          collectionViewUrl: 'https://music.apple.com/us/album/midnight-telemetry/9001001',
          artworkDataUrl: hero?.artworkUrl ?? null,
          variants: [
            {
              id: 'demo-sq-1080',
              variant: 'square' as const,
              width: 1080,
              height: 1080,
              codecs: 'avc1.640028',
              codecFamily: 'h264' as const,
              bandwidth: 3_200_000,
              playlistUrl: 'https://example.invalid/demo-1080.m3u8',
              estimatedBytes: 3_980_000,
              exactBytes: true,
              durationSec: 10,
            },
            {
              id: 'demo-sq-2160',
              variant: 'square' as const,
              width: 2160,
              height: 2160,
              codecs: 'avc1.640033',
              codecFamily: 'h264' as const,
              bandwidth: 8_100_000,
              playlistUrl: 'https://example.invalid/demo-2160.m3u8',
              estimatedBytes: 9_640_000,
              exactBytes: true,
              durationSec: 10,
            },
            {
              id: 'demo-tall-1440',
              variant: 'tall' as const,
              width: 1440,
              height: 1920,
              codecs: 'hvc1.1.6.L123.90',
              codecFamily: 'hevc' as const,
              bandwidth: 5_400_000,
              playlistUrl: 'https://example.invalid/demo-tall.m3u8',
              estimatedBytes: 6_350_000,
              exactBytes: true,
              durationSec: 10,
            },
          ],
        },
        {
          collectionId: 9001002,
          albumName: `${hero?.displayAlbum || 'Midnight Telemetry'} (Late Night Edition)`,
          artistName: hero?.displayArtist || 'Nova Pulse',
          releaseYear: 2026,
          collectionViewUrl: 'https://music.apple.com/us/album/midnight-telemetry-deluxe/9001002',
          artworkDataUrl: second?.artworkUrl ?? hero?.artworkUrl ?? null,
          variants: [
            {
              id: 'demo-deluxe-1080',
              variant: 'square' as const,
              width: 1080,
              height: 1080,
              codecs: 'avc1.640028',
              codecFamily: 'h264' as const,
              bandwidth: 2_900_000,
              playlistUrl: 'https://example.invalid/demo-deluxe-1080.m3u8',
              estimatedBytes: 3_420_000,
              exactBytes: true,
              durationSec: 10,
            },
            {
              id: 'demo-deluxe-2160',
              variant: 'square' as const,
              width: 2160,
              height: 2160,
              codecs: 'avc1.640033',
              codecFamily: 'h264' as const,
              bandwidth: 7_400_000,
              playlistUrl: 'https://example.invalid/demo-deluxe-2160.m3u8',
              estimatedBytes: 8_210_000,
              exactBytes: true,
              durationSec: 10,
            },
          ],
        },
      ]);
    }
    const candidates = await animatedArtwork.searchAppleMusic(parsed.data);
    return ok(candidates);
  });

  handle(IPC_CHANNELS.ARTWORK_DOWNLOAD_APPLE, async (_evt, rawPayload) => {
    const parsed = ArtworkDownloadApplePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid animated artwork download payload.');
    const saved = await animatedArtwork.downloadAndApplyVariant({
      ...parsed.data,
      onProgress: (progress) => onAnimatedArtworkProgress?.(progress),
    });
    return ok(saved);
  });

  handle(IPC_CHANNELS.ARTWORK_CANCEL_DOWNLOAD, () => {
    return ok({ cancelled: animatedArtwork.cancelDownload() });
  });

  handle(IPC_CHANNELS.ARTWORK_REMOVE_ANIMATED, (_evt, rawPayload) => {
    const parsed = ArtworkAlbumKeyPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid album key.');
    return ok(animatedArtwork.removeForAlbum(parsed.data.albumKey));
  });

  // --- BYO LLM Director ---

  handle(IPC_CHANNELS.DIRECTOR_GET_STATUS, () => {
    return ok(director.getStatus());
  });

  handle(IPC_CHANNELS.DIRECTOR_SELECT_MODEL, (_evt, rawPayload) => {
    const parsed = DirectorModelIdPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid model ID.');
    const status = director.selectModel(parsed.data.modelId);
    saveUserPreferences(db, { activeModelId: status.activeModelId });
    return ok(status);
  });

  handle(IPC_CHANNELS.DIRECTOR_REMOVE_MODEL, (_evt, rawPayload) => {
    const parsed = DirectorModelIdPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid model ID.');
    const status = director.removeModel(parsed.data.modelId);
    saveUserPreferences(db, { activeModelId: status.activeModelId });
    return ok(status);
  });

  handle(IPC_CHANNELS.DIRECTOR_IMPORT_DIALOG, async () => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return fail('NO_WINDOW', 'Main window unavailable.');

    const pick = await dialog.showOpenDialog(win, {
      title: 'Import Local GGUF Model for SFM',
      properties: ['openFile'],
      filters: [{ name: 'GGUF Models', extensions: ['gguf'] }],
    });
    if (pick.canceled || pick.filePaths.length === 0) {
      return ok(null);
    }
    const status = await director.importModel(pick.filePaths[0]);
    for (const m of status.installedModels) {
      voiceAvatarCache.ensureGlassProfile(m.id, m.orbPalette, 'prism');
    }
    saveUserPreferences(db, { activeModelId: status.activeModelId });
    return ok(status);
  });

  handle(IPC_CHANNELS.DIRECTOR_IMPORT_PATH, async (_evt, rawPayload) => {
    const parsed = DirectorImportPathPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid model file path.');
    const status = await director.importModel(parsed.data.sourcePath);
    for (const m of status.installedModels) {
      voiceAvatarCache.ensureGlassProfile(m.id, m.orbPalette, 'prism');
    }
    saveUserPreferences(db, { activeModelId: status.activeModelId });
    return ok(status);
  });

  handle(IPC_CHANNELS.DIRECTOR_CANCEL_IMPORT, () => {
    return ok({ cancelled: director.cancelImport() });
  });

  handle(IPC_CHANNELS.DIRECTOR_PLAN_BLOCK, async (_evt, rawPayload) => {
    const parsed = DirectorPlanBlockPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid director plan payload.');
    const result = await director.planBlock(parsed.data);
    return ok(result);
  });

  handle(IPC_CHANNELS.DIRECTOR_CANCEL_PLAN, (_evt, rawPayload) => {
    const parsed = DirectorCancelPlanPayloadSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid cancel plan payload.');
    return ok({ cancelled: director.cancelPlan(parsed.data.requestId) });
  });

  handle(IPC_CHANNELS.DIRECTOR_GET_BANK, () => {
    return ok(director.getBankSummary());
  });

  handle(IPC_CHANNELS.DIRECTOR_GENERATE_BANK, async (_evt, rawPayload) => {
    const parsed = DirectorGenerateBankPayloadSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid block bank generation payload.');
    if (
      (process.env.SFM_SMOKE_MODE === 'readme-screenshots' ||
        process.env.SFM_SMOKE_MODE === 'video-captures') &&
      Boolean(process.env.SFM_USER_DATA_DIR)
    ) {
      const holdMs = process.env.SFM_SMOKE_MODE === 'video-captures' ? 5400 : 1100;
      await new Promise((r) => setTimeout(r, holdMs));
    }
    const prefs = loadUserPreferences(db);
    const summary = await director.generateBlockBank({
      requestId: parsed.data.requestId ?? `bank-${Date.now()}`,
      targetCount: parsed.data.targetCount,
      tracksPerSet: parsed.data.tracksPerSet ?? prefs.tracksPerSet,
      libraryRevision: parsed.data.libraryRevision,
      background: parsed.data.background,
      replaceExisting: parsed.data.replaceExisting,
    });
    return ok(summary);
  });

  handle(IPC_CHANNELS.DIRECTOR_POP_BANK_BLOCK, (_evt, rawPayload) => {
    const parsed = DirectorPopBankBlockPayloadSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) return fail('INVALID_PAYLOAD', 'Invalid bank pop payload.');
    const block = director.popReadyBlock(parsed.data);
    return ok(block);
  });

  handle(IPC_CHANNELS.WINDOW_MINIMIZE, () => {
    getMainWindow()?.minimize();
    return ok(undefined);
  });

  handle(IPC_CHANNELS.WINDOW_MAXIMIZE_TOGGLE, () => {
    const win = getMainWindow();
    if (!win) return fail('NO_WINDOW', 'Main window unavailable.');
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return ok({ isMaximized: win.isMaximized() });
  });

  handle(IPC_CHANNELS.WINDOW_CLOSE, () => {
    getMainWindow()?.close();
    return ok(undefined);
  });

  handle(IPC_CHANNELS.WINDOW_IS_MAXIMIZED, () => {
    const win = getMainWindow();
    return ok({ isMaximized: win ? win.isMaximized() : false });
  });

  handle(IPC_CHANNELS.WINDOW_GET_LAUNCH_MODE, () => {
    return ok({ mode: getLaunchMode() });
  });

  handle(IPC_CHANNELS.WINDOW_MORPH_TO_FULL, async (_evt, rawPayload) => {
    const parsed = WindowMorphPayloadSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid window morph payload.');
    }
    const result = await morphWindowToFull(parsed.data.durationMs);
    return ok(result);
  });

  handle(IPC_CHANNELS.PLAYBACK_STATE_SYNC, (_evt, rawPayload) => {
    const parsed = PlaybackStateSyncSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid playback state sync payload.');
    }
    mediaControls.updateThumbarButtons(
      getMainWindow(),
      parsed.data.isPlaying,
      parsed.data.hasTrack,
    );
    return ok(undefined);
  });

  handle(IPC_CHANNELS.APP_DIAGNOSTICS, () => {
    return ok({
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      platform: process.platform,
      libraryRevision: db.getLibraryRevision(),
      rootCount: db.listRoots().length,
      trackCount: db.getTrackCount(),
      dbJournalMode: db.journalMode,
      mediaShortcutsRegistered: mediaControls.getRegisteredAccelerators(),
      thumbarSupported: mediaControls.isThumbarSupported(),
    });
  });

  handle(IPC_CHANNELS.APP_GET_PREFS, () => {
    return ok(loadUserPreferences(db));
  });

  handle(IPC_CHANNELS.APP_SET_PREFS, (_evt, rawPayload) => {
    const parsed = AppSetPrefsPayloadSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) {
      return fail('INVALID_PAYLOAD', 'Invalid preferences payload.');
    }
    const saved = saveUserPreferences(db, parsed.data);
    if (parsed.data.activeModelId) {
      try {
        director.selectModel(parsed.data.activeModelId);
      } catch {
        // Model may have been deleted; keep prefs synced gracefully
      }
    }
    return ok(saved);
  });

  handle(IPC_CHANNELS.APP_GET_INIT_ERRORS, () => {
    return ok(getInitErrors());
  });
}

export function unregisterIpcHandlers(): void {
  for (const ch of Object.values(IPC_CHANNELS)) {
    if (!ch.startsWith('event:')) {
      ipcMain.removeHandler(ch);
    }
  }
}
