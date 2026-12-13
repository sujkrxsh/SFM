import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BlockBankSummary,
  CuratedBlockRecord,
  CuratedBlockStatus,
  DirectorTrackPlanItem,
  SessionTrackFeedback,
} from '../../shared/director';
import { CURATED_BANK_TARGET_COUNT } from '../../shared/director';
import {
  scoreReadyBlockForShift,
  type ExistingBankBlockShape,
} from '../director/blockBankRules';
import { verifyAndRepairPlanScripts } from '../director/fmTransitions';
import {
  isUnsupportedChromiumCodec,
  type AddRootsResult,
  type AlbumSummary,
  type AnimatedArtworkRecord,
  type AnimatedArtworkSource,
  type AnimatedArtworkVariantKind,
  type ArtistSearchMatch,
  type LibraryRoot,
  type LyricsMode,
  type RootStatus,
  type TrackAvailability,
  type TrackIntroAnalysis,
  type TrackRecord,
} from '../../shared/types';
import {
  canonicalizeDirectoryRoot,
  deduplicateApprovedRoots,
  type RootCandidateCheck,
} from '../security/pathGuard';
import { applyMigrations } from './migrations';

interface RootRow {
  id: number;
  canonical_path: string;
  display_name: string;
  status: RootStatus;
  created_at: string;
  last_scanned_at: string | null;
  scan_status: string;
}

interface TrackRow {
  id: number;
  root_id: number;
  relative_path: string;
  file_size: number;
  mtime_ms: number;
  duration_ms: number | null;
  embedded_title: string | null;
  embedded_artist: string | null;
  embedded_album: string | null;
  embedded_genre: string | null;
  embedded_year: number | null;
  embedded_composer?: string | null;
  embedded_album_artist?: string | null;
  embedded_bpm?: number | null;
  lyric_snippet?: string | null;
  audio_codec?: string | null;
  play_count?: number;
  last_played_at?: string | null;
  metadata_v8_done?: number;
  track_number?: number | null;
  disc_number?: number | null;
  artwork_hash: string | null;
  lyrics_relative_path: string | null;
  lyrics_mode?: string;
  availability_status: TrackAvailability;
  last_indexed_at: string;
}

export interface UpsertTrackInput {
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
  metadataV8Done?: number;
  trackNumber?: number | null;
  discNumber?: number | null;
  artworkHash: string | null;
  lyricsRelativePath: string | null;
  lyricsMode?: LyricsMode;
  availabilityStatus: TrackAvailability;
  lastIndexedAt: string;
}

export interface TrackWithRoot {
  track: TrackRecord;
  root: LibraryRoot;
}

function mapRootRow(row: RootRow): LibraryRoot {
  return {
    id: row.id,
    canonicalPath: row.canonical_path,
    displayName: row.display_name,
    status: row.status,
    createdAt: row.created_at,
    lastScannedAt: row.last_scanned_at,
    scanStatus: row.scan_status,
  };
}

function normalizeLyricsMode(raw: string | undefined, hasExternalLrc: boolean): LyricsMode {
  if (hasExternalLrc) return 'synced';
  if (raw === 'synced' || raw === 'unsynced' || raw === 'none') return raw;
  return 'none';
}

function mapTrackRow(row: TrackRow): TrackRecord {
  const filenameBase = path.basename(row.relative_path, path.extname(row.relative_path));
  const titleIsFallback = !row.embedded_title || row.embedded_title.trim().length === 0;
  const lyricsMode = normalizeLyricsMode(row.lyrics_mode, Boolean(row.lyrics_relative_path));
  return {
    id: row.id,
    rootId: row.root_id,
    relativePath: row.relative_path,
    fileSize: row.file_size,
    mtimeMs: row.mtime_ms,
    durationMs: row.duration_ms,
    embeddedTitle: row.embedded_title,
    embeddedArtist: row.embedded_artist,
    embeddedAlbum: row.embedded_album,
    embeddedGenre: row.embedded_genre,
    embeddedYear: row.embedded_year,
    embeddedComposer: row.embedded_composer ?? null,
    embeddedAlbumArtist: row.embedded_album_artist ?? null,
    embeddedBpm: row.embedded_bpm ?? null,
    lyricSnippet: row.lyric_snippet ?? null,
    audioCodec: row.audio_codec ?? null,
    unsupportedCodec: isUnsupportedChromiumCodec(row.audio_codec),
    playCount: row.play_count ?? 0,
    lastPlayedAt: row.last_played_at ?? null,
    trackNumber: row.track_number ?? null,
    discNumber: row.disc_number ?? null,
    displayTitle: titleIsFallback ? filenameBase : row.embedded_title!.trim(),
    displayArtist: row.embedded_artist?.trim() || 'Unknown Artist',
    displayAlbum: row.embedded_album?.trim() || 'Unknown Album',
    titleIsFallback,
    artworkHash: row.artwork_hash,
    lyricsRelativePath: row.lyrics_relative_path,
    lyricsMode,
    hasLyrics: lyricsMode !== 'none' || Boolean(row.lyrics_relative_path),
    availabilityStatus: row.availability_status,
    lastIndexedAt: row.last_indexed_at,
    audioUrl: `sfm-media://track/${row.id}`,
    artworkUrl: row.artwork_hash ? `sfm-media://art/${row.artwork_hash}` : null,
    thumbnailUrl: row.artwork_hash ? `sfm-media://art-thumb/${row.artwork_hash}` : null,
  };
}

export function buildAnimatedArtworkSafeKey(albumKey: string): string {
  return crypto.createHash('sha256').update(albumKey.trim().toLowerCase()).digest('hex').slice(0, 24);
}

interface AnimatedArtworkRow {
  album_key: string;
  file_path: string;
  mime_type: string;
  width: number | null;
  height: number | null;
  file_size_bytes: number;
  variant: AnimatedArtworkVariantKind;
  source: AnimatedArtworkSource;
  source_label: string | null;
  updated_at: number;
}

function mapAnimatedArtworkRow(row: AnimatedArtworkRow): AnimatedArtworkRecord {
  const safeKey = path.basename(row.file_path, path.extname(row.file_path));
  return {
    albumKey: row.album_key,
    filePath: row.file_path,
    mediaUrl: `sfm-media://animated-art/${safeKey}?v=${row.updated_at}`,
    mimeType: row.mime_type,
    width: row.width,
    height: row.height,
    fileSizeBytes: row.file_size_bytes,
    variant: row.variant,
    source: row.source,
    sourceLabel: row.source_label,
    updatedAt: row.updated_at,
  };
}

export class LibraryDatabase {
  private readonly db: Database.Database;
  private readonly artCacheDir: string;
  public readonly journalMode: string;

  constructor(dbPath: string, artCacheDir: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(artCacheDir, { recursive: true });
    this.artCacheDir = artCacheDir;

    this.db = new Database(dbPath);
    this.db.pragma('foreign_keys = ON');
    const mode = this.db.pragma('journal_mode = WAL', { simple: true });
    this.journalMode = typeof mode === 'string' ? mode : String(mode);
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 5000');

    applyMigrations(this.db);
  }

  getArtCacheDir(): string {
    return this.artCacheDir;
  }

  getAppState(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM app_state WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setAppState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO app_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date().toISOString());
  }

  getLibraryRevision(): number {
    const val = this.getAppState('library_revision');
    return val ? Number.parseInt(val, 10) || 1 : 1;
  }

  bumpLibraryRevision(): number {
    const next = this.getLibraryRevision() + 1;
    this.setAppState('library_revision', String(next));
    return next;
  }

  listRoots(): LibraryRoot[] {
    const rows = this.db
      .prepare('SELECT * FROM library_roots ORDER BY id ASC')
      .all() as RootRow[];
    return rows.map(mapRootRow);
  }

  getRootById(rootId: number): LibraryRoot | null {
    const row = this.db
      .prepare('SELECT * FROM library_roots WHERE id = ?')
      .get(rootId) as RootRow | undefined;
    return row ? mapRootRow(row) : null;
  }

  addApprovedRoots(rawPaths: string[]): AddRootsResult {
    const canonicalCandidates: RootCandidateCheck[] = [];
    for (const raw of rawPaths) {
      canonicalCandidates.push(canonicalizeDirectoryRoot(raw));
    }

    const existing = this.listRoots();
    const dedup = deduplicateApprovedRoots(existing, canonicalCandidates);

    const added: LibraryRoot[] = [];
    const now = new Date().toISOString();

    const tx = this.db.transaction(() => {
      if (dedup.childRootIdsToMerge.length > 0) {
        const delStmt = this.db.prepare('DELETE FROM library_roots WHERE id = ?');
        for (const childId of dedup.childRootIdsToMerge) {
          delStmt.run(childId);
        }
      }

      const insStmt = this.db.prepare(
        `INSERT INTO library_roots (canonical_path, display_name, status, created_at, scan_status)
         VALUES (?, ?, 'active', ?, 'idle')`,
      );
      for (const item of dedup.toInsert) {
        const info = insStmt.run(item.canonicalPath, item.displayName, now);
        const inserted = this.getRootById(Number(info.lastInsertRowid));
        if (inserted) added.push(inserted);
      }

      if (added.length > 0 || dedup.childRootIdsToMerge.length > 0) {
        this.bumpLibraryRevision();
      }
    });

    tx();

    return {
      added,
      deduplicatedPaths: dedup.deduplicatedPaths,
      mergedChildRootIds: dedup.childRootIdsToMerge,
      roots: this.listRoots(),
      libraryRevision: this.getLibraryRevision(),
    };
  }

  removeRoot(rootId: number): { roots: LibraryRoot[]; libraryRevision: number } {
    const tx = this.db.transaction(() => {
      const info = this.db.prepare('DELETE FROM library_roots WHERE id = ?').run(rootId);
      if (info.changes > 0) {
        this.bumpLibraryRevision();
      }
    });
    tx();
    return {
      roots: this.listRoots(),
      libraryRevision: this.getLibraryRevision(),
    };
  }

  relocateRoot(rootId: number, newRawPath: string): { root: LibraryRoot | null; libraryRevision: number } {
    const existing = this.getRootById(rootId);
    if (!existing) {
      return { root: null, libraryRevision: this.getLibraryRevision() };
    }
    const checked = canonicalizeDirectoryRoot(newRawPath);
    const otherRoots = this.listRoots().filter((r) => r.id !== rootId);
    const dedup = deduplicateApprovedRoots(otherRoots, [checked]);

    if (dedup.toInsert.length === 0) {
      throw new Error('Selected folder is already covered by another approved root');
    }

    const tx = this.db.transaction(() => {
      if (dedup.childRootIdsToMerge.length > 0) {
        const delStmt = this.db.prepare('DELETE FROM library_roots WHERE id = ?');
        for (const childId of dedup.childRootIdsToMerge) {
          delStmt.run(childId);
        }
      }
      this.db
        .prepare(
          `UPDATE library_roots
           SET canonical_path = ?, display_name = ?, status = 'active', scan_status = 'idle'
           WHERE id = ?`,
        )
        .run(checked.canonicalPath, checked.displayName, rootId);
      this.bumpLibraryRevision();
    });
    tx();

    return {
      root: this.getRootById(rootId),
      libraryRevision: this.getLibraryRevision(),
    };
  }

  validateRootsOnStartup(): LibraryRoot[] {
    const roots = this.listRoots();
    const updateStmt = this.db.prepare('UPDATE library_roots SET status = ? WHERE id = ?');

    const tx = this.db.transaction(() => {
      for (const root of roots) {
        let nextStatus: RootStatus = 'active';
        try {
          const st = fs.lstatSync(root.canonicalPath);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            nextStatus = 'unreadable';
          } else {
            fs.accessSync(root.canonicalPath, fs.constants.R_OK);
          }
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException)?.code;
          nextStatus = code === 'ENOENT' ? 'missing' : 'unreadable';
        }
        if (nextStatus !== root.status) {
          updateStmt.run(nextStatus, root.id);
        }
      }
    });
    tx();

    return this.listRoots();
  }

  updateRootScanMeta(rootId: number, scanStatus: string, lastScannedAt?: string): void {
    if (lastScannedAt) {
      this.db
        .prepare('UPDATE library_roots SET scan_status = ?, last_scanned_at = ? WHERE id = ?')
        .run(scanStatus, lastScannedAt, rootId);
    } else {
      this.db
        .prepare('UPDATE library_roots SET scan_status = ? WHERE id = ?')
        .run(scanStatus, rootId);
    }
  }

  getTracksMapForRoot(
    rootId: number,
  ): Map<
    string,
    {
      id: number;
      fileSize: number;
      mtimeMs: number;
      lyricsRelativePath: string | null;
      lyricsMode: LyricsMode | 'unknown';
      availabilityStatus: TrackAvailability;
      metadataV8Done: boolean;
    }
  > {
    const rows = this.db
      .prepare(
        `SELECT id, relative_path, file_size, mtime_ms, lyrics_relative_path, lyrics_mode, availability_status, metadata_v8_done
         FROM tracks WHERE root_id = ?`,
      )
      .all(rootId) as Array<{
      id: number;
      relative_path: string;
      file_size: number;
      mtime_ms: number;
      lyrics_relative_path: string | null;
      lyrics_mode: string;
      availability_status: TrackAvailability;
      metadata_v8_done?: number;
    }>;

    const map = new Map<
      string,
      {
        id: number;
        fileSize: number;
        mtimeMs: number;
        lyricsRelativePath: string | null;
        lyricsMode: LyricsMode | 'unknown';
        availabilityStatus: TrackAvailability;
        metadataV8Done: boolean;
      }
    >();
    for (const r of rows) {
      const mode: LyricsMode | 'unknown' =
        r.lyrics_mode === 'synced' || r.lyrics_mode === 'unsynced' || r.lyrics_mode === 'none'
          ? r.lyrics_mode
          : 'unknown';
      map.set(r.relative_path, {
        id: r.id,
        fileSize: r.file_size,
        mtimeMs: r.mtime_ms,
        lyricsRelativePath: r.lyrics_relative_path,
        lyricsMode: mode,
        availabilityStatus: r.availability_status,
        metadataV8Done: r.metadata_v8_done === 1,
      });
    }
    return map;
  }

  upsertTracksBatch(items: UpsertTrackInput[]): void {
    if (items.length === 0) return;

    const stmt = this.db.prepare(`
      INSERT INTO tracks (
        root_id, relative_path, file_size, mtime_ms, duration_ms,
        embedded_title, embedded_artist, embedded_album, embedded_genre, embedded_year,
        embedded_composer, embedded_album_artist, embedded_bpm, lyric_snippet, audio_codec, metadata_v8_done,
        track_number, disc_number,
        artwork_hash, lyrics_relative_path, lyrics_mode, availability_status, last_indexed_at
      ) VALUES (
        @rootId, @relativePath, @fileSize, @mtimeMs, @durationMs,
        @embeddedTitle, @embeddedArtist, @embeddedAlbum, @embeddedGenre, @embeddedYear,
        @embeddedComposer, @embeddedAlbumArtist, @embeddedBpm, @lyricSnippet, @audioCodec, @metadataV8Done,
        @trackNumber, @discNumber,
        @artworkHash, @lyricsRelativePath, @lyricsMode, @availabilityStatus, @lastIndexedAt
      )
      ON CONFLICT(root_id, relative_path) DO UPDATE SET
        file_size = excluded.file_size,
        mtime_ms = excluded.mtime_ms,
        duration_ms = excluded.duration_ms,
        embedded_title = excluded.embedded_title,
        embedded_artist = excluded.embedded_artist,
        embedded_album = excluded.embedded_album,
        embedded_genre = excluded.embedded_genre,
        embedded_year = excluded.embedded_year,
        embedded_composer = excluded.embedded_composer,
        embedded_album_artist = excluded.embedded_album_artist,
        embedded_bpm = excluded.embedded_bpm,
        lyric_snippet = excluded.lyric_snippet,
        audio_codec = excluded.audio_codec,
        metadata_v8_done = excluded.metadata_v8_done,
        track_number = excluded.track_number,
        disc_number = excluded.disc_number,
        artwork_hash = excluded.artwork_hash,
        lyrics_relative_path = excluded.lyrics_relative_path,
        lyrics_mode = excluded.lyrics_mode,
        availability_status = excluded.availability_status,
        last_indexed_at = excluded.last_indexed_at
    `);

    const tx = this.db.transaction((batch: UpsertTrackInput[]) => {
      for (const item of batch) {
        stmt.run({
          ...item,
          embeddedComposer: item.embeddedComposer ?? null,
          embeddedAlbumArtist: item.embeddedAlbumArtist ?? null,
          embeddedBpm: item.embeddedBpm ?? null,
          lyricSnippet: item.lyricSnippet ?? null,
          audioCodec: item.audioCodec ?? null,
          metadataV8Done: item.metadataV8Done ?? 1,
          trackNumber: item.trackNumber ?? null,
          discNumber: item.discNumber ?? null,
          lyricsMode: item.lyricsMode ?? (item.lyricsRelativePath ? 'synced' : 'none'),
        });
      }
    });
    tx(items);
  }

  updateLyricsPath(
    trackId: number,
    lyricsRelativePath: string | null,
    lyricsMode?: LyricsMode,
  ): void {
    if (lyricsMode !== undefined) {
      this.db
        .prepare(
          'UPDATE tracks SET lyrics_relative_path = ?, lyrics_mode = ?, last_indexed_at = ? WHERE id = ?',
        )
        .run(lyricsRelativePath, lyricsMode, new Date().toISOString(), trackId);
    } else {
      this.db
        .prepare('UPDATE tracks SET lyrics_relative_path = ?, last_indexed_at = ? WHERE id = ?')
        .run(lyricsRelativePath, new Date().toISOString(), trackId);
    }
  }

  updateLyricsMode(trackId: number, lyricsMode: LyricsMode): void {
    this.db
      .prepare('UPDATE tracks SET lyrics_mode = ?, last_indexed_at = ? WHERE id = ?')
      .run(lyricsMode, new Date().toISOString(), trackId);
  }

  updateTrackRichMetadata(
    trackId: number,
    meta: {
      lyricsMode: LyricsMode;
      embeddedComposer: string | null;
      embeddedAlbumArtist: string | null;
      embeddedBpm: number | null;
      lyricSnippet: string | null;
      audioCodec: string | null;
      trackNumber: number | null;
      discNumber: number | null;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE tracks
         SET lyrics_mode = ?,
             embedded_composer = ?,
             embedded_album_artist = ?,
             embedded_bpm = ?,
             lyric_snippet = ?,
             audio_codec = ?,
             track_number = COALESCE(track_number, ?),
             disc_number = COALESCE(disc_number, ?),
             metadata_v8_done = 1,
             last_indexed_at = ?
         WHERE id = ?`,
      )
      .run(
        meta.lyricsMode,
        meta.embeddedComposer,
        meta.embeddedAlbumArtist,
        meta.embeddedBpm,
        meta.lyricSnippet,
        meta.audioCodec,
        meta.trackNumber,
        meta.discNumber,
        new Date().toISOString(),
        trackId,
      );
  }

  getTrackByRelativePath(
    rootId: number,
    relativePath: string,
  ): {
    id: number;
    fileSize: number;
    mtimeMs: number;
    lyricsRelativePath: string | null;
    lyricsMode: LyricsMode | 'unknown';
    availabilityStatus: TrackAvailability;
  } | null {
    const row = this.db
      .prepare(
        `SELECT id, file_size, mtime_ms, lyrics_relative_path, lyrics_mode, availability_status
         FROM tracks WHERE root_id = ? AND relative_path = ?`,
      )
      .get(rootId, relativePath) as
      | {
          id: number;
          file_size: number;
          mtime_ms: number;
          lyrics_relative_path: string | null;
          lyrics_mode: string;
          availability_status: TrackAvailability;
        }
      | undefined;
    if (!row) return null;
    const mode: LyricsMode | 'unknown' =
      row.lyrics_mode === 'synced' || row.lyrics_mode === 'unsynced' || row.lyrics_mode === 'none'
        ? row.lyrics_mode
        : 'unknown';
    return {
      id: row.id,
      fileSize: row.file_size,
      mtimeMs: row.mtime_ms,
      lyricsRelativePath: row.lyrics_relative_path,
      lyricsMode: mode,
      availabilityStatus: row.availability_status,
    };
  }

  getTracksInRelativeDir(
    rootId: number,
    relativeDir: string,
  ): Array<{ id: number; relativePath: string; lyricsRelativePath: string | null }> {
    const rows = this.db
      .prepare(
        `SELECT id, relative_path, lyrics_relative_path
         FROM tracks WHERE root_id = ?`,
      )
      .all(rootId) as Array<{
      id: number;
      relative_path: string;
      lyrics_relative_path: string | null;
    }>;

    const normalizedDir = relativeDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    return rows
      .filter((row) => {
        const idx = row.relative_path.lastIndexOf('/');
        const rowDir = idx >= 0 ? row.relative_path.slice(0, idx) : '';
        return rowDir === normalizedDir;
      })
      .map((row) => ({
        id: row.id,
        relativePath: row.relative_path,
        lyricsRelativePath: row.lyrics_relative_path,
      }));
  }

  deleteTrackByRelativePath(rootId: number, relativePath: string): boolean {
    const info = this.db
      .prepare('DELETE FROM tracks WHERE root_id = ? AND relative_path = ?')
      .run(rootId, relativePath);
    return info.changes > 0;
  }

  deleteTracksUnderRelativeDir(rootId: number, relativeDir: string): number {
    const normalizedDir = relativeDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normalizedDir) return 0;
    const escaped = normalizedDir.replace(/[\\%_]/g, '\\$&');
    const info = this.db
      .prepare(
        `DELETE FROM tracks
         WHERE root_id = ? AND (relative_path = ? OR relative_path LIKE ? ESCAPE '\\')`,
      )
      .run(rootId, normalizedDir, `${escaped}/%`);
    return info.changes;
  }

  reconcileRemovedTracksForRoot(rootId: number, seenRelativePaths: Set<string>): number {
    const existing = this.db
      .prepare('SELECT id, relative_path FROM tracks WHERE root_id = ?')
      .all(rootId) as Array<{ id: number; relative_path: string }>;

    const staleIds = existing
      .filter((r) => !seenRelativePaths.has(r.relative_path))
      .map((r) => r.id);

    if (staleIds.length === 0) return 0;

    const delStmt = this.db.prepare('DELETE FROM tracks WHERE id = ?');
    const tx = this.db.transaction((ids: number[]) => {
      for (const id of ids) {
        delStmt.run(id);
      }
    });
    tx(staleIds);
    return staleIds.length;
  }

  recordScanRun(run: {
    rootId: number | null;
    startedAt: string;
    completedAt: string;
    status: string;
    filesSeen: number;
    filesAdded: number;
    filesChanged: number;
    filesRemoved: number;
    filesSkipped: number;
    errorsCount: number;
    errorSummary: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO scan_runs (
          root_id, started_at, completed_at, status,
          files_seen, files_added, files_changed, files_removed, files_skipped, errors_count, error_summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.rootId,
        run.startedAt,
        run.completedAt,
        run.status,
        run.filesSeen,
        run.filesAdded,
        run.filesChanged,
        run.filesRemoved,
        run.filesSkipped,
        run.errorsCount,
        run.errorSummary,
      );
  }

  getTrackWithRoot(trackId: number): TrackWithRoot | null {
    const row = this.db
      .prepare(
        `SELECT
          t.*,
          r.id AS r_id,
          r.canonical_path AS r_canonical_path,
          r.display_name AS r_display_name,
          r.status AS r_status,
          r.created_at AS r_created_at,
          r.last_scanned_at AS r_last_scanned_at,
          r.scan_status AS r_scan_status
        FROM tracks t
        JOIN library_roots r ON r.id = t.root_id
        WHERE t.id = ?`,
      )
      .get(trackId) as
      | (TrackRow & {
          r_id: number;
          r_canonical_path: string;
          r_display_name: string;
          r_status: RootStatus;
          r_created_at: string;
          r_last_scanned_at: string | null;
          r_scan_status: string;
        })
      | undefined;

    if (!row) return null;

    return {
      track: mapTrackRow(row),
      root: {
        id: row.r_id,
        canonicalPath: row.r_canonical_path,
        displayName: row.r_display_name,
        status: row.r_status,
        createdAt: row.r_created_at,
        lastScannedAt: row.r_last_scanned_at,
        scanStatus: row.r_scan_status,
      },
    };
  }

  markTrackUnavailable(trackId: number): void {
    this.db
      .prepare(`UPDATE tracks SET availability_status = 'missing' WHERE id = ?`)
      .run(trackId);
  }

  searchTracks(query = '', limit = 200, offset = 0): TrackRecord[] {
    const trimmed = query.trim();
    if (!trimmed) {
      const rows = this.db
        .prepare(
          `SELECT t.*
           FROM tracks t
           JOIN library_roots r ON r.id = t.root_id
           WHERE t.availability_status = 'available' AND r.status = 'active'
           ORDER BY COALESCE(t.embedded_artist, ''), COALESCE(t.embedded_album, ''), COALESCE(t.embedded_title, t.relative_path)
           LIMIT ? OFFSET ?`,
        )
        .all(limit, offset) as TrackRow[];
      return rows.map(mapTrackRow);
    }

    const like = `%${trimmed}%`;
    const rows = this.db
      .prepare(
        `SELECT t.*
         FROM tracks t
         JOIN library_roots r ON r.id = t.root_id
         WHERE t.availability_status = 'available' AND r.status = 'active'
           AND (
             COALESCE(t.embedded_title, '') LIKE ? COLLATE NOCASE
             OR COALESCE(t.embedded_artist, '') LIKE ? COLLATE NOCASE
             OR COALESCE(t.embedded_album, '') LIKE ? COLLATE NOCASE
             OR COALESCE(t.embedded_genre, '') LIKE ? COLLATE NOCASE
             OR t.relative_path LIKE ? COLLATE NOCASE
           )
         ORDER BY COALESCE(t.embedded_artist, ''), COALESCE(t.embedded_title, t.relative_path)
         LIMIT ? OFFSET ?`,
      )
      .all(like, like, like, like, like, limit, offset) as TrackRow[];
    return rows.map(mapTrackRow);
  }

  /**
   * SQLite-aggregated album index for fast Library Album Grid rendering.
   * Groups missing album tags cleanly by top-level subfolder or "Singles & Unsorted".
   */
  listAlbums(query = '', limit = 500, offset = 0): AlbumSummary[] {
    const albumKeyExpr = `
      CASE
        WHEN TRIM(COALESCE(t.embedded_album, '')) <> '' THEN 'album:' || LOWER(TRIM(t.embedded_album))
        WHEN INSTR(t.relative_path, '/') > 0 THEN 'folder:' || LOWER(SUBSTR(t.relative_path, 1, INSTR(t.relative_path, '/') - 1))
        ELSE 'singles:unsorted'
      END
    `;
    const albumTitleExpr = `
      CASE
        WHEN TRIM(COALESCE(t.embedded_album, '')) <> '' THEN TRIM(t.embedded_album)
        WHEN INSTR(t.relative_path, '/') > 0 THEN SUBSTR(t.relative_path, 1, INSTR(t.relative_path, '/') - 1)
        ELSE 'Singles & Unsorted'
      END
    `;

    const trimmed = query.trim();
    const baseCte = `
      WITH base AS (
        SELECT
          t.id,
          t.duration_ms,
          t.embedded_year,
          t.artwork_hash,
          NULLIF(TRIM(t.embedded_artist), '') AS clean_artist,
          COALESCE(t.embedded_title, '') AS clean_title,
          COALESCE(t.embedded_genre, '') AS clean_genre,
          t.relative_path,
          ${albumKeyExpr} AS album_key,
          ${albumTitleExpr} AS album_title
        FROM tracks t
        JOIN library_roots r ON r.id = t.root_id
        WHERE t.availability_status = 'available' AND r.status = 'active'
      ),
      artist_counts AS (
        SELECT
          album_key,
          clean_artist,
          COUNT(*) AS cnt,
          ROW_NUMBER() OVER (
            PARTITION BY album_key
            ORDER BY COUNT(*) DESC, clean_artist COLLATE NOCASE ASC
          ) AS rn
        FROM base
        WHERE clean_artist IS NOT NULL
        GROUP BY album_key, LOWER(clean_artist)
      ),
      agg AS (
        SELECT
          b.album_key,
          MIN(b.album_title) AS album_title,
          COUNT(*) AS track_count,
          COALESCE(SUM(COALESCE(b.duration_ms, 0)), 0) AS total_duration_ms,
          MAX(b.embedded_year) AS year,
          MIN(b.artwork_hash) AS artwork_hash,
          MIN(b.id) AS sample_track_id,
          COUNT(DISTINCT LOWER(b.clean_artist)) AS distinct_artists,
          MAX(CASE WHEN ac.rn = 1 THEN ac.clean_artist END) AS top_artist,
          MAX(CASE WHEN ac.rn = 1 THEN ac.cnt ELSE 0 END) AS top_artist_count
        FROM base b
        LEFT JOIN artist_counts ac ON ac.album_key = b.album_key AND ac.rn = 1
        GROUP BY b.album_key
      )
    `;

    const selectCols = `
      SELECT
        agg.album_key,
        agg.album_title,
        CASE
          WHEN agg.top_artist IS NULL THEN 'Unknown Artist'
          WHEN agg.distinct_artists > 3 AND agg.top_artist_count * 2 < agg.track_count THEN 'Various Artists'
          ELSE agg.top_artist
        END AS artist,
        agg.year,
        agg.track_count,
        agg.total_duration_ms,
        agg.artwork_hash,
        agg.sample_track_id
      FROM agg
    `;

    type AlbumRow = {
      album_key: string;
      album_title: string;
      artist: string;
      year: number | null;
      track_count: number;
      total_duration_ms: number;
      artwork_hash: string | null;
      sample_track_id: number;
    };

    let rows: AlbumRow[];
    if (!trimmed) {
      rows = this.db
        .prepare(
          `${baseCte}
           ${selectCols}
           ORDER BY
             CASE WHEN agg.album_key = 'singles:unsorted' THEN 1 ELSE 0 END ASC,
             agg.album_title COLLATE NOCASE ASC
           LIMIT ? OFFSET ?`,
        )
        .all(limit, offset) as AlbumRow[];
    } else {
      const like = `%${trimmed}%`;
      rows = this.db
        .prepare(
          `${baseCte}
           ${selectCols}
           WHERE agg.album_title LIKE ? COLLATE NOCASE
              OR COALESCE(agg.top_artist, '') LIKE ? COLLATE NOCASE
              OR EXISTS (
                SELECT 1 FROM base b2
                WHERE b2.album_key = agg.album_key
                  AND (
                    b2.clean_title LIKE ? COLLATE NOCASE
                    OR COALESCE(b2.clean_artist, '') LIKE ? COLLATE NOCASE
                    OR b2.clean_genre LIKE ? COLLATE NOCASE
                    OR b2.relative_path LIKE ? COLLATE NOCASE
                  )
              )
           ORDER BY
             CASE WHEN agg.album_key = 'singles:unsorted' THEN 1 ELSE 0 END ASC,
             agg.album_title COLLATE NOCASE ASC
           LIMIT ? OFFSET ?`,
        )
        .all(like, like, like, like, like, like, limit, offset) as AlbumRow[];
    }

    return rows.map((row) => ({
      albumKey: row.album_key,
      albumTitle: row.album_title,
      artist: row.artist,
      year: row.year,
      trackCount: row.track_count,
      totalDurationMs: row.total_duration_ms,
      artworkHash: row.artwork_hash,
      artworkUrl: row.artwork_hash ? `sfm-media://art/${row.artwork_hash}` : null,
      thumbnailUrl: row.artwork_hash ? `sfm-media://art-thumb/${row.artwork_hash}` : null,
      sampleTrackId: row.sample_track_id,
    }));
  }

  /**
   * Matches artists/composers/album-artists/featured credits case-insensitively for Library "Start Mix".
   */
  searchMatchingArtists(query: string, limit = 6): ArtistSearchMatch[] {
    const trimmed = query.trim();
    if (trimmed.length < 2) return [];
    const needle = trimmed.toLowerCase();
    const allTracks = this.getAllAvailableTracks().filter((t) => !t.unsupportedCodec);

    const byName = new Map<string, { display: string; count: number; thumb: string | null }>();
    const bump = (rawName: string | null | undefined, thumb: string | null) => {
      if (!rawName) return;
      // Split comma/ampersand-separated artist lists cleanly
      const parts = rawName
        .split(/\s*(?:,|;|feat\.?|ft\.?|&|\band\b)\s*/i)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2 && s.toLowerCase() !== 'unknown artist');
      for (const p of parts) {
        if (!p.toLowerCase().includes(needle)) continue;
        const key = p.toLowerCase();
        const prev = byName.get(key);
        if (prev) {
          prev.count += 1;
          if (!prev.thumb && thumb) prev.thumb = thumb;
        } else {
          byName.set(key, { display: p, count: 1, thumb });
        }
      }
    };

    for (const t of allTracks) {
      const thumb = t.thumbnailUrl ?? t.artworkUrl ?? null;
      bump(t.embeddedArtist, thumb);
      bump(t.embeddedAlbumArtist, thumb);
      bump(t.embeddedComposer, thumb);
    }

    // If no structured artist tag matched, still check title credits (e.g. "(feat. VEERA)")
    if (byName.size === 0) {
      let titleMatches = 0;
      let sampleThumb: string | null = null;
      for (const t of allTracks) {
        if (t.displayTitle.toLowerCase().includes(needle)) {
          titleMatches += 1;
          if (!sampleThumb) sampleThumb = t.thumbnailUrl ?? t.artworkUrl ?? null;
        }
      }
      if (titleMatches > 0) {
        return [{ name: trimmed, trackCount: titleMatches, sampleArtworkUrl: sampleThumb }];
      }
    }

    return Array.from(byName.values())
      .sort((a, b) => {
        const exactA = a.display.toLowerCase() === needle ? 1 : 0;
        const exactB = b.display.toLowerCase() === needle ? 1 : 0;
        if (exactA !== exactB) return exactB - exactA;
        return b.count - a.count || a.display.localeCompare(b.display);
      })
      .slice(0, limit)
      .map((item) => ({
        name: item.display,
        trackCount: item.count,
        sampleArtworkUrl: item.thumb,
      }));
  }

  /**
   * Finds all playable tracks matching an artist query across artist, album_artist, composer, and title.
   */
  findTracksMatchingArtist(artistQuery: string): TrackRecord[] {
    const needle = artistQuery.trim().toLowerCase();
    if (!needle) return [];
    const allTracks = this.getAllAvailableTracks().filter((t) => !t.unsupportedCodec);
    return allTracks.filter((t) => {
      const fields = [
        t.embeddedArtist,
        t.embeddedAlbumArtist,
        t.embeddedComposer,
        t.displayTitle,
      ];
      return fields.some((f) => f && f.toLowerCase().includes(needle));
    });
  }

  /**
   * Returns a map of `trackId -> introFloorDb` from cached acoustic intro analyses.
   */
  getIntroFloorMap(): Map<number, number> {
    const rows = this.db
      .prepare('SELECT track_id, intro_floor_db FROM track_intro_analysis')
      .all() as Array<{ track_id: number; intro_floor_db: number }>;
    const map = new Map<number, number>();
    for (const r of rows) {
      map.set(r.track_id, r.intro_floor_db);
    }
    return map;
  }

  /**
   * Returns all available tracks belonging to `albumKey` ordered cleanly by disc, track number, and title.
   */
  getAlbumTracks(albumKey: string): TrackRecord[] {
    const albumKeyExpr = `
      CASE
        WHEN TRIM(COALESCE(t.embedded_album, '')) <> '' THEN 'album:' || LOWER(TRIM(t.embedded_album))
        WHEN INSTR(t.relative_path, '/') > 0 THEN 'folder:' || LOWER(SUBSTR(t.relative_path, 1, INSTR(t.relative_path, '/') - 1))
        ELSE 'singles:unsorted'
      END
    `;

    const rows = this.db
      .prepare(
        `SELECT t.*
         FROM tracks t
         JOIN library_roots r ON r.id = t.root_id
         WHERE t.availability_status = 'available'
           AND r.status = 'active'
           AND (${albumKeyExpr}) = ?
         ORDER BY
           COALESCE(t.disc_number, 1) ASC,
           COALESCE(t.track_number, 9999) ASC,
           COALESCE(t.embedded_title, t.relative_path) COLLATE NOCASE ASC,
           t.relative_path COLLATE NOCASE ASC`,
      )
      .all(albumKey) as TrackRow[];

    return rows.map(mapTrackRow);
  }

  getTrackCount(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM tracks t
         JOIN library_roots r ON r.id = t.root_id
         WHERE t.availability_status = 'available' AND r.status = 'active'`,
      )
      .get() as { cnt: number };
    return row.cnt;
  }

  /**
   * ADR-010: "Reset Index" wipes tracks, inferred/analysis annotations, scan_runs, and derived
   * art cache while preserving configured library_roots and playback_history.
   */
  resetIndex(): { libraryRevision: number } {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM tracks').run();
      this.db.prepare('DELETE FROM scan_runs').run();
      this.db.prepare('DELETE FROM curated_blocks').run();
      this.db.prepare(`UPDATE library_roots SET last_scanned_at = NULL, scan_status = 'idle'`).run();
      this.bumpLibraryRevision();
    });
    tx();

    // Clean derived artwork cache under userData/cache/art/
    try {
      for (const entry of fs.readdirSync(this.artCacheDir)) {
        const full = path.join(this.artCacheDir, entry);
        try {
          const st = fs.lstatSync(full);
          if (st.isFile() && !st.isSymbolicLink()) {
            fs.unlinkSync(full);
          }
        } catch {
          // ignore individual cache file errors
        }
      }
    } catch {
      // ignore if directory missing
    }

    return { libraryRevision: this.getLibraryRevision() };
  }

  recordPlayback(entry: {
    trackId: number;
    startedAt: string;
    endedAt?: string | null;
    completionReason: string;
  }): void {
    const trackInfo = this.getTrackWithRoot(entry.trackId);
      this.db
        .prepare(
          `INSERT INTO playback_history (track_id, title_snapshot, artist_snapshot, started_at, ended_at, completion_reason)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.trackId,
          trackInfo?.track.displayTitle ?? null,
          trackInfo?.track.displayArtist ?? null,
          entry.startedAt,
          entry.endedAt ?? null,
          entry.completionReason,
        );
      if (entry.completionReason !== 'error') {
        this.db
          .prepare(
            `UPDATE tracks
             SET play_count = play_count + 1,
                 last_played_at = ?
             WHERE id = ?`,
          )
          .run(entry.startedAt, entry.trackId);
      }
  }

  getPlaybackHistoryCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM playback_history').get() as {
      cnt: number;
    };
    return row.cnt;
  }

  getRecentPlayedTrackIds(limit = 20): number[] {
    const rows = this.db
      .prepare(
        `SELECT track_id FROM playback_history
         WHERE track_id IS NOT NULL
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{ track_id: number }>;
    return rows.map((r) => r.track_id);
  }

  getRecentSessionFeedback(limit = 5): SessionTrackFeedback[] {
    const rows = this.db
      .prepare(
        `SELECT h.track_id, h.title_snapshot, h.artist_snapshot, h.completion_reason,
                t.embedded_album, t.embedded_genre
         FROM playback_history h
         LEFT JOIN tracks t ON t.id = h.track_id
         WHERE h.track_id IS NOT NULL
         ORDER BY h.id DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
      track_id: number;
      title_snapshot: string | null;
      artist_snapshot: string | null;
      completion_reason: string;
      embedded_album: string | null;
      embedded_genre: string | null;
    }>;

    return rows
      .reverse()
      .map((r) => ({
        trackId: r.track_id,
        title: r.title_snapshot || 'Unknown Title',
        artist: r.artist_snapshot || 'Unknown Artist',
        album: r.embedded_album || 'Unknown Album',
        genre: r.embedded_genre || '',
        outcome:
          r.completion_reason === 'dj_interrupt'
            ? ('shifted_away' as const)
            : r.completion_reason === 'skipped'
              ? ('skipped_early' as const)
              : ('completed' as const),
      }));
  }

  getAllAvailableTracks(): TrackRecord[] {
    const rows = this.db
      .prepare(
        `SELECT t.*
         FROM tracks t
         JOIN library_roots r ON r.id = t.root_id
         WHERE t.availability_status = 'available' AND r.status = 'active'
         ORDER BY t.id ASC`,
      )
      .all() as TrackRow[];
    return rows.map(mapTrackRow);
  }

  getTracksByIds(ids: number[]): TrackRecord[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT t.*
         FROM tracks t
         JOIN library_roots r ON r.id = t.root_id
         WHERE t.availability_status = 'available' AND r.status = 'active'
           AND t.id IN (${placeholders})`,
      )
      .all(...ids) as TrackRow[];
    const byId = new Map<number, TrackRecord>();
    for (const row of rows) {
      byId.set(row.id, mapTrackRow(row));
    }
    return ids.map((id) => byId.get(id)).filter((t): t is TrackRecord => Boolean(t));
  }

  getAnnotationsForTrackIds(trackIds: number[]): Map<number, Record<string, { value: string; source: string }>> {
    const map = new Map<number, Record<string, { value: string; source: string }>>();
    if (trackIds.length === 0) return map;
    const placeholders = trackIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT track_id, field_name, value, source
         FROM track_annotations
         WHERE track_id IN (${placeholders})`,
      )
      .all(...trackIds) as Array<{
      track_id: number;
      field_name: string;
      value: string;
      source: string;
    }>;

    // Precedence: user > embedded > llm/inferred > analysis
    const priority: Record<string, number> = {
      user: 4,
      embedded: 3,
      llm: 2,
      inferred: 2,
      analysis: 1,
    };

    for (const r of rows) {
      let bucket = map.get(r.track_id);
      if (!bucket) {
        bucket = {};
        map.set(r.track_id, bucket);
      }
      const existing = bucket[r.field_name];
      if (!existing || (priority[r.source] ?? 0) >= (priority[existing.source] ?? 0)) {
        bucket[r.field_name] = { value: r.value, source: r.source };
      }
    }
    return map;
  }

  /**
   * Persists LLM-inferred tags (`source = 'llm'`) without ever overwriting `source = 'user'` rows.
   */
  upsertLlmAnnotations(
    entries: Array<{
      trackId: number;
      fieldName: string;
      value: string;
      confidence?: number | null;
      modelId: string;
      modelVersion?: string;
      promptVersion?: string;
    }>,
  ): number {
    if (entries.length === 0) return 0;
    const now = new Date().toISOString();
    const hasUserStmt = this.db.prepare(
      `SELECT 1 FROM track_annotations WHERE track_id = ? AND field_name = ? AND source = 'user' LIMIT 1`,
    );
    const upsertStmt = this.db.prepare(`
      INSERT INTO track_annotations (
        track_id, field_name, value, source, confidence, model_id, model_version, prompt_version, created_at, updated_at
      ) VALUES (?, ?, ?, 'llm', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(track_id, field_name, source) DO UPDATE SET
        value = excluded.value,
        confidence = excluded.confidence,
        model_id = excluded.model_id,
        model_version = excluded.model_version,
        prompt_version = excluded.prompt_version,
        updated_at = excluded.updated_at
    `);

    let written = 0;
    const tx = this.db.transaction(() => {
      for (const e of entries) {
        const cleanVal = e.value.trim();
        if (!cleanVal) continue;
        // Double guard: never overwrite user-curated rows (and keep user precedence intact)
        if (hasUserStmt.get(e.trackId, e.fieldName)) {
          continue;
        }
        try {
          upsertStmt.run(
            e.trackId,
            e.fieldName,
            cleanVal.slice(0, 120),
            e.confidence ?? 0.7,
            e.modelId,
            e.modelVersion ?? '1',
            e.promptVersion ?? 'v1',
            now,
            now,
          );
          written += 1;
        } catch {
          // Ignore if track was removed concurrently
        }
      }
    });
    tx();
    return written;
  }

  upsertUserAnnotation(trackId: number, fieldName: string, value: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO track_annotations (
          track_id, field_name, value, source, confidence, created_at, updated_at
        ) VALUES (?, ?, ?, 'user', 1.0, ?, ?)
        ON CONFLICT(track_id, field_name, source) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at`,
      )
      .run(trackId, fieldName, value.trim(), now, now);
  }

  getRawAnnotationsForTrack(
    trackId: number,
  ): Array<{ fieldName: string; value: string; source: string; modelId: string | null }> {
    const rows = this.db
      .prepare(
        `SELECT field_name, value, source, model_id FROM track_annotations WHERE track_id = ? ORDER BY id ASC`,
      )
      .all(trackId) as Array<{
      field_name: string;
      value: string;
      source: string;
      model_id: string | null;
    }>;
    return rows.map((r) => ({
      fieldName: r.field_name,
      value: r.value,
      source: r.source,
      modelId: r.model_id,
    }));
  }

  getTrackIntroAnalysis(
    trackId: number,
    expectedAnalyzerVersion?: number,
  ): TrackIntroAnalysis | null {
    const row = this.db
      .prepare(
        `SELECT a.track_id, a.mtime_ms, a.silence_end_ms, a.energy_drop_ms, a.vocal_onset_ms,
                a.post_ms, a.intro_floor_db, a.quiet_pocket_start_ms, a.quiet_pocket_end_ms,
                a.analyzer_version, a.analyzed_at, t.mtime_ms AS current_mtime_ms
         FROM track_intro_analysis a
         JOIN tracks t ON t.id = a.track_id
         WHERE a.track_id = ?`,
      )
      .get(trackId) as
      | {
          track_id: number;
          mtime_ms: number;
          silence_end_ms: number;
          energy_drop_ms: number | null;
          vocal_onset_ms: number | null;
          post_ms: number;
          intro_floor_db: number;
          quiet_pocket_start_ms: number;
          quiet_pocket_end_ms: number;
          analyzer_version: number;
          analyzed_at: string;
          current_mtime_ms: number;
        }
      | undefined;

    if (!row) return null;
    // Automatically invalidate if the audio file on disk was modified or analyzer version changed
    if (row.mtime_ms !== row.current_mtime_ms) {
      return null;
    }
    if (expectedAnalyzerVersion !== undefined && row.analyzer_version !== expectedAnalyzerVersion) {
      return null;
    }

    return {
      trackId: row.track_id,
      mtimeMs: row.mtime_ms,
      silenceEndMs: row.silence_end_ms,
      energyDropMs: row.energy_drop_ms,
      vocalOnsetMs: row.vocal_onset_ms,
      postMs: row.post_ms,
      introFloorDb: row.intro_floor_db,
      quietPocketStartMs: row.quiet_pocket_start_ms,
      quietPocketEndMs: row.quiet_pocket_end_ms,
      analyzerVersion: row.analyzer_version,
      analyzedAt: row.analyzed_at,
    };
  }

  saveTrackIntroAnalysis(
    record: Omit<TrackIntroAnalysis, 'analyzedAt'> & { analyzedAt?: string },
  ): boolean {
    const exists = this.db
      .prepare('SELECT id FROM tracks WHERE id = ? LIMIT 1')
      .get(record.trackId);
    if (!exists) return false;

    const analyzedAt = record.analyzedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO track_intro_analysis (
          track_id, mtime_ms, silence_end_ms, energy_drop_ms, vocal_onset_ms,
          post_ms, intro_floor_db, quiet_pocket_start_ms, quiet_pocket_end_ms,
          analyzer_version, analyzed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(track_id) DO UPDATE SET
          mtime_ms = excluded.mtime_ms,
          silence_end_ms = excluded.silence_end_ms,
          energy_drop_ms = excluded.energy_drop_ms,
          vocal_onset_ms = excluded.vocal_onset_ms,
          post_ms = excluded.post_ms,
          intro_floor_db = excluded.intro_floor_db,
          quiet_pocket_start_ms = excluded.quiet_pocket_start_ms,
          quiet_pocket_end_ms = excluded.quiet_pocket_end_ms,
          analyzer_version = excluded.analyzer_version,
          analyzed_at = excluded.analyzed_at`,
      )
      .run(
        record.trackId,
        Math.round(record.mtimeMs),
        Math.round(record.silenceEndMs),
        record.energyDropMs !== null ? Math.round(record.energyDropMs) : null,
        record.vocalOnsetMs !== null ? Math.round(record.vocalOnsetMs) : null,
        Math.round(record.postMs),
        record.introFloorDb,
        Math.round(record.quietPocketStartMs),
        Math.round(record.quietPocketEndMs),
        record.analyzerVersion,
        analyzedAt,
      );
    return true;
  }

  insertCuratedBlock(input: {
    blockVibe: string;
    curatorNote: string | null;
    tracks: DirectorTrackPlanItem[];
    introScript: string[];
    libraryRevision: number;
    status?: CuratedBlockStatus;
  }): number {
    const now = new Date().toISOString();
    const info = this.db
      .prepare(
        `INSERT INTO curated_blocks (
          block_vibe, curator_note, tracks_json, intro_script, library_revision, status, created_at, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        input.blockVibe.trim().slice(0, 80),
        input.curatorNote ? input.curatorNote.trim().slice(0, 220) : null,
        JSON.stringify(input.tracks),
        JSON.stringify(input.introScript),
        input.libraryRevision,
        input.status ?? 'ready',
        now,
      );
    return Number(info.lastInsertRowid);
  }

  getReadyCuratedBlockCount(libraryRevision?: number): number {
    const rev = libraryRevision ?? this.getLibraryRevision();
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM curated_blocks
         WHERE status = 'ready' AND library_revision = ?`,
      )
      .get(rev) as { cnt: number };
    return row.cnt;
  }

  getCuratedBankUsage(libraryRevision?: number): {
    trackUsageCounts: Map<number, number>;
    openerTrackIds: Set<number>;
    existingBlocks: ExistingBankBlockShape[];
    existingVibes: string[];
  } {
    const rev = libraryRevision ?? this.getLibraryRevision();
    const rows = this.db
      .prepare(
        `SELECT block_vibe, tracks_json FROM curated_blocks
         WHERE status IN ('ready', 'active') AND library_revision = ?
         ORDER BY id ASC`,
      )
      .all(rev) as Array<{ block_vibe: string; tracks_json: string }>;

    const trackUsageCounts = new Map<number, number>();
    const openerTrackIds = new Set<number>();
    const existingBlocks: ExistingBankBlockShape[] = [];
    const existingVibes: string[] = [];

    for (const row of rows) {
      let items: DirectorTrackPlanItem[] = [];
      try {
        const parsed = JSON.parse(row.tracks_json);
        if (Array.isArray(parsed)) items = parsed as DirectorTrackPlanItem[];
      } catch {
        continue;
      }
      const ids = items
        .map((it) => it?.id)
        .filter((id): id is number => typeof id === 'number' && id > 0);
      if (ids.length === 0) continue;
      openerTrackIds.add(ids[0]);
      for (const id of ids) {
        trackUsageCounts.set(id, (trackUsageCounts.get(id) ?? 0) + 1);
      }
      existingBlocks.push({ blockVibe: row.block_vibe, trackIds: ids });
      existingVibes.push(row.block_vibe);
    }

    return { trackUsageCounts, openerTrackIds, existingBlocks, existingVibes };
  }

  getCuratedBankSummary(targetCount: number = CURATED_BANK_TARGET_COUNT): BlockBankSummary {
    const rev = this.getLibraryRevision();
    const rows = this.db
      .prepare(
        `SELECT id, block_vibe, tracks_json, status FROM curated_blocks
         WHERE status IN ('ready', 'active') AND library_revision = ?
         ORDER BY CASE WHEN status = 'ready' THEN 0 ELSE 1 END ASC, id ASC`,
      )
      .all(rev) as Array<{
      id: number;
      block_vibe: string;
      tracks_json: string;
      status: CuratedBlockStatus;
    }>;

    const allTracks = this.getAllAvailableTracks();
    const trackById = new Map<number, TrackRecord>();
    for (const t of allTracks) trackById.set(t.id, t);

    let readyCount = 0;
    const blocks = rows.map((row) => {
      if (row.status === 'ready') readyCount += 1;
      let items: DirectorTrackPlanItem[] = [];
      try {
        const parsed = JSON.parse(row.tracks_json);
        if (Array.isArray(parsed)) items = parsed as DirectorTrackPlanItem[];
      } catch {
        // ignore malformed row
      }
      const artists = new Set<string>();
      for (const it of items) {
        const t = trackById.get(it.id);
        if (t && t.displayArtist !== 'Unknown Artist') {
          artists.add(t.displayArtist);
        }
      }
      return {
        id: row.id,
        blockVibe: row.block_vibe,
        trackCount: items.length,
        status: row.status,
        sampleArtists: Array.from(artists).slice(0, 3),
      };
    });

    return {
      readyCount,
      targetCount,
      libraryRevision: rev,
      blocks,
    };
  }

  /**
   * Atomically pops the best contrasting `'ready'` curated block in < 20 ms without invoking the LLM.
   * Marks previously active blocks `'consumed'` and promotes the chosen block to `'active'`.
   */
  popBestReadyCuratedBlock(options: {
    previousVibe?: string;
    currentTrackId?: number | null;
    excludeTrackIds?: number[];
    libraryRevision?: number;
  }): CuratedBlockRecord | null {
    const rev = options.libraryRevision ?? this.getLibraryRevision();
    const rows = this.db
      .prepare(
        `SELECT id, block_vibe, curator_note, tracks_json, intro_script, library_revision, status, created_at, last_used_at
         FROM curated_blocks
         WHERE status = 'ready' AND library_revision = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(rev) as Array<{
      id: number;
      block_vibe: string;
      curator_note: string | null;
      tracks_json: string;
      intro_script: string;
      library_revision: number;
      status: CuratedBlockStatus;
      created_at: string;
      last_used_at: string | null;
    }>;

    if (rows.length === 0) return null;

    const allTracks = this.getAllAvailableTracks();
    const trackById = new Map<number, TrackRecord>();
    for (const t of allTracks) trackById.set(t.id, t);

    type HydratedCandidate = {
      row: (typeof rows)[number];
      tracks: Array<{ track: TrackRecord; outroBridge: string[] | null }>;
      introScript: string[];
      score: number;
    };

    const candidates: HydratedCandidate[] = [];
    const invalidIds: number[] = [];

    for (const row of rows) {
      let rawTracks: DirectorTrackPlanItem[] = [];
      let introScript: string[] = [];
      try {
        const parsedTracks = JSON.parse(row.tracks_json);
        if (Array.isArray(parsedTracks)) rawTracks = parsedTracks as DirectorTrackPlanItem[];
        const parsedIntro = JSON.parse(row.intro_script);
        if (Array.isArray(parsedIntro)) {
          introScript = parsedIntro.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
        }
      } catch {
        invalidIds.push(row.id);
        continue;
      }

      const originalIds = rawTracks.map((item) => item.id);
      const resolved = rawTracks
        .map((item) => {
          const track = trackById.get(item.id);
          return track && !track.unsupportedCodec
            ? { track, outroBridge: item.outro_bridge ?? null }
            : null;
        })
        .filter((x): x is { track: TrackRecord; outroBridge: string[] | null } => x !== null);

      if (resolved.length < 2) {
        invalidIds.push(row.id);
        continue;
      }

      const liveOutgoing =
        typeof options.currentTrackId === 'number' && options.currentTrackId > 0
          ? trackById.get(options.currentTrackId) ?? null
          : null;

      // Ground-truth verification & array-shift repair right before returning a cached block
      const verifiedBlock = verifyAndRepairPlanScripts({
        introScript,
        tracks: resolved,
        originalTrackIds: originalIds,
        liveOutgoingTrack: liveOutgoing,
        candidatePool: allTracks,
        blockVibe: row.block_vibe,
      });

      const score = scoreReadyBlockForShift(
        {
          blockVibe: row.block_vibe,
          trackIds: verifiedBlock.tracks.map((r) => r.track.id),
          lastUsedAt: row.last_used_at,
          createdAt: row.created_at,
        },
        options,
      );

      candidates.push({
        row,
        tracks: verifiedBlock.tracks,
        introScript: verifiedBlock.introScript,
        score,
      });
    }

    if (invalidIds.length > 0) {
      const del = this.db.prepare(`UPDATE curated_blocks SET status = 'consumed' WHERE id = ?`);
      for (const badId of invalidIds) del.run(badId);
    }

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => b.score - a.score || a.row.id - b.row.id);
    const winner = candidates[0];
    const now = new Date().toISOString();

    const tx = this.db.transaction(() => {
      this.db
        .prepare(`UPDATE curated_blocks SET status = 'consumed' WHERE status = 'active'`)
        .run();
      this.db
        .prepare(`UPDATE curated_blocks SET status = 'active', last_used_at = ? WHERE id = ?`)
        .run(now, winner.row.id);
    });
    tx();

    return {
      id: winner.row.id,
      blockVibe: winner.row.block_vibe,
      curatorNote: winner.row.curator_note,
      tracks: winner.tracks,
      introScript: winner.introScript,
      libraryRevision: winner.row.library_revision,
      status: 'active',
      createdAt: winner.row.created_at,
      lastUsedAt: now,
    };
  }

  pruneStaleCuratedBlocks(currentRevision?: number): number {
    const rev = currentRevision ?? this.getLibraryRevision();
    const info = this.db
      .prepare(
        `DELETE FROM curated_blocks
         WHERE status = 'consumed' OR library_revision <> ?`,
      )
      .run(rev);
    return info.changes;
  }

  clearReadyCuratedBlocks(): number {
    const info = this.db.prepare(`DELETE FROM curated_blocks WHERE status = 'ready'`).run();
    return info.changes;
  }

  clearCuratedBlocks(): void {
    this.db.prepare('DELETE FROM curated_blocks').run();
  }

  getAnimatedArtwork(albumKey: string): AnimatedArtworkRecord | null {
    const row = this.db
      .prepare('SELECT * FROM animated_artwork WHERE album_key = ?')
      .get(albumKey) as AnimatedArtworkRow | undefined;
    return row ? mapAnimatedArtworkRow(row) : null;
  }

  listAnimatedArtworkMap(): Record<string, AnimatedArtworkRecord> {
    const rows = this.db
      .prepare('SELECT * FROM animated_artwork ORDER BY updated_at DESC')
      .all() as AnimatedArtworkRow[];
    const map: Record<string, AnimatedArtworkRecord> = {};
    for (const row of rows) {
      map[row.album_key] = mapAnimatedArtworkRow(row);
    }
    return map;
  }

  setAnimatedArtwork(entry: {
    albumKey: string;
    filePath: string;
    mimeType: string;
    width: number | null;
    height: number | null;
    fileSizeBytes: number;
    variant: AnimatedArtworkVariantKind;
    source: AnimatedArtworkSource;
    sourceLabel: string | null;
    updatedAt?: number;
  }): AnimatedArtworkRecord {
    const updatedAt = entry.updatedAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO animated_artwork (
           album_key, file_path, mime_type, width, height, file_size_bytes, variant, source, source_label, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(album_key) DO UPDATE SET
           file_path = excluded.file_path,
           mime_type = excluded.mime_type,
           width = excluded.width,
           height = excluded.height,
           file_size_bytes = excluded.file_size_bytes,
           variant = excluded.variant,
           source = excluded.source,
           source_label = excluded.source_label,
           updated_at = excluded.updated_at`,
      )
      .run(
        entry.albumKey,
        entry.filePath,
        entry.mimeType,
        entry.width,
        entry.height,
        entry.fileSizeBytes,
        entry.variant,
        entry.source,
        entry.sourceLabel,
        updatedAt,
      );
    return this.getAnimatedArtwork(entry.albumKey)!;
  }

  removeAnimatedArtwork(albumKey: string): AnimatedArtworkRecord | null {
    const existing = this.getAnimatedArtwork(albumKey);
    if (!existing) return null;
    this.db.prepare('DELETE FROM animated_artwork WHERE album_key = ?').run(albumKey);
    return existing;
  }

  close(): void {
    this.db.close();
  }
}
