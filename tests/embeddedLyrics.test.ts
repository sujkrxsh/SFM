import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import {
  extractEmbeddedLyricsFromMetadata,
  resolveTrackLyrics,
} from '../src/main/library/lyricsExtractor';
import { LibraryScanner } from '../src/main/library/scanner';

import { buildValidFlacBuffer, buildValidMp3Buffer } from './helpers/audioFixtures';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildId3v23Tag(frames: Array<{ id: string; payload: Buffer }>): Buffer {
  const frameBufs = frames.map(({ id, payload }) => {
    const hdr = Buffer.alloc(10);
    hdr.write(id, 0, 'latin1');
    hdr.writeUInt32BE(payload.length, 4);
    return Buffer.concat([hdr, payload]);
  });
  const body = Buffer.concat(frameBufs);
  const size = body.length;
  const syncSafe = Buffer.from([
    (size >> 21) & 0x7f,
    (size >> 14) & 0x7f,
    (size >> 7) & 0x7f,
    size & 0x7f,
  ]);
  return Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([0x03, 0x00, 0x00]), syncSafe, body]);
}

function buildUsltPayload(text: string): Buffer {
  // encoding=0x03 (UTF-8) -> wait: ID3v2.3 uses 0x00 (latin1) or 0x01 (UTF-16 with BOM). Use 0x00 for ASCII/Latin1.
  return Buffer.concat([
    Buffer.from([0x00]), // ISO-8859-1
    Buffer.from('eng', 'latin1'),
    Buffer.from([0x00]), // empty content descriptor
    Buffer.from(text, 'latin1'),
  ]);
}

function buildSyltPayload(entries: Array<{ text: string; timestampMs: number }>): Buffer {
  const parts: Buffer[] = [
    Buffer.from([0x00]), // ISO-8859-1
    Buffer.from('eng', 'latin1'),
    Buffer.from([0x02]), // timestamp format = milliseconds
    Buffer.from([0x01]), // content type = lyrics
    Buffer.from([0x00]), // empty descriptor
  ];
  for (const e of entries) {
    const tsBuf = Buffer.alloc(4);
    tsBuf.writeUInt32BE(e.timestampMs, 0);
    parts.push(Buffer.from(e.text, 'latin1'), Buffer.from([0x00]), tsBuf);
  }
  return Buffer.concat(parts);
}

/**
 * Injects a Vorbis Comment metadata block (type 4) into a real FLAC buffer.
 */
function injectVorbisCommentIntoFlac(baseFlac: Buffer, comments: string[]): Buffer {
  // Minimal FLAC structure: 'fLaC' (4 bytes) + metadata blocks.
  // First block is STREAMINFO (header 4 bytes + 34 bytes = 38 bytes). Clear its last-block bit (0x80).
  const out = Buffer.from(baseFlac);
  const firstHeaderByte = out[4];
  const wasLast = (firstHeaderByte & 0x80) !== 0;
  out[4] = firstHeaderByte & 0x7f;

  // Locate offset right after STREAMINFO block
  const streamInfoLen = (out[5] << 16) | (out[6] << 8) | out[7];
  const insertOffset = 4 + 4 + streamInfoLen;

  const vendor = Buffer.from('SFMTest', 'utf8');
  const vendorLen = Buffer.alloc(4);
  vendorLen.writeUInt32LE(vendor.length, 0);
  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(comments.length, 0);
  const commentBufs = comments.map((c) => {
    const b = Buffer.from(c, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32LE(b.length, 0);
    return Buffer.concat([len, b]);
  });
  const vcBody = Buffer.concat([vendorLen, vendor, countBuf, ...commentBufs]);
  const vcHeader = Buffer.alloc(4);
  vcHeader[0] = (wasLast ? 0x80 : 0x00) | 4; // VORBIS_COMMENT = 4
  vcHeader[1] = (vcBody.length >> 16) & 0xff;
  vcHeader[2] = (vcBody.length >> 8) & 0xff;
  vcHeader[3] = vcBody.length & 0xff;

  return Buffer.concat([out.subarray(0, insertOffset), vcHeader, vcBody, out.subarray(insertOffset)]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Embedded lyrics extraction, priority, and scanner integration', () => {
  it('extracts Vorbis SYNCEDLYRICS, Enhanced LRC in iTunes ©lyr, SYLT frames, unsynced fallback, and ignores LYRICIST', () => {
    // 1. Vorbis SYNCEDLYRICS preferred over plain LYRICS, ignoring LYRICIST
    const vorbisMeta = {
      common: {
        lyrics: [{ text: 'Plain line one\nPlain line two', syncText: [] }],
      },
      native: {
        vorbis: [
          { id: 'LYRICIST', value: 'Should Be Ignored' },
          { id: 'LYRICS', value: 'Plain line one\nPlain line two' },
          { id: 'SYNCEDLYRICS', value: '[00:04.25]First synced line\n[00:09.50]Second synced line' },
        ],
      },
    } as unknown as Parameters<typeof extractEmbeddedLyricsFromMetadata>[0];

    const vorbisDoc = extractEmbeddedLyricsFromMetadata(vorbisMeta);
    expect(vorbisDoc).not.toBeNull();
    expect(vorbisDoc!.synced).toBe(true);
    expect(vorbisDoc!.source).toBe('embedded');
    expect(vorbisDoc!.lines).toEqual([
      { timeMs: 4250, text: 'First synced line' },
      { timeMs: 9500, text: 'Second synced line' },
    ]);

    // 2. iTunes ©lyr with Enhanced LRC inline <mm:ss.xx> tags stripped cleanly
    const itunesMeta = {
      common: {},
      native: {
        iTunes: [
          {
            id: '©lyr',
            value: '[00:01.82]<00:01.82>Yo <00:02.04>soy <00:02.36>pablo<00:05.14>\n[00:05.50]<00:05.50>midnight radio',
          },
        ],
      },
    } as unknown as Parameters<typeof extractEmbeddedLyricsFromMetadata>[0];

    const itunesDoc = extractEmbeddedLyricsFromMetadata(itunesMeta);
    expect(itunesDoc?.synced).toBe(true);
    expect(itunesDoc?.wordSynced).toBe(true);
    expect(itunesDoc?.lines.map((l) => ({ timeMs: l.timeMs, text: l.text }))).toEqual([
      { timeMs: 1820, text: 'Yo soy pablo' },
      { timeMs: 5500, text: 'midnight radio' },
    ]);
    expect(itunesDoc?.lines[0].words).toEqual([
      { startMs: 1820, endMs: 2040, text: 'Yo', trailingSpace: true },
      { startMs: 2040, endMs: 2360, text: 'soy', trailingSpace: true },
      { startMs: 2360, endMs: 5140, text: 'pablo' },
    ]);

    // 3. Unsynced plain fallback when no timestamps exist
    const plainMeta = {
      common: {},
      native: {
        vorbis: [
          { id: 'LYRICIST', value: 'Writer Name Only' },
          { id: 'UNSYNCEDLYRICS', value: 'Line A\n\nLine B\nLine C' },
        ],
      },
    } as unknown as Parameters<typeof extractEmbeddedLyricsFromMetadata>[0];

    const plainDoc = extractEmbeddedLyricsFromMetadata(plainMeta);
    expect(plainDoc?.synced).toBe(false);
    expect(plainDoc?.source).toBe('embedded');
    expect(plainDoc?.lines.map((l) => l.text)).toEqual(['Line A', 'Line B', 'Line C']);

    // 4. LYRICIST alone does NOT count as lyrics
    const lyricistOnly = {
      common: {},
      native: { vorbis: [{ id: 'LYRICIST', value: 'Only A Credit' }] },
    } as unknown as Parameters<typeof extractEmbeddedLyricsFromMetadata>[0];
    expect(extractEmbeddedLyricsFromMetadata(lyricistOnly)).toBeNull();
  });

  it('scans and resolves real FLAC Vorbis LRC, MP3 USLT LRC, MP3 SYLT frames, unsynced plain lyrics, external .lrc precedence, and refreshes migrated unknown rows', async () => {
    const work = makeTempDir('sfm-lyrics-');
    const rootDir = path.join(work, 'Music');
    fs.mkdirSync(rootDir, { recursive: true });

    const baseMp3 = buildValidMp3Buffer();
    const baseFlac = buildValidFlacBuffer();

    // 1. FLAC with Vorbis SYNCEDLYRICS
    const flacWithLrc = injectVorbisCommentIntoFlac(baseFlac, [
      'SYNCEDLYRICS=[00:01.20]Vorbis synced one\n[00:04.80]Vorbis synced two',
    ]);
    fs.writeFileSync(path.join(rootDir, 'vorbis_synced.flac'), flacWithLrc);

    // 2. MP3 with ID3v2 USLT containing LRC timestamps
    const mp3UsltLrc = Buffer.concat([
      buildId3v23Tag([
        {
          id: 'USLT',
          payload: buildUsltPayload('[00:02.00]USLT synced alpha\n[00:05.50]USLT synced beta'),
        },
      ]),
      baseMp3,
    ]);
    fs.writeFileSync(path.join(rootDir, 'uslt_synced.mp3'), mp3UsltLrc);

    // 3. MP3 with native ID3v2 SYLT frame
    const mp3Sylt = Buffer.concat([
      buildId3v23Tag([
        {
          id: 'SYLT',
          payload: buildSyltPayload([
            { text: 'SYLT frame one', timestampMs: 1500 },
            { text: 'SYLT frame two', timestampMs: 4200 },
          ]),
        },
      ]),
      baseMp3,
    ]);
    fs.writeFileSync(path.join(rootDir, 'sylt_synced.mp3'), mp3Sylt);

    // 4. MP3 with unsynced plain USLT lyrics
    const mp3Plain = Buffer.concat([
      buildId3v23Tag([
        {
          id: 'USLT',
          payload: buildUsltPayload('Static verse one\nStatic verse two'),
        },
      ]),
      baseMp3,
    ]);
    fs.writeFileSync(path.join(rootDir, 'plain_unsynced.mp3'), mp3Plain);

    // 5. MP3 with BOTH embedded synced USLT AND external sibling .lrc -> external .lrc MUST win
    fs.writeFileSync(path.join(rootDir, 'override_test.mp3'), mp3UsltLrc);
    fs.writeFileSync(
      path.join(rootDir, 'override_test.lrc'),
      '[00:00.50]External override wins\n',
      'utf8',
    );

    const db = new LibraryDatabase(
      path.join(work, 'userData', 'db', 'sfm.sqlite'),
      path.join(work, 'userData', 'artwork-cache'),
    );

    try {
      db.addApprovedRoots([rootDir]);
      const scanner = new LibraryScanner(db);
      const scanRes = await scanner.scan();
      expect(scanRes.status).toBe('completed');
      expect(scanRes.filesAdded).toBe(5);
      expect(scanRes.errorsCount).toBe(0);

      const tracks = db.searchTracks('', 50, 0);
      const byFile = new Map(tracks.map((t) => [t.relativePath, t]));

      expect(byFile.get('vorbis_synced.flac')?.lyricsMode).toBe('synced');
      expect(byFile.get('vorbis_synced.flac')?.hasLyrics).toBe(true);
      expect(byFile.get('uslt_synced.mp3')?.lyricsMode).toBe('synced');
      expect(byFile.get('sylt_synced.mp3')?.lyricsMode).toBe('synced');
      expect(byFile.get('plain_unsynced.mp3')?.lyricsMode).toBe('unsynced');
      expect(byFile.get('plain_unsynced.mp3')?.hasLyrics).toBe(true);
      expect(byFile.get('override_test.mp3')?.lyricsMode).toBe('synced');

      const root = db.listRoots()[0];

      // Verify on-demand lyrics resolution for every mode + precedence
      const vorbisDoc = await resolveTrackLyrics(root.canonicalPath, 'vorbis_synced.flac', null);
      expect(vorbisDoc?.synced).toBe(true);
      expect(vorbisDoc?.source).toBe('embedded');
      expect(vorbisDoc?.lines).toEqual([
        { timeMs: 1200, text: 'Vorbis synced one' },
        { timeMs: 4800, text: 'Vorbis synced two' },
      ]);

      const usltDoc = await resolveTrackLyrics(root.canonicalPath, 'uslt_synced.mp3', null);
      expect(usltDoc?.synced).toBe(true);
      expect(usltDoc?.lines[0]).toEqual({ timeMs: 2000, text: 'USLT synced alpha' });

      const syltDoc = await resolveTrackLyrics(root.canonicalPath, 'sylt_synced.mp3', null);
      expect(syltDoc?.synced).toBe(true);
      expect(syltDoc?.lines).toEqual([
        { timeMs: 1500, text: 'SYLT frame one' },
        { timeMs: 4200, text: 'SYLT frame two' },
      ]);

      const plainDoc = await resolveTrackLyrics(root.canonicalPath, 'plain_unsynced.mp3', null);
      expect(plainDoc?.synced).toBe(false);
      expect(plainDoc?.source).toBe('embedded');
      expect(plainDoc?.lines.map((l) => l.text)).toEqual(['Static verse one', 'Static verse two']);

      const overrideDoc = await resolveTrackLyrics(
        root.canonicalPath,
        'override_test.mp3',
        'override_test.lrc',
      );
      expect(overrideDoc?.synced).toBe(true);
      expect(overrideDoc?.source).toBe('external_lrc');
      expect(overrideDoc?.lines).toEqual([{ timeMs: 500, text: 'External override wins' }]);

      // Verify migrated 'unknown' rows automatically refresh lyrics_mode on next scan without deleting DB
      const vorbisTrack = byFile.get('vorbis_synced.flac')!;
      // Simulate pre-v4 migrated row by setting lyrics_mode = 'unknown' directly
      (db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db
        .prepare("UPDATE tracks SET lyrics_mode = 'unknown' WHERE id = ?")
        .run(vorbisTrack.id);

      const scan2 = await scanner.scan();
      expect(scan2.status).toBe('completed');
      const refreshed = db.searchTracks('', 50, 0).find((t) => t.id === vorbisTrack.id);
      expect(refreshed?.lyricsMode).toBe('synced');
      expect(refreshed?.hasLyrics).toBe(true);
    } finally {
      db.close();
    }
  });
});
