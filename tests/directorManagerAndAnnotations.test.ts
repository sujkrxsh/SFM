import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import { DirectorManager } from '../src/main/director/directorManager';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setupDbWithTracks(count: number) {
  const dir = makeTempDir('sfm-dirmgr-');
  const db = new LibraryDatabase(
    path.join(dir, 'db', 'sfm.sqlite'),
    path.join(dir, 'cache', 'art'),
  );
  const musicDir = path.join(dir, 'Music');
  fs.mkdirSync(musicDir, { recursive: true });
  const { roots } = db.addApprovedRoots([musicDir]);
  const rootId = roots[0].id;

  const now = new Date().toISOString();
  db.upsertTracksBatch(
    Array.from({ length: count }, (_, i) => ({
      rootId,
      relativePath: `track-${i + 1}.mp3`,
      fileSize: 5000,
      mtimeMs: 1000,
      durationMs: 180000,
      embeddedTitle: `Song ${i + 1}`,
      embeddedArtist: `Artist ${i + 1}`,
      embeddedAlbum: 'Late Night',
      embeddedGenre: i % 2 === 0 ? 'Synthwave' : 'Ambient',
      embeddedYear: 2020,
      artworkHash: null,
      lyricsRelativePath: null,
      availabilityStatus: 'available',
      lastIndexedAt: now,
    })),
  );
  return { dir, db, tracks: db.getAllAvailableTracks() };
}

describe('DirectorManager — annotations provenance, stale revision rejection, and fallbacks', () => {
  it('persists LLM inferred tags with source=llm without overwriting source=user annotations', async () => {
    const { dir, db, tracks } = setupDbWithTracks(6);
    try {
      // Pre-seed a user annotation on track[1].id for 'vibe'
      db.upsertUserAnnotation(tracks[1].id, 'vibe', 'user-curated-midnight');

      const manager = new DirectorManager({
        db,
        modelsDir: path.join(dir, 'models'),
        workerScriptPath: 'mock.mjs',
        workerRunner: async (input) => ({
          requestId: input.requestId,
          ok: true,
          gpuDetected: 'vulkan',
          loadMs: 100,
          generateMs: 200,
          peakRssMb: 512,
          error: null,
          rawPlan: {
            block_vibe: 'Nocturnal Glow',
            intro_script: ['Easing smoothly into the midnight stretch.'],
            tracks: [
              { id: tracks[1].id, outro_bridge: null },
              { id: tracks[2].id, outro_bridge: ['Drifting deeper into the night.'] },
              { id: tracks[3].id, outro_bridge: null },
            ],
            inferred_tags: [
              { track_id: tracks[1].id, vibe: 'llm-guess', energy: 'low', era: '2010s' },
              { track_id: tracks[2].id, vibe: 'dreamy', energy: 'medium', era: '2020s' },
            ],
          },
        }),
      });

      const res = await manager.planBlock({
        requestId: 'req-1',
        mode: 'seed',
        seedTrackId: tracks[0].id,
        libraryRevision: db.getLibraryRevision(),
      });

      expect(res.source).toBe('llm');
      expect(res.tracks.length).toBe(3);
      expect(res.annotationsPersisted).toBe(5); // track[1].vibe skipped because user row exists

      const rawTrack1 = db.getRawAnnotationsForTrack(tracks[1].id);
      expect(rawTrack1.find((r) => r.fieldName === 'vibe')).toMatchObject({
        value: 'user-curated-midnight',
        source: 'user',
      });
      expect(rawTrack1.find((r) => r.fieldName === 'energy')).toMatchObject({
        value: 'low',
        source: 'llm',
      });
      const rawTrack2 = db.getRawAnnotationsForTrack(tracks[2].id);
      expect(rawTrack2.find((r) => r.fieldName === 'vibe')).toMatchObject({
        value: 'dreamy',
        source: 'llm',
      });
    } finally {
      db.close();
    }
  });

  it('rejects stale libraryRevision plans (both upfront and mid-plan) and falls back cleanly on <3 tracks or missing GGUF', async () => {
    const { dir, db, tracks } = setupDbWithTracks(5);
    try {
      const rev = db.getLibraryRevision();

      // 1. Mid-plan mutation bumps library_revision -> stale plan rejected
      const staleMgr = new DirectorManager({
        db,
        modelsDir: path.join(dir, 'models'),
        workerScriptPath: 'mock.mjs',
        workerRunner: async (input) => {
          db.bumpLibraryRevision(); // simulate scan finishing mid-plan
          return {
            requestId: input.requestId,
            ok: true,
            gpuDetected: 'vulkan',
            loadMs: 50,
            generateMs: 50,
            peakRssMb: 300,
            error: null,
            rawPlan: {
              block_vibe: 'Stale',
              intro_script: ['Stale intro.'],
              tracks: [
                { id: tracks[1].id, outro_bridge: null },
                { id: tracks[2].id, outro_bridge: null },
                { id: tracks[3].id, outro_bridge: null },
              ],
            },
          };
        },
      });

      const staleRes = await staleMgr.planBlock({
        requestId: 'req-stale',
        mode: 'seed',
        seedTrackId: tracks[0].id,
        libraryRevision: rev,
      });
      expect(staleRes.source).toBe('fallback');
      expect(staleRes.staleRejected).toBe(true);

      // 2. Missing GGUF without custom runner -> deterministic fallback without network calls
      const noModelMgr = new DirectorManager({
        db,
        modelsDir: path.join(dir, 'empty-models'),
        workerScriptPath: 'mock.mjs',
      });
      const fbRes = await noModelMgr.planBlock({
        requestId: 'req-no-gguf',
        mode: 'seed',
        seedTrackId: tracks[0].id,
        libraryRevision: db.getLibraryRevision(),
      });
      expect(fbRes.source).toBe('fallback');
      expect(fbRes.fallbackReason).toContain('No local GGUF model imported');
      expect(fbRes.tracks.length).toBeGreaterThanOrEqual(3);
    } finally {
      db.close();
    }

    // 3. Fewer than 3 eligible tracks -> deterministic fallback immediately
    const small = setupDbWithTracks(2);
    try {
      const smallMgr = new DirectorManager({
        db: small.db,
        modelsDir: path.join(small.dir, 'models'),
        workerScriptPath: 'mock.mjs',
        workerRunner: async () => {
          throw new Error('Worker should not be called when < 3 eligible tracks');
        },
      });
      const res = await smallMgr.planBlock({
        requestId: 'req-small',
        mode: 'seed',
        seedTrackId: small.tracks[0].id,
        libraryRevision: small.db.getLibraryRevision(),
      });
      expect(res.source).toBe('fallback');
      expect(res.tracks.length).toBe(1);
    } finally {
      small.db.close();
    }
  });
});
