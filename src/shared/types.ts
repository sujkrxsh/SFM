export type RootStatus = 'active' | 'missing' | 'unreadable';
export type TrackAvailability = 'available' | 'missing' | 'corrupt';
export type LyricsMode = 'none' | 'synced' | 'unsynced';
export type LyricsSource = 'external_lrc' | 'embedded';
export type AnnotationSource = 'embedded' | 'inferred' | 'llm' | 'analysis' | 'user';
export type MediaKeyAction = 'play-pause' | 'next' | 'previous' | 'stop';
export type IntroStrategy = 'hit-the-post' | 'slow-bed-swell' | 'pre-intro-lead';

export interface TrackIntroAnalysis {
  trackId: number;
  mtimeMs: number;
  silenceEndMs: number;
  energyDropMs: number | null;
  vocalOnsetMs: number | null;
  postMs: number;
  introFloorDb: number;
  quietPocketStartMs: number;
  quietPocketEndMs: number;
  analyzerVersion: number;
  analyzedAt: string;
}

export interface IntroPlanDiagnostics {
  trackId: number;
  trackTitle: string;
  strategy: IntroStrategy;
  postMs: number;
  fadeInSec: number;
  voiceEntryMs: number;
  trackStartDelayMs: number;
  holdBedGainDb: number;
  cached: boolean;
}

export interface LibraryRoot {
  id: number;
  canonicalPath: string;
  displayName: string;
  status: RootStatus;
  createdAt: string;
  lastScannedAt: string | null;
  scanStatus: string;
}

export interface TrackRecord {
  id: number;
  rootId: number;
  relativePath: string;
  fileSize: number;
  mtimeMs: number;
  durationMs: number | null;
  embeddedTitle: string | null;
  embeddedArtist: string | null;
  embeddedAlbum: string | null;
  embeddedGenre: string | null;
  embeddedYear: number | null;
  embeddedComposer?: string | null;
  embeddedAlbumArtist?: string | null;
  embeddedBpm?: number | null;
  lyricSnippet?: string | null;
  audioCodec?: string | null;
  unsupportedCodec?: boolean;
  playCount?: number;
  lastPlayedAt?: string | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  displayTitle: string;
  displayArtist: string;
  displayAlbum: string;
  titleIsFallback: boolean;
  artworkHash: string | null;
  lyricsRelativePath: string | null;
  lyricsMode?: LyricsMode;
  hasLyrics?: boolean;
  availabilityStatus: TrackAvailability;
  lastIndexedAt: string;
  audioUrl: string;
  artworkUrl: string | null;
  thumbnailUrl?: string | null;
}

export interface AlbumSummary {
  albumKey: string;
  albumTitle: string;
  artist: string;
  year: number | null;
  trackCount: number;
  totalDurationMs: number;
  artworkHash: string | null;
  artworkUrl: string | null;
  thumbnailUrl?: string | null;
  sampleTrackId: number;
}

export interface ArtistSearchMatch {
  name: string;
  trackCount: number;
  sampleArtworkUrl: string | null;
}

export const UNSUPPORTED_CHROMIUM_CODEC_REGEX = /^(alac|ac-?3|e-?ac-?3|dts|mlp|truehd|wma|dsd|dst)/i;

export function isUnsupportedChromiumCodec(codec: string | null | undefined): boolean {
  if (!codec) return false;
  return UNSUPPORTED_CHROMIUM_CODEC_REGEX.test(codec.trim());
}

export interface LrcWord {
  startMs: number;
  endMs: number;
  text: string;
  trailingSpace?: boolean;
}

export interface LrcLine {
  timeMs: number;
  text: string;
  words?: LrcWord[];
}

export interface LrcDocument {
  metadata: {
    title: string | null;
    artist: string | null;
    album: string | null;
    offsetMs: number;
  };
  lines: LrcLine[];
  synced?: boolean;
  wordSynced?: boolean;
  source?: LyricsSource;
}

export interface ScanProgress {
  status: 'idle' | 'scanning' | 'completed' | 'cancelled' | 'error';
  rootId: number | null;
  filesSeen: number;
  filesAdded: number;
  filesChanged: number;
  filesRemoved: number;
  filesSkipped: number;
  errorsCount: number;
  libraryRevision: number;
  message: string | null;
  topSkipReason?: string | null;
}

export interface LibraryUpdatedEvent {
  reason: 'watcher' | 'scan' | 'roots';
  added: number;
  changed: number;
  removed: number;
  libraryRevision: number;
  trackCount: number;
}

export interface LibraryOverview {
  roots: LibraryRoot[];
  missingRoots: LibraryRoot[];
  trackCount: number;
  libraryRevision: number;
  lastScan: ScanProgress;
  watchingRootCount?: number;
}

export interface AddRootsResult {
  added: LibraryRoot[];
  deduplicatedPaths: string[];
  mergedChildRootIds: number[];
  roots: LibraryRoot[];
  libraryRevision: number;
}

export interface AppDiagnostics {
  electronVersion: string;
  chromeVersion: string;
  nodeVersion: string;
  platform: string;
  libraryRevision: number;
  rootCount: number;
  trackCount: number;
  dbJournalMode: string;
  mediaShortcutsRegistered: string[];
  thumbarSupported: boolean;
}

export interface IpcError {
  code: string;
  message: string;
  recoveryHint?: string;
}

export type InitSubsystem = 'library' | 'llm' | 'tts' | 'window' | 'database';

export interface InitErrorReport {
  id: string;
  subsystem: InitSubsystem;
  code: string;
  title: string;
  message: string;
  recoveryHint: string;
  recoverable: boolean;
  timestamp: string;
}

export interface ModelCopyProgress {
  target: 'llm' | 'voice';
  filename: string;
  receivedBytes: number;
  totalBytes: number;
  percent: number;
  phase: 'validating' | 'copying' | 'verifying';
}

export type IpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: IpcError };

export const SUPPORTED_AUDIO_EXTENSIONS = [
  '.mp3',
  '.flac',
  '.wav',
  '.m4a',
  '.ogg',
  '.opus',
] as const;

export type SupportedAudioExtension = (typeof SUPPORTED_AUDIO_EXTENSIONS)[number];

export type AnimatedArtworkVariantKind = 'square' | 'tall' | 'local';
export type AnimatedArtworkSource = 'apple_music' | 'local';

export interface AnimatedArtworkRecord {
  albumKey: string;
  filePath: string;
  mediaUrl: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  fileSizeBytes: number;
  variant: AnimatedArtworkVariantKind;
  source: AnimatedArtworkSource;
  sourceLabel: string | null;
  updatedAt: number;
}

export interface AppleAnimatedArtworkVariant {
  id: string;
  variant: 'square' | 'tall';
  width: number;
  height: number;
  bandwidth: number;
  codecs: string;
  codecFamily: 'h264' | 'hevc' | 'other';
  playlistUrl: string;
  estimatedBytes: number;
  exactBytes: boolean;
  durationSec: number;
}

export interface AppleAnimatedArtworkCandidate {
  collectionId: number;
  albumName: string;
  artistName: string;
  releaseYear: number | null;
  collectionViewUrl: string;
  artworkDataUrl: string | null;
  variants: AppleAnimatedArtworkVariant[];
}

export interface AnimatedArtworkDownloadProgress {
  albumKey: string;
  percent: number;
  receivedBytes: number;
  totalBytes: number;
  phase: 'fetching' | 'downloading' | 'saving';
}

/**
 * Computes the canonical albumKey matching SQLite `listAlbums` / `getAlbumTracks`
 * so Now Playing and Album Detail always share the exact same animated artwork lookup key.
 */
export function computeTrackAlbumKey(
  track: Pick<TrackRecord, 'embeddedAlbum' | 'relativePath'>,
): string {
  const album = (track.embeddedAlbum ?? '').trim();
  if (album.length > 0) {
    return `album:${album.toLowerCase()}`;
  }
  const rel = (track.relativePath ?? '').replace(/\\/g, '/');
  const slashIdx = rel.indexOf('/');
  if (slashIdx > 0) {
    return `folder:${rel.slice(0, slashIdx).toLowerCase()}`;
  }
  return 'singles:unsorted';
}
