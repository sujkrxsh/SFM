import { z } from 'zod';
import type {
  BlockBankProgressEvent,
  BlockBankSummary,
  CuratedBlockRecord,
  DirectorPlanMode,
  DirectorPlanResult,
  DirectorStatus,
  SessionTrackFeedback,
} from './director';
import type { TtsBinaryPayload, TtsSidecarStatus } from './ttsFrame';
import {
  CUSTOM_VOICE_ID_REGEX,
  VOICE_PROFILE_IDS,
  type AnyVoiceId,
  type CustomVoiceId,
  type CustomVoiceProfile,
  type TtsPaceMode,
  type VoiceProfileId,
} from './voices';
import type {
  AddRootsResult,
  AlbumSummary,
  AnimatedArtworkDownloadProgress,
  AnimatedArtworkRecord,
  AppDiagnostics,
  AppleAnimatedArtworkCandidate,
  ArtistSearchMatch,
  InitErrorReport,
  IpcResult,
  LibraryOverview,
  LibraryRoot,
  LibraryUpdatedEvent,
  LrcDocument,
  MediaKeyAction,
  ScanProgress,
  TrackIntroAnalysis,
  TrackRecord,
} from './types';

export const IPC_CHANNELS = {
  LIBRARY_OVERVIEW: 'library:overview',
  LIBRARY_CHOOSE_ROOTS: 'library:choose-roots',
  LIBRARY_ADD_ROOTS: 'library:add-roots',
  LIBRARY_REMOVE_ROOT: 'library:remove-root',
  LIBRARY_RELOCATE_ROOT: 'library:relocate-root',
  LIBRARY_SCAN: 'library:scan',
  LIBRARY_CANCEL_SCAN: 'library:cancel-scan',
  LIBRARY_SEARCH: 'library:search',
  LIBRARY_LIST_ALBUMS: 'library:list-albums',
  LIBRARY_GET_ALBUM_TRACKS: 'library:get-album-tracks',
  LIBRARY_SEARCH_ARTISTS: 'library:search-artists',
  LIBRARY_GET_LRC: 'library:get-lrc',
  LIBRARY_GET_INTRO_ANALYSIS: 'library:get-intro-analysis',
  LIBRARY_SAVE_INTRO_ANALYSIS: 'library:save-intro-analysis',
  LIBRARY_RESET_INDEX: 'library:reset-index',
  LIBRARY_RECORD_PLAYBACK: 'library:record-playback',
  TTS_GET_STATUS: 'tts:get-status',
  TTS_PROVISION: 'tts:provision',
  TTS_SELECT_VOICE: 'tts:select-voice',
  TTS_PREVIEW_VOICE: 'tts:preview-voice',
  TTS_SYNTHESIZE: 'tts:synthesize',
  TTS_CANCEL: 'tts:cancel',
  TTS_RESTART: 'tts:restart',
  TTS_GET_SHIFT_BUMPER: 'tts:get-shift-bumper',
  TTS_BROWSE_VOICE_FILES: 'tts:browse-voice-files',
  TTS_IMPORT_VOICE_PATHS: 'tts:import-voice-paths',
  TTS_REMOVE_CUSTOM_VOICE: 'tts:remove-custom-voice',
  TTS_CLEAR_CACHE: 'tts:clear-cache',
  ARTWORK_LIST_ANIMATED: 'artwork:list-animated',
  ARTWORK_GET_ANIMATED: 'artwork:get-animated',
  ARTWORK_BROWSE_LOCAL: 'artwork:browse-local',
  ARTWORK_IMPORT_LOCAL: 'artwork:import-local',
  ARTWORK_SEARCH_APPLE: 'artwork:search-apple',
  ARTWORK_DOWNLOAD_APPLE: 'artwork:download-apple',
  ARTWORK_CANCEL_DOWNLOAD: 'artwork:cancel-download',
  ARTWORK_REMOVE_ANIMATED: 'artwork:remove-animated',
  DIRECTOR_GET_STATUS: 'director:get-status',
  DIRECTOR_SELECT_MODEL: 'director:select-model',
  DIRECTOR_REMOVE_MODEL: 'director:remove-model',
  DIRECTOR_IMPORT_DIALOG: 'director:import-dialog',
  DIRECTOR_IMPORT_PATH: 'director:import-path',
  DIRECTOR_CANCEL_IMPORT: 'director:cancel-import',
  DIRECTOR_PLAN_BLOCK: 'director:plan-block',
  DIRECTOR_CANCEL_PLAN: 'director:cancel-plan',
  DIRECTOR_GET_BANK: 'director:get-bank',
  DIRECTOR_GENERATE_BANK: 'director:generate-bank',
  DIRECTOR_POP_BANK_BLOCK: 'director:pop-bank-block',
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_MAXIMIZE_TOGGLE: 'window:maximize-toggle',
  WINDOW_CLOSE: 'window:close',
  WINDOW_IS_MAXIMIZED: 'window:is-maximized',
  WINDOW_GET_LAUNCH_MODE: 'window:get-launch-mode',
  WINDOW_MORPH_TO_FULL: 'window:morph-to-full',
  PLAYBACK_STATE_SYNC: 'playback:state-sync',
  APP_DIAGNOSTICS: 'app:diagnostics',
  APP_GET_PREFS: 'app:get-prefs',
  APP_SET_PREFS: 'app:set-prefs',
  APP_GET_INIT_ERRORS: 'app:get-init-errors',
  EVENT_SCAN_PROGRESS: 'event:scan-progress',
  EVENT_LIBRARY_UPDATED: 'event:library-updated',
  EVENT_MEDIA_KEY: 'event:media-key',
  EVENT_WINDOW_MAXIMIZED: 'event:window-maximized',
  EVENT_TTS_STATUS: 'event:tts-status',
  EVENT_DIRECTOR_STATUS: 'event:director-status',
  EVENT_BLOCK_BANK_PROGRESS: 'event:block-bank-progress',
  EVENT_INIT_ERROR: 'event:init-error',
  EVENT_ANIMATED_ARTWORK_PROGRESS: 'event:animated-artwork-progress',
} as const;

export const AddRootsPayloadSchema = z.object({
  paths: z.array(z.string().min(1).max(1024)).min(1).max(32),
});

export const RemoveRootPayloadSchema = z.object({
  rootId: z.number().int().positive(),
});

export const RelocateRootPayloadSchema = z.object({
  rootId: z.number().int().positive(),
  newPath: z.string().min(1).max(1024).optional(),
});

export const ScanPayloadSchema = z.object({
  rootId: z.number().int().positive().optional(),
});

export const SearchTracksPayloadSchema = z.object({
  query: z.string().max(200).default(''),
  limit: z.number().int().min(1).max(5000).default(2000),
  offset: z.number().int().min(0).default(0),
});

export const ListAlbumsPayloadSchema = z.object({
  query: z.string().max(200).default(''),
  limit: z.number().int().min(1).max(2000).default(500),
  offset: z.number().int().min(0).default(0),
});

export const GetAlbumTracksPayloadSchema = z.object({
  albumKey: z.string().min(1).max(512),
});

export const SearchArtistsPayloadSchema = z.object({
  query: z.string().max(200).default(''),
  limit: z.number().int().min(1).max(20).default(6),
});

export const GetLrcPayloadSchema = z.object({
  trackId: z.number().int().positive(),
});

export const GetIntroAnalysisPayloadSchema = z.object({
  trackId: z.number().int().positive(),
  analyzerVersion: z.number().int().positive().optional(),
});

export const SaveIntroAnalysisPayloadSchema = z.object({
  trackId: z.number().int().positive(),
  mtimeMs: z.number().int().nonnegative(),
  silenceEndMs: z.number().int().min(0).max(120_000),
  energyDropMs: z.number().int().min(0).max(120_000).nullable(),
  vocalOnsetMs: z.number().int().min(0).max(120_000).nullable(),
  postMs: z.number().int().min(0).max(120_000),
  introFloorDb: z.number().min(-90).max(0),
  quietPocketStartMs: z.number().int().min(0).max(120_000),
  quietPocketEndMs: z.number().int().min(0).max(120_000),
  analyzerVersion: z.number().int().positive(),
  analyzedAt: z.string().min(1).max(64).optional(),
});

export const RecordPlaybackPayloadSchema = z.object({
  trackId: z.number().int().positive(),
  startedAt: z.string().min(1).max(64),
  endedAt: z.string().min(1).max(64).nullable().optional(),
  completionReason: z.enum(['completed', 'skipped', 'dj_interrupt', 'error', 'stopped']),
});

export const PlaybackStateSyncSchema = z.object({
  isPlaying: z.boolean(),
  hasTrack: z.boolean(),
});

export const ModelIdSchema = z
  .string()
  .min(1)
  .max(96)
  .regex(/^[a-zA-Z0-9._:-]+$/);

export const VoiceProfileIdSchema = z.enum(VOICE_PROFILE_IDS);
export const CustomVoiceIdSchema = z.string().regex(CUSTOM_VOICE_ID_REGEX) as unknown as z.ZodType<CustomVoiceId>;
export const AnyVoiceIdSchema = z.union([VoiceProfileIdSchema, CustomVoiceIdSchema]);

export const TtsPaceModeSchema = z.enum(['relaxed', 'normal']);

export const TtsProvisionPayloadSchema = z.object({
  voiceProfileId: VoiceProfileIdSchema,
});

export const TtsSelectVoicePayloadSchema = z.object({
  voiceProfileId: AnyVoiceIdSchema,
  pace: TtsPaceModeSchema.optional(),
});

export const TtsPreviewVoicePayloadSchema = z.object({
  voiceProfileId: AnyVoiceIdSchema,
  pace: TtsPaceModeSchema.optional(),
});

export const TtsSynthesizePayloadSchema = z.object({
  requestId: z.string().min(1).max(128),
  phrases: z.array(z.string().trim().min(1).max(220)).min(1).max(8),
  voiceProfileId: AnyVoiceIdSchema.optional(),
});

export const TtsCancelPayloadSchema = z.object({
  requestId: z.string().min(1).max(128),
});

export const TtsGetShiftBumperPayloadSchema = z.object({
  kind: z.enum(['general', 'mood']),
});

export const TtsImportVoicePathsPayloadSchema = z.object({
  paths: z.array(z.string().min(1).max(1024)).min(1).max(16),
});

export const TtsRemoveCustomVoicePayloadSchema = z.object({
  voiceId: CustomVoiceIdSchema,
});

export const ArtworkAlbumKeyPayloadSchema = z.object({
  albumKey: z.string().min(1).max(512),
});

export const ArtworkImportLocalPayloadSchema = z.object({
  albumKey: z.string().min(1).max(512),
  sourcePath: z.string().min(1).max(1024),
});

export const ArtworkSearchApplePayloadSchema = z.object({
  album: z.string().max(240).optional(),
  artist: z.string().max(240).optional(),
  appleMusicUrl: z.string().max(1024).optional(),
});

export const ArtworkDownloadApplePayloadSchema = z.object({
  albumKey: z.string().min(1).max(512),
  playlistUrl: z.string().url().max(2048),
  variant: z.enum(['square', 'tall']),
  width: z.number().int().min(1).max(8192),
  height: z.number().int().min(1).max(8192),
  sourceLabel: z.string().max(240),
});

export const DirectorModelIdPayloadSchema = z.object({
  modelId: ModelIdSchema,
});

export const DirectorImportPathPayloadSchema = z.object({
  sourcePath: z.string().min(1).max(1024),
});

export const SessionTrackFeedbackSchema = z.object({
  trackId: z.number().int().positive(),
  title: z.string().max(80),
  artist: z.string().max(80),
  album: z.string().max(80),
  genre: z.string().max(48),
  outcome: z.enum(['completed', 'skipped_early', 'shifted_away']),
});

export const DirectorPlanBlockPayloadSchema = z.object({
  requestId: z.string().min(1).max(128),
  mode: z.enum(['seed', 'continue', 'shift']),
  seedTrackId: z.number().int().positive().nullable(),
  excludeTrackIds: z.array(z.number().int().positive()).max(50).optional(),
  moodPrompt: z.string().max(180).optional(),
  artistQuery: z.string().max(120).optional(),
  tracksPerSet: z.number().int().min(3).max(10).optional(),
  previousVibe: z.string().max(120).optional(),
  libraryRevision: z.number().int().positive(),
  localClockLabel: z.string().max(80).optional(),
  sessionHistory: z.array(SessionTrackFeedbackSchema).max(5).optional(),
  recentHostLines: z.array(z.string().max(220)).max(3).optional(),
});

export const DirectorCancelPlanPayloadSchema = z.object({
  requestId: z.string().min(1).max(128).optional(),
});

export const DirectorGenerateBankPayloadSchema = z.object({
  requestId: z.string().min(1).max(64).optional(),
  targetCount: z.number().int().min(1).max(12).optional(),
  tracksPerSet: z.number().int().min(3).max(10).optional(),
  libraryRevision: z.number().int().positive().optional(),
  background: z.boolean().optional(),
  replaceExisting: z.boolean().optional(),
});

export const WindowMorphPayloadSchema = z.object({
  durationMs: z.number().int().min(0).max(1500).optional(),
});

export const DirectorPopBankBlockPayloadSchema = z.object({
  previousVibe: z.string().max(120).optional(),
  currentTrackId: z.number().int().positive().nullable().optional(),
  excludeTrackIds: z.array(z.number().int().positive()).max(64).optional(),
  libraryRevision: z.number().int().positive().optional(),
});

export const AppSetPrefsPayloadSchema = z.object({
  lyricsVisible: z.boolean().optional(),
  volume: z.number().min(0).max(1).optional(),
  muted: z.boolean().optional(),
  activeModelId: ModelIdSchema.nullable().optional(),
  selectedVoiceId: AnyVoiceIdSchema.nullable().optional(),
  ttsPace: TtsPaceModeSchema.optional(),
  studioMicWarmth: z.boolean().optional(),
  onboardingCompleted: z.boolean().optional(),
  tracksPerSet: z.number().int().min(3).max(10).optional(),
});

export interface AppPreferences {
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

export type TtsSynthesizeIpcResponse =
  | { cancelled: true }
  | { cancelled: false; payload: TtsBinaryPayload };

export type TtsPreviewVoiceIpcResponse =
  | { cancelled: true }
  | { needsSetup: true; voiceProfileId: AnyVoiceId }
  | { cancelled: false; payload: TtsBinaryPayload; voiceProfileId: AnyVoiceId };

export interface SfmApi {
  library: {
    getOverview: () => Promise<IpcResult<LibraryOverview>>;
    chooseRoots: () => Promise<IpcResult<AddRootsResult | null>>;
    removeRoot: (rootId: number) => Promise<IpcResult<{ roots: LibraryRoot[]; libraryRevision: number }>>;
    relocateRoot: (rootId: number) => Promise<IpcResult<{ root: LibraryRoot | null; libraryRevision: number }>>;
    scan: (rootId?: number) => Promise<IpcResult<ScanProgress>>;
    cancelScan: () => Promise<IpcResult<{ cancelled: boolean }>>;
    search: (query?: string, limit?: number, offset?: number) => Promise<IpcResult<TrackRecord[]>>;
    listAlbums: (query?: string, limit?: number, offset?: number) => Promise<IpcResult<AlbumSummary[]>>;
    getAlbumTracks: (albumKey: string) => Promise<IpcResult<TrackRecord[]>>;
    searchArtists: (query?: string, limit?: number) => Promise<IpcResult<ArtistSearchMatch[]>>;
    getLyrics: (trackId: number) => Promise<IpcResult<LrcDocument | null>>;
    getIntroAnalysis: (
      trackId: number,
      analyzerVersion?: number,
    ) => Promise<IpcResult<TrackIntroAnalysis | null>>;
    saveIntroAnalysis: (
      payload: Omit<TrackIntroAnalysis, 'analyzedAt'> & { analyzedAt?: string },
    ) => Promise<IpcResult<{ saved: boolean }>>;
    resetIndex: () => Promise<IpcResult<{ libraryRevision: number }>>;
    recordPlayback: (payload: z.infer<typeof RecordPlaybackPayloadSchema>) => Promise<IpcResult<{ recorded: boolean }>>;
  };
  tts: {
    getStatus: () => Promise<IpcResult<TtsSidecarStatus>>;
    provision: (voiceProfileId: VoiceProfileId) => Promise<IpcResult<TtsSidecarStatus>>;
    selectVoice: (
      voiceProfileId: AnyVoiceId,
      pace?: TtsPaceMode,
    ) => Promise<IpcResult<TtsSidecarStatus>>;
    previewVoice: (
      voiceProfileId: AnyVoiceId,
      pace?: TtsPaceMode,
    ) => Promise<IpcResult<TtsPreviewVoiceIpcResponse>>;
    synthesize: (
      requestId: string,
      phrases: string[],
      voiceProfileId?: AnyVoiceId,
    ) => Promise<IpcResult<TtsSynthesizeIpcResponse>>;
    cancel: (requestId: string) => Promise<IpcResult<{ cancelled: boolean }>>;
    restart: () => Promise<IpcResult<TtsSidecarStatus>>;
    getShiftBumper: (kind: 'general' | 'mood') => Promise<IpcResult<TtsBinaryPayload | null>>;
    browseVoiceFiles: () => Promise<
      IpcResult<{ imported: CustomVoiceProfile[]; status: TtsSidecarStatus } | null>
    >;
    importVoiceFiles: (
      files: File[],
    ) => Promise<IpcResult<{ imported: CustomVoiceProfile[]; status: TtsSidecarStatus }>>;
    removeCustomVoice: (voiceId: CustomVoiceId) => Promise<IpcResult<TtsSidecarStatus>>;
    clearDownloadedVoices: () => Promise<
      IpcResult<{ removedBytes: number; removedFiles: number; status: TtsSidecarStatus }>
    >;
  };
  artwork: {
    listAnimated: () => Promise<IpcResult<Record<string, AnimatedArtworkRecord>>>;
    getAnimated: (albumKey: string) => Promise<IpcResult<AnimatedArtworkRecord | null>>;
    browseLocalFile: (albumKey: string) => Promise<IpcResult<AnimatedArtworkRecord | null>>;
    importLocalFile: (albumKey: string, file: File) => Promise<IpcResult<AnimatedArtworkRecord>>;
    searchAppleMusic: (params: {
      album?: string;
      artist?: string;
      appleMusicUrl?: string;
    }) => Promise<IpcResult<AppleAnimatedArtworkCandidate[]>>;
    downloadAppleVariant: (params: {
      albumKey: string;
      playlistUrl: string;
      variant: 'square' | 'tall';
      width: number;
      height: number;
      sourceLabel: string;
    }) => Promise<IpcResult<AnimatedArtworkRecord>>;
    cancelDownload: () => Promise<IpcResult<{ cancelled: boolean }>>;
    removeAnimated: (albumKey: string) => Promise<IpcResult<{ removed: boolean }>>;
  };
  director: {
    getStatus: () => Promise<IpcResult<DirectorStatus>>;
    selectModel: (modelId: string) => Promise<IpcResult<DirectorStatus>>;
    removeModel: (modelId: string) => Promise<IpcResult<DirectorStatus>>;
    importModelDialog: () => Promise<IpcResult<DirectorStatus | null>>;
    importModelFile: (file: File) => Promise<IpcResult<DirectorStatus>>;
    cancelImport: () => Promise<IpcResult<{ cancelled: boolean }>>;
    planBlock: (payload: {
      requestId: string;
      mode: DirectorPlanMode;
      seedTrackId: number | null;
      excludeTrackIds?: number[];
      moodPrompt?: string;
      artistQuery?: string;
      tracksPerSet?: number;
      previousVibe?: string;
      libraryRevision: number;
      localClockLabel?: string;
      sessionHistory?: SessionTrackFeedback[];
      recentHostLines?: string[];
    }) => Promise<IpcResult<DirectorPlanResult>>;
    cancelPlan: (requestId?: string) => Promise<IpcResult<{ cancelled: boolean }>>;
    getBankSummary: () => Promise<IpcResult<BlockBankSummary>>;
    generateBank: (payload?: {
      requestId?: string;
      targetCount?: number;
      tracksPerSet?: number;
      libraryRevision?: number;
      background?: boolean;
      replaceExisting?: boolean;
    }) => Promise<IpcResult<BlockBankSummary>>;
    popBankBlock: (payload?: {
      previousVibe?: string;
      currentTrackId?: number | null;
      excludeTrackIds?: number[];
      libraryRevision?: number;
    }) => Promise<IpcResult<CuratedBlockRecord | null>>;
  };
  window: {
    minimize: () => Promise<IpcResult<void>>;
    maximizeToggle: () => Promise<IpcResult<{ isMaximized: boolean }>>;
    close: () => Promise<IpcResult<void>>;
    isMaximized: () => Promise<IpcResult<{ isMaximized: boolean }>>;
    getLaunchMode: () => Promise<IpcResult<{ mode: 'splash' | 'full' }>>;
    morphToFull: (durationMs?: number) => Promise<IpcResult<{ morphed: boolean; isMaximized: boolean }>>;
  };
  playback: {
    syncShellState: (isPlaying: boolean, hasTrack: boolean) => Promise<IpcResult<void>>;
  };
  app: {
    getDiagnostics: () => Promise<IpcResult<AppDiagnostics>>;
    getPreferences: () => Promise<IpcResult<AppPreferences>>;
    setPreferences: (patch: Partial<AppPreferences>) => Promise<IpcResult<AppPreferences>>;
    getInitErrors: () => Promise<IpcResult<InitErrorReport[]>>;
  };
  events: {
    onScanProgress: (listener: (progress: ScanProgress) => void) => () => void;
    onLibraryUpdated: (listener: (event: LibraryUpdatedEvent) => void) => () => void;
    onMediaKey: (listener: (action: MediaKeyAction) => void) => () => void;
    onWindowMaximizedChange: (listener: (isMaximized: boolean) => void) => () => void;
    onTtsStatusChange: (listener: (status: TtsSidecarStatus) => void) => () => void;
    onDirectorStatusChange: (listener: (status: DirectorStatus) => void) => () => void;
    onBlockBankProgress: (listener: (event: BlockBankProgressEvent) => void) => () => void;
    onInitError: (listener: (error: InitErrorReport) => void) => () => void;
    onAnimatedArtworkProgress: (
      listener: (progress: AnimatedArtworkDownloadProgress) => void,
    ) => () => void;
  };
}
