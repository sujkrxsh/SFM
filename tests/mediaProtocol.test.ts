import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import { LibraryScanner } from '../src/main/library/scanner';
import {
  handleMediaProtocolRequest,
  parseByteRangeHeader,
} from '../src/main/protocol/mediaProtocol';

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

describe('sfm-media:// protocol handler (ADR-011)', () => {
  it('parses valid and invalid HTTP Range headers', () => {
    expect(parseByteRangeHeader('bytes=0-1023', 5000)).toEqual({ start: 0, end: 1023 });
    expect(parseByteRangeHeader('bytes=4000-', 5000)).toEqual({ start: 4000, end: 4999 });
    expect(parseByteRangeHeader('bytes=-500', 5000)).toEqual({ start: 4500, end: 4999 });
    expect(parseByteRangeHeader('bytes=6000-7000', 5000)).toBe('invalid');
    expect(parseByteRangeHeader('bytes=500-200', 5000)).toBe('invalid');
    expect(parseByteRangeHeader('items=0-5', 5000)).toBe('invalid');
  });

  it('serves 200 and 206 Range streams for approved tracks and rejects traversal/post-scan junction escapes', async () => {
    const work = makeTempDir('sfm-proto-');
    const userData = path.join(work, 'userData');
    const root = path.join(work, 'Library');
    const albumDir = path.join(root, 'Album');
    const outsideDir = path.join(work, 'Outside');
    fs.mkdirSync(albumDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const trackPath = path.join(albumDir, 'sample.mp3');
    writeValidAudioFixture(trackPath, 'mp3');
    const fullBytes = fs.readFileSync(trackPath);

    const db = new LibraryDatabase(
      path.join(userData, 'db', 'sfm.sqlite'),
      path.join(userData, 'cache', 'art'),
    );

    try {
      db.addApprovedRoots([root]);
      const scanner = new LibraryScanner(db);
      await scanner.scan();
      const [track] = db.searchTracks('', 10, 0);
      expect(track).toBeDefined();

      // Full 200 stream
      const fullRes = handleMediaProtocolRequest(
        new Request(`sfm-media://track/${track.id}`),
        db,
      );
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get('accept-ranges')).toBe('bytes');
      const fullBuf = Buffer.from(await fullRes.arrayBuffer());
      expect(fullBuf.equals(fullBytes)).toBe(true);

      // 206 Partial Content Range request
      const rangeRes = handleMediaProtocolRequest(
        new Request(`sfm-media://track/${track.id}`, {
          headers: { Range: 'bytes=100-599' },
        }),
        db,
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get('content-range')).toBe(`bytes 100-599/${fullBytes.length}`);
      expect(rangeRes.headers.get('content-length')).toBe('500');
      const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
      expect(rangeBuf.equals(fullBytes.subarray(100, 600))).toBe(true);

      // 416 out-of-bounds range
      const oobRes = handleMediaProtocolRequest(
        new Request(`sfm-media://track/${track.id}`, {
          headers: { Range: `bytes=${fullBytes.length + 10}-` },
        }),
        db,
      );
      expect(oobRes.status).toBe(416);

      // Reject traversal, non-numeric IDs, and file://
      expect(handleMediaProtocolRequest(new Request('file:///C:/Windows/win.ini'), db).status).toBe(403);
      expect(handleMediaProtocolRequest(new Request('sfm-media://track/..%2Fsecret'), db).status).toBe(403);
      expect(handleMediaProtocolRequest(new Request('sfm-media://track/abc'), db).status).toBe(400);
      expect(handleMediaProtocolRequest(new Request('sfm-media://art/../../../etc/passwd'), db).status).toBe(403);

      // Post-scan attack: replace Album dir with a Windows junction pointing outside root
      fs.copyFileSync(trackPath, path.join(outsideDir, 'sample.mp3'));
      fs.rmSync(albumDir, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, albumDir, 'junction');

      const escapedRes = handleMediaProtocolRequest(
        new Request(`sfm-media://track/${track.id}`),
        db,
      );
      expect(escapedRes.status).toBe(403);
      expect(db.getTrackWithRoot(track.id)?.track.availabilityStatus).toBe('missing');
    } finally {
      db.close();
    }
  });
});
