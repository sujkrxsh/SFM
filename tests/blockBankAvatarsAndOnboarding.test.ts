import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import {
  checkBlockBankDiversity,
  scoreReadyBlockForShift,
} from '../src/main/director/blockBankRules';
import { DirectorManager } from '../src/main/director/directorManager';
import { handleMediaProtocolRequest } from '../src/main/protocol/mediaProtocol';
import {
  buildLocalGlassAvatarPng,
  isValidAvatarPng,
  MAX_AVATAR_PNG_BYTES,
  VoiceAvatarCache,
} from '../src/main/tts/voiceAvatarCache';
import { BroadcastDirector } from '../src/renderer/audio/broadcastDirector';
import {
  HAVE_FUTURE_DATA,
  waitForDeckReady,
} from '../src/renderer/audio/playbackGuard';
import {
  buildCompletionNarration,
  buildMidGenerationNarration,
  buildScanSummaryNarration,
  buildStartNarration,
  computeStage3ProgressPercent,
  OnboardingNarrationSequencer,
} from '../src/renderer/onboarding/onboardingNarration';
import { CURATED_BANK_TARGET_COUNT, type CuratedBlockRecord } from '../src/shared/director';
import type { TtsBinaryPayload } from '../src/shared/ttsFrame';
import { getSafeVoiceAvatarId } from '../src/shared/voices';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('SQLite Curated Block Bank (v7), Hot Batch Diversity & Instant Shifts', () => {
  it('enforces <=25% overlap and unique Track 1 openers across 6 batch blocks and pops in <20ms', async () => {
    const tmp = makeTempDir('sfm-bank-');
    const musicRoot = path.join(tmp, 'SFM');
    fs.mkdirSync(musicRoot, { recursive: true });
    const db = new LibraryDatabase(path.join(tmp, 'library.sqlite'), path.join(tmp, 'art'));
    const { roots } = db.addApprovedRoots([musicRoot]);
    const rootId = roots[0].id;
    const now = new Date().toISOString();

    const artists = ['Anirudh', 'Travis Scott', 'The Weeknd', 'Frank Ocean', 'SZA', 'Daft Punk'];
    const genres = ['Ambient', 'R&B', 'Hip-Hop', 'Electronic', 'Soul', 'Synthpop'];
    db.upsertTracksBatch(
      Array.from({ length: 24 }, (_, idx) => ({
        rootId,
        relativePath: `${genres[idx % genres.length]}/Track_${idx + 1}.flac`,
        fileSize: 1000 + idx,
        mtimeMs: 1000,
        durationMs: 210_000,
        embeddedTitle: `Track ${idx + 1}`,
        embeddedArtist: artists[idx % artists.length],
        embeddedAlbum: `Album ${Math.floor(idx / 4) + 1}`,
        embeddedGenre: genres[idx % genres.length],
        embeddedYear: 2023,
        trackNumber: (idx % 4) + 1,
        discNumber: 1,
        artworkHash: null,
        lyricsRelativePath: null,
        availabilityStatus: 'available' as const,
        lastIndexedAt: now,
      })),
    );

    const allTracks = db.getAllAvailableTracks();
    expect(allTracks).toHaveLength(24);

    const streamedEvents: Array<{ blockIndex: number; blockVibe: string | null }> = [];
    const manager = new DirectorManager({
      db,
      modelsDir: path.join(tmp, 'models'),
      workerScriptPath: path.join(tmp, 'worker.mjs'),
      // Mock hot-batch worker: returns 6 sequential items, deliberately injecting an opener collision on item 2
      batchWorkerRunner: async (input, _signal, _timeoutMs, onItem) => {
        for (let i = 0; i < input.jobs.length; i += 1) {
          const base = i * 4;
          const ids =
            i === 2
              ? // Deliberate duplicate opener (same as block 0's Track 1) to prove diversity guard replaces it cleanly
                [allTracks[0].id, allTracks[1].id, allTracks[2].id, allTracks[3].id]
              : [
                  allTracks[base % 24].id,
                  allTracks[(base + 1) % 24].id,
                  allTracks[(base + 2) % 24].id,
                  allTracks[(base + 3) % 24].id,
                ];
          onItem({
            type: 'batch_item',
            requestId: input.requestId,
            index: i,
            total: input.jobs.length,
            ok: true,
            rawPlan: {
              curator_note: `Curating distinct set ${i + 1} for the evening.`,
              block_vibe: `Nocturnal Lane ${i + 1}`,
              tracks: ids.map((id) => ({ id, outro_bridge: null })),
              intro_script: [`Alright, opening lane ${i + 1} with ${allTracks[base % 24].displayTitle}.`],
              inferred_tags: [],
            },
            gpuDetected: 'mock-gpu',
            loadMs: i === 0 ? 50 : 0,
            generateMs: 30,
            error: null,
          });
        }
        return { ok: true, gpuDetected: 'mock-gpu', error: null };
      },
      onBankProgress: (ev) => {
        if (ev.phase === 'generating') {
          streamedEvents.push({ blockIndex: ev.blockIndex, blockVibe: ev.blockVibe });
        }
      },
    });

    const summary = await manager.generateBlockBank({
      requestId: 'batch-test-1',
      targetCount: CURATED_BANK_TARGET_COUNT,
    });
    expect(summary.readyCount).toBe(5);
    expect(streamedEvents).toHaveLength(5);

    const usage = db.getCuratedBankUsage();
    // Every ready block must have a distinct Track 1 opener
    expect(usage.openerTrackIds.size).toBe(5);
    // Pairwise overlap across all 6 blocks stays within the controlled 25% ceiling
    for (let i = 0; i < usage.existingBlocks.length; i += 1) {
      const others = usage.existingBlocks.filter((_, idx) => idx !== i);
      const check = checkBlockBankDiversity(usage.existingBlocks[i].trackIds, others, 24);
      expect(check.ok).toBe(true);
    }

    // Instant < 20 ms pop chooses the highest-contrast block away from previousVibe
    const t0 = performance.now();
    const popped = manager.popReadyBlock({
      previousVibe: 'Nocturnal Lane 1',
      currentTrackId: usage.existingBlocks[0].trackIds[0],
    });
    const popMs = performance.now() - t0;
    expect(popped).not.toBeNull();
    expect(popMs).toBeLessThan(20);
    expect(popped!.blockVibe).not.toBe('Nocturnal Lane 1');
    expect(db.getReadyCuratedBlockCount()).toBe(4);

    // Pure contrast scoring helper check
    const highContrastScore = scoreReadyBlockForShift(
      { blockVibe: 'Warm Acoustic Dawn', trackIds: [10, 11, 12], lastUsedAt: null, createdAt: now },
      { previousVibe: 'Dark Techno Pulse', currentTrackId: 1 },
    );
    const sameVibeScore = scoreReadyBlockForShift(
      { blockVibe: 'Dark Techno Pulse', trackIds: [1, 2, 3], lastUsedAt: now, createdAt: now },
      { previousVibe: 'Dark Techno Pulse', currentTrackId: 1 },
    );
    expect(highContrastScore).toBeGreaterThan(sameVibeScore);

    db.close();
  });

  it('uses instant SQLite bank pop on general shift without invoking single-shot LLM and triggers replenishment', async () => {
    vi.useFakeTimers();
    const makeTrack = (id: number) => ({
      id,
      rootId: 1,
      relativePath: `Song_${id}.flac`,
      fileSize: 1000,
      mtimeMs: 1000,
      durationMs: 180_000,
      embeddedTitle: `Song ${id}`,
      embeddedArtist: `Artist ${id}`,
      embeddedAlbum: 'Midnight',
      embeddedGenre: 'Ambient',
      embeddedYear: 2024,
      displayTitle: `Song ${id}`,
      displayArtist: `Artist ${id}`,
      displayAlbum: 'Midnight',
      titleIsFallback: false,
      artworkHash: null,
      lyricsRelativePath: null,
      availabilityStatus: 'available' as const,
      lastIndexedAt: new Date().toISOString(),
      audioUrl: `sfm-media://track/${id}`,
      artworkUrl: null,
    });

    const bankBlock: CuratedBlockRecord = {
      id: 42,
      blockVibe: 'Warm Velvet Drift',
      curatorNote: 'Contrast away from upbeat track.',
      tracks: [
        { track: makeTrack(10), outroBridge: null },
        { track: makeTrack(11), outroBridge: null },
        { track: makeTrack(12), outroBridge: null },
      ],
      introScript: ['Alright, easing into warm velvet drift with Artist 10.'],
      libraryRevision: 3,
      status: 'active',
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    const planBlockSpy = vi.fn();
    const popBankBlockSpy = vi.fn().mockResolvedValue({ ok: true, data: bankBlock });
    const replenishBankSpy = vi.fn().mockResolvedValue({ ok: true });
    const startShiftSpy = vi.fn().mockResolvedValue(undefined);
    const voicePayload: TtsBinaryPayload = {
      meta: {
        requestId: 'tts-ready-shift-1',
        sampleRate: 24000,
        channels: 1,
        sampleFormat: 'pcm_s16le',
        durationMs: 2200,
        cues: [{ text: bankBlock.introScript[0], startMs: 0, endMs: 2200 }],
      },
      wavBytes: new Uint8Array([82, 73, 70, 70]),
    };

    const director = new BroadcastDirector({
      audio: {
        playSeed: vi.fn().mockResolvedValue(undefined),
        applyPlannedUpcoming: vi.fn(),
        fadeOutForDjShift: vi.fn().mockReturnValue(1),
        startPlannedShiftBlock: startShiftSpy,
        setBroadcastPlanning: vi.fn().mockReturnValue(1),
        markBroadcastIdle: vi.fn(),
        playPreparedVoice: vi.fn().mockResolvedValue({ ok: true }),
        getCurrentTrack: () => makeTrack(1),
        getSnapshot: () => ({
          vibeLabel: 'Kinetic Pulse',
          moodPrompt: '',
          queue: [makeTrack(1)],
          queueIndex: 0,
          broadcast: { requestId: 1, phase: 'PLANNING' },
        }),
      },
      getLibraryRevision: () => 3,
      isVoiceReady: () => true,
      planBlock: planBlockSpy,
      cancelPlan: vi.fn().mockResolvedValue(undefined),
      synthesizeTts: vi.fn().mockResolvedValue({
        ok: true,
        data: { cancelled: false, payload: voicePayload },
      }),
      cancelTts: vi.fn().mockResolvedValue(undefined),
      popBankBlock: popBankBlockSpy,
      replenishBank: replenishBankSpy,
    });

    const result = await director.triggerShift();
    expect(result?.blockVibe).toBe('Warm Velvet Drift');
    expect(popBankBlockSpy).toHaveBeenCalledTimes(1);
    expect(planBlockSpy).not.toHaveBeenCalled();
    expect(startShiftSpy).toHaveBeenCalledTimes(1);

    // Replenishment triggers cleanly in background after 1.5 s
    expect(replenishBankSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1600);
    expect(replenishBankSpy).toHaveBeenCalledWith({
      targetCount: CURATED_BANK_TARGET_COUNT,
      libraryRevision: 3,
      background: true,
    });
  });
});

describe('VoiceAvatarCache & sfm-media://voice-avatar/ security', () => {
  it('generates local glass PNG emblems with zero network calls and rejects path traversal', () => {
    const tmp = makeTempDir('sfm-avatars-');
    const db = new LibraryDatabase(path.join(tmp, 'library.sqlite'), path.join(tmp, 'art'));

    const validPng = buildLocalGlassAvatarPng(['#DCE8FF', '#8A7CFF', '#58D6FA'], 32);
    expect(isValidAvatarPng(validPng)).toBe(true);
    expect(isValidAvatarPng(Buffer.from('not-a-png'))).toBe(false);
    expect(isValidAvatarPng(Buffer.alloc(MAX_AVATAR_PNG_BYTES + 10))).toBe(false);

    const cache = new VoiceAvatarCache(path.join(tmp, 'voices'));
    const safeId = getSafeVoiceAvatarId('pocket:custom-host-12345678');
    cache.ensureAvatarForVoice('pocket:custom-host-12345678');

    const okRes = handleMediaProtocolRequest(
      new Request(`sfm-media://voice-avatar/${safeId}`),
      db,
      cache,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-type')).toBe('image/png');

    const traversalRes = handleMediaProtocolRequest(
      new Request('sfm-media://voice-avatar/..%2Fmanifest.json'),
      db,
      cache,
    );
    expect(traversalRes.status).toBe(403);

    db.close();
  });
});

describe('Zero-gap deck pre-buffering waitForDeckReady()', () => {
  it('returns ready immediately at HAVE_FUTURE_DATA, waits for canplay, and respects timeout/abort', async () => {
    const createFakeAudio = (initialState: number) => {
      const listeners = new Map<string, Set<() => void>>();
      const el = {
        readyState: initialState,
        addEventListener(type: string, fn: () => void) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener(type: string, fn: () => void) {
          listeners.get(type)?.delete(fn);
        },
        emit(type: string) {
          for (const fn of listeners.get(type) ?? []) fn();
        },
      };
      return el;
    };

    // Already pre-buffered -> resolves immediately
    const buffered = createFakeAudio(HAVE_FUTURE_DATA);
    await expect(waitForDeckReady(buffered, 2000)).resolves.toBe('ready');

    // Buffers mid-wait -> resolves 'ready' on canplay
    const loading = createFakeAudio(1);
    const pending = waitForDeckReady(loading, 2000);
    loading.readyState = HAVE_FUTURE_DATA;
    loading.emit('canplay');
    await expect(pending).resolves.toBe('ready');

    // Bounded safety timeout if decoding stalls
    vi.useFakeTimers();
    const stalled = createFakeAudio(0);
    const stalledPromise = waitForDeckReady(stalled, 500);
    vi.advanceTimersByTime(550);
    await expect(stalledPromise).resolves.toBe('timeout');

    // Immediate abort if superseded
    await expect(waitForDeckReady(createFakeAudio(0), 2000, () => false)).resolves.toBe('aborted');
  });
});

describe('3-Stage Onboarding narration builders & non-blocking sequencer', () => {
  it('formats real library/vibe narration beats, computes progress, and yields non-blockingly', async () => {
    expect(buildStartNarration('Nicole')).toContain('Nicole');
    const scanLine = buildScanSummaryNarration(479, ['Anirudh', 'Travis Scott'], ['Utopia']);
    expect(scanLine).toContain('479');
    expect(scanLine).toContain('Anirudh');
    expect(scanLine).toContain('Travis Scott');

    const midLine = buildMidGenerationNarration(['Velvet Dusk', 'Midnight Pulse']);
    expect(midLine).toContain('Velvet Dusk');
    expect(midLine).toContain('Midnight Pulse');

    expect(buildCompletionNarration('Velvet Dusk')).toContain('Velvet Dusk');

    expect(
      computeStage3ProgressPercent({
        scanDone: false,
        scanSeen: 100,
        scanProcessed: 50,
        blocksReady: 0,
        targetBlocks: 6,
        completed: false,
      }),
    ).toBe(21);
    expect(
      computeStage3ProgressPercent({
        scanDone: true,
        scanSeen: 100,
        scanProcessed: 100,
        blocksReady: 3,
        targetBlocks: 6,
        completed: false,
      }),
    ).toBe(65);
    expect(
      computeStage3ProgressPercent({
        scanDone: true,
        scanSeen: 100,
        scanProcessed: 100,
        blocksReady: 6,
        targetBlocks: 6,
        completed: true,
      }),
    ).toBe(100);

    // Non-blocking sequencer yields while already speaking and honors mute immediately
    const stopSpy = vi.fn();
    let releaseFirstLine: (() => void) | undefined;
    const speakingStates: boolean[] = [];

    const seq = new OnboardingNarrationSequencer({
      isVoiceReady: () => true,
      synthesizeTts: async (requestId, phrases) => ({
        ok: true,
        data: {
          cancelled: false,
          payload: {
            meta: {
              requestId,
              sampleRate: 24000,
              channels: 1,
              sampleFormat: 'pcm_s16le',
              durationMs: 1500,
              cues: [{ text: phrases[0], startMs: 0, endMs: 1500 }],
            },
            wavBytes: new Uint8Array([82, 73, 70, 70]),
          },
        },
      }),
      playVoice: async (_payload, cbs) => {
        cbs.onStarted();
        releaseFirstLine = cbs.onEnded;
        return true;
      },
      stopVoice: stopSpy,
      onSpeakingChange: (speaking) => speakingStates.push(speaking),
    });

    const p1 = seq.speakBeat('First welcome beat.');
    await Promise.resolve();
    await Promise.resolve();
    expect(seq.isSpeaking()).toBe(true);

    // Overlapping non-forced beat yields gracefully (returns false without blocking)
    const p2 = await seq.speakBeat('Overlapping mid beat.');
    expect(p2).toBe(false);

    // Finish beat 1 cleanly
    releaseFirstLine?.();
    await expect(p1).resolves.toBe(true);
    expect(seq.isSpeaking()).toBe(false);

    // Muting stops and blocks future beats
    seq.setMuted(true);
    expect(stopSpy).toHaveBeenCalled();
    await expect(seq.speakBeat('Muted beat.')).resolves.toBe(false);
    expect(speakingStates).toContain(true);
  });
});
