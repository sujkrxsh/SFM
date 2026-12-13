import path from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import {
  SUPPORTED_AUDIO_EXTENSIONS,
  type LibraryRoot,
  type LibraryUpdatedEvent,
} from '../../shared/types';
import type { LibraryDatabase } from '../db/database';
import { toRelativePathInsideRoot } from '../security/pathGuard';
import type { LibraryScanner } from './scanner';

const SUPPORTED_EXT_SET = new Set<string>(SUPPORTED_AUDIO_EXTENSIONS);

type PendingOpKind = 'upsert-file' | 'unlink-file' | 'add-dir' | 'unlink-dir' | 'sync-lrc-dir';

interface PendingOp {
  rootId: number;
  relativePath: string;
  kind: PendingOpKind;
}

interface RootWatchEntry {
  root: LibraryRoot;
  watcher: FSWatcher;
  ready: Promise<void>;
}

export interface LibraryWatcherOptions {
  debounceMs?: number;
  stabilityThresholdMs?: number;
  pollIntervalMs?: number;
  onLibraryUpdated?: (event: LibraryUpdatedEvent) => void;
}

function getRelativeDir(relativePath: string): string {
  const idx = relativePath.lastIndexOf('/');
  return idx >= 0 ? relativePath.slice(0, idx) : '';
}

function isSupportedAudioPath(relativePath: string): boolean {
  return SUPPORTED_EXT_SET.has(path.extname(relativePath).toLowerCase());
}

function isLrcPath(relativePath: string): boolean {
  return relativePath.toLowerCase().endsWith('.lrc');
}

export class LibraryWatcher {
  private readonly watchers = new Map<number, RootWatchEntry>();
  private readonly pending = new Map<string, PendingOp>();
  private debounceTimer: NodeJS.Timeout | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private closed = false;

  private readonly debounceMs: number;
  private readonly stabilityThresholdMs: number;
  private readonly pollIntervalMs: number;
  private readonly onLibraryUpdated?: (event: LibraryUpdatedEvent) => void;

  constructor(
    private readonly db: LibraryDatabase,
    private readonly scanner: LibraryScanner,
    options: LibraryWatcherOptions = {},
  ) {
    this.debounceMs = options.debounceMs ?? 400;
    this.stabilityThresholdMs = options.stabilityThresholdMs ?? 1200;
    this.pollIntervalMs = options.pollIntervalMs ?? 150;
    this.onLibraryUpdated = options.onLibraryUpdated;
  }

  getWatchedRootCount(): number {
    return this.watchers.size;
  }

  /**
   * Reconciles active chokidar watchers against the current approved roots in SQLite.
   * Opens watchers for newly active roots and closes watchers for removed/missing/relocated roots.
   */
  async syncRoots(roots?: LibraryRoot[]): Promise<void> {
    if (this.closed) return;
    const currentRoots = roots ?? this.db.listRoots();
    const activeById = new Map<number, LibraryRoot>();
    for (const root of currentRoots) {
      if (root.status === 'active') {
        activeById.set(root.id, root);
      }
    }

    // Close watchers for removed, missing, or relocated roots
    const closePromises: Promise<void>[] = [];
    for (const [rootId, entry] of this.watchers.entries()) {
      const next = activeById.get(rootId);
      if (!next || next.canonicalPath !== entry.root.canonicalPath) {
        this.watchers.delete(rootId);
        this.dropPendingForRoot(rootId);
        closePromises.push(entry.watcher.close().catch(() => undefined));
      }
    }
    if (closePromises.length > 0) {
      await Promise.all(closePromises);
    }

    // Start watchers for newly active roots
    for (const root of activeById.values()) {
      if (this.watchers.has(root.id)) {
        continue;
      }
      this.startWatcherForRoot(root);
    }
  }

  async waitForReady(): Promise<void> {
    await Promise.all(Array.from(this.watchers.values()).map((entry) => entry.ready));
  }

  async flushNow(): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    await this.enqueueFlush();
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pending.clear();
    const entries = Array.from(this.watchers.values());
    this.watchers.clear();
    await Promise.all(entries.map((entry) => entry.watcher.close().catch(() => undefined)));
    await this.flushChain.catch(() => undefined);
  }

  private startWatcherForRoot(root: LibraryRoot): void {
    const watcher = chokidar.watch(root.canonicalPath, {
      followSymlinks: false,
      ignoreInitial: true,
      persistent: true,
      atomic: 150,
      awaitWriteFinish: {
        stabilityThreshold: this.stabilityThresholdMs,
        pollInterval: this.pollIntervalMs,
      },
    });

    const ready = new Promise<void>((resolve) => {
      watcher.once('ready', () => resolve());
      watcher.once('error', () => resolve());
    });

    watcher.on('add', (absPath) => this.handleFsEvent(root, 'add', absPath));
    watcher.on('change', (absPath) => this.handleFsEvent(root, 'change', absPath));
    watcher.on('unlink', (absPath) => this.handleFsEvent(root, 'unlink', absPath));
    watcher.on('addDir', (absPath) => this.handleFsEvent(root, 'addDir', absPath));
    watcher.on('unlinkDir', (absPath) => this.handleFsEvent(root, 'unlinkDir', absPath));
    watcher.on('error', () => {
      // Never crash Electron main on transient filesystem watcher errors (EPERM/ENOENT).
    });

    this.watchers.set(root.id, { root, watcher, ready });
  }

  private handleFsEvent(
    root: LibraryRoot,
    event: 'add' | 'change' | 'unlink' | 'addDir' | 'unlinkDir',
    absPath: string,
  ): void {
    if (this.closed) return;
    const relPath = toRelativePathInsideRoot(root.canonicalPath, absPath);
    if (!relPath) return;

    if (event === 'addDir') {
      this.queuePending({ rootId: root.id, relativePath: relPath, kind: 'add-dir' });
      return;
    }

    if (event === 'unlinkDir') {
      this.queuePending({ rootId: root.id, relativePath: relPath, kind: 'unlink-dir' });
      return;
    }

    if (isSupportedAudioPath(relPath)) {
      this.queuePending({
        rootId: root.id,
        relativePath: relPath,
        kind: event === 'unlink' ? 'unlink-file' : 'upsert-file',
      });
      return;
    }

    if (isLrcPath(relPath)) {
      const relDir = getRelativeDir(relPath);
      this.queuePending({
        rootId: root.id,
        relativePath: relDir,
        kind: 'sync-lrc-dir',
      });
    }
  }

  private queuePending(op: PendingOp): void {
    const key =
      op.kind === 'sync-lrc-dir'
        ? `lrc:${op.rootId}:${op.relativePath}`
        : `path:${op.rootId}:${op.relativePath}`;
    this.pending.set(key, op);

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.enqueueFlush();
    }, this.debounceMs);
  }

  private dropPendingForRoot(rootId: number): void {
    for (const [key, op] of this.pending.entries()) {
      if (op.rootId === rootId) {
        this.pending.delete(key);
      }
    }
  }

  private enqueueFlush(): Promise<void> {
    this.flushChain = this.flushChain
      .then(() => this.processPendingBatch())
      .catch(() => undefined);
    return this.flushChain;
  }

  private async processPendingBatch(): Promise<void> {
    if (this.closed || this.pending.size === 0) return;

    const ops = Array.from(this.pending.values());
    this.pending.clear();

    let added = 0;
    let changed = 0;
    let removed = 0;

    for (const op of ops) {
      if (this.closed) return;
      const root = this.db.getRootById(op.rootId);
      if (!root || root.status !== 'active') continue;

      if (op.kind === 'unlink-dir') {
        removed += this.scanner.removeDirectory(root.id, op.relativePath);
      } else if (op.kind === 'unlink-file') {
        if (this.scanner.removeSingleFile(root.id, op.relativePath)) {
          removed += 1;
        }
      } else if (op.kind === 'add-dir') {
        const res = await this.scanner.indexSubdirectory(root, op.relativePath);
        added += res.added;
        changed += res.changed;
      } else if (op.kind === 'upsert-file') {
        const res = await this.scanner.indexSingleFile(root, op.relativePath);
        if (res === 'added') added += 1;
        else if (res === 'changed') changed += 1;
      } else if (op.kind === 'sync-lrc-dir') {
        changed += this.scanner.syncLrcForDirectory(root, op.relativePath);
      }
    }

    if (added > 0 || changed > 0 || removed > 0) {
      const libraryRevision = this.db.bumpLibraryRevision();
      const trackCount = this.db.getTrackCount();
      this.onLibraryUpdated?.({
        reason: 'watcher',
        added,
        changed,
        removed,
        libraryRevision,
        trackCount,
      });
    }
  }
}
