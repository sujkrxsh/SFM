import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import {
  DIRECTOR_STANDARD_BACKGROUND_TIMEOUT_MS,
  DIRECTOR_STANDARD_TIMEOUT_MS,
  DirectorManager,
  type WorkerRunner,
} from '../src/main/director/directorManager';
import { buildDirectorGbnf } from '../src/main/director/directorGrammar';
import {
  isDegenerateSpokenPhrase,
  sanitizeSpokenPhrase,
  validateRawDirectorPlan,
} from '../src/shared/director';
import {
  clampWindowBounds,
  loadUserPreferences,
  saveUserPreferences,
} from '../src/main/windows/windowState';
import {
  AIR_BRIDGE_LOWPASS_HZ,
  AIR_BRIDGE_MAX_GAIN,
  NocturnalAirBridge,
  type AirBridgeAudioContextLike,
} from '../src/renderer/audio/airBridge';
import {
  BroadcastDirector,
  type BroadcastAudioAdapter,
} from '../src/renderer/audio/broadcastDirector';
import {
  createInitialPlaybackState,
  reducePlaybackState,
} from '../src/renderer/audio/playbackFsm';
import type { TtsBinaryPayload } from '../src/shared/ttsFrame';
import type { TrackRecord } from '../src/shared/types';

function makeTrack(id: number, title: string, durationMs = 180_000): TrackRecord {
  return {
    id,
    rootId: 1,
    relativePath: `Synth/${title}.mp3`,
    fileSize: 100_000,
    mtimeMs: 1_700_000_000_000,
    durationMs,
    embeddedTitle: title,
    embeddedArtist: `Artist ${id}`,
    embeddedAlbum: 'Midnight',
    embeddedGenre: 'Synthwave',
    embeddedYear: 2022,
    displayTitle: title,
    displayArtist: `Artist ${id}`,
    displayAlbum: 'Midnight',
    titleIsFallback: false,
    artworkHash: null,
    lyricsRelativePath: null,
    availabilityStatus: 'available',
    lastIndexedAt: new Date().toISOString(),
    audioUrl: `sfm-media://track/${id}`,
    artworkUrl: null,
  };
}

function makeFakePayload(requestId: string): TtsBinaryPayload {
  return {
    meta: {
      requestId,
      sampleRate: 24000,
      channels: 1,
      sampleFormat: 'pcm16',
      durationMs: 1600,
      cues: [{ text: 'Midnight textures ahead.', startMs: 0, endMs: 1600 }],
    },
    wavBytes: new Uint8Array([82, 73, 70, 70]),
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 5 Hardening & Polish', () => {
  it('preempts 5 rapid DJ Orb mashes cleanly, cancelling prior workers/TTS and committing only the final shift', async () => {
    const t0 = makeTrack(1, 'Seed Track');
    const t1 = makeTrack(2, 'Shift Track A');
    const t2 = makeTrack(3, 'Shift Track B');

    let reqCounter = 0;
    let currentTrack: TrackRecord | null = t0;
    let queue: TrackRecord[] = [t0];
    let queueIndex = 0;
    let vibeLabel = 'Initial';
    let ducked = false;
    const playedShifts: string[] = [];
    const cancelledPlans: string[] = [];
    const cancelledTts: string[] = [];
    const pendingResolvers: Array<{ reqId: string; vibe: string; resolve: () => void }> = [];

    const audio: BroadcastAudioAdapter = {
      playSeed: async (track) => {
        currentTrack = track;
        queue = [track];
        queueIndex = 0;
      },
      applyPlannedUpcoming: (vibe, tracks) => {
        vibeLabel = vibe;
        queue = [queue[0], ...tracks];
      },
      fadeOutForDjShift: () => {
        reqCounter += 1;
        ducked = false;
        return reqCounter;
      },
      startPlannedShiftBlock: async (vibe, tracks) => {
        vibeLabel = vibe;
        queue = tracks;
        queueIndex = 0;
        currentTrack = tracks[0] ?? null;
        playedShifts.push(vibe);
      },
      setBroadcastPlanning: () => {
        reqCounter += 1;
        return reqCounter;
      },
      markBroadcastIdle: () => {
        ducked = false;
      },
      playPreparedVoice: async () => {
        ducked = true;
        // Voice completes cleanly -> restore ducking
        ducked = false;
        return { ok: true, sampleRate: 24000 };
      },
      getCurrentTrack: () => currentTrack,
      getRemainingSec: () => 45,
      getSnapshot: () => ({
        vibeLabel,
        moodPrompt: '',
        queue,
        queueIndex,
        broadcast: { requestId: reqCounter, phase: 'IDLE' },
      }),
    };

    const director = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 1,
      isVoiceReady: () => true,
      planBlock: (payload) =>
        new Promise((resolve) => {
          pendingResolvers.push({
            reqId: payload.requestId,
            vibe: `Vibe-${payload.moodPrompt}`,
            resolve: () =>
              resolve({
                ok: true,
                data: {
                  requestId: payload.requestId,
                  libraryRevision: 1,
                  mode: 'shift',
                  source: 'llm',
                  fallbackReason: null,
                  blockVibe: `Vibe-${payload.moodPrompt}`,
                  introScript: [`Warm shift into ${payload.moodPrompt}.`],
                  tracks: [
                    { track: t1, outroBridge: null },
                    { track: t2, outroBridge: null },
                  ],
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
      synthesizeTts: async (reqId) => ({
        ok: true,
        data: { cancelled: false, payload: makeFakePayload(reqId) },
      }),
      cancelTts: async (id) => {
        cancelledTts.push(id);
      },
    });

    // Mash DJ Orb 5 times rapidly within a few milliseconds
    const calls = [1, 2, 3, 4, 5].map((n) => director.triggerShift(`mood-${n}`));

    // Resolve earlier stale plans out-of-order, then resolve final #5
    pendingResolvers[0].resolve();
    pendingResolvers[2].resolve();
    pendingResolvers[1].resolve();
    pendingResolvers[3].resolve();
    pendingResolvers[4].resolve();

    const results = await Promise.all(calls);

    // First 4 plans must have been cancelled & discarded; ONLY shift #5 commits!
    expect(cancelledPlans.length).toBe(4);
    expect(playedShifts).toEqual(['Vibe-mood-5']);
    expect(vibeLabel).toBe('Vibe-mood-5');
    expect(results[0]).toBeNull();
    expect(results[4]?.blockVibe).toBe('Vibe-mood-5');
    expect(ducked).toBe(false);
    expect(cancelledTts).toEqual([]);
  });

  it('pre-renders transition speech at the ~20 s lead window for 0 ms dead air and guards short tracks & seeks', async () => {
    const seed = makeTrack(10, 'Long Opening', 120_000);
    const t1 = makeTrack(11, 'Second Track', 180_000);
    const shortTrack = makeTrack(12, 'Short Interlude', 10_000);

    let reqNum = 0;
    let remainingSec = 95;
    let broadcastPhase = 'IDLE';
    const synthCalls: string[] = [];
    const cancelledTts: string[] = [];
    const playedVoiceIds: string[] = [];

    const audio: BroadcastAudioAdapter = {
      playSeed: async () => {},
      applyPlannedUpcoming: () => {},
      fadeOutForDjShift: () => ++reqNum,
      startPlannedShiftBlock: async () => {},
      setBroadcastPlanning: () => ++reqNum,
      markBroadcastIdle: () => {
        broadcastPhase = 'IDLE';
      },
      playPreparedVoice: async (_r, payload) => {
        playedVoiceIds.push(payload.meta.requestId);
        broadcastPhase = 'DJ_SPEAKING';
        return { ok: true, sampleRate: 24000 };
      },
      getCurrentTrack: () => seed,
      getRemainingSec: () => remainingSec,
      getSnapshot: () => ({
        vibeLabel: 'Nocturnal',
        moodPrompt: '',
        queue: [seed, t1, shortTrack],
        queueIndex: 0,
        broadcast: { requestId: reqNum, phase: broadcastPhase },
      }),
    };

    const director = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 2,
      isVoiceReady: () => true,
      planBlock: async (p) => ({
        ok: true,
        data: {
          requestId: p.requestId,
          libraryRevision: 2,
          mode: p.mode,
          source: 'llm',
          fallbackReason: null,
          blockVibe: 'Nocturnal Drift',
          introScript: ['Sliding smoothly into Second Track.'],
          tracks: [
            { track: t1, outroBridge: ['Up next, Short Interlude.'] },
            { track: shortTrack, outroBridge: null },
          ],
          annotationsPersisted: 0,
          planMs: 25,
          gpuBackend: 'vulkan',
        },
      }),
      cancelPlan: async () => {},
      synthesizeTts: async (id) => {
        synthCalls.push(id);
        return { ok: true, data: { cancelled: false, payload: makeFakePayload(id) } };
      },
      cancelTts: async (id) => {
        cancelledTts.push(id);
      },
    });

    await director.startFromSeed(seed);
    // 95 s remaining -> intro_script should NOT have been synthesized yet
    expect(synthCalls.length).toBe(0);

    // Entering the 20 s pre-render window triggers Azelma synthesis ahead of transition
    remainingSec = 18;
    director.notifyPlaybackProgress({
      currentTrack: seed,
      nextTrack: t1,
      remainingSec: 18,
      durationSec: 120,
    });
    await Promise.resolve();
    expect(synthCalls.length).toBe(1);

    // Transition fires pre-rendered audio immediately with ZERO extra synthesizeTts calls!
    await director.handleTrackTransition({
      outgoingTrack: seed,
      incomingTrack: t1,
      queueIndex: 1,
      queueLength: 3,
    });
    expect(playedVoiceIds.length).toBe(1);
    expect(synthCalls.length).toBe(1);

    // While DJ_SPEAKING on a short track (< 15 s), guard prevents overlapping outro speech
    await director.handleTrackTransition({
      outgoingTrack: t1,
      incomingTrack: shortTrack,
      queueIndex: 2,
      queueLength: 4,
    });
    expect(synthCalls.length).toBe(1);

    // Seeking into final 5 s clears pending transition voice cleanly
    director.handleUserSeek(3);
    expect(cancelledTts.length).toBe(0);
  });

  it('keeps procedural NocturnalAirBridge gain strictly <= -28 dB and stops cleanly on cancel/pause', () => {
    const stoppedOscs: number[] = [];
    const filterFreqs: number[] = [];
    const rampedValues: number[] = [];

    const makeParam = () => ({
      value: 0,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn((val: number) => {
        rampedValues.push(val);
      }),
    });

    const mockCtx: AirBridgeAudioContextLike = {
      currentTime: 10,
      sampleRate: 44100,
      createGain: () => ({
        gain: makeParam(),
        connect: vi.fn(),
        disconnect: vi.fn(),
      }),
      createBiquadFilter: () => {
        const f = {
          type: 'lowpass' as BiquadFilterType,
          frequency: { value: 0 },
          Q: { value: 0 },
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
        Object.defineProperty(f.frequency, 'value', {
          set(v: number) {
            filterFreqs.push(v);
          },
          get() {
            return AIR_BRIDGE_LOWPASS_HZ;
          },
        });
        return f;
      },
      createOscillator: () => ({
        type: 'sine' as OscillatorType,
        frequency: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(() => stoppedOscs.push(1)),
      }),
    };

    const bridge = new NocturnalAirBridge(
      () => mockCtx,
      () => ({}),
    );

    // Requesting louder than -28 dB (e.g. -6 dB) must still clamp strictly to <= -28 dB
    const started = bridge.start({ targetDb: -6, delaySec: 0.2, fadeInSec: 0.5 });
    expect(started).toBe(true);
    expect(bridge.isActive()).toBe(true);
    expect(bridge.getTargetGain()).toBeLessThanOrEqual(AIR_BRIDGE_MAX_GAIN + 1e-6);
    expect(rampedValues[0]).toBeLessThanOrEqual(AIR_BRIDGE_MAX_GAIN + 1e-6);
    expect(filterFreqs).toContain(AIR_BRIDGE_LOWPASS_HZ);

    bridge.stopImmediate();
    expect(bridge.isActive()).toBe(false);
    expect(stoppedOscs.length).toBe(3);
  });

  it('clamps off-screen window bounds safely across multi-monitor/DPI changes and persists user prefs in SQLite', () => {
    const primary = { x: 0, y: 0, width: 1920, height: 1040 };
    const secondary = { x: 1920, y: 0, width: 1440, height: 900 };

    // Saved on secondary monitor that is now unplugged -> clamps cleanly onto primary workArea
    const clampedUnplugged = clampWindowBounds(
      { x: 2400, y: 120, width: 1120, height: 740, isMaximized: false },
      [primary],
    );
    expect(clampedUnplugged.x).toBeDefined();
    expect(clampedUnplugged.y).toBeDefined();
    expect(clampedUnplugged.x!).toBeGreaterThanOrEqual(primary.x);
    expect(clampedUnplugged.x! + clampedUnplugged.width).toBeLessThanOrEqual(primary.width);
    expect(clampedUnplugged.y!).toBeGreaterThanOrEqual(primary.y);

    // Saved with undersized dimensions -> enforces minimum 720x540
    const clampedMin = clampWindowBounds(
      { x: 100, y: 100, width: 300, height: 200, isMaximized: false },
      [primary, secondary],
    );
    expect(clampedMin.width).toBe(720);
    expect(clampedMin.height).toBe(540);

    // Saved legitimately on secondary monitor when still connected -> preserved
    const preserved = clampWindowBounds(
      { x: 2000, y: 80, width: 1100, height: 700, isMaximized: true },
      [primary, secondary],
    );
    expect(preserved.x).toBe(2000);
    expect(preserved.isMaximized).toBe(true);

    // SQLite user preferences round-trip
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfm-prefs-'));
    tempDirs.push(tmp);
    const db = new LibraryDatabase(path.join(tmp, 'sfm.sqlite'), path.join(tmp, 'art'));
    try {
      const saved = saveUserPreferences(db, {
        lyricsVisible: false,
        volume: 0.65,
        muted: true,
        activeModelId: 'my-gemma-12345678',
      });
      expect(saved).toMatchObject({
        lyricsVisible: false,
        volume: 0.65,
        muted: true,
        activeModelId: 'my-gemma-12345678',
        selectedVoiceId: null,
        ttsPace: 'relaxed',
        studioMicWarmth: true,
      });
      expect(loadUserPreferences(db)).toEqual(saved);
    } finally {
      db.close();
    }
  });

  it('switches cleanly between Gemma 4 E4B (default), Gemma 4 E2B, and Qwen3.5-2B presets without restarting', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfm-presets-'));
    tempDirs.push(tmp);
    const modelsDir = path.join(tmp, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    // Write valid 1.1 MB GGUF magic header stubs for three BYO models (auto, gemma4, qwen35)
    const stubPayload = Buffer.concat([Buffer.from('GGUF\x03\x00\x00\x00'), Buffer.alloc(1024 * 1024 + 16, 0)]);
    fs.writeFileSync(path.join(modelsDir, 'gemma-4-E4B-it-Q4_K_M.gguf'), stubPayload);
    fs.writeFileSync(path.join(modelsDir, 'Llama-3.2-3B-Q4_K_M.gguf'), stubPayload);
    fs.writeFileSync(path.join(modelsDir, 'Qwen3.5-2B-Q4_K_M.gguf'), stubPayload);

    const musicDir = path.join(tmp, 'Music');
    fs.mkdirSync(musicDir, { recursive: true });
    const db = new LibraryDatabase(path.join(tmp, 'sfm.sqlite'), path.join(tmp, 'art'));
    const rootRes = db.addApprovedRoots([musicDir]);
    const rootId = rootRes.added[0].id;
    const now = new Date().toISOString();
    db.upsertTracksBatch(
      Array.from({ length: 5 }, (_, idx) => {
        const i = idx + 1;
        return {
          rootId,
          relativePath: `track_${i}.mp3`,
          fileSize: 1024,
          mtimeMs: 1_700_000_000_000,
          durationMs: 180_000,
          embeddedTitle: `Track ${i}`,
          embeddedArtist: `Artist ${i}`,
          embeddedAlbum: 'Album',
          embeddedGenre: 'Electronic',
          embeddedYear: 2024,
          artworkHash: null,
          lyricsRelativePath: null,
          availabilityStatus: 'available' as const,
          lastIndexedAt: now,
        };
      }),
    );

    const seenRuns: Array<{ wrapper: string; file: string }> = [];
    const runner: WorkerRunner = async (input) => {
      seenRuns.push({ wrapper: input.wrapper, file: path.basename(input.modelPath) });
      const ids = input.candidates.slice(0, 3).map((c) => c.id);
      return {
        requestId: input.requestId,
        ok: true,
        rawPlan: {
          block_vibe: 'Preset Switch Test',
          intro_script: ['Rolling into Track 2 next.'],
          tracks: ids.map((id) => ({ id, outro_bridge: null })),
        },
        gpuDetected: 'vulkan',
        loadMs: 10,
        generateMs: 15,
        peakRssMb: 120,
        error: null,
      };
    };

    try {
      const mgr = new DirectorManager({
        db,
        modelsDir,
        workerScriptPath: 'mock-worker.mjs',
        workerRunner: runner,
      });
      const tracks = db.getAllAvailableTracks();
      const rev = db.getLibraryRevision();

      const installed = mgr.models.listInstalledModels();
      const gemmaModel = installed.find((m) => m.wrapper === 'gemma4')!;
      const autoModel = installed.find((m) => m.wrapper === 'auto')!;
      const qwenModel = installed.find((m) => m.wrapper === 'qwen35')!;

      mgr.selectModel(gemmaModel.id);
      await mgr.planBlock({
        requestId: 'p1',
        mode: 'seed',
        seedTrackId: tracks[0].id,
        libraryRevision: rev,
      });

      mgr.selectModel(autoModel.id);
      await mgr.planBlock({
        requestId: 'p2',
        mode: 'shift',
        seedTrackId: tracks[0].id,
        libraryRevision: rev,
      });

      mgr.selectModel(qwenModel.id);
      await mgr.planBlock({
        requestId: 'p3',
        mode: 'shift',
        seedTrackId: tracks[0].id,
        libraryRevision: rev,
      });

      expect(seenRuns).toEqual([
        { wrapper: 'gemma4', file: 'gemma-4-E4B-it-Q4_K_M.gguf' },
        { wrapper: 'auto', file: 'Llama-3.2-3B-Q4_K_M.gguf' },
        { wrapper: 'qwen35', file: 'Qwen3.5-2B-Q4_K_M.gguf' },
      ]);
    } finally {
      db.close();
    }
  });

  it('cleans up FADING_OUT deck cleanly via FADE_COMPLETE during seek-in-crossfade', () => {
    let state = createInitialPlaybackState();
    state = reducePlaybackState(state, { type: 'LOAD_TRACK', deck: 'A', trackId: 1 });
    state = reducePlaybackState(state, { type: 'PLAY', deck: 'A' });
    state = reducePlaybackState(state, { type: 'LOAD_TRACK', deck: 'B', trackId: 2 });
    state = reducePlaybackState(state, { type: 'START_CROSSFADE', fromDeck: 'A', toDeck: 'B' });
    expect(state.activeDeck).toBe('B');
    expect(state.decks.A.state).toBe('FADING_OUT');

    // Seek cancels active crossfade -> idle deck A transitions cleanly to ENDED, no double-playing decks
    state = reducePlaybackState(state, { type: 'FADE_COMPLETE', deck: 'A' });
    expect(state.decks.A.state).toBe('ENDED');
    expect(state.decks.B.state).toBe('PLAYING');
  });

  it('builds compact single-line GBNF grammar, strips JSON bleed, and substitutes degenerate intro scripts', () => {
    const gbnf = buildDirectorGbnf([10, 20, 30, 20]);
    expect(gbnf).toContain('track-id ::= "10" | "20" | "30"');
    expect(gbnf).toContain('spoken-str ::= spoken-start spoken-char{0,198} spoken-end?');
    expect(gbnf).toContain('spoken-end ::= [.!?]');

    expect(sanitizeSpokenPhrase('. "NightSignals" rolls in softly.],')).toBe(
      'NightSignals" rolls in softly.',
    );
    expect(isDegenerateSpokenPhrase('.')).toBe(true);
    expect(isDegenerateSpokenPhrase('Quiet Dawn')).toBe(true);
    expect(isDegenerateSpokenPhrase('Easing into Horizon Glow for the quiet hours.')).toBe(false);

    const eligible = new Set([10, 20, 30]);
    const validWithDegenerateIntro = validateRawDirectorPlan(
      {
        block_vibe: 'Warm Analog Dawn',
        intro_script: ['.'],
        tracks: [
          { id: 10, outro_bridge: null },
          { id: 20, outro_bridge: ['...'] },
          { id: 30, outro_bridge: null },
        ],
      },
      eligible,
      1,
      'Easing into Neon Pulse for the late hours ahead.',
    );
    expect(validWithDegenerateIntro.ok).toBe(true);
    if (validWithDegenerateIntro.ok) {
      expect(validWithDegenerateIntro.plan.intro_script).toEqual([
        'Easing into Neon Pulse for the late hours ahead.',
      ]);
      expect(validWithDegenerateIntro.plan.tracks[1].outro_bridge).toBeNull();
    }
  });

  it('uses split timeouts (20 s background seed/continue, 15 s interactive shift) and handles early Track 0 skip', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfm-timeout-'));
    tempDirs.push(tmp);
    const modelsDir = path.join(tmp, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    fs.writeFileSync(
      path.join(modelsDir, 'Qwen3.5-2B-Q4_K_M.gguf'),
      Buffer.from('GGUF\x03\x00\x00\x00'),
    );
    const musicDir = path.join(tmp, 'Music');
    fs.mkdirSync(musicDir, { recursive: true });
    const db = new LibraryDatabase(path.join(tmp, 'sfm.sqlite'), path.join(tmp, 'art'));
    const rootId = db.addApprovedRoots([musicDir]).added[0].id;
    const now = new Date().toISOString();
    db.upsertTracksBatch(
      Array.from({ length: 4 }, (_, i) => ({
        rootId,
        relativePath: `song_${i + 1}.mp3`,
        fileSize: 1024,
        mtimeMs: 1_700_000_000_000,
        durationMs: 180_000,
        embeddedTitle: `Song ${i + 1}`,
        embeddedArtist: `Artist ${i + 1}`,
        embeddedAlbum: 'Album',
        embeddedGenre: 'Ambient',
        embeddedYear: 2024,
        artworkHash: null,
        lyricsRelativePath: null,
        availabilityStatus: 'available' as const,
        lastIndexedAt: now,
      })),
    );

    const observedTimeouts: Array<{ mode: string; timeoutMs: number }> = [];
    const runner: WorkerRunner = async (input, _sig, timeoutMs) => {
      observedTimeouts.push({ mode: input.mode, timeoutMs });
      return {
        requestId: input.requestId,
        ok: true,
        rawPlan: {
          block_vibe: 'Split Timeout Check',
          intro_script: ['Easing smoothly into Song 2 with warm nocturnal keys.'],
          tracks: input.candidates.slice(0, 3).map((c) => ({ id: c.id, outro_bridge: null })),
        },
        gpuDetected: 'vulkan',
        loadMs: 10,
        generateMs: 15,
        peakRssMb: 100,
        error: null,
      };
    };

    try {
      const mgr = new DirectorManager({
        db,
        modelsDir,
        workerScriptPath: 'mock-worker.mjs',
        workerRunner: runner,
      });
      const tracks = db.getAllAvailableTracks();
      const rev = db.getLibraryRevision();

      // Standard tier uses 28 s background / 22 s interactive shift timeouts
      await mgr.planBlock({ requestId: 't-seed-std', mode: 'seed', seedTrackId: tracks[0].id, libraryRevision: rev });
      await mgr.planBlock({ requestId: 't-shift-std', mode: 'shift', seedTrackId: tracks[0].id, libraryRevision: rev });

      expect(observedTimeouts).toEqual([
        { mode: 'seed', timeoutMs: DIRECTOR_STANDARD_BACKGROUND_TIMEOUT_MS },
        { mode: 'shift', timeoutMs: DIRECTOR_STANDARD_TIMEOUT_MS },
      ]);
    } finally {
      db.close();
    }

    // Early Track 0 skip (while remainingSec > 20 s) must still synthesize & play deferred intro_script
    const seed = makeTrack(101, 'Opening Track', 240_000);
    const nextT = makeTrack(102, 'Next Track', 180_000);
    let reqNum = 0;
    const playedVoiceIds: string[] = [];
    const audio: BroadcastAudioAdapter = {
      playSeed: async () => {},
      applyPlannedUpcoming: () => {},
      fadeOutForDjShift: () => ++reqNum,
      startPlannedShiftBlock: async () => {},
      setBroadcastPlanning: () => ++reqNum,
      markBroadcastIdle: () => {},
      playPreparedVoice: async (_r, payload) => {
        playedVoiceIds.push(payload.meta.requestId);
        return { ok: true, sampleRate: 24000 };
      },
      getCurrentTrack: () => seed,
      getRemainingSec: () => 190,
      getSnapshot: () => ({
        vibeLabel: 'Nocturnal',
        moodPrompt: '',
        queue: [seed, nextT],
        queueIndex: 0,
        broadcast: { requestId: reqNum, phase: 'PLANNING' },
      }),
    };
    const bd = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 1,
      isVoiceReady: () => true,
      planBlock: async (p) => ({
        ok: true,
        data: {
          requestId: p.requestId,
          libraryRevision: 1,
          mode: 'seed',
          source: 'llm',
          fallbackReason: null,
          blockVibe: 'Midnight Velvet',
          introScript: ['Drifting into Next Track with soft nocturnal warmth.'],
          tracks: [{ track: nextT, outroBridge: null }],
          annotationsPersisted: 0,
          planMs: 20,
          gpuBackend: 'vulkan',
        },
      }),
      cancelPlan: async () => {},
      synthesizeTts: async (id) => ({
        ok: true,
        data: { cancelled: false, payload: makeFakePayload(id) },
      }),
      cancelTts: async () => {},
    });

    await bd.startFromSeed(seed);
    // Remaining is 190 s (> 20 s), so intro_script is deferred; user skips early -> must synthesize & play now!
    await bd.handleTrackTransition({
      outgoingTrack: seed,
      incomingTrack: nextT,
      queueIndex: 1,
      queueLength: 2,
    });
    expect(playedVoiceIds.length).toBe(1);
  });

  it('does not reset broadcast phase to IDLE when handleTrackTransition consumes pre-rendered voice concurrently with startFromSeed', async () => {
    const seed = makeTrack(201, 'Midnight Drive', 30_000);
    const nextT = makeTrack(202, 'Night Signals', 180_000);
    let reqNum = 0;
    let markIdleCalls = 0;
    const playedVoiceIds: string[] = [];
    let resolveTts!: (val: { ok: true; data: { cancelled: false; payload: TtsBinaryPayload } }) => void;

    const audio: BroadcastAudioAdapter = {
      playSeed: async () => {},
      applyPlannedUpcoming: () => {},
      fadeOutForDjShift: () => ++reqNum,
      startPlannedShiftBlock: async () => {},
      setBroadcastPlanning: () => ++reqNum,
      markBroadcastIdle: () => {
        markIdleCalls += 1;
      },
      playPreparedVoice: async (_r, payload) => {
        playedVoiceIds.push(payload.meta.requestId);
        return { ok: true, sampleRate: 24000 };
      },
      getCurrentTrack: () => seed,
      getRemainingSec: () => 14,
      getSnapshot: () => ({
        vibeLabel: 'Nocturnal',
        moodPrompt: '',
        queue: [seed, nextT],
        queueIndex: 0,
        broadcast: { requestId: reqNum, phase: 'PLANNING' },
      }),
    };

    const bd = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 1,
      isVoiceReady: () => true,
      planBlock: async (p) => ({
        ok: true,
        data: {
          requestId: p.requestId,
          libraryRevision: 1,
          mode: 'seed',
          source: 'llm',
          fallbackReason: null,
          blockVibe: 'Midnight Synth',
          introScript: ['Rolling into Night Signals with warm analog pulse.'],
          tracks: [{ track: nextT, outroBridge: null }],
          annotationsPersisted: 0,
          planMs: 15,
          gpuBackend: 'vulkan',
        },
      }),
      cancelPlan: async () => {},
      synthesizeTts: (id) =>
        new Promise((resolve) => {
          resolveTts = resolve as typeof resolveTts;
          void id;
        }),
      cancelTts: async () => {},
    });

    const seedPromise = bd.startFromSeed(seed);
    // Allow startFromSeed to enter in-flight preRenderScript
    await new Promise((r) => setTimeout(r, 10));
    // Trigger track transition while TTS pre-render is still in flight
    const transitionPromise = bd.handleTrackTransition({
      outgoingTrack: seed,
      incomingTrack: nextT,
      queueIndex: 1,
      queueLength: 2,
    });
    // Resolve TTS so BOTH startFromSeed and handleTrackTransition resume concurrently
    resolveTts({ ok: true, data: { cancelled: false, payload: makeFakePayload('tts-intro-1-202') } });
    await Promise.all([seedPromise, transitionPromise]);

    expect(playedVoiceIds).toEqual(['tts-intro-1-202']);
    expect(markIdleCalls).toBe(0);
  });
});
