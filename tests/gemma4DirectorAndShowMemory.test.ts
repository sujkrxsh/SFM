import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import {
  FOCUSED_DIRECTOR_CANDIDATES,
  MAX_DIRECTOR_CANDIDATES,
  selectCandidateSlice,
} from '../src/main/director/candidateSelector';
import { buildDirectorGbnf } from '../src/main/director/directorGrammar';
import {
  DIRECTOR_BACKGROUND_TIMEOUT_MS,
  DIRECTOR_LARGE_BACKGROUND_TIMEOUT_MS,
  DIRECTOR_LARGE_TIMEOUT_MS,
  DIRECTOR_STANDARD_BACKGROUND_TIMEOUT_MS,
  DIRECTOR_STANDARD_TIMEOUT_MS,
  DIRECTOR_TIMEOUT_MS,
  DirectorManager,
  getDirectorTimeoutMs,
} from '../src/main/director/directorManager';
import {
  buildUserPrompt,
  resolveWorkerContextSize,
  resolveWorkerSampling,
  type WorkerPlanInput,
} from '../src/main/director/directorWorker';
import { DirectorModelManager } from '../src/main/director/modelManager';
import {
  BroadcastDirector,
  type BroadcastAudioAdapter,
} from '../src/renderer/audio/broadcastDirector';
import {
  formatLocalClockLabel,
  inferLlmMetadata,
  validateRawDirectorPlan,
  type SessionTrackFeedback,
} from '../src/shared/director';
import type { TtsBinaryPayload } from '../src/shared/ttsFrame';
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

function makeTrack(
  id: number,
  opts: {
    title?: string;
    artist?: string;
    album?: string;
    genre?: string;
    folder?: string;
  } = {},
): TrackRecord {
  const title = opts.title ?? `Track ${id}`;
  const artist = opts.artist ?? `Artist ${id % 25}`;
  const album = opts.album ?? `Album ${id % 10}`;
  const genre = opts.genre ?? 'Electronic';
  const folder = opts.folder ?? genre;
  return {
    id,
    rootId: 1,
    relativePath: `${folder}/${title.replace(/\s+/g, '_')}.flac`,
    fileSize: 200_000,
    mtimeMs: 1_700_000_000_000,
    durationMs: 210_000,
    embeddedTitle: title,
    embeddedArtist: artist,
    embeddedAlbum: album,
    embeddedGenre: genre,
    embeddedYear: 2022,
    displayTitle: title,
    displayArtist: artist,
    displayAlbum: album,
    titleIsFallback: false,
    artworkHash: null,
    lyricsRelativePath: null,
    availabilityStatus: 'available',
    lastIndexedAt: '2026-12-07T00:00:00Z',
    audioUrl: `sfm-media://track/${id}`,
    artworkUrl: null,
  };
}

function makeFakeVoice(requestId: string, phrases: string[]): TtsBinaryPayload {
  return {
    meta: {
      requestId,
      sampleRate: 24000,
      channels: 1,
      sampleFormat: 'pcm16',
      durationMs: 2400,
      cues: [{ text: phrases.join(' '), startMs: 0, endMs: 2400 }],
    },
    wavBytes: new Uint8Array(64),
  };
}

describe('BYO GGUF Metadata Inference, Context Size, Sampling & Tier Timeouts', () => {
  it('starts empty with zero built-in models, infers wrapper/tier from any GGUF, and scales context & timeouts cleanly', () => {
    const dir = makeTempDir('sfm-byo-default-');
    const mgr = new DirectorModelManager(path.join(dir, 'models'));
    expect(mgr.getActiveModelId()).toBeNull();
    expect(mgr.listInstalledModels()).toEqual([]);

    expect(inferLlmMetadata('gemma-4-E4B-it-Q4_K_M.gguf', 4.9 * 1024 ** 3)).toMatchObject({
      wrapper: 'gemma4',
      tier: 'standard',
    });
    expect(inferLlmMetadata('Qwen3.5-2B-Q4_K_M.gguf', 1.2 * 1024 ** 3)).toMatchObject({
      wrapper: 'qwen35',
      tier: 'compact',
    });
    expect(inferLlmMetadata('Llama-3.2-8B-Instruct-Q4_K_M.gguf', 7.2 * 1024 ** 3)).toMatchObject({
      wrapper: 'auto',
      tier: 'large',
    });

    expect(resolveWorkerContextSize('gemma4', 'standard', 56)).toBe(4096);
    expect(resolveWorkerContextSize('auto', 'standard', 12)).toBe(4096);
    expect(resolveWorkerContextSize('qwen35', 'compact', 56)).toBe(2048);

    expect(resolveWorkerSampling('gemma4')).toEqual({
      temperature: 0.9,
      topP: 0.95,
      topK: 64,
      repeatPenalty: { penalty: 1.08, lastTokens: 64 },
    });
    expect(resolveWorkerSampling('auto')).toEqual({
      temperature: 0.78,
      topP: 0.9,
      repeatPenalty: { penalty: 1.12, lastTokens: 64 },
    });

    expect(getDirectorTimeoutMs('large', 'shift')).toBe(DIRECTOR_LARGE_TIMEOUT_MS);
    expect(getDirectorTimeoutMs('large', 'seed')).toBe(DIRECTOR_LARGE_BACKGROUND_TIMEOUT_MS);
    expect(getDirectorTimeoutMs('standard', 'shift')).toBe(DIRECTOR_STANDARD_TIMEOUT_MS);
    expect(getDirectorTimeoutMs('standard', 'seed')).toBe(DIRECTOR_STANDARD_BACKGROUND_TIMEOUT_MS);
    expect(getDirectorTimeoutMs('compact', 'shift')).toBe(DIRECTOR_TIMEOUT_MS);
    expect(getDirectorTimeoutMs('compact', 'seed')).toBe(DIRECTOR_BACKGROUND_TIMEOUT_MS);
  });
});

describe('Reordered GBNF Grammar & Silent curator_note Scratchpad', () => {
  it('orders GBNF fields strictly as curator_note -> block_vibe -> tracks -> intro_script -> inferred_tags', () => {
    const gbnf = buildDirectorGbnf([10, 20, 30]);
    const rootLine = gbnf.split('\n').find((line) => line.startsWith('root ::='));
    expect(rootLine).toBeDefined();

    const iNote = rootLine!.indexOf('curator_note');
    const iVibe = rootLine!.indexOf('block_vibe');
    const iTracks = rootLine!.indexOf('tracks');
    const iIntro = rootLine!.indexOf('intro_script');
    const iTags = rootLine!.indexOf('inferred_tags');

    expect(iNote).toBeGreaterThan(-1);
    expect(iVibe).toBeGreaterThan(iNote);
    expect(iTracks).toBeGreaterThan(iVibe);
    expect(iIntro).toBeGreaterThan(iTracks);
    expect(iTags).toBeGreaterThan(iIntro);

    expect(gbnf).toContain('note-str ::= safe-start safe-char{0,158}');
    expect(gbnf).toContain('spoken-char ::= [^"\\\\\\[\\]{}|:/\\r\\n]');
  });

  it('validates curator_note into diagnostics only and guarantees it never reaches Pocket TTS', async () => {
    const eligible = new Set([10, 20, 30]);
    const secretNote = 'Pivot away from skipped trap into warm dusty analog keys.';
    const spokenIntro = 'Alright, softening the room with Dusk Signals right here.';

    const validated = validateRawDirectorPlan(
      {
        curator_note: secretNote,
        block_vibe: 'Warm Analog Keys',
        tracks: [
          { id: 10, outro_bridge: null },
          { id: 20, outro_bridge: null },
          { id: 30, outro_bridge: null },
        ],
        intro_script: [spokenIntro],
      },
      eligible,
      1,
    );
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.plan.curator_note).toBe(secretNote);
      expect(validated.plan.intro_script).toEqual([spokenIntro]);
    }

    // Verify BroadcastDirector only forwards introScript to synthesizeTts, never curatorNote
    const t0 = makeTrack(1, { title: 'Seed Song' });
    const t1 = makeTrack(10, { title: 'Dusk Signals' });
    const ttsPhrasesSeen: string[][] = [];
    let reqNum = 0;

    const audio: BroadcastAudioAdapter = {
      playSeed: async () => {},
      applyPlannedUpcoming: () => {},
      fadeOutForDjShift: () => ++reqNum,
      startPlannedShiftBlock: async () => {},
      setBroadcastPlanning: () => ++reqNum,
      markBroadcastIdle: () => {},
      playPreparedVoice: async () => ({ ok: true, sampleRate: 24000 }),
      getCurrentTrack: () => t0,
      getRemainingSec: () => 15,
      getSnapshot: () => ({
        vibeLabel: 'Initial',
        moodPrompt: '',
        queue: [t0],
        queueIndex: 0,
        broadcast: { requestId: reqNum, phase: 'IDLE' },
      }),
    };

    const director = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 1,
      isVoiceReady: () => true,
      planBlock: async (payload) => ({
        ok: true,
        data: {
          requestId: payload.requestId,
          libraryRevision: 1,
          mode: payload.mode,
          source: 'llm',
          fallbackReason: null,
          curatorNote: secretNote,
          blockVibe: 'Warm Analog Keys',
          introScript: [spokenIntro],
          tracks: [{ track: t1, outroBridge: null }],
          annotationsPersisted: 0,
          planMs: 50,
          gpuBackend: 'vulkan',
        },
      }),
      cancelPlan: async () => {},
      synthesizeTts: async (reqId, phrases) => {
        ttsPhrasesSeen.push(phrases);
        return { ok: true, data: { cancelled: false, payload: makeFakeVoice(reqId, phrases) } };
      },
      cancelTts: async () => {},
    });

    await director.triggerShift();
    expect(ttsPhrasesSeen).toEqual([[spokenIntro]]);
    expect(JSON.stringify(ttsPhrasesSeen)).not.toContain(secretNote);
  });
});

describe('Radio Show Memory Propagation & Prompt Formatting', () => {
  it('formats local clock buckets accurately and propagates session outcomes + recentHostLines into DirectorManager', async () => {
    expect(formatLocalClockLabel(new Date(2026, 11, 7, 20, 5))).toBe('Monday evening, 8:05 PM');
    expect(formatLocalClockLabel(new Date(2026, 11, 12, 1, 40))).toBe('Saturday late night, 1:40 AM');
    expect(formatLocalClockLabel(new Date(2026, 11, 8, 9, 15))).toBe('Tuesday morning, 9:15 AM');

    const t0 = makeTrack(1, { title: 'Opening Cut', artist: 'Sade', genre: 'Soul' });
    const t1 = makeTrack(2, { title: 'Skipped Cut', artist: 'Loud EDM', genre: 'EDM' });
    const t2 = makeTrack(3, { title: 'Shifted Cut', artist: 'Metal Act', genre: 'Metal' });
    const t3 = makeTrack(4, { title: 'Fresh Groove', artist: 'Khruangbin', genre: 'Funk' });

    const observedPlanPayloads: Array<{
      localClockLabel?: string;
      sessionHistory?: SessionTrackFeedback[];
      recentHostLines?: string[];
    }> = [];
    let reqNum = 0;
    let currentTrack = t0;
    let queue = [t0, t1, t2];
    let queueIndex = 0;

    const audio: BroadcastAudioAdapter = {
      playSeed: async (track) => {
        currentTrack = track;
        queue = [track];
        queueIndex = 0;
      },
      applyPlannedUpcoming: (_vibe, tracks) => {
        queue = [queue[0], ...tracks];
      },
      fadeOutForDjShift: () => ++reqNum,
      startPlannedShiftBlock: async (_vibe, tracks) => {
        queue = tracks;
        queueIndex = 0;
        currentTrack = tracks[0] ?? currentTrack;
      },
      setBroadcastPlanning: () => ++reqNum,
      markBroadcastIdle: () => {},
      playPreparedVoice: async () => ({ ok: true, sampleRate: 24000 }),
      getCurrentTrack: () => currentTrack,
      getRemainingSec: () => 15,
      getSnapshot: () => ({
        vibeLabel: 'Evening Soul',
        moodPrompt: '',
        queue,
        queueIndex,
        broadcast: { requestId: reqNum, phase: 'IDLE' },
      }),
    };

    const director = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 1,
      isVoiceReady: () => true,
      planBlock: async (payload) => {
        observedPlanPayloads.push({
          localClockLabel: payload.localClockLabel,
          sessionHistory: payload.sessionHistory,
          recentHostLines: payload.recentHostLines,
        });
        return {
          ok: true,
          data: {
            requestId: payload.requestId,
            libraryRevision: 1,
            mode: payload.mode,
            source: 'llm',
            fallbackReason: null,
            curatorNote: 'Keep the groove warm and loose.',
            blockVibe: 'Warm Funk',
            introScript: [`Rolling into ${t3.displayTitle} by ${t3.displayArtist} next.`],
            tracks: [{ track: t3, outroBridge: null }],
            annotationsPersisted: 0,
            planMs: 40,
            gpuBackend: 'vulkan',
          },
        };
      },
      cancelPlan: async () => {},
      synthesizeTts: async (reqId, phrases) => ({
        ok: true,
        data: { cancelled: false, payload: makeFakeVoice(reqId, phrases) },
      }),
      cancelTts: async () => {},
    });

    // 1. Track 0 finishes cleanly (>= 35% played -> completed)
    await director.handleTrackTransition({
      outgoingTrack: t0,
      incomingTrack: t1,
      queueIndex: 1,
      queueLength: 5,
      outgoingProgressRatio: 0.92,
    });
    // 2. Track 1 skipped early (< 35% played -> skipped_early)
    currentTrack = t2;
    await director.handleTrackTransition({
      outgoingTrack: t1,
      incomingTrack: t2,
      queueIndex: 2,
      queueLength: 5,
      outgoingProgressRatio: 0.14,
    });
    // 3. User hits DJ shift on Track 2 -> shifted_away
    await director.triggerShift();
    // 4. Subsequent shift sees the recorded host line in recentHostLines
    await director.triggerShift();

    expect(observedPlanPayloads.length).toBeGreaterThanOrEqual(2);
    const firstShift = observedPlanPayloads[observedPlanPayloads.length - 2];
    const secondShift = observedPlanPayloads[observedPlanPayloads.length - 1];

    expect(firstShift.localClockLabel).toMatch(/\b(AM|PM)$/);
    expect(firstShift.sessionHistory?.map((h) => ({ id: h.trackId, outcome: h.outcome }))).toEqual([
      { id: t0.id, outcome: 'completed' },
      { id: t1.id, outcome: 'skipped_early' },
      { id: t2.id, outcome: 'shifted_away' },
    ]);
    expect(secondShift.recentHostLines).toContain('Rolling into Fresh Groove by Khruangbin next.');

    // Verify buildUserPrompt includes clock, session outcomes, and recent host lines
    const prompt = buildUserPrompt({
      requestId: 'p-1',
      modelPath: 'mock.gguf',
      wrapper: 'gemma4',
      tier: 'standard',
      mode: 'shift',
      seedTrack: null,
      moodPrompt: '',
      previousVibe: 'Heavy EDM',
      localClockLabel: 'Monday evening, 8:05 PM',
      sessionHistory: firstShift.sessionHistory,
      recentHostLines: secondShift.recentHostLines,
      candidates: [
        {
          id: 4,
          title: 'Fresh Groove',
          artist: 'Khruangbin',
          album: 'Con Todo El Mundo',
          genre: 'Funk',
          folderFile: 'Funk/Fresh_Groove.flac',
          tags: 'vibe:warm analog',
        },
      ],
    } satisfies WorkerPlanInput);

    expect(prompt).toContain('LOCAL TIME ON AIR: Monday evening, 8:05 PM');
    expect(prompt).toContain('RECENT SESSION ARC:');
    expect(prompt).toContain('skipped early (<35%');
    expect(prompt).toContain('listener hit DJ shift on it');
    expect(prompt).toContain('RECENT HOST LINES');
    expect(prompt).toContain('Rolling into Fresh Groove by Khruangbin next.');
  });

  it('persists lastCuratorNote onto DirectorStatus without exposing it to speech', async () => {
    const tmp = makeTempDir('sfm-note-mgr-');
    const musicDir = path.join(tmp, 'Music');
    fs.mkdirSync(musicDir, { recursive: true });
    const db = new LibraryDatabase(path.join(tmp, 'sfm.sqlite'), path.join(tmp, 'art'));
    const rootId = db.addApprovedRoots([musicDir]).added[0].id;
    const now = new Date().toISOString();
    db.upsertTracksBatch(
      Array.from({ length: 5 }, (_, i) => ({
        rootId,
        relativePath: `song_${i + 1}.flac`,
        fileSize: 1024,
        mtimeMs: 1_700_000_000_000,
        durationMs: 180_000,
        embeddedTitle: `Song ${i + 1}`,
        embeddedArtist: `Artist ${i + 1}`,
        embeddedAlbum: 'Album',
        embeddedGenre: 'Soul',
        embeddedYear: 2023,
        artworkHash: null,
        lyricsRelativePath: null,
        availabilityStatus: 'available' as const,
        lastIndexedAt: now,
      })),
    );

    try {
      const mgr = new DirectorManager({
        db,
        modelsDir: path.join(tmp, 'models'),
        workerScriptPath: 'mock.mjs',
        workerRunner: async (input) => ({
          requestId: input.requestId,
          ok: true,
          rawPlan: {
            curator_note: 'Stepping gently into mellow soul after an energetic opening.',
            block_vibe: 'Mellow Evening Soul',
            tracks: input.candidates.slice(0, 3).map((c) => ({ id: c.id, outro_bridge: null })),
            intro_script: ['Alright, letting the tempo settle with Song 2 next.'],
          },
          gpuDetected: 'vulkan',
          loadMs: 25,
          generateMs: 40,
          peakRssMb: 200,
          error: null,
        }),
      });
      const tracks = db.getAllAvailableTracks();
      const res = await mgr.planBlock({
        requestId: 'note-1',
        mode: 'seed',
        seedTrackId: tracks[0].id,
        libraryRevision: db.getLibraryRevision(),
      });
      expect(res.curatorNote).toBe('Stepping gently into mellow soul after an energetic opening.');
      expect(mgr.getStatus().lastCuratorNote).toBe(
        'Stepping gently into mellow soul after an energetic opening.',
      );
    } finally {
      db.close();
    }
  });
});

describe('Focused 48-64 High-Signal Candidate Menu (candidateSelector.ts)', () => {
  it('caps focused menus to 48-64 tracks, steers away from skipped/current styles on shift, and ranks mood matches first', () => {
    const library: TrackRecord[] = [];
    const annotations = new Map<number, Record<string, { value: string; source: string }>>();

    // 40 Hip-Hop tracks (same as seed / skipped style)
    for (let i = 1; i <= 40; i++) {
      library.push(
        makeTrack(i, {
          title: `Trap ${i}`,
          artist: i <= 15 ? 'Seed Rapper' : `Rapper ${i}`,
          genre: 'Hip Hop',
          folder: 'HipHop',
        }),
      );
      annotations.set(i, { vibe: { value: 'heavy 808s', source: 'llm' } });
    }
    // 40 Soul / Jazz tracks (contrasting lane)
    for (let i = 41; i <= 80; i++) {
      library.push(
        makeTrack(i, {
          title: `Velvet ${i}`,
          artist: `Soul Artist ${i}`,
          genre: 'Soul',
          folder: 'LateNightSoul',
        }),
      );
      annotations.set(i, { vibe: { value: 'warm dusty analog soul', source: 'llm' } });
    }
    // 40 Ambient / Electronic tracks
    for (let i = 81; i <= 120; i++) {
      library.push(
        makeTrack(i, {
          title: `Drift ${i}`,
          artist: `Ambient Artist ${i}`,
          genre: 'Ambient',
          folder: 'RainyAmbient',
        }),
      );
      annotations.set(i, { vibe: { value: 'rainy ambient synths', source: 'llm' } });
    }

    // 1. Default focused cap is inside 48-64
    const seedSlice = selectCandidateSlice(library, annotations, {
      seedTrackId: 1,
      mode: 'seed',
    });
    expect(seedSlice.candidates.length).toBe(FOCUSED_DIRECTOR_CANDIDATES);
    expect(seedSlice.candidates.length).toBeGreaterThanOrEqual(48);
    expect(seedSlice.candidates.length).toBeLessThanOrEqual(MAX_DIRECTOR_CANDIDATES);

    // ~65% neighbors (Hip Hop) + ~35% adjacent bridges (non-Hip Hop)
    const hipHopInSeed = seedSlice.eligibleTracks.filter((t) => t.embeddedGenre === 'Hip Hop').length;
    expect(hipHopInSeed).toBeGreaterThanOrEqual(25);
    expect(hipHopInSeed).toBeLessThan(seedSlice.eligibleTracks.length);

    // 2. Contrast shift (no mood) with skipped Hip Hop steers strongly away from Hip Hop & Seed Rapper
    const shiftSlice = selectCandidateSlice(library, annotations, {
      seedTrackId: 1,
      mode: 'shift',
      previousVibe: 'heavy 808s',
      sessionHistory: [
        {
          trackId: 2,
          title: 'Trap 2',
          artist: 'Seed Rapper',
          album: 'Album 2',
          genre: 'Hip Hop',
          outcome: 'skipped_early',
        },
      ],
    });
    expect(shiftSlice.candidates.length).toBe(FOCUSED_DIRECTOR_CANDIDATES);
    const top20ShiftGenres = shiftSlice.eligibleTracks.slice(0, 20).map((t) => t.embeddedGenre);
    expect(top20ShiftGenres.every((g) => g !== 'Hip Hop')).toBe(true);

    // 3. Mood shift ("rainy ambient synths") ranks matching Ambient/tag tracks at the very top
    const moodSlice = selectCandidateSlice(library, annotations, {
      seedTrackId: 1,
      mode: 'shift',
      moodPrompt: 'rainy ambient synths',
    });
    expect(moodSlice.candidates.length).toBe(FOCUSED_DIRECTOR_CANDIDATES);
    const top20MoodGenres = moodSlice.eligibleTracks.slice(0, 20).map((t) => t.embeddedGenre);
    expect(top20MoodGenres.every((g) => g === 'Ambient')).toBe(true);
  });
});
