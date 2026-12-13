import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type { BlockBankProgressEvent, DirectorStatus } from '../shared/director';
import { IPC_CHANNELS, type SfmApi } from '../shared/ipc';
import type { TtsSidecarStatus } from '../shared/ttsFrame';
import type { AnyVoiceId, CustomVoiceId, TtsPaceMode, VoiceProfileId } from '../shared/voices';
import type {
  AnimatedArtworkDownloadProgress,
  InitErrorReport,
  LibraryUpdatedEvent,
  MediaKeyAction,
  ScanProgress,
} from '../shared/types';

function resolveDroppedFilePath(file: File): string {
  try {
    return webUtils.getPathForFile(file) || '';
  } catch {
    return '';
  }
}

// Hard Invariant 5: Expose only named, typed operations — never raw ipcRenderer or arbitrary fs paths.
const api: SfmApi = {
  library: {
    getOverview: () => ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_OVERVIEW),
    chooseRoots: () => ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_CHOOSE_ROOTS),
    removeRoot: (rootId: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_REMOVE_ROOT, { rootId }),
    relocateRoot: (rootId: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_RELOCATE_ROOT, { rootId }),
    scan: (rootId?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_SCAN, rootId !== undefined ? { rootId } : {}),
    cancelScan: () => ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_CANCEL_SCAN),
    search: (query = '', limit = 200, offset = 0) =>
      ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_SEARCH, { query, limit, offset }),
    listAlbums: (query = '', limit = 500, offset = 0) =>
      ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_LIST_ALBUMS, { query, limit, offset }),
    getAlbumTracks: (albumKey: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_GET_ALBUM_TRACKS, { albumKey }),
    searchArtists: (query = '', limit = 6) =>
      ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_SEARCH_ARTISTS, { query, limit }),
    getLyrics: (trackId: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_GET_LRC, { trackId }),
    getIntroAnalysis: (trackId: number, analyzerVersion?: number) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.LIBRARY_GET_INTRO_ANALYSIS,
        analyzerVersion !== undefined ? { trackId, analyzerVersion } : { trackId },
      ),
    saveIntroAnalysis: (payload) =>
      ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_SAVE_INTRO_ANALYSIS, payload),
    resetIndex: () => ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_RESET_INDEX),
    recordPlayback: (payload) =>
      ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_RECORD_PLAYBACK, payload),
  },
  tts: {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.TTS_GET_STATUS),
    provision: (voiceProfileId: VoiceProfileId) =>
      ipcRenderer.invoke(IPC_CHANNELS.TTS_PROVISION, { voiceProfileId }),
    selectVoice: (voiceProfileId: AnyVoiceId, pace?: TtsPaceMode) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.TTS_SELECT_VOICE,
        pace !== undefined ? { voiceProfileId, pace } : { voiceProfileId },
      ),
    previewVoice: (voiceProfileId: AnyVoiceId, pace?: TtsPaceMode) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.TTS_PREVIEW_VOICE,
        pace !== undefined ? { voiceProfileId, pace } : { voiceProfileId },
      ),
    synthesize: (requestId: string, phrases: string[], voiceProfileId?: AnyVoiceId) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.TTS_SYNTHESIZE,
        voiceProfileId !== undefined ? { requestId, phrases, voiceProfileId } : { requestId, phrases },
      ),
    cancel: (requestId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TTS_CANCEL, { requestId }),
    restart: () => ipcRenderer.invoke(IPC_CHANNELS.TTS_RESTART),
    getShiftBumper: (kind: 'general' | 'mood') =>
      ipcRenderer.invoke(IPC_CHANNELS.TTS_GET_SHIFT_BUMPER, { kind }),
    browseVoiceFiles: () => ipcRenderer.invoke(IPC_CHANNELS.TTS_BROWSE_VOICE_FILES),
    importVoiceFiles: (files: File[]) => {
      const paths = files.map((f) => resolveDroppedFilePath(f)).filter((p) => p.length > 0);
      if (paths.length === 0) {
        return Promise.resolve({
          ok: false,
          error: {
            code: 'DROP_PATH_UNAVAILABLE',
            message: 'Could not read the dropped voice file path(s) from your system.',
            recoveryHint: 'Drop local .wav, .safetensors, .onnx + .bin, or .zip files from File Explorer, or click Import.',
          },
        });
      }
      return ipcRenderer.invoke(IPC_CHANNELS.TTS_IMPORT_VOICE_PATHS, { paths });
    },
    removeCustomVoice: (voiceId: CustomVoiceId) =>
      ipcRenderer.invoke(IPC_CHANNELS.TTS_REMOVE_CUSTOM_VOICE, { voiceId }),
    clearDownloadedVoices: () => ipcRenderer.invoke(IPC_CHANNELS.TTS_CLEAR_CACHE),
  },
  artwork: {
    listAnimated: () => ipcRenderer.invoke(IPC_CHANNELS.ARTWORK_LIST_ANIMATED),
    getAnimated: (albumKey: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ARTWORK_GET_ANIMATED, { albumKey }),
    browseLocalFile: (albumKey: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ARTWORK_BROWSE_LOCAL, { albumKey }),
    importLocalFile: (albumKey: string, file: File) => {
      const sourcePath = resolveDroppedFilePath(file);
      if (!sourcePath) {
        return Promise.resolve({
          ok: false,
          error: {
            code: 'DROP_PATH_UNAVAILABLE',
            message: 'Could not read the dropped animated artwork file path from your system.',
            recoveryHint: 'Drop a local .mp4, .webm, .mov, .webp, or .gif file from File Explorer, or click Browse.',
          },
        });
      }
      return ipcRenderer.invoke(IPC_CHANNELS.ARTWORK_IMPORT_LOCAL, { albumKey, sourcePath });
    },
    searchAppleMusic: (params) => ipcRenderer.invoke(IPC_CHANNELS.ARTWORK_SEARCH_APPLE, params),
    downloadAppleVariant: (params) =>
      ipcRenderer.invoke(IPC_CHANNELS.ARTWORK_DOWNLOAD_APPLE, params),
    cancelDownload: () => ipcRenderer.invoke(IPC_CHANNELS.ARTWORK_CANCEL_DOWNLOAD),
    removeAnimated: (albumKey: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ARTWORK_REMOVE_ANIMATED, { albumKey }),
  },
  director: {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.DIRECTOR_GET_STATUS),
    selectModel: (modelId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.DIRECTOR_SELECT_MODEL, { modelId }),
    removeModel: (modelId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.DIRECTOR_REMOVE_MODEL, { modelId }),
    importModelDialog: () => ipcRenderer.invoke(IPC_CHANNELS.DIRECTOR_IMPORT_DIALOG),
    importModelFile: (file: File) => {
      const sourcePath = resolveDroppedFilePath(file);
      if (!sourcePath) {
        return Promise.resolve({
          ok: false,
          error: {
            code: 'DROP_PATH_UNAVAILABLE',
            message: 'Could not read the dropped GGUF file path from your system.',
            recoveryHint: 'Drop a local .gguf file from File Explorer or click Browse to select it.',
          },
        });
      }
      return ipcRenderer.invoke(IPC_CHANNELS.DIRECTOR_IMPORT_PATH, { sourcePath });
    },
    cancelImport: () => ipcRenderer.invoke(IPC_CHANNELS.DIRECTOR_CANCEL_IMPORT),
    planBlock: (payload) => ipcRenderer.invoke(IPC_CHANNELS.DIRECTOR_PLAN_BLOCK, payload),
    cancelPlan: (requestId?: string) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.DIRECTOR_CANCEL_PLAN,
        requestId !== undefined ? { requestId } : {},
      ),
    getBankSummary: () => ipcRenderer.invoke(IPC_CHANNELS.DIRECTOR_GET_BANK),
    generateBank: (payload?: {
      requestId?: string;
      targetCount?: number;
      tracksPerSet?: number;
      libraryRevision?: number;
      background?: boolean;
      replaceExisting?: boolean;
    }) => ipcRenderer.invoke(IPC_CHANNELS.DIRECTOR_GENERATE_BANK, payload ?? {}),
    popBankBlock: (payload?: {
      previousVibe?: string;
      currentTrackId?: number | null;
      excludeTrackIds?: number[];
      libraryRevision?: number;
    }) => ipcRenderer.invoke(IPC_CHANNELS.DIRECTOR_POP_BANK_BLOCK, payload ?? {}),
  },
  window: {
    minimize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE),
    maximizeToggle: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MAXIMIZE_TOGGLE),
    close: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE),
    isMaximized: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED),
    getLaunchMode: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_GET_LAUNCH_MODE),
    morphToFull: (durationMs?: number) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.WINDOW_MORPH_TO_FULL,
        durationMs !== undefined ? { durationMs } : {},
      ),
  },
  playback: {
    syncShellState: (isPlaying: boolean, hasTrack: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.PLAYBACK_STATE_SYNC, { isPlaying, hasTrack }),
  },
  app: {
    getDiagnostics: () => ipcRenderer.invoke(IPC_CHANNELS.APP_DIAGNOSTICS),
    getPreferences: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_PREFS),
    setPreferences: (patch) => ipcRenderer.invoke(IPC_CHANNELS.APP_SET_PREFS, patch),
    getInitErrors: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_INIT_ERRORS),
  },
  events: {
    onScanProgress: (listener: (progress: ScanProgress) => void) => {
      const wrapped = (_event: IpcRendererEvent, progress: ScanProgress) => listener(progress);
      ipcRenderer.on(IPC_CHANNELS.EVENT_SCAN_PROGRESS, wrapped);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_SCAN_PROGRESS, wrapped);
    },
    onLibraryUpdated: (listener: (event: LibraryUpdatedEvent) => void) => {
      const wrapped = (_event: IpcRendererEvent, payload: LibraryUpdatedEvent) => listener(payload);
      ipcRenderer.on(IPC_CHANNELS.EVENT_LIBRARY_UPDATED, wrapped);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_LIBRARY_UPDATED, wrapped);
    },
    onMediaKey: (listener: (action: MediaKeyAction) => void) => {
      const wrapped = (_event: IpcRendererEvent, action: MediaKeyAction) => listener(action);
      ipcRenderer.on(IPC_CHANNELS.EVENT_MEDIA_KEY, wrapped);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_MEDIA_KEY, wrapped);
    },
    onWindowMaximizedChange: (listener: (isMaximized: boolean) => void) => {
      const wrapped = (_event: IpcRendererEvent, isMax: boolean) => listener(isMax);
      ipcRenderer.on(IPC_CHANNELS.EVENT_WINDOW_MAXIMIZED, wrapped);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_WINDOW_MAXIMIZED, wrapped);
    },
    onTtsStatusChange: (listener: (status: TtsSidecarStatus) => void) => {
      const wrapped = (_event: IpcRendererEvent, status: TtsSidecarStatus) => listener(status);
      ipcRenderer.on(IPC_CHANNELS.EVENT_TTS_STATUS, wrapped);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_TTS_STATUS, wrapped);
    },
    onDirectorStatusChange: (listener: (status: DirectorStatus) => void) => {
      const wrapped = (_event: IpcRendererEvent, status: DirectorStatus) => listener(status);
      ipcRenderer.on(IPC_CHANNELS.EVENT_DIRECTOR_STATUS, wrapped);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_DIRECTOR_STATUS, wrapped);
    },
    onBlockBankProgress: (listener: (event: BlockBankProgressEvent) => void) => {
      const wrapped = (_event: IpcRendererEvent, payload: BlockBankProgressEvent) =>
        listener(payload);
      ipcRenderer.on(IPC_CHANNELS.EVENT_BLOCK_BANK_PROGRESS, wrapped);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_BLOCK_BANK_PROGRESS, wrapped);
    },
    onInitError: (listener: (error: InitErrorReport) => void) => {
      const wrapped = (_event: IpcRendererEvent, error: InitErrorReport) => listener(error);
      ipcRenderer.on(IPC_CHANNELS.EVENT_INIT_ERROR, wrapped);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_INIT_ERROR, wrapped);
    },
    onAnimatedArtworkProgress: (
      listener: (progress: AnimatedArtworkDownloadProgress) => void,
    ) => {
      const wrapped = (
        _event: IpcRendererEvent,
        progress: AnimatedArtworkDownloadProgress,
      ) => listener(progress);
      ipcRenderer.on(IPC_CHANNELS.EVENT_ANIMATED_ARTWORK_PROGRESS, wrapped);
      return () =>
        ipcRenderer.removeListener(IPC_CHANNELS.EVENT_ANIMATED_ARTWORK_PROGRESS, wrapped);
    },
  },
};

contextBridge.exposeInMainWorld('sfm', api);
