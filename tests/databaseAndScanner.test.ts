import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import { LibraryScanner } from '../src/main/library/scanner';

import { writeValidAudioFixture } from './helpers/audioFixtures';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('LibraryDatabase & LibraryScanner — Phase 1 integration', () => {
  it('enables WAL, scans all 6 formats, ignores sibling/junction escapes, handles incremental rescan, missing roots, and Reset Index', async () => {
    const work = makeTempDir('sfm-scan-');
    const userData = path.join(work, 'userData');
    const dbPath = path.join(userData, 'db', 'sfm.sqlite');
    const artDir = path.join(userData, 'cache', 'art');

    const rootA = path.join(work, 'MyTracksA');
    const rootB = path.join(work, 'ExtraFolderB');
    const siblingUnapproved = path.join(work, 'UnapprovedSibling');
    fs.mkdirSync(path.join(rootA, 'Sub Album'), { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    fs.mkdirSync(siblingUnapproved, { recursive: true });

    // Populate supported audio fixtures across approved roots (self-contained, zero external files)
    writeValidAudioFixture(path.join(rootA, 'track1.mp3'), 'mp3');
    writeValidAudioFixture(path.join(rootA, 'Sub Album', 'track2.flac'), 'flac');
    writeValidAudioFixture(path.join(rootA, 'track3.wav'), 'wav');
    writeValidAudioFixture(path.join(rootB, 'track4.mp3'), 'mp3');
    writeValidAudioFixture(path.join(rootB, 'track5.flac'), 'flac');
    writeValidAudioFixture(path.join(rootB, 'track6.wav'), 'wav');
    // Adjacent sibling .lrc (mixed case extension)
    fs.writeFileSync(path.join(rootA, 'track1.LRC'), '[00:01.00]Hello SFM\n', 'utf8');
    // Corrupt media file inside approved root
    fs.writeFileSync(path.join(rootA, 'corrupt.mp3'), Buffer.from('not-real-audio-bytes'));
    // Tempting audio in unapproved sibling + junction inside rootA pointing to it
    writeValidAudioFixture(path.join(siblingUnapproved, 'forbidden.mp3'), 'mp3');
    fs.symlinkSync(siblingUnapproved, path.join(rootA, 'escaped-junction'), 'junction');

    const db = new LibraryDatabase(dbPath, artDir);
    try {
      expect(db.journalMode.toLowerCase()).toBe('wal');
      const revStart = db.getLibraryRevision();

      // Add nested child of rootA together with rootA and rootB -> nested child deduplicated
      const addRes = db.addApprovedRoots([rootA, path.join(rootA, 'Sub Album'), rootB]);
      expect(addRes.roots.length).toBe(2);
      expect(addRes.deduplicatedPaths.length).toBe(1);
      expect(db.getLibraryRevision()).toBeGreaterThan(revStart);

      const scanner = new LibraryScanner(db);
      const firstScan = await scanner.scan();
      expect(firstScan.status).toBe('completed');
      expect(firstScan.filesSeen).toBe(7); // 6 valid + 1 corrupt (0 from unapproved sibling/junction!)
      expect(firstScan.filesAdded).toBe(6);
      expect(firstScan.errorsCount).toBe(1);

      const tracks = db.searchTracks('', 100, 0);
      expect(tracks.length).toBe(6);
      expect(tracks.some((t) => t.relativePath.includes('forbidden'))).toBe(false);

      const track1 = tracks.find((t) => t.relativePath === 'track1.mp3')!;
      expect(track1.lyricsRelativePath).toBe('track1.LRC');
      expect(track1.audioUrl).toBe(`sfm-media://track/${track1.id}`);

      // Record playback history to verify missing-root & Reset Index preservation
      db.recordPlayback({
        trackId: track1.id,
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        completionReason: 'completed',
      });
      expect(db.getPlaybackHistoryCount()).toBe(1);

      // Second incremental scan with no changes skips all 7 files (6 valid + 1 corrupt cached)
      const secondScan = await scanner.scan();
      expect(secondScan.filesAdded).toBe(0);
      expect(secondScan.filesChanged).toBe(0);
      expect(secondScan.filesSkipped).toBe(7);

      // Remove one file -> full scan reconciles deletion
      fs.unlinkSync(path.join(rootB, 'track6.wav'));
      const thirdScan = await scanner.scan();
      expect(thirdScan.filesRemoved).toBe(1);
      expect(db.getTrackCount()).toBe(5);

      // Simulate missing/moved rootB -> non-destructive status='missing', playback_history preserved
      const movedRootB = path.join(work, 'MovedFolderB');
      fs.renameSync(rootB, movedRootB);
      const validated = db.validateRootsOnStartup();
      const missingB = validated.find((r) => r.displayName === 'ExtraFolderB')!;
      expect(missingB.status).toBe('missing');
      expect(db.getPlaybackHistoryCount()).toBe(1);

      // Relocate rootB -> active again and history preserved
      const reloc = db.relocateRoot(missingB.id, movedRootB);
      expect(reloc.root?.status).toBe('active');
      expect(db.getPlaybackHistoryCount()).toBe(1);

      // ADR-010: Reset Index wipes tracks while preserving library_roots and playback_history
      const revBeforeReset = db.getLibraryRevision();
      const resetRes = db.resetIndex();
      expect(resetRes.libraryRevision).toBeGreaterThan(revBeforeReset);
      expect(db.getTrackCount()).toBe(0);
      expect(db.listRoots().length).toBe(2);
      expect(db.getPlaybackHistoryCount()).toBe(1);
    } finally {
      db.close();
    }
  });
});
