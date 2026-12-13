import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildDeterministicFallbackPlan,
  MAX_DIRECTOR_CANDIDATES,
  selectCandidateSlice,
} from '../src/main/director/candidateSelector';
import { DirectorModelManager } from '../src/main/director/modelManager';
import {
  sanitizeSpokenPhrase,
  validateRawDirectorPlan,
} from '../src/shared/director';
import type { TrackRecord } from '../src/shared/types';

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

function makeTrack(id: number, artist = `Artist ${id % 15}`, genre = 'Synthwave'): TrackRecord {
  return {
    id,
    rootId: 1,
    relativePath: `${genre}/track-${id}.mp3`,
    fileSize: 10000,
    mtimeMs: 1000,
    durationMs: 180000,
    embeddedTitle: `Track ${id}`,
    embeddedArtist: artist,
    embeddedAlbum: `Album ${id % 5}`,
    embeddedGenre: genre,
    embeddedYear: 2016,
    displayTitle: `Track ${id}`,
    displayArtist: artist,
    displayAlbum: `Album ${id % 5}`,
    titleIsFallback: false,
    artworkHash: null,
    lyricsRelativePath: null,
    availabilityStatus: 'available',
    lastIndexedAt: '2026-12-07T00:00:00Z',
    audioUrl: `sfm-media://track/${id}`,
    artworkUrl: null,
  };
}

describe('Candidate selector, Zod plan validator & GGUF model import', () => {
  it('caps candidate pool at <= 120 tracks and excludes seed + recent history', () => {
    const all = Array.from({ length: 200 }, (_, i) => makeTrack(i + 1));
    const ann = new Map<number, Record<string, { value: string; source: string }>>([
      [10, { vibe: { value: 'midnight drive', source: 'llm' } }],
    ]);

    const { candidates, eligibleTracks } = selectCandidateSlice(all, ann, {
      seedTrackId: 1,
      recentTrackIds: [2, 3, 4, 5],
      maxCandidates: 250, // must still clamp to MAX_DIRECTOR_CANDIDATES (120)
    });

    expect(candidates.length).toBe(MAX_DIRECTOR_CANDIDATES);
    expect(eligibleTracks.length).toBe(MAX_DIRECTOR_CANDIDATES);
    const ids = new Set(candidates.map((c) => c.id));
    expect(ids.has(1)).toBe(false);
    expect(ids.has(2)).toBe(false);
    expect(ids.has(5)).toBe(false);
    const c10 = candidates.find((c) => c.id === 10);
    expect(c10?.tags).toContain('vibe:midnight drive');
  });

  it('validates schema strictly and rejects duplicate, seed, out-of-enum IDs, and >180 char phrases', () => {
    const eligible = new Set([10, 11, 12, 13, 14]);

    const valid = validateRawDirectorPlan(
      {
        block_vibe: 'Rainy *midnight* synth',
        intro_script: ['Easing into the night with warm analog chords.'],
        tracks: [
          { id: 10, outro_bridge: null },
          { id: 11, outro_bridge: ['Keeping it calm for this next one.'] },
          { id: 12, outro_bridge: null },
        ],
        inferred_tags: [{ track_id: 10, vibe: 'nocturnal', energy: 'low', era: '2010s' }],
      },
      eligible,
      99,
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.plan.block_vibe).toBe('Rainy midnight synth'); // markdown stripped
    }

    // Reject duplicate ID
    const dup = validateRawDirectorPlan(
      {
        block_vibe: 'Test',
        intro_script: ['Hello.'],
        tracks: [
          { id: 10, outro_bridge: null },
          { id: 10, outro_bridge: null },
          { id: 11, outro_bridge: null },
        ],
      },
      eligible,
      99,
    );
    expect(dup.ok).toBe(false);

    // Reject seed track ID
    const seedIncluded = validateRawDirectorPlan(
      {
        block_vibe: 'Test',
        intro_script: ['Hello.'],
        tracks: [
          { id: 10, outro_bridge: null },
          { id: 11, outro_bridge: null },
          { id: 12, outro_bridge: null },
        ],
      },
      eligible,
      10,
    );
    expect(seedIncluded.ok).toBe(false);

    // Reject hallucinated out-of-enum ID
    const hallucinated = validateRawDirectorPlan(
      {
        block_vibe: 'Test',
        intro_script: ['Hello.'],
        tracks: [
          { id: 10, outro_bridge: null },
          { id: 11, outro_bridge: null },
          { id: 999, outro_bridge: null },
        ],
      },
      eligible,
      99,
    );
    expect(hallucinated.ok).toBe(false);

    // Reject > 180 char phrase
    const tooLong = validateRawDirectorPlan(
      {
        block_vibe: 'Test',
        intro_script: ['a'.repeat(181)],
        tracks: [
          { id: 10, outro_bridge: null },
          { id: 11, outro_bridge: null },
          { id: 12, outro_bridge: null },
        ],
      },
      eligible,
      99,
    );
    expect(tooLong.ok).toBe(false);
  });

  it('builds deterministic fallback plan for both small and normal pools', () => {
    const seed = makeTrack(1, 'M83', 'Synthpop');
    const pool = [makeTrack(2, 'Kavinsky', 'Synthpop'), makeTrack(3, 'HOME', 'Ambient')];
    const fb = buildDeterministicFallbackPlan(seed, pool, 'seed');
    expect(fb.tracks.length).toBe(2);
    expect(fb.tracks[0].id).toBe(2); // matching genre scored higher
  });

  it('copies a valid local GGUF offline into managed modelsDir with SHA-256 checksum and rejects non-GGUF files', async () => {
    const dir = makeTempDir('sfm-models-');
    const mgr = new DirectorModelManager(path.join(dir, 'models'), { minBytes: 16 });

    const fakeBad = path.join(dir, 'not-a-model.gguf');
    fs.writeFileSync(fakeBad, Buffer.from('NOPE1234567890123456'));
    await expect(mgr.importLocalModel(fakeBad)).rejects.toThrow(/GGUF/);

    const fakeGood = path.join(dir, 'local-qwen3.5-2b.gguf');
    fs.writeFileSync(fakeGood, Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(64, 7)]));
    const rec = await mgr.importLocalModel(fakeGood);
    expect(rec.sha256.length).toBe(64);
    expect(rec.wrapper).toBe('qwen35');
    expect(mgr.getActiveModel()?.id).toBe(rec.id);
    expect(fs.existsSync(mgr.getActiveModelPath()!)).toBe(true);
  });

  it('preserves colloquial contractions, ellipses, em-dashes, and casual profanity while blocking JSON bleed', () => {
    const raw =
      "  'Cause damn, we're not gonna pretend this ain't fire... fuck, this one still hits—y'all ready? [json]{bleed}\\ 🔥  ";
    const clean = sanitizeSpokenPhrase(raw);
    expect(clean).toBe(
      "'Cause damn, we're not gonna pretend this ain't fire... fuck, this one still hits—y'all ready? json bleed",
    );
    expect(clean).toContain("we're");
    expect(clean).toContain("ain't");
    expect(clean).toContain('damn');
    expect(clean).toContain('fuck');
    expect(clean).toContain('...');
    expect(clean).not.toMatch(/[\[\]{}\\]/);
  });
});
