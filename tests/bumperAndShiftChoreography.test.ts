import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatCandidateTable } from '../src/main/director/candidateSelector';
import { buildDirectorGbnf } from '../src/main/director/directorGrammar';
import {
  BumperCache,
  computeBumperCacheKey,
  GENERAL_SHIFT_BUMPERS,
  MOOD_SHIFT_BUMPERS,
} from '../src/main/tts/bumperCache';
import {
  BroadcastDirector,
  type BroadcastAudioAdapter,
} from '../src/renderer/audio/broadcastDirector';
import { AUDIO_DEFAULTS } from '../src/renderer/audio/playbackFsm';
import {
  containsMetadataLeakage,
  isDegenerateSpokenPhrase,
  validateRawDirectorPlan,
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
  title: string,
  artist = `Artist ${id}`,
  album = 'Midnight',
): TrackRecord {
  return {
    id,
    rootId: 1,
    relativePath: `LateNight/${title}.flac`,
    fileSize: 120_000,
    mtimeMs: 1_700_000_000_000,
    durationMs: 180_000,
    embeddedTitle: title,
    embeddedArtist: artist,
    embeddedAlbum: album,
    embeddedGenre: 'Hip Hop',
    embeddedYear: 2023,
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

function makeFakePayload(requestId: string, text = 'Line', durationMs = 1500): TtsBinaryPayload {
  // Valid >= 44 byte WAV stub so BumperCache disk validation passes
  const wav = new Uint8Array(64);
  wav[0] = 82; // R
  wav[1] = 73; // I
  wav[2] = 70; // F
  wav[3] = 70; // F
  return {
    meta: {
      requestId,
      sampleRate: 24000,
      channels: 1,
      sampleFormat: 'pcm16',
      durationMs,
      cues: [{ text, startMs: 0, endMs: durationMs }],
    },
    wavBytes: wav,
  };
}

describe('Metadata-Echo Elimination (GBNF, Prose Formatting & Validator)', () => {
  it('forbids :, |, and / inside spoken-char in the GBNF grammar', () => {
    const gbnf = buildDirectorGbnf([10, 20, 30]);
    expect(gbnf).toContain('spoken-char ::= [^"\\\\\\[\\]{}|:/\\r\\n]');
    const spokenCharLine = gbnf
      .split('\n')
      .find((line) => line.startsWith('spoken-char ::='));
    expect(spokenCharLine).toBeDefined();
    expect(spokenCharLine).toContain('|');
    expect(spokenCharLine).toContain(':');
    expect(spokenCharLine).toContain('/');
  });

  it('formats candidate catalog rows as natural prose without pipes, key: labels, or Unknown placeholders', () => {
    const prose = formatCandidateTable([
      {
        id: 42,
        title: 'HYAENA',
        artist: 'Travis Scott',
        album: 'UTOPIA',
        genre: 'Hip Hop',
        folderFile: 'UTOPIA/HYAENA.flac',
        tags: 'vibe:late night, energy:high',
      },
      {
        id: 7,
        title: 'Midnight Drive',
        artist: 'Unknown Artist',
        album: 'Unknown Album',
        genre: '',
        folderFile: 'LateNight/Midnight_Drive.flac',
        tags: '',
      },
    ]);

    expect(prose).toContain('42) "HYAENA" by Travis Scott — UTOPIA (Hip Hop, late night, high)');
    expect(prose).toContain('7) "Midnight Drive"');
    expect(prose).not.toContain('|');
    expect(prose).not.toContain(':');
    expect(prose).not.toContain('title:');
    expect(prose).not.toContain('artist:');
    expect(prose).not.toContain('vibe:');
    expect(prose).not.toContain('Unknown Artist');
    expect(prose).not.toContain('Unknown Album');
  });

  it('rejects metadata-echo scripts in validateRawDirectorPlan and substitutes a clean contextual lead-in', () => {
    const leaked =
      'title: HYAENA - Travis Scott, vibe: hip hop, era: 2010s-2020s | track: HYAENA from UTOPIA, genre: rap/hip hop. track duration: 3 min.';
    expect(containsMetadataLeakage(leaked)).toBe(true);
    expect(isDegenerateSpokenPhrase(leaked)).toBe(true);
    expect(containsMetadataLeakage('Coming up from Unknown Artist next.')).toBe(true);
    expect(containsMetadataLeakage("Here's HYAENA by Travis Scott off UTOPIA.")).toBe(false);

    const eligible = new Set([42, 43, 44]);
    const fallbackLead = 'Alright, easing into HYAENA by Travis Scott next.';
    const result = validateRawDirectorPlan(
      {
        block_vibe: 'Late-Night 808s',
        intro_script: [leaked],
        tracks: [
          { id: 42, outro_bridge: null },
          { id: 43, outro_bridge: ['track: Neon Drift | duration: 4 min.'] },
          { id: 44, outro_bridge: null },
        ],
      },
      eligible,
      1,
      fallbackLead,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.plan.intro_script).toEqual([fallbackLead]);
      expect(result.plan.tracks[1].outro_bridge).toBeNull();
    }
  });
});

describe('Strictly Neutral Pre-Compiled Shift Bumper Cache', () => {
  it('enforces 100% neutrality across all 18 bumpers (zero artist/album/track/genre/era or metadata labels)', () => {
    expect(GENERAL_SHIFT_BUMPERS.length).toBe(12);
    expect(MOOD_SHIFT_BUMPERS.length).toBe(6);

    const forbiddenPatterns = [
      /\b(hip[\s-]?hop|rap|jazz|rock|pop|synthwave|ambient|electronic|metal|r&b|soul|lo-?fi|house|techno|indie|classical|country|blues)\b/i,
      /\b(19\d0s|20\d0s|80s|90s|2000s)\b/i,
      /\b(travis scott|kendrick|drake|weeknd|daft punk|radiohead|frank ocean|kanye|utopia|hyaena)\b/i,
      /\b(title|artist|album|genre|duration|era)\s*[:=-]/i,
      /[|:/]/,
    ];

    for (const line of [...GENERAL_SHIFT_BUMPERS, ...MOOD_SHIFT_BUMPERS]) {
      expect(line.length).toBeGreaterThanOrEqual(24);
      expect(line.length).toBeLessThanOrEqual(160);
      expect(containsMetadataLeakage(line)).toBe(false);
      for (const pat of forbiddenPatterns) {
        expect(line, `Bumper violated neutrality rule: "${line}"`).not.toMatch(pat);
      }
    }
  });

  it('persists WAV+JSON to disk, invalidates on voice SHA or temperature change, and avoids back-to-back repeats', async () => {
    const dir = makeTempDir('sfm-bumpers-');
    const bumpersDir = path.join(dir, 'bumpers');
    let synthCalls = 0;

    const makeCache = (ttsTemp = 0.78) =>
      new BumperCache({
        bumpersDir,
        ttsTemp,
        idleGapMs: 1,
        resumeDelayMs: 5,
        adapter: {
          isReady: () => true,
          synthesizeBackground: async (reqId, phrases) => {
            synthCalls += 1;
            return { cancelled: false, payload: makeFakePayload(reqId, phrases[0], 1400) };
          },
          cancelBackground: async () => true,
        },
      });

    // Hash invalidation checks
    const k1 = computeBumperCacheKey(GENERAL_SHIFT_BUMPERS[0], 'sha-v1', 0.78);
    const k2 = computeBumperCacheKey(GENERAL_SHIFT_BUMPERS[0], 'sha-v2', 0.78);
    const k3 = computeBumperCacheKey(GENERAL_SHIFT_BUMPERS[0], 'sha-v1', 0.65);
    expect(k1).not.toBe(k2);
    expect(k1).not.toBe(k3);

    const cache1 = makeCache(0.78);
    cache1.startBackgroundPrecompile('sha-v1');

    // Wait for all 18 bumpers to compile
    const deadline = Date.now() + 4000;
    while (cache1.getCachedCount('sha-v1').total < 18 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(cache1.getCachedCount('sha-v1')).toEqual({ general: 12, mood: 6, total: 18 });
    expect(synthCalls).toBe(18);
    await cache1.stop();

    // Fresh BumperCache instance reloads from disk with ZERO re-synthesis
    const cache2 = makeCache(0.78);
    cache2.startBackgroundPrecompile('sha-v1');
    await new Promise((r) => setTimeout(r, 40));
    expect(cache2.getCachedCount('sha-v1').total).toBe(18);
    expect(synthCalls).toBe(18);

    // Non-repeating back-to-back selection
    const firstGen = cache2.getShiftBumper('general');
    const secondGen = cache2.getShiftBumper('general');
    expect(firstGen).not.toBeNull();
    expect(secondGen).not.toBeNull();
    expect(firstGen!.meta.cues[0]?.text).not.toBe(secondGen!.meta.cues[0]?.text);

    const firstMood = cache2.getShiftBumper('mood');
    const secondMood = cache2.getShiftBumper('mood');
    expect(firstMood).not.toBeNull();
    expect(secondMood).not.toBeNull();
    expect(firstMood!.meta.cues[0]?.text).not.toBe(secondMood!.meta.cues[0]?.text);
    await cache2.stop();

    // Different voice SHA invalidates disk cache and triggers fresh compilation
    const cache3 = makeCache(0.78);
    cache3.startBackgroundPrecompile('sha-v2');
    const deadline2 = Date.now() + 4000;
    while (cache3.getCachedCount('sha-v2').total < 18 && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(synthCalls).toBe(36);
    await cache3.stop();
  });

  it('cancels and yields background pre-compilation immediately when a live TTS request starts', async () => {
    const dir = makeTempDir('sfm-bumper-yield-');
    const cancelledIds: string[] = [];
    let releaseFirstBg!: () => void;
    let firstBgStarted!: () => void;
    const bgStartedPromise = new Promise<void>((r) => {
      firstBgStarted = r;
    });

    const cache = new BumperCache({
      bumpersDir: path.join(dir, 'bumpers'),
      idleGapMs: 1,
      resumeDelayMs: 50,
      adapter: {
        isReady: () => true,
        synthesizeBackground: (reqId, phrases) =>
          new Promise((resolve) => {
            if (cancelledIds.length === 0) {
              firstBgStarted();
              releaseFirstBg = () => resolve({ cancelled: true });
            } else {
              resolve({ cancelled: false, payload: makeFakePayload(reqId, phrases[0], 1000) });
            }
          }),
        cancelBackground: async (reqId) => {
          cancelledIds.push(reqId);
          releaseFirstBg?.();
          return true;
        },
      },
    });

    cache.startBackgroundPrecompile('sha-yield');
    await bgStartedPromise;

    // Live TTS begins -> must immediately cancel in-flight background bumper synthesis
    await cache.beginLiveRequest();
    expect(cancelledIds.length).toBe(1);
    expect(cancelledIds[0]).toMatch(/^bg-bumper-/);

    cache.endLiveRequest();
    await cache.stop();
  });
});

describe('Extended 4.0 s Shift Fade-Out, Instant Neutral Bumper & Mandatory LLM Lead-In Choreography', () => {
  it('uses 4.0 s DJ shift fade-out and 1.2 s Track 1 fade-in constants', () => {
    expect(AUDIO_DEFAULTS.DJ_MUSIC_FADE_SEC).toBe(4.0);
    expect(AUDIO_DEFAULTS.DJ_TRACK_FADE_IN_SEC).toBe(1.2);
  });

  it('starts 4.0 s fade-out + instant neutral bumper (< 100 ms) in parallel with LLM, then hands off to mandatory LLM lead-in', async () => {
    const t0 = makeTrack(1, 'Seed Track', 'Artist A');
    const t1 = makeTrack(2, 'HYAENA', 'Travis Scott', 'UTOPIA');
    const t2 = makeTrack(3, 'TELEKINESIS', 'Travis Scott', 'UTOPIA');

    const events: string[] = [];
    let reqCounter = 0;
    let resolveLlm!: () => void;

    const audio: BroadcastAudioAdapter = {
      playSeed: async () => {},
      applyPlannedUpcoming: () => {},
      fadeOutForDjShift: (fadeSec = AUDIO_DEFAULTS.DJ_MUSIC_FADE_SEC) => {
        reqCounter += 1;
        events.push(`fadeOut:${fadeSec}s`);
        return reqCounter;
      },
      playShiftBumper: async (_reqNum, payload) => {
        events.push(`bumper:${payload.meta.cues[0]?.text}`);
        return { ok: true, sampleRate: 24000 };
      },
      startPlannedShiftBlock: async (vibe, tracks, fadeInSec = AUDIO_DEFAULTS.DJ_TRACK_FADE_IN_SEC) => {
        events.push(`startBlock:${vibe}:${tracks[0]?.displayTitle}:${fadeInSec}s`);
      },
      setBroadcastPlanning: () => {
        reqCounter += 1;
        return reqCounter;
      },
      markBroadcastIdle: () => {},
      playPreparedVoice: async (_reqNum, payload) => {
        events.push(`leadIn:${payload.meta.cues[0]?.text}`);
        return { ok: true, sampleRate: 24000 };
      },
      getCurrentTrack: () => t0,
      getRemainingSec: () => 90,
      getSnapshot: () => ({
        vibeLabel: 'Initial',
        moodPrompt: '',
        queue: [t0],
        queueIndex: 0,
        broadcast: { requestId: reqCounter, phase: 'IDLE' },
      }),
    };

    const llmLeadIn = "Alright, flipping it completely—here's HYAENA by Travis Scott off UTOPIA.";
    const director = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 1,
      isVoiceReady: () => true,
      getShiftBumper: async () => ({
        ok: true,
        data: makeFakePayload('bumper-0', GENERAL_SHIFT_BUMPERS[0], 1400),
      }),
      planBlock: (payload) =>
        new Promise((resolve) => {
          events.push(`planStart:${payload.mode}`);
          resolveLlm = () =>
            resolve({
              ok: true,
              data: {
                requestId: payload.requestId,
                libraryRevision: 1,
                mode: 'shift',
                source: 'llm',
                fallbackReason: null,
                blockVibe: 'Dark 808s',
                introScript: [llmLeadIn],
                tracks: [
                  { track: t1, outroBridge: null },
                  { track: t2, outroBridge: null },
                ],
                annotationsPersisted: 0,
                planMs: 85,
                gpuBackend: 'vulkan',
              },
            });
        }),
      cancelPlan: async () => {},
      synthesizeTts: async (reqId, phrases) => ({
        ok: true,
        data: { cancelled: false, payload: makeFakePayload(reqId, phrases[0], 1600) },
      }),
      cancelTts: async () => {},
    });

    const tStart = performance.now();
    const shiftPromise = director.triggerShift();

    // Yield microtasks so parallel bumper + LLM kickoff run immediately
    await new Promise((r) => setTimeout(r, 20));
    const bumperLatencyMs = performance.now() - tStart;

    expect(bumperLatencyMs).toBeLessThan(100);
    expect(events).toContain('fadeOut:4s');
    expect(events).toContain('planStart:shift');
    expect(events.some((e) => e.startsWith('bumper:'))).toBe(true);
    expect(events.some((e) => e.startsWith('leadIn:'))).toBe(false);

    // Complete LLM plan -> Track 1 fades in (1.2 s) and mandatory LLM lead-in plays
    resolveLlm();
    await shiftPromise;

    const startIdx = events.findIndex((e) => e === 'startBlock:Dark 808s:HYAENA:1.2s');
    const leadIdx = events.findIndex((e) => e === `leadIn:${llmLeadIn}`);
    expect(startIdx).toBeGreaterThan(-1);
    expect(leadIdx).toBeGreaterThan(startIdx);
  });

  it('skips any neutral bumper and plays the LLM lead-in directly when a pre-generated next block is already ready', async () => {
    const t0 = makeTrack(1, 'Seed Track');
    const t1 = makeTrack(2, 'Current Track');
    const t2 = makeTrack(3, 'PreGen Track 1', 'Frank Ocean', 'Blonde');
    const t3 = makeTrack(4, 'PreGen Track 2', 'Frank Ocean', 'Blonde');

    let reqCounter = 0;
    let queue: TrackRecord[] = [t0, t1];
    let queueIndex = 1;
    const bumperPlayed: string[] = [];
    const leadInsPlayed: string[] = [];
    const planCalls: string[] = [];

    const audio: BroadcastAudioAdapter = {
      playSeed: async () => {},
      applyPlannedUpcoming: (_vibe, tracks) => {
        queue = [...queue, ...tracks];
      },
      fadeOutForDjShift: () => {
        reqCounter += 1;
        return reqCounter;
      },
      playShiftBumper: async (_reqNum, payload) => {
        bumperPlayed.push(payload.meta.cues[0]?.text ?? '');
        return { ok: true, sampleRate: 24000 };
      },
      startPlannedShiftBlock: async (_vibe, tracks) => {
        queue = tracks;
        queueIndex = 0;
      },
      setBroadcastPlanning: () => {
        reqCounter += 1;
        return reqCounter;
      },
      markBroadcastIdle: () => {},
      playPreparedVoice: async (_reqNum, payload) => {
        leadInsPlayed.push(payload.meta.cues[0]?.text ?? '');
        return { ok: true, sampleRate: 24000 };
      },
      getCurrentTrack: () => queue[queueIndex] ?? null,
      getRemainingSec: () => 25,
      getSnapshot: () => ({
        vibeLabel: 'Late Night',
        moodPrompt: '',
        queue,
        queueIndex,
        broadcast: { requestId: reqCounter, phase: 'IDLE' },
      }),
    };

    const preGenLeadIn = "Keeping it quiet—here's PreGen Track 1 by Frank Ocean off Blonde.";
    const director = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 1,
      isVoiceReady: () => true,
      getShiftBumper: async () => ({
        ok: true,
        data: makeFakePayload('bumper-0', GENERAL_SHIFT_BUMPERS[0], 1200),
      }),
      planBlock: async (payload) => {
        planCalls.push(payload.mode);
        return {
          ok: true,
          data: {
            requestId: payload.requestId,
            libraryRevision: 1,
            mode: payload.mode,
            source: 'llm',
            fallbackReason: null,
            blockVibe: 'Midnight Blonde',
            introScript: [preGenLeadIn],
            tracks: [
              { track: t2, outroBridge: null },
              { track: t3, outroBridge: null },
            ],
            annotationsPersisted: 0,
            planMs: 50,
            gpuBackend: 'vulkan',
          },
        };
      },
      cancelPlan: async () => {},
      synthesizeTts: async (reqId, phrases) => ({
        ok: true,
        data: { cancelled: false, payload: makeFakePayload(reqId, phrases[0], 1500) },
      }),
      cancelTts: async () => {},
    });

    // 1. Trigger lookahead continuation upon entering final track so preGeneratedNextBlock is populated
    await director.handleTrackTransition({
      outgoingTrack: t0,
      incomingTrack: t1,
      queueIndex: 1,
      queueLength: 2,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(planCalls).toEqual(['continue']);

    // 2. Press DJ shift (no custom mood override) -> skips neutral bumper & plays LLM lead-in directly
    await director.triggerShift();

    expect(bumperPlayed).toEqual([]);
    expect(leadInsPlayed).toEqual([preGenLeadIn]);
    expect(planCalls).toEqual(['continue']);
  });

  it('preempts an in-flight neutral bumper cleanly when a second DJ shift arrives mid-bumper', async () => {
    const t0 = makeTrack(1, 'Seed Track');
    const t1 = makeTrack(2, 'Second Shift Track', 'Sade', 'Love Deluxe');

    let reqCounter = 0;
    const bumperReqNums: number[] = [];
    const committedLeadIns: string[] = [];
    const cancelledPlans: string[] = [];
    const pendingPlans: Array<{ reqId: string; mood: string; resolve: () => void }> = [];

    const audio: BroadcastAudioAdapter = {
      playSeed: async () => {},
      applyPlannedUpcoming: () => {},
      fadeOutForDjShift: () => {
        reqCounter += 1;
        return reqCounter;
      },
      playShiftBumper: async (reqNum) => {
        bumperReqNums.push(reqNum);
        return { ok: true, sampleRate: 24000 };
      },
      startPlannedShiftBlock: async () => {},
      setBroadcastPlanning: () => {
        reqCounter += 1;
        return reqCounter;
      },
      markBroadcastIdle: () => {},
      playPreparedVoice: async (_reqNum, payload) => {
        committedLeadIns.push(payload.meta.cues[0]?.text ?? '');
        return { ok: true, sampleRate: 24000 };
      },
      getCurrentTrack: () => t0,
      getRemainingSec: () => 60,
      getSnapshot: () => ({
        vibeLabel: 'Initial',
        moodPrompt: '',
        queue: [t0],
        queueIndex: 0,
        broadcast: { requestId: reqCounter, phase: 'IDLE' },
      }),
    };

    const director = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 1,
      isVoiceReady: () => true,
      getShiftBumper: async (kind) => ({
        ok: true,
        data: makeFakePayload(
          `bumper-${kind}`,
          kind === 'mood' ? MOOD_SHIFT_BUMPERS[0] : GENERAL_SHIFT_BUMPERS[0],
          1500,
        ),
      }),
      planBlock: (payload) =>
        new Promise((resolve) => {
          pendingPlans.push({
            reqId: payload.requestId,
            mood: payload.moodPrompt ?? 'general',
            resolve: () =>
              resolve({
                ok: true,
                data: {
                  requestId: payload.requestId,
                  libraryRevision: 1,
                  mode: 'shift',
                  source: 'llm',
                  fallbackReason: null,
                  blockVibe: `Vibe-${payload.moodPrompt ?? 'general'}`,
                  introScript: [`Easing into ${payload.moodPrompt ?? 'general'} with Sade next.`],
                  tracks: [{ track: t1, outroBridge: null }],
                  annotationsPersisted: 0,
                  planMs: 40,
                  gpuBackend: 'vulkan',
                },
              }),
          });
        }),
      cancelPlan: async (id) => {
        if (id) cancelledPlans.push(id);
      },
      synthesizeTts: async (reqId, phrases) => ({
        ok: true,
        data: { cancelled: false, payload: makeFakePayload(reqId, phrases[0], 1400) },
      }),
      cancelTts: async () => {},
    });

    const p1 = director.triggerShift('first mood');
    await new Promise((r) => setTimeout(r, 15));
    // Preempt mid-bumper with a second shift
    const p2 = director.triggerShift('velvet midnight');
    await new Promise((r) => setTimeout(r, 15));

    expect(cancelledPlans.length).toBe(1);
    expect(bumperReqNums).toEqual([1, 2]);

    // Resolve stale first plan, then resolve active second plan
    pendingPlans[0].resolve();
    pendingPlans[1].resolve();
    await Promise.all([p1, p2]);

    expect(committedLeadIns).toEqual(['Easing into velvet midnight with Sade next.']);
  });
});
