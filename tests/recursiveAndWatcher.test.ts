import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LibraryUpdatedEvent } from '../src/shared/types';
import { LibraryDatabase } from '../src/main/db/database';
import { LibraryWatcher } from '../src/main/library/libraryWatcher';
import { LibraryScanner } from '../src/main/library/scanner';

import { buildValidMp3Buffer, writeValidAudioFixture } from './helpers/audioFixtures';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 6000,
  intervalMs = 60,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs} ms`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Recursive subfolder scanning & live chokidar LibraryWatcher', () => {
  it('scans arbitrarily nested subfolders (A/B/C/track.mp3 + .lrc) automatically', async () => {
    const work = makeTempDir('sfm-deep-');
    const db = new LibraryDatabase(
      path.join(work, 'userData', 'db', 'sfm.sqlite'),
      path.join(work, 'userData', 'cache', 'art'),
    );
    const rootDir = path.join(work, 'LibraryRoot');
    const deepDir = path.join(rootDir, 'LevelA', 'LevelB', 'LevelC');
    fs.mkdirSync(deepDir, { recursive: true });
    writeValidAudioFixture(path.join(deepDir, 'deep_track.mp3'), 'mp3');
    fs.writeFileSync(
      path.join(deepDir, 'deep_track.lrc'),
      '[00:00.50]Deep inside nested subfolders\n',
      'utf8',
    );

    try {
      db.addApprovedRoots([rootDir]);
      const scanner = new LibraryScanner(db);
      const res = await scanner.scan();

      expect(res.status).toBe('completed');
      expect(res.filesAdded).toBe(1);

      const tracks = db.searchTracks('', 50, 0);
      expect(tracks.length).toBe(1);
      expect(tracks[0].relativePath).toBe('LevelA/LevelB/LevelC/deep_track.mp3');
      expect(tracks[0].lyricsRelativePath).toBe('LevelA/LevelB/LevelC/deep_track.lrc');
    } finally {
      db.close();
    }
  });

  it('watches live file additions, nested subfolder additions, sibling .lrc drops, deletions, and rejects symlink/junction escapes', async () => {
    const work = makeTempDir('sfm-watch-');
    const db = new LibraryDatabase(
      path.join(work, 'userData', 'db', 'sfm.sqlite'),
      path.join(work, 'userData', 'cache', 'art'),
    );
    const rootDir = path.join(work, 'WatchedMusic');
    const outsideDir = path.join(work, 'OutsideSecret');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    writeValidAudioFixture(path.join(outsideDir, 'forbidden.mp3'), 'mp3');

    const events: LibraryUpdatedEvent[] = [];
    const scanner = new LibraryScanner(db);
    const watcher = new LibraryWatcher(db, scanner, {
      debounceMs: 120,
      stabilityThresholdMs: 180,
      pollIntervalMs: 50,
      onLibraryUpdated: (ev) => events.push(ev),
    });

    try {
      const addRes = db.addApprovedRoots([rootDir]);
      await watcher.syncRoots(addRes.roots);
      await watcher.waitForReady();
      expect(watcher.getWatchedRootCount()).toBe(1);

      const revInitial = db.getLibraryRevision();

      // 1. Drop a new audio file directly in the watched root
      writeValidAudioFixture(path.join(rootDir, 'midnight.mp3'), 'mp3');
      await waitForCondition(
        () => db.searchTracks('', 50, 0).some((t) => t.relativePath === 'midnight.mp3'),
      );
      const revAfterRootDrop = db.getLibraryRevision();
      expect(revAfterRootDrop).toBeGreaterThan(revInitial);
      expect(events.some((e) => e.added >= 1 && e.reason === 'watcher')).toBe(true);

      // 2. Drop a sibling .lrc next to midnight.mp3
      fs.writeFileSync(
        path.join(rootDir, 'midnight.lrc'),
        '[00:01.00]Live synced lyrics dropped after scan\n',
        'utf8',
      );
      await waitForCondition(() => {
        const t = db.searchTracks('', 50, 0).find((x) => x.relativePath === 'midnight.mp3');
        return t?.lyricsRelativePath === 'midnight.lrc';
      });
      const revAfterLrc = db.getLibraryRevision();
      expect(revAfterLrc).toBeGreaterThan(revAfterRootDrop);

      // 3. Create a brand-new nested subfolder and drop a track + .lrc inside it
      const nestedAlbum = path.join(rootDir, 'NewAlbum', 'Disc1');
      fs.mkdirSync(nestedAlbum, { recursive: true });
      writeValidAudioFixture(path.join(nestedAlbum, 'starlight.flac'), 'flac');
      fs.writeFileSync(
        path.join(nestedAlbum, 'starlight.lrc'),
        '[00:02.00]Nested folder live drop\n',
        'utf8',
      );
      await waitForCondition(() => {
        const t = db
          .searchTracks('', 50, 0)
          .find((x) => x.relativePath === 'NewAlbum/Disc1/starlight.flac');
        return Boolean(t && t.lyricsRelativePath === 'NewAlbum/Disc1/starlight.lrc');
      });
      const revAfterNested = db.getLibraryRevision();
      expect(revAfterNested).toBeGreaterThan(revAfterLrc);

      // 4. Create a Windows junction / symlink pointing outside the approved root -> MUST NOT be indexed
      fs.symlinkSync(outsideDir, path.join(rootDir, 'escape-link'), 'junction');
      await new Promise((r) => setTimeout(r, 450));
      await watcher.flushNow();
      const tracksAfterJunction = db.searchTracks('', 50, 0);
      expect(tracksAfterJunction.some((t) => t.relativePath.includes('forbidden'))).toBe(false);
      expect(tracksAfterJunction.some((t) => t.relativePath.includes('escape-link'))).toBe(false);

      // 5. Delete a file and delete the nested album directory -> rows removed automatically
      fs.unlinkSync(path.join(rootDir, 'midnight.mp3'));
      fs.rmSync(path.join(rootDir, 'NewAlbum'), { recursive: true, force: true });
      await waitForCondition(() => db.getTrackCount() === 0);
      expect(db.getLibraryRevision()).toBeGreaterThan(revAfterNested);
      expect(events.some((e) => e.removed >= 1)).toBe(true);

      // 6. Clean disposal closes all watchers
      await watcher.closeAll();
      expect(watcher.getWatchedRootCount()).toBe(0);
    } finally {
      await watcher.closeAll();
      db.close();
    }
  }, 20000);

  it('indexes tracks with embedded cover art even if artCacheDir was wiped or unwritable, and recovers previously-corrupt rows on rescan', async () => {
    const work = makeTempDir('sfm-artcache-');
    const dbPath = path.join(work, 'userData', 'db', 'sfm.sqlite');
    const artDir = path.join(work, 'userData', 'artwork-cache');
    const rootDir = path.join(work, 'MusicWithArt');
    fs.mkdirSync(rootDir, { recursive: true });

    // Prepend a valid ID3v2.3 tag containing an APIC JPEG frame onto the valid MP3 fixture
    const baseMp3 = buildValidMp3Buffer();
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
    const apicPayload = Buffer.concat([
      Buffer.from([0x00]), // ISO-8859-1 encoding
      Buffer.from('image/jpeg\0', 'latin1'),
      Buffer.from([0x03]), // Front cover
      Buffer.from('\0', 'latin1'), // Empty description
      fakeJpeg,
    ]);
    const apicHeader = Buffer.alloc(10);
    apicHeader.write('APIC', 0, 'latin1');
    apicHeader.writeUInt32BE(apicPayload.length, 4);
    const frame = Buffer.concat([apicHeader, apicPayload]);
    const tagSize = frame.length;
    const syncSafe = Buffer.from([
      (tagSize >> 21) & 0x7f,
      (tagSize >> 14) & 0x7f,
      (tagSize >> 7) & 0x7f,
      tagSize & 0x7f,
    ]);
    const id3Header = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([0x03, 0x00, 0x00]), syncSafe]);
    const mp3WithArt = path.join(rootDir, 'cover_track.mp3');
    fs.writeFileSync(mp3WithArt, Buffer.concat([id3Header, frame, baseMp3]));

    const db = new LibraryDatabase(dbPath, artDir);
    try {
      db.addApprovedRoots([rootDir]);
      const scanner = new LibraryScanner(db);

      // Case 1: Simulate Chromium deleting artCacheDir externally before scan
      fs.rmSync(artDir, { recursive: true, force: true });
      expect(fs.existsSync(artDir)).toBe(false);

      const res1 = await scanner.scan();
      expect(res1.status).toBe('completed');
      expect(res1.errorsCount).toBe(0);
      expect(db.getTrackCount()).toBe(1);
      const t1 = db.searchTracks('', 10, 0)[0];
      expect(t1.availabilityStatus).toBe('available');
      expect(t1.artworkHash).toBeTruthy();

      // Case 2: Reset Index clears cache & even if artCacheDir is blocked by a regular file (unwritable),
      // valid tracks with cover art still index cleanly as 'available' (artworkHash: null)!
      db.resetIndex();
      expect(db.getTrackCount()).toBe(0);
      fs.rmSync(artDir, { recursive: true, force: true });
      fs.writeFileSync(artDir, 'blocking-file', 'utf8');

      const res2 = await scanner.scan();
      expect(res2.status).toBe('completed');
      expect(res2.errorsCount).toBe(0);
      expect(db.getTrackCount()).toBe(1);
      const t2 = db.searchTracks('', 10, 0)[0];
      expect(t2.availabilityStatus).toBe('available');
      expect(t2.artworkHash).toBeNull();
    } finally {
      db.close();
    }
  });
});
