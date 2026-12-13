import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseFile } from 'music-metadata';
import {
  SUPPORTED_AUDIO_EXTENSIONS,
  type LibraryRoot,
  type ScanProgress,
} from '../../shared/types';
import type { LibraryDatabase, UpsertTrackInput } from '../db/database';
import {
  isSubpathOrEqual,
  resolveDirectoryInsideApprovedRoot,
  resolveFileInsideApprovedRoot,
} from '../security/pathGuard';
import {
  detectLyricsModeFromMetadata,
  extractLyricSnippetFromMetadata,
} from './lyricsExtractor';

const SUPPORTED_EXT_SET = new Set<string>(SUPPORTED_AUDIO_EXTENSIONS);
const MAX_ARTWORK_BYTES = 10 * 1024 * 1024; // 10 MiB decode/write guard
const BATCH_SIZE = 50;
const PARSE_CONCURRENCY = 4;

interface DiscoveredFile {
  relativePath: string;
  fullPath: string;
  fileSize: number;
  mtimeMs: number;
  lyricsRelativePath: string | null;
}

function extensionForPictureFormat(format?: string): string {
  const f = (format || '').toLowerCase();
  if (f.includes('png')) return '.png';
  if (f.includes('webp')) return '.webp';
  return '.jpg';
}

function saveArtworkToCache(
  artCacheDir: string,
  data: Uint8Array,
  format?: string,
): string | null {
  if (!data || data.byteLength === 0 || data.byteLength > MAX_ARTWORK_BYTES) {
    return null;
  }
  try {
    if (!fs.existsSync(artCacheDir)) {
      fs.mkdirSync(artCacheDir, { recursive: true });
    }
    const hash = crypto.createHash('sha256').update(data).digest('hex').slice(0, 32);
    const ext = extensionForPictureFormat(format);
    const target = path.join(artCacheDir, `${hash}${ext}`);
    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, data);
    }
    // Also pre-generate a lightweight <=320px JPEG thumbnail for low-RAM Album Grid / Up Next rendering
    const thumbTarget = path.join(artCacheDir, `${hash}_thumb.jpg`);
    if (!fs.existsSync(thumbTarget)) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const electronMod = require('electron') as {
          nativeImage?: {
            createFromBuffer: (buf: Buffer) => {
              isEmpty: () => boolean;
              getSize: () => { width: number; height: number };
              resize: (opts: { width?: number; height?: number; quality?: string }) => {
                toJPEG: (q: number) => Buffer;
              };
              toJPEG: (q: number) => Buffer;
            };
          };
        };
        const nativeImage = electronMod?.nativeImage;
        if (nativeImage) {
          const img = nativeImage.createFromBuffer(Buffer.from(data));
          if (!img.isEmpty()) {
            const { width, height } = img.getSize();
            const resized =
              width > 320 || height > 320
                ? width >= height
                  ? img.resize({ width: 320, quality: 'good' })
                  : img.resize({ height: 320, quality: 'good' })
                : img;
            const jpg = resized.toJPEG(82);
            if (jpg && jpg.byteLength > 0) {
              fs.writeFileSync(thumbTarget, jpg);
            }
          }
        }
      } catch {
        // Non-fatal in non-Electron test environments; protocol falls back cleanly
      }
    }
    return hash;
  } catch {
    // Artwork caching is strictly best-effort and must never mark a valid track corrupt
    return null;
  }
}

function extractTrackAndDiscNumbers(
  parsed: Awaited<ReturnType<typeof parseFile>>,
  relativePath: string,
): { trackNumber: number | null; discNumber: number | null } {
  const rawTrack = parsed.common.trackNumber;
  const rawDisc = parsed.common.discNumber;
  let trackNumber =
    typeof rawTrack === 'number' && Number.isInteger(rawTrack) && rawTrack > 0 && rawTrack < 1000
      ? rawTrack
      : null;
  let discNumber =
    typeof rawDisc === 'number' && Number.isInteger(rawDisc) && rawDisc > 0 && rawDisc < 100
      ? rawDisc
      : null;

  // Fallback to common filename numbering patterns (e.g. "01 - Track.flac", "1-04 Track.mp3")
  if (trackNumber === null) {
    const base = path.basename(relativePath, path.extname(relativePath));
    const discTrackMatch = base.match(/^(\d{1,2})[-.](\d{1,3})\s*[-._\s]/);
    if (discTrackMatch) {
      const parsedDisc = Number.parseInt(discTrackMatch[1], 10);
      const parsedTrack = Number.parseInt(discTrackMatch[2], 10);
      if (discNumber === null && parsedDisc > 0 && parsedDisc < 100) discNumber = parsedDisc;
      if (parsedTrack > 0 && parsedTrack < 1000) trackNumber = parsedTrack;
    } else {
      const leadTrackMatch = base.match(/^(\d{1,3})\s*[-._\s]/);
      if (leadTrackMatch) {
        const parsedTrack = Number.parseInt(leadTrackMatch[1], 10);
        if (parsedTrack > 0 && parsedTrack < 1000) trackNumber = parsedTrack;
      }
    }
  }

  return { trackNumber, discNumber };
}

function summarizeScanError(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as NodeJS.ErrnoException).code;
    const msg = (err as Error).message;
    if (code && msg) return `${code}: ${msg.slice(0, 120)}`;
    if (msg) return msg.slice(0, 140);
  }
  return 'Unreadable or corrupt media file';
}

function findMatchingLrcRelativePath(
  dirEntries: Map<string, string>,
  audioFileName: string,
  relDir: string,
): string | null {
  const baseLower = path.basename(audioFileName, path.extname(audioFileName)).toLowerCase();
  const matchedName = dirEntries.get(`${baseLower}.lrc`);
  if (!matchedName) return null;
  return relDir ? `${relDir}/${matchedName}` : matchedName;
}

/**
 * Iteratively enumerates supported audio files inside a single canonical approved root.
 * Never follows symlinks or Windows junctions/reparse points.
 */
function enumerateRootFiles(
  canonicalRoot: string,
  signal: AbortSignal,
): { files: DiscoveredFile[]; errors: string[] } {
  const files: DiscoveredFile[] = [];
  const errors: string[] = [];

  const realRoot = fs.realpathSync(canonicalRoot);
  const stack: Array<{ absDir: string; relDir: string }> = [{ absDir: realRoot, relDir: '' }];

  while (stack.length > 0) {
    if (signal.aborted) break;
    const current = stack.pop()!;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.absDir, { withFileTypes: true });
    } catch (err: unknown) {
      errors.push(`Unreadable directory (${(err as NodeJS.ErrnoException)?.code || 'ERR'})`);
      continue;
    }

    // Build lowercase filename map in this folder for case-insensitive sibling .lrc matching
    const lrcFilesByLower = new Map<string, string>();
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.lrc')) {
        lrcFilesByLower.set(entry.name.toLowerCase(), entry.name);
      }
    }

    for (const entry of entries) {
      if (signal.aborted) break;
      if (entry.isSymbolicLink()) {
        // ADR-003: Never follow symlinks or junctions
        continue;
      }

      const fullPath = path.join(current.absDir, entry.name);
      const relPath = current.relDir ? `${current.relDir}/${entry.name}` : entry.name;

      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(fullPath);
      } catch (err: unknown) {
        errors.push(`Stat failed (${(err as NodeJS.ErrnoException)?.code || 'ERR'})`);
        continue;
      }

      if (lstat.isSymbolicLink()) {
        continue;
      }

      let realPath: string;
      try {
        realPath = fs.realpathSync(fullPath);
      } catch {
        continue;
      }

      if (!isSubpathOrEqual(realPath, realRoot)) {
        // Hard invariant: never escape approved root
        continue;
      }

      if (lstat.isDirectory()) {
        stack.push({ absDir: realPath, relDir: relPath });
        continue;
      }

      if (!lstat.isFile()) continue;

      const ext = path.extname(entry.name).toLowerCase();
      if (!SUPPORTED_EXT_SET.has(ext)) continue;

      const lyricsRelativePath = findMatchingLrcRelativePath(
        lrcFilesByLower,
        entry.name,
        current.relDir,
      );

      files.push({
        relativePath: relPath,
        fullPath: realPath,
        fileSize: lstat.size,
        mtimeMs: Math.trunc(lstat.mtimeMs),
        lyricsRelativePath,
      });
    }
  }

  return { files, errors };
}

export class LibraryScanner {
  private activeController: AbortController | null = null;
  private lastProgress: ScanProgress;

  constructor(
    private readonly db: LibraryDatabase,
    private readonly onProgress?: (progress: ScanProgress) => void,
  ) {
    this.lastProgress = {
      status: 'idle',
      rootId: null,
      filesSeen: 0,
      filesAdded: 0,
      filesChanged: 0,
      filesRemoved: 0,
      filesSkipped: 0,
      errorsCount: 0,
      libraryRevision: db.getLibraryRevision(),
      message: null,
    };
  }

  getLastProgress(): ScanProgress {
    return { ...this.lastProgress, libraryRevision: this.db.getLibraryRevision() };
  }

  cancel(): boolean {
    if (!this.activeController) return false;
    this.activeController.abort();
    return true;
  }

  private emit(next: ScanProgress): void {
    this.lastProgress = next;
    this.onProgress?.(next);
  }

  async scan(targetRootId?: number): Promise<ScanProgress> {
    if (this.activeController) {
      this.activeController.abort();
    }
    const controller = new AbortController();
    this.activeController = controller;

    const allRoots = this.db.validateRootsOnStartup();
    const rootsToScan: LibraryRoot[] = targetRootId
      ? allRoots.filter((r) => r.id === targetRootId && r.status === 'active')
      : allRoots.filter((r) => r.status === 'active');

    let totalSeen = 0;
    let totalAdded = 0;
    let totalChanged = 0;
    let totalRemoved = 0;
    let totalSkipped = 0;
    let totalErrors = 0;
    let topSkipReason: string | null = null;
    let mutated = false;

    this.emit({
      status: 'scanning',
      rootId: targetRootId ?? null,
      filesSeen: 0,
      filesAdded: 0,
      filesChanged: 0,
      filesRemoved: 0,
      filesSkipped: 0,
      errorsCount: 0,
      libraryRevision: this.db.getLibraryRevision(),
      message: rootsToScan.length === 0 ? 'No active music folders to scan.' : 'Scanning library...',
    });

    try {
      for (const root of rootsToScan) {
        if (controller.signal.aborted) break;

        const startedAt = new Date().toISOString();
        this.db.updateRootScanMeta(root.id, 'scanning');

        const { files, errors } = enumerateRootFiles(root.canonicalPath, controller.signal);
        let rootAdded = 0;
        let rootChanged = 0;
        let rootSkipped = 0;
        let rootErrors = errors.length;
        const errorNotes = [...errors];

        const existingMap = this.db.getTracksMapForRoot(root.id);
        const seenRelativePaths = new Set<string>();
        const toParse: Array<{ file: DiscoveredFile; isNew: boolean }> = [];
        const toRefreshLyricsMode: Array<{ trackId: number; file: DiscoveredFile }> = [];

        for (const file of files) {
          seenRelativePaths.add(file.relativePath);
          const cached = existingMap.get(file.relativePath);
          if (cached && cached.fileSize === file.fileSize && cached.mtimeMs === file.mtimeMs) {
            if (cached.lyricsRelativePath !== file.lyricsRelativePath) {
              this.db.updateLyricsPath(
                cached.id,
                file.lyricsRelativePath,
                file.lyricsRelativePath ? 'synced' : undefined,
              );
              mutated = true;
            }
            if (
              (cached.lyricsMode === 'unknown' || !cached.metadataV8Done) &&
              cached.availabilityStatus === 'available'
            ) {
              toRefreshLyricsMode.push({ trackId: cached.id, file });
            }
            rootSkipped += 1;
            totalSkipped += 1;
          } else {
            toParse.push({ file, isNew: !cached });
          }
        }

        totalSeen += files.length;

        // Parse new/changed tracks with bounded concurrency and persist in bounded transactions
        let cursor = 0;
        const pendingBatch: UpsertTrackInput[] = [];
        const flushBatch = () => {
          if (pendingBatch.length === 0) return;
          const batch = pendingBatch.splice(0, pendingBatch.length);
          this.db.upsertTracksBatch(batch);
          mutated = true;
        };

        const workers = Array.from({ length: Math.min(PARSE_CONCURRENCY, Math.max(1, toParse.length)) }, async () => {
          while (cursor < toParse.length) {
            if (controller.signal.aborted) return;
            const job = toParse[cursor++];
            const now = new Date().toISOString();

            try {
              // Revalidate canonical containment right before opening file
              const safePath = resolveFileInsideApprovedRoot(root.canonicalPath, job.file.relativePath);
              const parsed = await parseFile(safePath, {
                duration: true,
                skipCovers: false,
              });

              const hasValidAudioStream = Boolean(
                parsed.format.container ||
                  parsed.format.codec ||
                  (typeof parsed.format.duration === 'number' && parsed.format.duration > 0),
              );
              if (!hasValidAudioStream) {
                throw new Error('Unrecognized or corrupt audio container');
              }

              const picture = parsed.common.picture?.[0];
              const artworkHash = picture
                ? saveArtworkToCache(this.db.getArtCacheDir(), picture.data, picture.format)
                : null;

              const durationMs =
                typeof parsed.format.duration === 'number' && Number.isFinite(parsed.format.duration)
                  ? Math.round(parsed.format.duration * 1000)
                  : null;

              const lyricsMode = detectLyricsModeFromMetadata(
                parsed,
                Boolean(job.file.lyricsRelativePath),
              );
              const lyricSnippet = extractLyricSnippetFromMetadata(
                parsed,
                root.canonicalPath,
                job.file.lyricsRelativePath,
              );
              const embeddedComposer =
                parsed.common.composers
                  ?.map((c) => c.trim())
                  .filter(Boolean)
                  .join(', ')
                  .slice(0, 160) || null;
              const embeddedAlbumArtist = parsed.common.albumArtist?.trim() || null;
              const embeddedBpm =
                typeof parsed.common.bpm === 'number' &&
                Number.isFinite(parsed.common.bpm) &&
                parsed.common.bpm > 20 &&
                parsed.common.bpm < 320
                  ? Math.round(parsed.common.bpm * 10) / 10
                  : null;
              const audioCodec = parsed.format.codec?.trim() || null;
              const { trackNumber, discNumber } = extractTrackAndDiscNumbers(
                parsed,
                job.file.relativePath,
              );

              pendingBatch.push({
                rootId: root.id,
                relativePath: job.file.relativePath,
                fileSize: job.file.fileSize,
                mtimeMs: job.file.mtimeMs,
                durationMs,
                embeddedTitle: parsed.common.title?.trim() || null,
                embeddedArtist: parsed.common.artist?.trim() || null,
                embeddedAlbum: parsed.common.album?.trim() || null,
                embeddedGenre: parsed.common.genres?.[0]?.trim() || null,
                embeddedYear: typeof parsed.common.year === 'number' ? parsed.common.year : null,
                embeddedComposer,
                embeddedAlbumArtist,
                embeddedBpm,
                lyricSnippet,
                audioCodec,
                metadataV8Done: 1,
                trackNumber,
                discNumber,
                artworkHash,
                lyricsRelativePath: job.file.lyricsRelativePath,
                lyricsMode,
                availabilityStatus: 'available',
                lastIndexedAt: now,
              });

              if (job.isNew) {
                rootAdded += 1;
                totalAdded += 1;
              } else {
                rootChanged += 1;
                totalChanged += 1;
              }
            } catch (err: unknown) {
              rootErrors += 1;
              totalErrors += 1;
              const reason = summarizeScanError(err);
              if (!topSkipReason) topSkipReason = reason;
              errorNotes.push(reason);
              pendingBatch.push({
                rootId: root.id,
                relativePath: job.file.relativePath,
                fileSize: job.file.fileSize,
                mtimeMs: job.file.mtimeMs,
                durationMs: null,
                embeddedTitle: null,
                embeddedArtist: null,
                embeddedAlbum: null,
                embeddedGenre: null,
                embeddedYear: null,
                artworkHash: null,
                lyricsRelativePath: job.file.lyricsRelativePath,
                availabilityStatus: 'corrupt',
                lastIndexedAt: now,
              });
            }

            if (pendingBatch.length >= BATCH_SIZE) {
              flushBatch();
              this.emit({
                status: 'scanning',
                rootId: root.id,
                filesSeen: totalSeen,
                filesAdded: totalAdded,
                filesChanged: totalChanged,
                filesRemoved: totalRemoved,
                filesSkipped: totalSkipped,
                errorsCount: totalErrors,
                libraryRevision: this.db.getLibraryRevision(),
                message: `Indexed ${totalAdded + totalChanged + totalSkipped}/${totalSeen} files...`,
              });
            }
          }
        });

        await Promise.all(workers);
        flushBatch();

        // Refresh embedded lyrics_mode + v8 rich read-only metadata (composer, album_artist, bpm, lyric_snippet, codec)
        if (toRefreshLyricsMode.length > 0 && !controller.signal.aborted) {
          let refreshCursor = 0;
          const refreshWorkers = Array.from(
            { length: Math.min(PARSE_CONCURRENCY, toRefreshLyricsMode.length) },
            async () => {
              while (refreshCursor < toRefreshLyricsMode.length) {
                if (controller.signal.aborted) return;
                const item = toRefreshLyricsMode[refreshCursor++];
                try {
                  const safePath = resolveFileInsideApprovedRoot(
                    root.canonicalPath,
                    item.file.relativePath,
                  );
                  const parsed = await parseFile(safePath, {
                    duration: false,
                    skipCovers: true,
                  });
                  const mode = detectLyricsModeFromMetadata(
                    parsed,
                    Boolean(item.file.lyricsRelativePath),
                  );
                  const lyricSnippet = extractLyricSnippetFromMetadata(
                    parsed,
                    root.canonicalPath,
                    item.file.lyricsRelativePath,
                  );
                  const embeddedComposer =
                    parsed.common.composers
                      ?.map((c) => c.trim())
                      .filter(Boolean)
                      .join(', ')
                      .slice(0, 160) || null;
                  const embeddedAlbumArtist = parsed.common.albumArtist?.trim() || null;
                  const embeddedBpm =
                    typeof parsed.common.bpm === 'number' &&
                    Number.isFinite(parsed.common.bpm) &&
                    parsed.common.bpm > 20 &&
                    parsed.common.bpm < 320
                      ? Math.round(parsed.common.bpm * 10) / 10
                      : null;
                  const audioCodec = parsed.format.codec?.trim() || null;
                  const { trackNumber, discNumber } = extractTrackAndDiscNumbers(
                    parsed,
                    item.file.relativePath,
                  );
                  this.db.updateTrackRichMetadata(item.trackId, {
                    lyricsMode: mode,
                    embeddedComposer,
                    embeddedAlbumArtist,
                    embeddedBpm,
                    lyricSnippet,
                    audioCodec,
                    trackNumber,
                    discNumber,
                  });
                  mutated = true;
                } catch {
                  this.db.updateLyricsMode(item.trackId, item.file.lyricsRelativePath ? 'synced' : 'none');
                }
              }
            },
          );
          await Promise.all(refreshWorkers);
        }

        // Only reconcile deletions after a complete, uncancelled scan of this root
        let rootRemoved = 0;
        if (!controller.signal.aborted) {
          rootRemoved = this.db.reconcileRemovedTracksForRoot(root.id, seenRelativePaths);
          if (rootRemoved > 0) {
            totalRemoved += rootRemoved;
            mutated = true;
          }
        }

        if (errors.length > 0 && !topSkipReason) {
          topSkipReason = errors[0];
        }
        const completedAt = new Date().toISOString();
        const runStatus = controller.signal.aborted ? 'cancelled' : 'completed';
        this.db.updateRootScanMeta(root.id, runStatus, controller.signal.aborted ? undefined : completedAt);
        this.db.recordScanRun({
          rootId: root.id,
          startedAt,
          completedAt,
          status: runStatus,
          filesSeen: files.length,
          filesAdded: rootAdded,
          filesChanged: rootChanged,
          filesRemoved: rootRemoved,
          filesSkipped: rootSkipped,
          errorsCount: rootErrors,
          errorSummary: errorNotes.length > 0 ? errorNotes.slice(0, 10).join('; ') : null,
        });
      }

      if (mutated) {
        this.db.bumpLibraryRevision();
      }

      const finalStatus = controller.signal.aborted ? 'cancelled' : 'completed';
      const finalProgress: ScanProgress = {
        status: finalStatus,
        rootId: targetRootId ?? null,
        filesSeen: totalSeen,
        filesAdded: totalAdded,
        filesChanged: totalChanged,
        filesRemoved: totalRemoved,
        filesSkipped: totalSkipped,
        errorsCount: totalErrors,
        libraryRevision: this.db.getLibraryRevision(),
        topSkipReason,
        message:
          finalStatus === 'cancelled'
            ? 'Scan cancelled.'
            : `Scan complete: ${totalSeen} files (${totalAdded} added, ${totalChanged} updated, ${totalRemoved} removed).`,
      };
      this.emit(finalProgress);
      return finalProgress;
    } catch (err: unknown) {
      const errReason = summarizeScanError(err);
      const errProgress: ScanProgress = {
        status: 'error',
        rootId: targetRootId ?? null,
        filesSeen: totalSeen,
        filesAdded: totalAdded,
        filesChanged: totalChanged,
        filesRemoved: totalRemoved,
        filesSkipped: totalSkipped,
        errorsCount: totalErrors + 1,
        libraryRevision: this.db.getLibraryRevision(),
        topSkipReason: errReason,
        message: 'Library scan encountered an unexpected error.',
      };
      this.emit(errProgress);
      return errProgress;
    } finally {
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }

  /**
   * Incrementally indexes or updates a single audio file inside an approved root.
   * Revalidates strict canonical containment and rejects symlinks/junctions via pathGuard.
   */
  async indexSingleFile(
    root: LibraryRoot,
    relativePath: string,
  ): Promise<'added' | 'changed' | 'skipped' | 'rejected'> {
    const normalizedRel = relativePath.replace(/\\/g, '/');
    const ext = path.extname(normalizedRel).toLowerCase();
    if (!SUPPORTED_EXT_SET.has(ext)) {
      return 'rejected';
    }

    let safePath: string;
    let stat: fs.Stats;
    try {
      safePath = resolveFileInsideApprovedRoot(root.canonicalPath, normalizedRel);
      stat = fs.lstatSync(safePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return 'rejected';
      }
    } catch {
      return 'rejected';
    }

    const fileSize = stat.size;
    const mtimeMs = Math.trunc(stat.mtimeMs);
    const lastSlash = normalizedRel.lastIndexOf('/');
    const relDir = lastSlash >= 0 ? normalizedRel.slice(0, lastSlash) : '';
    const fileName = lastSlash >= 0 ? normalizedRel.slice(lastSlash + 1) : normalizedRel;
    const lyricsRelativePath = this.findSiblingLrc(root.canonicalPath, relDir, fileName);

    const existing = this.db.getTrackByRelativePath(root.id, normalizedRel);
    if (existing && existing.fileSize === fileSize && existing.mtimeMs === mtimeMs) {
      if (existing.lyricsRelativePath !== lyricsRelativePath) {
        this.db.updateLyricsPath(existing.id, lyricsRelativePath);
        return 'changed';
      }
      return 'skipped';
    }

    const now = new Date().toISOString();
    try {
      const parsed = await parseFile(safePath, {
        duration: true,
        skipCovers: false,
      });

      const hasValidAudioStream = Boolean(
        parsed.format.container ||
          parsed.format.codec ||
          (typeof parsed.format.duration === 'number' && parsed.format.duration > 0),
      );
      if (!hasValidAudioStream) {
        throw new Error('Unrecognized or corrupt audio container');
      }

      const picture = parsed.common.picture?.[0];
      const artworkHash = picture
        ? saveArtworkToCache(this.db.getArtCacheDir(), picture.data, picture.format)
        : null;

      const durationMs =
        typeof parsed.format.duration === 'number' && Number.isFinite(parsed.format.duration)
          ? Math.round(parsed.format.duration * 1000)
          : null;

      const lyricsMode = detectLyricsModeFromMetadata(parsed, Boolean(lyricsRelativePath));
      const lyricSnippet = extractLyricSnippetFromMetadata(
        parsed,
        root.canonicalPath,
        lyricsRelativePath,
      );
      const embeddedComposer =
        parsed.common.composers
          ?.map((c) => c.trim())
          .filter(Boolean)
          .join(', ')
          .slice(0, 160) || null;
      const embeddedAlbumArtist = parsed.common.albumArtist?.trim() || null;
      const embeddedBpm =
        typeof parsed.common.bpm === 'number' &&
        Number.isFinite(parsed.common.bpm) &&
        parsed.common.bpm > 20 &&
        parsed.common.bpm < 320
          ? Math.round(parsed.common.bpm * 10) / 10
          : null;
      const audioCodec = parsed.format.codec?.trim() || null;
      const { trackNumber, discNumber } = extractTrackAndDiscNumbers(parsed, normalizedRel);

      this.db.upsertTracksBatch([
        {
          rootId: root.id,
          relativePath: normalizedRel,
          fileSize,
          mtimeMs,
          durationMs,
          embeddedTitle: parsed.common.title?.trim() || null,
          embeddedArtist: parsed.common.artist?.trim() || null,
          embeddedAlbum: parsed.common.album?.trim() || null,
          embeddedGenre: parsed.common.genres?.[0]?.trim() || null,
          embeddedYear: typeof parsed.common.year === 'number' ? parsed.common.year : null,
          embeddedComposer,
          embeddedAlbumArtist,
          embeddedBpm,
          lyricSnippet,
          audioCodec,
          metadataV8Done: 1,
          trackNumber,
          discNumber,
          artworkHash,
          lyricsRelativePath,
          lyricsMode,
          availabilityStatus: 'available',
          lastIndexedAt: now,
        },
      ]);
      return existing ? 'changed' : 'added';
    } catch {
      this.db.upsertTracksBatch([
        {
          rootId: root.id,
          relativePath: normalizedRel,
          fileSize,
          mtimeMs,
          durationMs: null,
          embeddedTitle: null,
          embeddedArtist: null,
          embeddedAlbum: null,
          embeddedGenre: null,
          embeddedYear: null,
          artworkHash: null,
          lyricsRelativePath,
          availabilityStatus: 'corrupt',
          lastIndexedAt: now,
        },
      ]);
      return existing ? 'changed' : 'added';
    }
  }

  /**
   * Re-checks sibling .lrc links for all indexed tracks in a single approved directory
   * (e.g., when a .lrc file is added, modified, or deleted by the user).
   */
  syncLrcForDirectory(root: LibraryRoot, relDir: string): number {
    let lrcFilesByLower = new Map<string, string>();
    try {
      const safeDir = resolveDirectoryInsideApprovedRoot(root.canonicalPath, relDir);
      const entries = fs.readdirSync(safeDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.lrc')) {
          lrcFilesByLower.set(entry.name.toLowerCase(), entry.name);
        }
      }
    } catch {
      // Directory may have been removed or is unreadable/symlink; clear links if needed
      lrcFilesByLower = new Map<string, string>();
    }

    const tracksInDir = this.db.getTracksInRelativeDir(root.id, relDir);
    let updated = 0;
    for (const track of tracksInDir) {
      const slash = track.relativePath.lastIndexOf('/');
      const audioName = slash >= 0 ? track.relativePath.slice(slash + 1) : track.relativePath;
      const nextLrc = findMatchingLrcRelativePath(lrcFilesByLower, audioName, relDir);
      if (track.lyricsRelativePath !== nextLrc) {
        this.db.updateLyricsPath(track.id, nextLrc, nextLrc ? 'synced' : undefined);
        updated += 1;
      }
    }
    return updated;
  }

  /**
   * Recursively indexes all audio files inside a newly added subdirectory of an approved root.
   */
  async indexSubdirectory(
    root: LibraryRoot,
    relDir: string,
  ): Promise<{ added: number; changed: number }> {
    let safeDir: string;
    try {
      safeDir = resolveDirectoryInsideApprovedRoot(root.canonicalPath, relDir);
    } catch {
      return { added: 0, changed: 0 };
    }

    const controller = new AbortController();
    const { files } = enumerateRootFiles(safeDir, controller.signal);
    const normalizedDir = relDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    let added = 0;
    let changed = 0;
    for (const f of files) {
      const fullRel = normalizedDir ? `${normalizedDir}/${f.relativePath}` : f.relativePath;
      const res = await this.indexSingleFile(root, fullRel);
      if (res === 'added') added += 1;
      else if (res === 'changed') changed += 1;
    }
    return { added, changed };
  }

  removeSingleFile(rootId: number, relativePath: string): boolean {
    return this.db.deleteTrackByRelativePath(rootId, relativePath.replace(/\\/g, '/'));
  }

  removeDirectory(rootId: number, relativeDir: string): number {
    return this.db.deleteTracksUnderRelativeDir(rootId, relativeDir.replace(/\\/g, '/'));
  }

  private findSiblingLrc(canonicalRoot: string, relDir: string, audioFileName: string): string | null {
    try {
      const safeDir = resolveDirectoryInsideApprovedRoot(canonicalRoot, relDir);
      const entries = fs.readdirSync(safeDir, { withFileTypes: true });
      const lrcMap = new Map<string, string>();
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.lrc')) {
          lrcMap.set(entry.name.toLowerCase(), entry.name);
        }
      }
      return findMatchingLrcRelativePath(lrcMap, audioFileName, relDir);
    } catch {
      return null;
    }
  }
}
