import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import {
  verifyAndRepairPlanScripts,
  verifyAndRepairTrackScript,
} from '../src/main/director/fmTransitions';
import {
  BroadcastDirector,
  type BroadcastAudioAdapter,
} from '../src/renderer/audio/broadcastDirector';
import {
  sanitizeSpokenPhrase,
  validateRawDirectorPlan,
  type DirectorPlanResult,
} from '../src/shared/director';
import { buildDirectorGbnf } from '../src/main/director/directorGrammar';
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
  extras: Partial<TrackRecord> = {},
): TrackRecord {
  return {
    id,
    rootId: 1,
    relativePath: `Folder/${title.replace(/\s+/g, '_')}.flac`,
    fileSize: 2048,
    mtimeMs: 1000,
    durationMs: 180_000,
    embeddedTitle: title,
    embeddedArtist: artist,
    embeddedAlbum: 'Night Drive',
    embeddedGenre: 'Synthwave',
    embeddedYear: 2024,
    displayTitle: title,
    displayArtist: artist,
    displayAlbum: 'Night Drive',
    titleIsFallback: false,
    artworkHash: null,
    lyricsRelativePath: null,
    availabilityStatus: 'available',
    lastIndexedAt: '2026-12-01T00:00:00Z',
    audioUrl: `sfm-media://track/${id}`,
    artworkUrl: null,
    ...extras,
  };
}

function makeFakeVoice(requestId: string, text: string, durationMs = 1200): TtsBinaryPayload {
  return {
    meta: {
      requestId,
      sampleRate: 24000,
      channels: 1,
      sampleFormat: 'pcm_s16le',
      durationMs,
      cues: [{ startMs: 0, endMs: durationMs, text }],
    },
    wavBytes: new Uint8Array(64),
  };
}

describe('Speech-to-Track Ground-Truth Sync Integrity', () => {
  it('1. catches hallucinated wrong song titles and missing forward-sell targets in intro_script and outro_bridge', () => {
    const songA = makeTrack(1, 'Midnight Drive', 'Kavinsky');
    const songB = makeTrack(2, 'Neon Pulse', 'Timecop1983');
    const songC = makeTrack(3, 'Velvet Horizon (Remastered)', 'FM-84');
    const shortStopword = makeTrack(4, 'Run', 'Shorty'); // <= 3 chars must not cause false positives

    // A) Hallucinated wrong title ("Neon Pulse") when "Midnight Drive" is actually next
    const hallucinated = verifyAndRepairTrackScript({
      script: ['Coming up next on SFM, Neon Pulse by Timecop1983.'],
      actualFromTrack: null,
      actualNextTrack: songA,
      otherTracks: [songA, songB, songC, shortStopword],
    });
    expect(hallucinated.repaired).toBe(true);
    expect(hallucinated.reason).toBe('wrong_track_title');
    expect(hallucinated.wrongTitleDetected).toBe('Neon Pulse');
    expect(hallucinated.script!.join(' ')).toContain('Midnight Drive');
    expect(hallucinated.script!.join(' ')).not.toContain('Neon Pulse');

    // B) Forward-sell cue phrase that omits the real target track title
    const missingTarget = verifyAndRepairTrackScript({
      script: ['That was Midnight Drive. Coming up next on SFM, something smooth for the night.'],
      actualFromTrack: songA,
      actualNextTrack: songB,
      otherTracks: [songA, songB, songC],
    });
    expect(missingTarget.repaired).toBe(true);
    expect(missingTarget.reason).toBe('missing_target_title');
    expect(missingTarget.script!.join(' ')).toContain('Neon Pulse');

    // C) Valid script using base title before parentheses ("Velvet Horizon") + word "run" from short title <= 3 chars
    const validBaseTitle = verifyAndRepairTrackScript({
      script: ['Starting this late-night run with Velvet Horizon from FM-84.'],
      actualFromTrack: songB,
      actualNextTrack: songC,
      otherTracks: [songA, songB, songC, shortStopword],
    });
    expect(validBaseTitle.repaired).toBe(false);
    expect(validBaseTitle.reason).toBe('ok');
    expect(validBaseTitle.script).toEqual([
      'Starting this late-night run with Velvet Horizon from FM-84.',
    ]);
  });

  it('2. repairs intro_script and outro_bridge after array shifts (ALAC/deleted track removal) and clears final outro_bridge', () => {
    const t1 = makeTrack(10, 'Crystal Rain', 'Artist A');
    const t2 = makeTrack(20, 'Golden Echo', 'Artist B');
    const t3 = makeTrack(30, 'Solar Flare', 'Artist C');
    const t4 = makeTrack(40, 'Quiet Harbor', 'Artist D');

    // validateRawDirectorPlan ALWAYS clears final track outro_bridge
    const validated = validateRawDirectorPlan(
      {
        block_vibe: 'After Hours',
        intro_script: ['Starting with Crystal Rain on SFM.'],
        tracks: [
          { id: 10, outro_bridge: ['Sliding into Golden Echo next.'] },
          { id: 20, outro_bridge: ['Next up is Solar Flare.'] },
          { id: 30, outro_bridge: ['This final bridge must be cleared.'] },
        ],
      },
      new Set([10, 20, 30, 40]),
      null,
    );
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.plan.tracks[2].outro_bridge).toBeNull();
    }

    // Simulate t1 (index 0) and t3 (index 2) removed during ALAC filtering -> final order is [t2, t4]
    const repaired = verifyAndRepairPlanScripts({
      introScript: ['Opening up with Crystal Rain on SFM.'],
      tracks: [
        { track: t2, outroBridge: ['Next up, Solar Flare.'] },
        { track: t4, outroBridge: ['Should never play on last track.'] },
      ],
      originalTrackIds: [10, 20, 30, 40],
      candidatePool: [t1, t2, t3, t4],
      blockVibe: 'Late Night',
    });
    expect(repaired.introScript.join(' ')).toContain('Golden Echo');
    expect(repaired.introScript.join(' ')).not.toContain('Crystal Rain');
    expect(repaired.tracks[0].outroBridge!.join(' ')).toContain('Quiet Harbor');
    expect(repaired.tracks[0].outroBridge!.join(' ')).not.toContain('Solar Flare');
    expect(repaired.tracks[1].outroBridge).toBeNull();

    // Also verify SQLite popBestReadyCuratedBlock repairs scripts when a cached track is deleted/ALAC
    const tmp = makeTempDir('sfm-pop-repair-');
    const db = new LibraryDatabase(path.join(tmp, 'sfm.sqlite'), path.join(tmp, 'art'));
    try {
      const musicRoot = path.join(tmp, 'Music');
      fs.mkdirSync(musicRoot, { recursive: true });
      const { roots } = db.addApprovedRoots([musicRoot]);
      const rootId = roots[0].id;
      const now = new Date().toISOString();

      db.upsertTracksBatch([
        {
          rootId,
          relativePath: 'a.m4a',
          fileSize: 1024,
          mtimeMs: 1,
          durationMs: 180_000,
          embeddedTitle: 'Broken ALAC Opener',
          embeddedArtist: 'Signal',
          embeddedAlbum: 'Sync Test',
          embeddedGenre: 'Electronic',
          embeddedYear: 2025,
          trackNumber: 1,
          discNumber: 1,
          audioCodec: 'alac',
          artworkHash: null,
          lyricsRelativePath: null,
          availabilityStatus: 'available',
          lastIndexedAt: now,
        },
        {
          rootId,
          relativePath: 'b.flac',
          fileSize: 1024,
          mtimeMs: 1,
          durationMs: 180_000,
          embeddedTitle: 'Real Opener Song',
          embeddedArtist: 'Signal',
          embeddedAlbum: 'Sync Test',
          embeddedGenre: 'Electronic',
          embeddedYear: 2025,
          trackNumber: 2,
          discNumber: 1,
          audioCodec: 'flac',
          artworkHash: null,
          lyricsRelativePath: null,
          availabilityStatus: 'available',
          lastIndexedAt: now,
        },
        {
          rootId,
          relativePath: 'c.m4a',
          fileSize: 1024,
          mtimeMs: 1,
          durationMs: 180_000,
          embeddedTitle: 'Broken ALAC Middle',
          embeddedArtist: 'Signal',
          embeddedAlbum: 'Sync Test',
          embeddedGenre: 'Electronic',
          embeddedYear: 2025,
          trackNumber: 3,
          discNumber: 1,
          audioCodec: 'alac',
          artworkHash: null,
          lyricsRelativePath: null,
          availabilityStatus: 'available',
          lastIndexedAt: now,
        },
        {
          rootId,
          relativePath: 'd.flac',
          fileSize: 1024,
          mtimeMs: 1,
          durationMs: 180_000,
          embeddedTitle: 'Real Second Song',
          embeddedArtist: 'Signal',
          embeddedAlbum: 'Sync Test',
          embeddedGenre: 'Electronic',
          embeddedYear: 2025,
          trackNumber: 4,
          discNumber: 1,
          audioCodec: 'flac',
          artworkHash: null,
          lyricsRelativePath: null,
          availabilityStatus: 'available',
          lastIndexedAt: now,
        },
      ]);

      const all = db.getAllAvailableTracks();
      const byTitle = new Map(all.map((t) => [t.displayTitle, t]));
      const idA = byTitle.get('Broken ALAC Opener')!.id;
      const idB = byTitle.get('Real Opener Song')!.id;
      const idC = byTitle.get('Broken ALAC Middle')!.id;
      const idD = byTitle.get('Real Second Song')!.id;

      db.insertCuratedBlock({
        blockVibe: 'Midnight Signal',
        curatorNote: null,
        introScript: ['Coming up on SFM, Broken ALAC Opener.'],
        tracks: [
          { id: idA, outro_bridge: ['Sliding into Real Opener Song.'] },
          { id: idB, outro_bridge: ['Next up, Broken ALAC Middle.'] },
          { id: idC, outro_bridge: ['Here is Real Second Song.'] },
          { id: idD, outro_bridge: ['Stale final bridge.'] },
        ],
        libraryRevision: db.getLibraryRevision(),
      });

      const popped = db.popBestReadyCuratedBlock({ libraryRevision: db.getLibraryRevision() });
      expect(popped).not.toBeNull();
      expect(popped!.tracks.map((x) => x.track.displayTitle)).toEqual([
        'Real Opener Song',
        'Real Second Song',
      ]);
      expect(popped!.introScript.join(' ')).toContain('Real Opener Song');
      expect(popped!.introScript.join(' ')).not.toContain('Broken ALAC Opener');
      expect(popped!.tracks[0].outroBridge!.join(' ')).toContain('Real Second Song');
      expect(popped!.tracks[0].outroBridge!.join(' ')).not.toContain('Broken ALAC Middle');
      expect(popped!.tracks[1].outroBridge).toBeNull();
    } finally {
      db.close();
    }
  });

  it('3. aligns tracks[i].outro_bridge strictly to the tracks[i] -> tracks[i + 1] boundary (no off-by-one)', async () => {
    const tSeed = makeTrack(1, 'Seed Song');
    const t1 = makeTrack(2, 'First Song');
    const t2 = makeTrack(3, 'Second Song');
    const t3 = makeTrack(4, 'Third Song');

    let reqCounter = 0;
    let queue: TrackRecord[] = [];
    let queueIndex = 0;
    let queueRevision = 0;
    let currentTrack: TrackRecord | null = null;
    const playedVoiceEvents: Array<{ targetId: number | null | undefined; text: string }> = [];

    const audio: BroadcastAudioAdapter = {
      async playSeed(track) {
        currentTrack = track;
        queue = [track];
        queueIndex = 0;
        queueRevision += 1;
      },
      applyPlannedUpcoming(_vibe, tracks, append) {
        queue = append ? [...queue, ...tracks] : [queue[0], ...tracks];
        queueRevision += 1;
      },
      fadeOutForDjShift: () => ++reqCounter,
      async startPlannedShiftBlock(_vibe, tracks) {
        queue = tracks;
        queueIndex = 0;
        currentTrack = tracks[0] ?? null;
        queueRevision += 1;
      },
      setBroadcastPlanning: () => ++reqCounter,
      markBroadcastIdle() {},
      async playPreparedVoice(_reqNum, payload, options) {
        playedVoiceEvents.push({
          targetId: options?.expectedTargetTrackId,
          text: payload.meta.cues.map((c) => c.text).join(' '),
        });
        return { ok: true, sampleRate: 24000 };
      },
      getCurrentTrack: () => currentTrack,
      getQueueRevision: () => queueRevision,
      getSnapshot: () => ({
        vibeLabel: 'Night',
        moodPrompt: '',
        queue,
        queueIndex,
        queueRevision,
        broadcast: { requestId: reqCounter },
      }),
    };

    const director = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 1,
      isVoiceReady: () => true,
      async planBlock(payload) {
        const plan: DirectorPlanResult = {
          requestId: payload.requestId,
          libraryRevision: 1,
          mode: payload.mode,
          source: 'llm',
          fallbackReason: null,
          blockVibe: 'Night Drive',
          introScript: ['Coming up next, First Song.'],
          tracks: [
            { track: t1, outroBridge: ['That was First Song. Here is Second Song.'] },
            { track: t2, outroBridge: ['That was Second Song. Sliding into Third Song.'] },
            { track: t3, outroBridge: null },
          ],
          annotationsPersisted: 0,
          planMs: 50,
          gpuBackend: 'cpu',
        };
        return { ok: true, data: plan };
      },
      async cancelPlan() {},
      async synthesizeTts(reqId, phrases) {
        return { ok: true, data: { cancelled: false, payload: makeFakeVoice(reqId, phrases.join(' ')) } };
      },
      async cancelTts() {},
    });

    await director.startFromSeed(tSeed);

    // Boundary 0 -> 1: intro_script announces First Song (t1)
    queueIndex = 1;
    currentTrack = t1;
    await director.handleTrackTransition({
      outgoingTrack: tSeed,
      incomingTrack: t1,
      queueIndex: 1,
      queueLength: 4,
    });
    expect(playedVoiceEvents[0]).toEqual({
      targetId: t1.id,
      text: 'Coming up next, First Song.',
    });

    // Boundary 1 -> 2: t1.outro_bridge announces Second Song (t2)
    director.notifyPlaybackProgress({
      currentTrack: t1,
      nextTrack: t2,
      remainingSec: 20,
      durationSec: 180,
    });
    await new Promise((r) => setTimeout(r, 15));
    queueIndex = 2;
    currentTrack = t2;
    await director.handleTrackTransition({
      outgoingTrack: t1,
      incomingTrack: t2,
      queueIndex: 2,
      queueLength: 4,
    });
    expect(playedVoiceEvents[1]).toEqual({
      targetId: t2.id,
      text: 'That was First Song. Here is Second Song.',
    });

    // Boundary 2 -> 3: t2.outro_bridge announces Third Song (t3)
    queueIndex = 3;
    currentTrack = t3;
    await director.handleTrackTransition({
      outgoingTrack: t2,
      incomingTrack: t3,
      queueIndex: 3,
      queueLength: 4,
    });
    expect(playedVoiceEvents[2]).toEqual({
      targetId: t3.id,
      text: 'That was Second Song. Sliding into Third Song.',
    });
  });

  it('4. discards stale 25 s pre-rendered TTS bound to Song A when queue mutates so Song B plays next', async () => {
    const tSeed = makeTrack(1, 'Seed Song');
    const songA = makeTrack(2, 'Song Alpha');
    const songB = makeTrack(3, 'Song Beta');
    const songC = makeTrack(4, 'Song Gamma');

    let reqCounter = 0;
    let queue: TrackRecord[] = [];
    let queueIndex = 0;
    let queueRevision = 0;
    let currentTrack: TrackRecord | null = null;
    const mutationListeners = new Set<(info: { queueRevision: number; reason: string }) => void>();
    const playedVoices: string[] = [];

    const emitMutation = (reason: string) => {
      queueRevision += 1;
      for (const l of mutationListeners) l({ queueRevision, reason });
    };

    const audio: BroadcastAudioAdapter = {
      async playSeed(track) {
        currentTrack = track;
        queue = [track];
        queueIndex = 0;
        emitMutation('play_seed');
      },
      applyPlannedUpcoming(_vibe, tracks) {
        queue = [queue[0], ...tracks];
        emitMutation('apply_planned_replace');
      },
      fadeOutForDjShift: () => ++reqCounter,
      async startPlannedShiftBlock(_vibe, tracks) {
        queue = tracks;
        queueIndex = 0;
        currentTrack = tracks[0] ?? null;
        emitMutation('start_shift_block');
      },
      setBroadcastPlanning: () => ++reqCounter,
      markBroadcastIdle() {},
      async playPreparedVoice(_reqNum, payload) {
        playedVoices.push(payload.meta.cues.map((c) => c.text).join(' '));
        return { ok: true, sampleRate: 24000 };
      },
      getCurrentTrack: () => currentTrack,
      getRemainingSec: () => 18, // inside 25 s pre-render window
      getQueueRevision: () => queueRevision,
      subscribeQueueMutation(listener) {
        mutationListeners.add(listener);
        return () => mutationListeners.delete(listener);
      },
      getSnapshot: () => ({
        vibeLabel: 'Night',
        moodPrompt: '',
        queue,
        queueIndex,
        queueRevision,
        broadcast: { requestId: reqCounter },
      }),
    };

    const director = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 1,
      isVoiceReady: () => true,
      async planBlock(payload) {
        return {
          ok: true,
          data: {
            requestId: payload.requestId,
            libraryRevision: 1,
            mode: payload.mode,
            source: 'llm',
            fallbackReason: null,
            blockVibe: 'Night',
            introScript: ['Coming up next, Song Alpha.'],
            tracks: [
              { track: songA, outroBridge: ['Here is Song Beta.'] },
              { track: songB, outroBridge: ['Here is Song Gamma.'] },
              { track: songC, outroBridge: null },
            ],
            annotationsPersisted: 0,
            planMs: 40,
            gpuBackend: 'cpu',
          },
        };
      },
      async cancelPlan() {},
      async synthesizeTts(reqId, phrases) {
        return { ok: true, data: { cancelled: false, payload: makeFakeVoice(reqId, phrases.join(' ')) } };
      },
      async cancelTts() {},
    });

    // Pre-render binds intro speech to expectedTargetTrackId = songA.id at queueRevision = 2
    await director.startFromSeed(tSeed);

    // User mutates Up Next (moves Song Beta ahead of Song Alpha!) -> queueRevision = 3
    queue = [tSeed, songB, songA, songC];
    emitMutation('move_queue_item');

    // Even if progress ticks at 20 s remaining, stale speech for Song Alpha must NEVER fire for Song Beta
    director.notifyPlaybackProgress({
      currentTrack: tSeed,
      nextTrack: songB,
      remainingSec: 20,
      durationSec: 180,
    });
    await new Promise((r) => setTimeout(r, 15));

    // Transition now commits Song Beta
    queueIndex = 1;
    currentTrack = songB;
    await director.handleTrackTransition({
      outgoingTrack: tSeed,
      incomingTrack: songB,
      queueIndex: 1,
      queueLength: 4,
    });

    // Stale speech announcing "Song Alpha" was strictly discarded and NEVER played over Song Beta
    expect(playedVoices).toEqual([]);
  });

  it('5. immediately stops voiceBus and clears speech captions when Song A fails and auto-skips to Song B', async () => {
    const songA = makeTrack(101, 'Failing Song A');
    const songB = makeTrack(102, 'Healthy Song B');

    // Minimal Audio stub in Node environment for DualDeckAudioEngine
    const origAudio = (globalThis as Record<string, unknown>).Audio;
    const playMock = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(Object.assign(new Error('MEDIA_ERR_SRC_NOT_SUPPORTED'), { name: 'NotSupportedError' }))
      .mockResolvedValue(undefined);

    class FakeAudioElement {
      preload = 'auto';
      crossOrigin = 'anonymous';
      currentTime = 0;
      duration = 180;
      paused = true;
      error: { code: number } | null = null;
      private srcAttr = '';
      addEventListener() {}
      set src(val: string) {
        this.srcAttr = val;
      }
      get src() {
        return this.srcAttr;
      }
      getAttribute(name: string) {
        return name === 'src' ? this.srcAttr : null;
      }
      removeAttribute(name: string) {
        if (name === 'src') this.srcAttr = '';
      }
      load() {}
      pause() {
        this.paused = true;
      }
      async play() {
        await playMock();
        this.paused = false;
      }
    }

    const fakeParam = () => ({
      value: 1,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
      setValueCurveAtTime: vi.fn(),
      setTargetAtTime: vi.fn(),
    });
    const fakeNode = () => ({
      gain: fakeParam(),
      frequency: fakeParam(),
      Q: fakeParam(),
      threshold: fakeParam(),
      knee: fakeParam(),
      ratio: fakeParam(),
      attack: fakeParam(),
      release: fakeParam(),
      type: 'peaking',
      fftSize: 256,
      smoothingTimeConstant: 0.78,
      connect: vi.fn(),
      disconnect: vi.fn(),
      getByteTimeDomainData: vi.fn(),
    });

    const origAudioContext = (globalThis as Record<string, unknown>).AudioContext;
    const origWindow = (globalThis as Record<string, unknown>).window;
    class FakeAudioContext {
      state = 'running';
      currentTime = 1;
      destination = {};
      createGain = () => fakeNode();
      createBiquadFilter = () => fakeNode();
      createAnalyser = () => fakeNode();
      createDynamicsCompressor = () => fakeNode();
      createMediaElementSource = () => fakeNode();
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
    }

    (globalThis as Record<string, unknown>).Audio = FakeAudioElement;
    (globalThis as Record<string, unknown>).AudioContext = FakeAudioContext;
    (globalThis as Record<string, unknown>).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };

    const { DualDeckAudioEngine } = await import('../src/renderer/audio/audioEngine');
    const engine = new DualDeckAudioEngine();
    try {
      const stopImmediateSpy = vi.spyOn(
        (engine as unknown as { voiceBus: { stopImmediate: () => void } }).voiceBus,
        'stopImmediate',
      );

      // Seed active speech announcing Song A right before Song A fails and auto-skips to Song B
      engine.setQueue([songA, songB], 0);
      engine.playMockDjSpeech([
        { startMs: 0, endMs: 2500, text: 'Coming up next on SFM, Failing Song A.' },
      ]);
      expect(engine.getSnapshot().activeSpeechCues.length).toBe(1);
      expect(engine.getSnapshot().broadcast.phase).toBe('DJ_SPEAKING');

      // Attempt to start Song A (preserving speech as in pre-intro-lead); Song A fails & auto-skips to Song B
      await (
        engine as unknown as {
          loadAndPlayImmediate: (t: TrackRecord, o?: { preserveActiveSpeech?: boolean }) => Promise<void>;
        }
      ).loadAndPlayImmediate(songA, { preserveActiveSpeech: true });

      const snap = engine.getSnapshot();
      expect(stopImmediateSpy).toHaveBeenCalled();
      expect(snap.activeSpeechCues).toEqual([]);
      expect(snap.broadcast.phase).not.toBe('DJ_SPEAKING');
      expect(snap.currentTrack?.id).toBe(songB.id);
    } finally {
      await engine.dispose();
      (globalThis as Record<string, unknown>).Audio = origAudio;
      (globalThis as Record<string, unknown>).AudioContext = origAudioContext;
      (globalThis as Record<string, unknown>).window = origWindow;
    }
  });
});

describe('End-to-End Real AudioEngine <-> BroadcastDirector Speech Playback & Sync', () => {
  async function createRealEngineHarness() {
    const origAudio = (globalThis as Record<string, unknown>).Audio;
    const origAudioContext = (globalThis as Record<string, unknown>).AudioContext;
    const origWindow = (globalThis as Record<string, unknown>).window;

    const audioElements: FakeAudioElement[] = [];

    class FakeAudioElement {
      preload = 'auto';
      crossOrigin = 'anonymous';
      currentTime = 0;
      duration = 180;
      paused = true;
      readyState = 4;
      error: { code: number } | null = null;
      private srcAttr = '';
      private listeners = new Map<string, Set<() => void>>();

      constructor() {
        audioElements.push(this);
      }

      addEventListener(type: string, fn: () => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      removeEventListener(type: string, fn: () => void) {
        this.listeners.get(type)?.delete(fn);
      }
      dispatch(type: string) {
        for (const fn of this.listeners.get(type) ?? []) fn();
      }
      set src(val: string) {
        this.srcAttr = val;
      }
      get src() {
        return this.srcAttr;
      }
      getAttribute(name: string) {
        return name === 'src' ? this.srcAttr : null;
      }
      removeAttribute(name: string) {
        if (name === 'src') this.srcAttr = '';
      }
      load() {}
      pause() {
        this.paused = true;
      }
      async play() {
        this.paused = false;
      }
    }

    const fakeParam = () => ({
      value: 1,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
      setValueCurveAtTime: vi.fn(),
      setTargetAtTime: vi.fn(),
    });
    const fakeNode = () => ({
      gain: fakeParam(),
      frequency: fakeParam(),
      Q: fakeParam(),
      threshold: fakeParam(),
      knee: fakeParam(),
      ratio: fakeParam(),
      attack: fakeParam(),
      release: fakeParam(),
      type: 'peaking',
      fftSize: 256,
      smoothingTimeConstant: 0.78,
      connect: vi.fn(),
      disconnect: vi.fn(),
      getByteTimeDomainData: vi.fn(),
    });

    class FakeAudioContext {
      state = 'running';
      currentTime = 1;
      destination = {};
      createGain = () => fakeNode();
      createBiquadFilter = () => fakeNode();
      createAnalyser = () => fakeNode();
      createDynamicsCompressor = () => fakeNode();
      createMediaElementSource = () => fakeNode();
      createBufferSource = () => ({
        buffer: null,
        onended: null,
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        disconnect: vi.fn(),
      });
      createOscillator = () => ({
        type: 'sine',
        frequency: fakeParam(),
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        disconnect: vi.fn(),
      });
      decodeAudioData = vi.fn(async () => ({ duration: 2.2 }));
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
    }

    (globalThis as Record<string, unknown>).Audio = FakeAudioElement;
    (globalThis as Record<string, unknown>).AudioContext = FakeAudioContext;
    (globalThis as Record<string, unknown>).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };

    const { DualDeckAudioEngine } = await import('../src/renderer/audio/audioEngine');
    const engine = new DualDeckAudioEngine();

    const spokenEvents: Array<{
      requestId: string;
      text: string;
      queuedTrackId: number | null;
      activeDeckTrackId: number | null;
    }> = [];

    // Spy on real VoiceBusController.playPayload so Web Audio decoding succeeds synchronously & records spoken scripts
    const voiceBus = (
      engine as unknown as {
        voiceBus: {
          playPayload: (
            payload: TtsBinaryPayload,
            callbacks: {
              isRequestCurrent: (id: string) => boolean;
              onStarted: (id: string, startSec: number, durSec: number) => void;
              onEnded: (id: string) => void;
              onError: (id: string, reason: string) => void;
            },
          ) => Promise<boolean>;
        };
      }
    ).voiceBus;

    vi.spyOn(voiceBus, 'playPayload').mockImplementation(async (payload, callbacks) => {
      if (!callbacks.isRequestCurrent(payload.meta.requestId)) {
        return false;
      }
      const snap = engine.getSnapshot();
      spokenEvents.push({
        requestId: payload.meta.requestId,
        text: payload.meta.cues.map((c) => c.text).join(' '),
        queuedTrackId: snap.queue[snap.queueIndex]?.id ?? null,
        activeDeckTrackId: snap.currentTrack?.id ?? null,
      });
      callbacks.onStarted(payload.meta.requestId, 1, (payload.meta.durationMs || 1800) / 1000);
      // Complete speech cleanly shortly after start so broadcast FSM returns to IDLE between tracks
      setTimeout(() => callbacks.onEnded(payload.meta.requestId), 15);
      return true;
    });

    const cleanup = async () => {
      await engine.dispose();
      (globalThis as Record<string, unknown>).Audio = origAudio;
      (globalThis as Record<string, unknown>).AudioContext = origAudioContext;
      (globalThis as Record<string, unknown>).window = origWindow;
    };

    return { engine, spokenEvents, audioElements, cleanup };
  }

  it('6. DJ Orb shift (including pre-intro-lead & empty-intro fallback) synthesizes and plays intro speech on real AudioEngine + BroadcastDirector', async () => {
    const { engine, spokenEvents, cleanup } = await createRealEngineHarness();
    try {
      const oldPlayingTrack = makeTrack(500, 'Old Outgoing Groove', 'Previous Artist');
      const shiftA = makeTrack(501, 'Neon Skylines', 'Synth Collective');
      const shiftB = makeTrack(502, 'Velvet Drift', 'Night Signal');
      const shiftC = makeTrack(503, 'Dawn Horizon', 'Echo Tape');

      // Seed real engine so Deck A genuinely holds oldPlayingTrack before the DJ shift
      await engine.playSeed(oldPlayingTrack, []);
      expect(engine.getCurrentTrack()?.id).toBe(oldPlayingTrack.id);

      let shiftCall = 0;
      const director = new BroadcastDirector({
        audio: engine,
        getLibraryRevision: () => 1,
        isVoiceReady: () => true,
        async planBlock(payload) {
          shiftCall += 1;
          return {
            ok: true,
            data: {
              requestId: payload.requestId,
              libraryRevision: 1,
              mode: 'shift',
              source: 'llm',
              fallbackReason: null,
              curatorNote: null,
              blockVibe: shiftCall === 1 ? 'Midnight Neon' : 'Velvet Dawn',
              // Call 1 tests explicit intro_script; Call 2 tests empty intro_script deterministic fallback
              introScript:
                shiftCall === 1
                  ? ['Shifting the room now.', 'Coming up next on SFM, Neon Skylines by Synth Collective.']
                  : [],
              tracks:
                shiftCall === 1
                  ? [
                      { track: shiftA, outroBridge: ['Sliding into Velvet Drift.'] },
                      { track: shiftB, outroBridge: ['Next up, Dawn Horizon.'] },
                      { track: shiftC, outroBridge: null },
                    ]
                  : [
                      { track: shiftB, outroBridge: ['Next up, Dawn Horizon.'] },
                      { track: shiftC, outroBridge: null },
                    ],
              annotationsPersisted: 0,
              planMs: 5,
              gpuBackend: 'mock',
            },
          };
        },
        async cancelPlan() {},
        async synthesizeTts(reqId, phrases) {
          return {
            ok: true,
            data: { cancelled: false, payload: makeFakeVoice(reqId, phrases.join(' '), 3600) },
          };
        },
        async cancelTts() {},
        // Force hot-start pre-intro-lead (postMs = 600 ms -> trackStartDelayFromVoiceMs > 40)
        // which previously 100% failed against oldPlayingTrack on Deck A!
        async analyzeIntro(track) {
          return {
            cached: true,
            analysis: {
              trackId: track.id,
              analyzerVersion: 2,
              mtimeMs: track.mtimeMs,
              silenceEndMs: 100,
              energyDropMs: 600,
              vocalOnsetMs: 600,
              postMs: 600,
              introFloorDb: -16,
              quietPocketStartMs: 200,
              quietPocketEndMs: 600,
              confidence: 0.9,
              analyzedAt: '2026-12-13T00:00:00Z',
            },
          };
        },
      });

      try {
        // 1) DJ Orb shift with pre-intro-lead strategy while oldPlayingTrack is still on activeDeck
        await director.triggerShift('midnight neon');
        await new Promise((r) => setTimeout(r, 40));

        expect(spokenEvents).toHaveLength(1);
        expect(spokenEvents[0].text).toContain('Neon Skylines');
        expect(spokenEvents[0].queuedTrackId).toBe(shiftA.id);
        expect(engine.getSnapshot().queue.map((t) => t.id)).toEqual([shiftA.id, shiftB.id, shiftC.id]);
        expect(director.getLastSpeechStatus()).toBe('played');
        expect(engine.getSnapshot().lastSpeechStatus).toBe('played');

        // 2) Second shift returning empty introScript -> deterministic two-beat fallback still speaks!
        await director.triggerShift('velvet dawn');
        await new Promise((r) => setTimeout(r, 40));

        expect(spokenEvents).toHaveLength(2);
        expect(spokenEvents[1].text).toContain('Velvet Drift');
        expect(spokenEvents[1].queuedTrackId).toBe(shiftB.id);
        expect(director.getLastSpeechStatus()).toBe('played');
      } finally {
        director.dispose();
      }
    } finally {
      await cleanup();
    }
  });

  it('7. natural track transition on real AudioEngine + BroadcastDirector plays outro_bridge (surviving director_plan & natural_advance) while user edits still block stale speech', async () => {
    const { engine, spokenEvents, cleanup } = await createRealEngineHarness();
    try {
      const seedTrack = makeTrack(600, 'Seed Opener', 'Starter');
      const track0 = makeTrack(601, 'Amber Glow', 'Artist Zero');
      const track1 = makeTrack(602, 'Silver Tide', 'Artist One');
      const track2 = makeTrack(603, 'Copper Dusk', 'Artist Two');
      const manualTrack = makeTrack(604, 'Manual Interrupt Song', 'User Pick');

      const director = new BroadcastDirector({
        audio: engine,
        getLibraryRevision: () => 1,
        isVoiceReady: () => true,
        async planBlock(payload) {
          return {
            ok: true,
            data: {
              requestId: payload.requestId,
              libraryRevision: 1,
              mode: payload.mode,
              source: 'llm',
              fallbackReason: null,
              curatorNote: null,
              blockVibe: 'Warm After Hours',
              introScript: ['Settling in now.', 'Coming up next on SFM, Amber Glow by Artist Zero.'],
              tracks: [
                {
                  track: track0,
                  outroBridge: ['That was Amber Glow.', 'Sliding straight into Silver Tide next.'],
                },
                {
                  track: track1,
                  outroBridge: ['Easing out of Silver Tide.', 'Next up on SFM, Copper Dusk.'],
                },
                {
                  track: track2,
                  outroBridge: null,
                },
              ],
              annotationsPersisted: 0,
              planMs: 5,
              gpuBackend: 'mock',
            },
          };
        },
        async cancelPlan() {},
        async synthesizeTts(reqId, phrases) {
          return {
            ok: true,
            data: { cancelled: false, payload: makeFakeVoice(reqId, phrases.join(' '), 1400) },
          };
        },
        async cancelTts() {},
        // Hit-the-post intro (postMs = 2800 ms, voiceDuration = 1400 ms -> voiceDelayFromTrackStartMs = 1000 ms)
        async analyzeIntro(track) {
          return {
            cached: true,
            analysis: {
              trackId: track.id,
              analyzerVersion: 2,
              mtimeMs: track.mtimeMs,
              silenceEndMs: 0,
              energyDropMs: 2800,
              vocalOnsetMs: 2800,
              postMs: 2800,
              introFloorDb: -18,
              quietPocketStartMs: 0,
              quietPocketEndMs: 2600,
              confidence: 0.9,
              analyzedAt: '2026-12-13T00:00:00Z',
            },
          };
        },
      });

      const unsubTrack = engine.subscribeTrackChange((ev) => {
        void director.handleTrackTransition(ev);
      });

      try {
        // 1) Start from seed -> applies [track0, track1, track2] and binds outroBridges AFTER commit
        await director.startFromSeed(seedTrack);
        expect(engine.getSnapshot().queue.map((t) => t.id)).toEqual([
          seedTrack.id,
          track0.id,
          track1.id,
          track2.id,
        ]);

        // Advance naturally from seedTrack -> track0 (via real advanceAfterEnd)
        await (engine as unknown as { advanceAfterEnd: () => Promise<void> }).advanceAfterEnd();
        // Wait for resolveIntroPlan + 1000 ms hit-the-post voice delay + voice completion back to IDLE
        await new Promise((r) => setTimeout(r, 1250));

        expect(engine.getCurrentTrack()?.id).toBe(track0.id);
        expect(spokenEvents.some((e) => e.text.includes('Amber Glow'))).toBe(true);
        const countAfterIntro = spokenEvents.length;

        // 2) Enter 25 s pre-render window on track0 -> pre-renders track0's outro_bridge for track1
        director.notifyPlaybackProgress({
          currentTrack: track0,
          nextTrack: track1,
          remainingSec: 20,
          durationSec: 180,
        });
        await new Promise((r) => setTimeout(r, 30));

        // Simulate a concurrent non-disruptive director_plan append (must NOT wipe pending voice or bridges!)
        engine.applyPlannedUpcoming('Warm After Hours', [makeTrack(609, 'Bonus Encore', 'Artist Nine')], true);

        // Advance naturally from track0 -> track1 (reason = 'natural_advance')
        await (engine as unknown as { advanceAfterEnd: () => Promise<void> }).advanceAfterEnd();
        await new Promise((r) => setTimeout(r, 1250));

        // Verify track0's outro_bridge actually played over track1!
        expect(engine.getCurrentTrack()?.id).toBe(track1.id);
        expect(spokenEvents.length).toBe(countAfterIntro + 1);
        expect(spokenEvents[spokenEvents.length - 1].text).toContain('Silver Tide');
        expect(director.getLastSpeechStatus()).toBe('played');

        // 3) Negative guard on real engine: pre-render track1 -> track2 bridge, then user inserts manualTrack ahead of track2
        const countBeforeMutate = spokenEvents.length;
        director.notifyPlaybackProgress({
          currentTrack: track1,
          nextTrack: track2,
          remainingSec: 20,
          durationSec: 180,
        });
        await new Promise((r) => setTimeout(r, 30));

        // User adds manualTrack & moves it directly after track1 (index 3), displacing track2
        engine.enqueueTrack(manualTrack);
        const qAfterEnqueue = engine.getSnapshot().queue;
        const manualIdx = qAfterEnqueue.findIndex((t) => t.id === manualTrack.id);
        const nextIdx = engine.getSnapshot().queueIndex + 1;
        engine.moveQueueItem(manualIdx, nextIdx);
        expect(engine.getSnapshot().queue[nextIdx].id).toBe(manualTrack.id);
        expect(director.getLastSpeechStatus()).toBe('discarded:queue_mutated');

        // Advance naturally from track1 -> manualTrack: stale speech for Copper Dusk MUST NEVER play!
        await (engine as unknown as { advanceAfterEnd: () => Promise<void> }).advanceAfterEnd();
        await new Promise((r) => setTimeout(r, 150));

        expect(engine.getCurrentTrack()?.id).toBe(manualTrack.id);
        expect(spokenEvents.length).toBe(countBeforeMutate);
      } finally {
        unsubTrack();
        director.dispose();
      }
    } finally {
      await cleanup();
    }
  });
});

describe('Schema-Leak, Glued-Token Gibberish & Caption-Clip Guards', () => {
  it('8. rejects exact leaked string, schema keys, digit mashups, glued feat tokens, low space ratio, and mojibake, repairing to a clean two-beat FM transition', () => {
    const outgoing = makeTrack(701, 'HYAENA', 'Travis Scott', { embeddedAlbum: 'UTOPIA' });
    const incoming = makeTrack(702, 'CIRCUS MAXIMUS', 'Travis Scott', {
      embeddedAlbum: 'UTOPIA',
    });

    const badSamples: Array<{ label: string; text: string; expectedReason: string }> = [
      {
        label: 'exact leaked schema + candidate mashup',
        text: 'inferredtags green60CIRCUS MAXIMUSfeatTheWeekndSwaeLeeUTOPIA',
        expectedReason: 'schema_leak',
      },
      {
        label: 'curatornote schema leak',
        text: 'Setting curatornote for a dark after hours stretch into CIRCUS MAXIMUS.',
        expectedReason: 'schema_leak',
      },
      {
        label: 'outrobridge schema leak',
        text: 'Next outrobridge ready for CIRCUS MAXIMUS by Travis Scott.',
        expectedReason: 'schema_leak',
      },
      {
        label: 'raw JSON braces leak',
        text: 'Playing {CIRCUS MAXIMUS} next on SFM.',
        expectedReason: 'schema_leak',
      },
      {
        label: 'digit-word mashup (green60CIRCUS)',
        text: 'Rolling right out of green60CIRCUS into the next cut.',
        expectedReason: 'glued_gibberish',
      },
      {
        label: 'glued feat token (MAXIMUSfeatTheWeekndSwaeLee)',
        text: 'Spinning MAXIMUSfeatTheWeekndSwaeLee right now on SFM.',
        expectedReason: 'glued_gibberish',
      },
      {
        label: 'unbroken >24 char gibberish token',
        text: 'Now playing superlongunbrokengibberishtokennow on SFM.',
        expectedReason: 'glued_gibberish',
      },
      {
        label: 'low-space-ratio gibberish (>30 chars with <1 space per 18 chars)',
        text: 'thisiswaytoolongwithoutproperspaces atallforanyone',
        expectedReason: 'abnormal_spacing_or_mojibake',
      },
      {
        label: 'control/mojibake character',
        text: 'Sliding smoothly into CIRCUS MAXIMUS \uFFFD tonight.',
        expectedReason: 'abnormal_spacing_or_mojibake',
      },
    ];

    for (const sample of badSamples) {
      const res = verifyAndRepairTrackScript({
        script: [sample.text],
        actualFromTrack: outgoing,
        actualNextTrack: incoming,
        otherTracks: [outgoing, incoming],
        transitionOptions: { blockVibe: 'After Hours Utopia' },
      });

      expect(res.repaired, `Expected repair for: ${sample.label}`).toBe(true);
      expect(res.reason, `Wrong reason for: ${sample.label}`).toBe(sample.expectedReason);
      const repairedJoined = res.script!.join(' ');
      expect(repairedJoined).toContain('CIRCUS MAXIMUS');
      expect(repairedJoined.toLowerCase()).not.toContain('inferredtags');
      expect(repairedJoined).not.toContain('green60CIRCUS');
      expect(repairedJoined).not.toContain('featTheWeeknd');
    }

    // Sanitizer must replace stripped separators with spaces (never glue words together)
    expect(sanitizeSpokenPhrase('inferred_tags|feat/The_Weeknd')).toBe(
      'inferred tags feat The Weeknd',
    );

    // GBNF must NOT impose an 18-char minimum floor on spoken-str that traps closing quotes
    const gbnf = buildDirectorGbnf([701, 702, 703], 3);
    expect(gbnf).toContain('spoken-str ::= spoken-start spoken-char{0,198} spoken-end?');
    expect(gbnf).not.toContain('{18,198}');
  });

  it('9. repairs already-cached corrupted SQLite curated_blocks rows on popBestReadyCuratedBlock() and enforces non-clipping caption CSS', () => {
    const tmp = makeTempDir('sfm-corrupt-cache-');
    const db = new LibraryDatabase(path.join(tmp, 'sfm.sqlite'), path.join(tmp, 'art'));
    try {
      const musicRoot = path.join(tmp, 'Music');
      fs.mkdirSync(musicRoot, { recursive: true });
      const { roots } = db.addApprovedRoots([musicRoot]);
      const rootId = roots[0].id;
      const now = new Date().toISOString();

      db.upsertTracksBatch([
        {
          rootId,
          relativePath: 'circus.flac',
          fileSize: 2048,
          mtimeMs: 10,
          durationMs: 210_000,
          embeddedTitle: 'CIRCUS MAXIMUS',
          embeddedArtist: 'Travis Scott',
          embeddedAlbum: 'UTOPIA',
          embeddedGenre: 'Hip-Hop',
          embeddedYear: 2023,
          trackNumber: 1,
          discNumber: 1,
          audioCodec: 'flac',
          artworkHash: null,
          lyricsRelativePath: null,
          availabilityStatus: 'available',
          lastIndexedAt: now,
        },
        {
          rootId,
          relativePath: 'myeyes.flac',
          fileSize: 2048,
          mtimeMs: 10,
          durationMs: 240_000,
          embeddedTitle: 'MY EYES',
          embeddedArtist: 'Travis Scott',
          embeddedAlbum: 'UTOPIA',
          embeddedGenre: 'Hip-Hop',
          embeddedYear: 2023,
          trackNumber: 2,
          discNumber: 1,
          audioCodec: 'flac',
          artworkHash: null,
          lyricsRelativePath: null,
          availabilityStatus: 'available',
          lastIndexedAt: now,
        },
      ]);

      const all = db.getAllAvailableTracks();
      const tCircus = all.find((t) => t.displayTitle === 'CIRCUS MAXIMUS')!;
      const tEyes = all.find((t) => t.displayTitle === 'MY EYES')!;

      // Simulate a previously persisted corrupted row in %APPDATA%\SFM SQLite
      db.insertCuratedBlock({
        blockVibe: 'Late Night Utopia',
        curatorNote: null,
        introScript: ['inferredtags green60CIRCUS MAXIMUSfeatTheWeekndSwaeLeeUTOPIA'],
        tracks: [
          {
            id: tCircus.id,
            outro_bridge: ['curatornote green60CIRCUS outrobridge MYEYESfeatSampha'],
          },
          {
            id: tEyes.id,
            outro_bridge: null,
          },
        ],
        libraryRevision: db.getLibraryRevision(),
      });

      const popped = db.popBestReadyCuratedBlock({
        libraryRevision: db.getLibraryRevision(),
      });
      expect(popped).not.toBeNull();
      const introJoined = popped!.introScript.join(' ');
      expect(introJoined).toContain('CIRCUS MAXIMUS');
      expect(introJoined).not.toContain('inferredtags');
      expect(introJoined).not.toContain('green60CIRCUS');

      const bridgeJoined = popped!.tracks[0].outroBridge!.join(' ');
      expect(bridgeJoined).toContain('MY EYES');
      expect(bridgeJoined).not.toContain('curatornote');
      expect(bridgeJoined).not.toContain('outrobridge');
    } finally {
      db.close();
    }

    // Verify CSS enforces max-width: 100% + overflow-wrap: break-word on speech & lyric lines
    const css = fs.readFileSync(
      path.join(process.cwd(), 'src', 'renderer', 'styles.css'),
      'utf8',
    );
    expect(css).toMatch(
      /\.speech-cue-line\s*\{[^}]*max-width:\s*100%[^}]*overflow-wrap:\s*break-word/,
    );
    expect(css).toMatch(
      /\.lyric-line-btn\s*\{[^}]*max-width:\s*100%[^}]*overflow-wrap:\s*break-word/,
    );
    expect(css).toMatch(
      /\.karaoke-word-group--long\s*\{[^}]*white-space:\s*normal[^}]*overflow-wrap:\s*break-word/,
    );
  });
});
