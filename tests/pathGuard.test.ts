import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canonicalizeDirectoryRoot,
  deduplicateApprovedRoots,
  isSubpathOrEqual,
  resolveFileInsideApprovedRoot,
  validateRelativePath,
} from '../src/main/security/pathGuard';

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

describe('pathGuard — approved-roots containment & deduplication', () => {
  it('distinguishes descendants from sibling prefix collisions on Windows', () => {
    expect(isSubpathOrEqual('C:\\Music\\SFM\\track.mp3', 'C:\\Music\\SFM', 'win32')).toBe(true);
    expect(isSubpathOrEqual('c:\\music\\sfm', 'C:\\Music\\SFM', 'win32')).toBe(true);
    expect(isSubpathOrEqual('C:\\Music\\SFM2\\track.mp3', 'C:\\Music\\SFM', 'win32')).toBe(false);
    expect(isSubpathOrEqual('C:\\Music\\track.mp3', 'C:\\Music\\SFM', 'win32')).toBe(false);
  });

  it('rejects absolute paths, drive prefixes, traversal segments, and null bytes', () => {
    expect(() => validateRelativePath('../secret.mp3')).toThrow();
    expect(() => validateRelativePath('album/../../secret.mp3')).toThrow();
    expect(() => validateRelativePath('C:\\Music\\a.mp3')).toThrow();
    expect(() => validateRelativePath('/etc/passwd')).toThrow();
    expect(() => validateRelativePath('a\0b.mp3')).toThrow();
    expect(validateRelativePath('album\\disc1\\track.flac')).toBe('album/disc1/track.flac');
  });

  it('deduplicates nested and overlapping roots cleanly', () => {
    const existing = [
      { id: 1, canonicalPath: 'C:\\Audio\\Rock' },
      { id: 2, canonicalPath: 'C:\\Audio\\Jazz\\Miles' },
    ];
    const incoming = [
      { canonicalPath: 'C:\\Audio\\Rock\\Subfolder', displayName: 'Subfolder' }, // covered by existing #1
      { canonicalPath: 'C:\\Audio\\Jazz', displayName: 'Jazz' }, // parent of existing #2
      { canonicalPath: 'C:\\Audio\\Jazz\\Coltrane', displayName: 'Coltrane' }, // covered by incoming Jazz
      { canonicalPath: 'D:\\Ambient', displayName: 'Ambient' }, // independent root
    ];

    const res = deduplicateApprovedRoots(existing, incoming, 'win32');
    expect(res.toInsert.map((r) => r.canonicalPath).sort()).toEqual([
      'C:\\Audio\\Jazz',
      'D:\\Ambient',
    ]);
    expect(res.childRootIdsToMerge).toEqual([2]);
    expect(res.deduplicatedPaths).toContain('C:\\Audio\\Rock\\Subfolder');
    expect(res.deduplicatedPaths).toContain('C:\\Audio\\Jazz\\Coltrane');
  });

  it('allows valid files inside approved root and rejects escaping Windows junctions', () => {
    const base = makeTempDir('sfm-pg-');
    const approved = path.join(base, 'Approved');
    const outside = path.join(base, 'Outside');
    fs.mkdirSync(approved, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const insideFile = path.join(approved, 'song.mp3');
    const outsideFile = path.join(outside, 'secret.mp3');
    fs.writeFileSync(insideFile, 'ok');
    fs.writeFileSync(outsideFile, 'secret');

    const rootInfo = canonicalizeDirectoryRoot(approved);
    expect(resolveFileInsideApprovedRoot(rootInfo.canonicalPath, 'song.mp3')).toBe(
      fs.realpathSync(insideFile),
    );

    // Create a Windows directory junction inside Approved pointing to Outside
    const junctionPath = path.join(approved, 'escape-link');
    fs.symlinkSync(outside, junctionPath, 'junction');

    // Selecting the junction itself as a root must fail
    expect(() => canonicalizeDirectoryRoot(junctionPath)).toThrow();
    // Resolving a file through the junction must fail
    expect(() => resolveFileInsideApprovedRoot(rootInfo.canonicalPath, 'escape-link/secret.mp3')).toThrow();
  });
});
