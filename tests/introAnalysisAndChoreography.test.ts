import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import {
  BroadcastDirector,
  type BroadcastAudioAdapter,
} from '../src/renderer/audio/broadcastDirector';
import {
  analyzeIntroPcm,
  INTRO_ANALYZER_VERSION,
} from '../src/renderer/audio/introAnalyzer';
import {
  computeDynamicBedGainDb,
  planIntroChoreography,
  scheduleCoordinatedBedFadeIn,
  schedulePostSpeechSwell,
  type IntroGainParamLike,
  type IntroPlan,
} from '../src/renderer/audio/introChoreography';
import {
  VoiceBusController,
  type AudioParamLike,
  type BufferSourceLike,
  type VoiceAudioContextLike,
} from '../src/renderer/audio/voiceBus';
import { sanitizeSpokenPhrase } from '../src/shared/director';
import type { TtsBinaryPayload } from '../src/shared/ttsFrame';
import type { IntroPlanDiagnostics, TrackIntroAnalysis, TrackRecord } from '../src/shared/types';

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

function synthSineWindow(
  out: Float32Array,
  sampleRate: number,
  startSec: number,
  endSec: number,
  freqHz: number,
  ampLinear: number,
): void {
  const i0 = Math.max(0, Math.floor(startSec * sampleRate));
  const i1 = Math.min(out.length, Math.floor(endSec * sampleRate));
  for (let i = i0; i < i1; i++) {
    out[i] += ampLinear * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
}

function makeFakeGainParam(initial = 1.0): IntroGainParamLike & {
  curves: Array<{ values: Float32Array; startTime: number; duration: number }>;
  ramps: Array<{ value: number; endTime: number }>;
} {
  const curves: Array<{ values: Float32Array; startTime: number; duration: number }> = [];
  const ramps: Array<{ value: number; endTime: number }> = [];
  const param: IntroGainParamLike & {
    curves: typeof curves;
    ramps: typeof ramps;
  } = {
    value: initial,
    curves,
    ramps,
    cancelScheduledValues: () => {},
    setValueAtTime: (v: number) => {
      param.value = v;
    },
    linearRampToValueAtTime: (v: number, endTime: number) => {
      ramps.push({ value: v, endTime });
      param.value = v;
    },
    setValueCurveAtTime: (values: Float32Array | number[], startTime: number, duration: number) => {
      const arr = values instanceof Float32Array ? values : new Float32Array(values);
      curves.push({ values: arr, startTime, duration });
      param.value = arr[arr.length - 1] ?? param.value;
    },
  };
  return param;
}

function makeTrack(id: number, title: string, durationMs = 210_000, mtimeMs = 1_700_000_000_000): TrackRecord {
  return {
    id,
    rootId: 1,
    relativePath: `Noctis/${title}.flac`,
    fileSize: 500_000,
    mtimeMs,
    durationMs,
    embeddedTitle: title,
    embeddedArtist: 'The Midnight',
    embeddedAlbum: 'Nocturnal',
    embeddedGenre: 'Synthwave',
    embeddedYear: 2018,
    displayTitle: title,
    displayArtist: 'The Midnight',
    displayAlbum: 'Nocturnal',
    titleIsFallback: false,
    artworkHash: null,
    lyricsRelativePath: null,
    availabilityStatus: 'available',
    lastIndexedAt: '2026-12-07T00:00:00Z',
    audioUrl: `sfm-media://track/${id}`,
    artworkUrl: null,
  };
}

function makeFakeVoice(requestId: string, durationMs = 3600): TtsBinaryPayload {
  return {
    meta: {
      requestId,
      sampleRate: 24000,
      channels: 1,
      sampleFormat: 'pcm16',
      durationMs,
      cues: [{ text: 'Easing straight into this next one.', startMs: 0, endMs: durationMs }],
    },
    wavBytes: new Uint8Array(64),
  };
}

describe('Intro Volume & Spectrogram DSP Analyzer (introAnalyzer.ts)', () => {
  it('detects leading silence, vocal-band (1 kHz) onset, +6 dB beat drop, and fuses synced firstLyricMs', () => {
    const sr = 22050;
    const totalSec = 18;
    const pcm = new Float32Array(sr * totalSec);

    // 0.0 s - 1.5 s: digital silence
    // 1.5 s - 8.0 s: quiet low-end pad (110 Hz at ~ -24 dBFS, outside vocal band)
    synthSineWindow(pcm, sr, 1.5, 18.0, 110, 0.09);
    // 8.0 s - 12.0 s: vocal-band entry (1000 Hz + 1800 Hz inside 300-3400 Hz)
    synthSineWindow(pcm, sr, 8.0, 12.0, 1000, 0.12);
    synthSineWindow(pcm, sr, 8.0, 12.0, 1800, 0.06);
    // 12.0 s - 18.0 s: loud beat/energy drop (+12 dB jump across full spectrum)
    synthSineWindow(pcm, sr, 12.0, 18.0, 110, 0.45);
    synthSineWindow(pcm, sr, 12.0, 18.0, 220, 0.25);
    synthSineWindow(pcm, sr, 12.0, 18.0, 1000, 0.2);

    const acousticOnly = analyzeIntroPcm(pcm, sr, {
      trackId: 10,
      mtimeMs: 12345,
      durationMs: 180_000,
    });

    expect(acousticOnly.silenceEndMs).toBeGreaterThanOrEqual(1400);
    expect(acousticOnly.silenceEndMs).toBeLessThanOrEqual(1700);
    expect(acousticOnly.vocalOnsetMs).not.toBeNull();
    expect(acousticOnly.vocalOnsetMs!).toBeGreaterThanOrEqual(7800);
    expect(acousticOnly.vocalOnsetMs!).toBeLessThanOrEqual(8400);
    expect(acousticOnly.energyDropMs).not.toBeNull();
    expect(acousticOnly.energyDropMs!).toBeGreaterThanOrEqual(11_500);
    expect(acousticOnly.energyDropMs!).toBeLessThanOrEqual(12_400);
    // Earliest boundary is vocal onset (~8000 ms)
    expect(acousticOnly.postMs).toBeGreaterThanOrEqual(7800);
    expect(acousticOnly.postMs).toBeLessThanOrEqual(8400);
    expect(acousticOnly.quietPocketStartMs).toBeGreaterThanOrEqual(acousticOnly.silenceEndMs);
    expect(acousticOnly.quietPocketEndMs).toBeLessThanOrEqual(acousticOnly.postMs);

    // Fuse with synced lyrics starting earlier at 6800 ms -> postMs tightens to 6800 ms
    const fused = analyzeIntroPcm(pcm, sr, {
      trackId: 10,
      mtimeMs: 12345,
      firstLyricMs: 6800,
      durationMs: 180_000,
    });
    expect(fused.vocalOnsetMs).toBe(6800);
    expect(fused.postMs).toBe(6800);
  });

  it('recognizes long ambient instrumental intros (no drop or vocals in 30 s) and immediate hot vocal starts', () => {
    const sr = 11025;
    // Ambient low pad (120 Hz, steady amplitude for 30 s)
    const ambient = new Float32Array(sr * 30);
    synthSineWindow(ambient, sr, 0.4, 30.0, 120, 0.12);
    const ambientRes = analyzeIntroPcm(ambient, sr, { durationMs: 240_000 });
    expect(ambientRes.energyDropMs).toBeNull();
    expect(ambientRes.vocalOnsetMs).toBeNull();
    expect(ambientRes.postMs).toBe(28_000);

    // Hot vocal start: loud 1 kHz vocal immediately at 0.1 s
    const hot = new Float32Array(sr * 10);
    synthSineWindow(hot, sr, 0.1, 10.0, 1000, 0.35);
    const hotRes = analyzeIntroPcm(hot, sr, { durationMs: 180_000 });
    expect(hotRes.vocalOnsetMs).not.toBeNull();
    expect(hotRes.vocalOnsetMs!).toBeLessThanOrEqual(300);
    expect(hotRes.postMs).toBeLessThan(1000);
  });
});

describe('Intro Entry-Point & Slow Fade-In Planner (introChoreography.ts)', () => {
  const baseAnalysis: TrackIntroAnalysis = {
    trackId: 1,
    mtimeMs: 1000,
    silenceEndMs: 400,
    energyDropMs: 10_000,
    vocalOnsetMs: 9200,
    postMs: 9200,
    introFloorDb: -22,
    quietPocketStartMs: 2200,
    quietPocketEndMs: 6500,
    analyzerVersion: INTRO_ANALYZER_VERSION,
    analyzedAt: '2026-12-07T00:00:00Z',
  };

  it('plans hit-the-post with 5-8 s slow fade-in and back-timed entry capped to 1.0-4.5 s', () => {
    const plan = planIntroChoreography(baseAnalysis, 3800, 210_000);
    expect(plan.strategy).toBe('hit-the-post');
    expect(plan.fadeInDurationMs).toBeGreaterThanOrEqual(5000);
    expect(plan.fadeInDurationMs).toBeLessThanOrEqual(8000);
    expect(plan.trackStartDelayFromVoiceMs).toBe(0);
    expect(plan.voiceDelayFromTrackStartMs).toBeGreaterThanOrEqual(1000);
    expect(plan.voiceDelayFromTrackStartMs).toBeLessThanOrEqual(4500);
    // Azelma finishes before the post
    expect(plan.voiceDelayFromTrackStartMs + 3800).toBeLessThanOrEqual(baseAnalysis.postMs);
    expect(plan.holdBedGainDb).toBeGreaterThanOrEqual(-16);
    expect(plan.holdBedGainDb).toBeLessThanOrEqual(-12);
    expect(plan.swellDurationMs).toBeGreaterThanOrEqual(1200);
    expect(plan.swellDurationMs).toBeLessThanOrEqual(1800);

    // Even with a 22 s intro before the post, voice wait is capped at <= 4.5 s
    const hugeIntro = planIntroChoreography(
      { ...baseAnalysis, energyDropMs: 22_000, vocalOnsetMs: 22_000, postMs: 22_000 },
      3600,
      240_000,
    );
    expect(hugeIntro.strategy).toBe('hit-the-post');
    expect(hugeIntro.voiceDelayFromTrackStartMs).toBeLessThanOrEqual(4500);
  });

  it('plans slow-bed-swell for ambient intros with no drop/vocal in first 25 s', () => {
    const ambient: TrackIntroAnalysis = {
      ...baseAnalysis,
      silenceEndMs: 800,
      energyDropMs: null,
      vocalOnsetMs: null,
      postMs: 28_000,
      introFloorDb: -26,
    };
    const plan = planIntroChoreography(ambient, 4000, 300_000);
    expect(plan.strategy).toBe('slow-bed-swell');
    expect(plan.fadeInDurationMs).toBeGreaterThanOrEqual(6500);
    expect(plan.fadeInDurationMs).toBeLessThanOrEqual(10_000);
    expect(plan.voiceDelayFromTrackStartMs).toBe(2000); // silenceEndMs (800) + 1200
    expect(plan.trackStartDelayFromVoiceMs).toBe(0);
    expect(computeDynamicBedGainDb(-26)).toBe(-12);
    expect(computeDynamicBedGainDb(-10)).toBe(-16);
  });

  it('plans pre-intro-lead for hot starts (< 2.5 s) and clamps fade-in cleanly on short tracks', () => {
    const hot: TrackIntroAnalysis = {
      ...baseAnalysis,
      silenceEndMs: 100,
      energyDropMs: 800,
      vocalOnsetMs: 600,
      postMs: 600,
    };
    const plan = planIntroChoreography(hot, 4200, 195_000);
    expect(plan.strategy).toBe('pre-intro-lead');
    expect(plan.voiceDelayFromTrackStartMs).toBe(0);
    expect(plan.trackStartDelayFromVoiceMs).toBeGreaterThan(0);
    // Incoming track overlaps ~1.5 s - 2.5 s before Azelma's last word
    const overlapMs = 4200 - plan.trackStartDelayFromVoiceMs;
    expect(overlapMs).toBeGreaterThanOrEqual(1500);
    expect(overlapMs).toBeLessThanOrEqual(2500);
    expect(plan.fadeInDurationMs).toBeGreaterThanOrEqual(6500);
    expect(plan.fadeInDurationMs).toBeLessThanOrEqual(8500);

    // Short 10 s track clamps fade-in <= 42% (4200 ms)
    const shortPlan = planIntroChoreography(baseAnalysis, 2500, 10_000);
    expect(shortPlan.fadeInDurationMs).toBeLessThanOrEqual(4200);
  });
});

describe('Coordinated Slow Fade-In Envelope, Zero Double-Attenuation & Cancellation', () => {
  it('avoids double-attenuation (keeps musicBus at 1.0) while deck ramps 0.001 -> bed -> 1.0 post-speech', async () => {
    const deckGain = makeFakeGainParam(0.001);
    const musicBusGain = makeFakeGainParam(1.0);
    const voiceBusGain = makeFakeGainParam(1.0);
    const pocketFilter = makeFakeGainParam(0.0);

    // Stage 1: incoming deck tapers slowly from 0.001 -> -14 dB (~0.1995)
    const bedLinear = scheduleCoordinatedBedFadeIn(deckGain, 0, 6.0, -14);
    expect(bedLinear).toBeCloseTo(0.1995, 3);
    expect(deckGain.curves.length).toBe(1);
    expect(deckGain.curves[0].values[0]).toBeCloseTo(0.001, 4);
    expect(deckGain.curves[0].values[63]).toBeCloseTo(bedLinear, 4);

    // Start voice with skipMusicBusDuck: true -> musicBus stays 1.0 (no double-attenuation!), pocket carves -3 dB
    let activeSource: BufferSourceLike | null = null;
    const fakeCtx: VoiceAudioContextLike = {
      currentTime: 2.0,
      decodeAudioData: async () => ({ duration: 3.5 } as AudioBuffer),
      createBufferSource: () => {
        const src: BufferSourceLike = {
          buffer: null,
          onended: null,
          connect: () => {},
          start: () => {},
          stop: () => {},
          disconnect: () => {},
        };
        activeSource = src;
        return src;
      },
    };

    const voiceBus = new VoiceBusController(
      () => fakeCtx,
      () => ({ gain: musicBusGain as unknown as AudioParamLike }),
      () => ({ gain: voiceBusGain as unknown as AudioParamLike }),
      () => ({ gain: pocketFilter as unknown as AudioParamLike }),
    );

    const payload = makeFakeVoice('req-coord-1', 3500);
    let voiceEnded = false;
    const started = await voiceBus.playPayload(
      payload,
      {
        isRequestCurrent: () => true,
        onStarted: () => {},
        onEnded: () => {
          voiceEnded = true;
          // Stage 2: swell smoothly from vocal bed to 1.0 (0 dB) over 1.5 s
          schedulePostSpeechSwell(deckGain, 5.5, 1.5);
        },
        onError: () => {},
      },
      { skipMusicBusDuck: true },
    );

    expect(started).toBe(true);
    expect(musicBusGain.value).toBe(1.0); // Zero double-attenuation!
    expect(voiceBus.getIsDucked()).toBe(false);
    expect(pocketFilter.value).toBe(-3.0);

    // Voice ends -> deck swells smoothly from ~0.1995 -> 1.0 and pocket restores to 0 dB
    activeSource!.onended?.();
    expect(voiceEnded).toBe(true);
    expect(deckGain.curves.length).toBe(2);
    expect(deckGain.curves[1].duration).toBe(1.5);
    expect(deckGain.curves[1].values[0]).toBeCloseTo(bedLinear, 3);
    expect(deckGain.curves[1].values[deckGain.curves[1].values.length - 1]).toBe(1.0);
    expect(pocketFilter.value).toBe(0.0);

    // Mid-intro interrupt / skip restores cleanly to 1.0 with fast 0.3 s swell
    scheduleCoordinatedBedFadeIn(deckGain, 10, 6.0, -14);
    expect(deckGain.value).toBeCloseTo(0.1995, 3);
    schedulePostSpeechSwell(deckGain, 11, 0.3);
    expect(deckGain.value).toBe(1.0);
  });

  it('wires analyzed IntroPlan into BroadcastDirector for both DJ shifts and natural transitions', async () => {
    const t0 = makeTrack(1, 'Seed');
    const t1 = makeTrack(2, 'Sunset', 220_000);
    const t2 = makeTrack(3, 'Vampires', 240_000);

    let reqCounter = 0;
    let queue = [t0];
    let queueIndex = 0;
    const shiftIntroPlans: Array<{ plan: IntroPlan | null; diag: IntroPlanDiagnostics | null | undefined }> = [];
    const transitionIntroPlans: Array<{ plan: IntroPlan; diag: IntroPlanDiagnostics | null | undefined }> = [];

    const audio: BroadcastAudioAdapter = {
      playSeed: async (track) => {
        queue = [track];
        queueIndex = 0;
      },
      applyPlannedUpcoming: (_vibe, tracks) => {
        queue = [queue[0], ...tracks];
      },
      fadeOutForDjShift: () => {
        reqCounter += 1;
        return reqCounter;
      },
      startPlannedShiftBlock: async () => {},
      startPlannedShiftBlockWithIntro: async (_vibe, tracks, _reqNum, _voice, introPlan, diagnostics) => {
        queue = tracks;
        queueIndex = 0;
        shiftIntroPlans.push({ plan: introPlan, diag: diagnostics });
      },
      applyCoordinatedTrackTransitionIntro: async (_reqNum, _voice, introPlan, diagnostics) => {
        transitionIntroPlans.push({ plan: introPlan, diag: diagnostics });
        return { ok: true, sampleRate: 24000 };
      },
      setBroadcastPlanning: () => {
        reqCounter += 1;
        return reqCounter;
      },
      markBroadcastIdle: () => {},
      playPreparedVoice: async () => ({ ok: true, sampleRate: 24000 }),
      getCurrentTrack: () => queue[queueIndex] ?? null,
      getRemainingSec: () => 18,
      getSnapshot: () => ({
        vibeLabel: 'Nocturnal',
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
      analyzeIntro: async (track) => ({
        cached: track.id === 3,
        analysis: {
          trackId: track.id,
          mtimeMs: track.mtimeMs,
          silenceEndMs: 300,
          energyDropMs: 11_000,
          vocalOnsetMs: 9500,
          postMs: 9500,
          introFloorDb: -21,
          quietPocketStartMs: 2000,
          quietPocketEndMs: 6500,
          analyzerVersion: INTRO_ANALYZER_VERSION,
          analyzedAt: '2026-12-07T00:00:00Z',
        },
      }),
      planBlock: async (payload) => ({
        ok: true,
        data: {
          requestId: payload.requestId,
          libraryRevision: 1,
          mode: payload.mode,
          source: 'llm',
          fallbackReason: null,
          blockVibe: 'Nocturnal Synth',
          introScript: ['Rolling straight into Sunset by The Midnight next.'],
          tracks: [
            { track: t1, outroBridge: null },
            { track: t2, outroBridge: null },
          ],
          annotationsPersisted: 0,
          planMs: 40,
          gpuBackend: 'vulkan',
        },
      }),
      cancelPlan: async () => {},
      synthesizeTts: async (reqId) => ({
        ok: true,
        data: { cancelled: false, payload: makeFakeVoice(reqId, 3400) },
      }),
      cancelTts: async () => {},
    });

    // 1. Seed + natural Track 0 -> Track 1 transition uses coordinated intro choreography
    await director.startFromSeed(t0);
    await director.handleTrackTransition({
      outgoingTrack: t0,
      incomingTrack: t1,
      queueIndex: 1,
      queueLength: 3,
    });
    expect(transitionIntroPlans.length).toBe(1);
    expect(transitionIntroPlans[0].plan.strategy).toBe('hit-the-post');
    expect(transitionIntroPlans[0].diag?.trackTitle).toBe('Sunset');

    // 2. DJ shift uses startPlannedShiftBlockWithIntro with analyzed IntroPlan
    await director.triggerShift('midnight drive');
    expect(shiftIntroPlans.length).toBe(1);
    expect(shiftIntroPlans[0].plan?.strategy).toBe('hit-the-post');
    expect(shiftIntroPlans[0].plan?.fadeInDurationMs).toBeGreaterThanOrEqual(5000);
  });
});

describe('SQLite v5 track_intro_analysis Cache & Prompt Hygiene', () => {
  it('persists intro analysis, invalidates automatically on mtime_ms or analyzer_version change, and cascades on delete', () => {
    const tmp = makeTempDir('sfm-intro-db-');
    const musicDir = path.join(tmp, 'Music');
    fs.mkdirSync(musicDir, { recursive: true });
    const db = new LibraryDatabase(path.join(tmp, 'sfm.sqlite'), path.join(tmp, 'art'));

    try {
      const rootId = db.addApprovedRoots([musicDir]).added[0].id;
      const now = new Date().toISOString();
      db.upsertTracksBatch([
        {
          rootId,
          relativePath: 'Nocturnal/Sunset.flac',
          fileSize: 2048,
          mtimeMs: 1_700_000_001_000,
          durationMs: 220_000,
          embeddedTitle: 'Sunset',
          embeddedArtist: 'The Midnight',
          embeddedAlbum: 'Nocturnal',
          embeddedGenre: 'Synthwave',
          embeddedYear: 2018,
          artworkHash: null,
          lyricsRelativePath: null,
          availabilityStatus: 'available',
          lastIndexedAt: now,
        },
      ]);

      const track = db.getAllAvailableTracks()[0];
      expect(db.getTrackIntroAnalysis(track.id, INTRO_ANALYZER_VERSION)).toBeNull();

      const saved = db.saveTrackIntroAnalysis({
        trackId: track.id,
        mtimeMs: track.mtimeMs,
        silenceEndMs: 350,
        energyDropMs: 12_400,
        vocalOnsetMs: 9800,
        postMs: 9800,
        introFloorDb: -21.5,
        quietPocketStartMs: 1800,
        quietPocketEndMs: 6200,
        analyzerVersion: INTRO_ANALYZER_VERSION,
      });
      expect(saved).toBe(true);

      const hit = db.getTrackIntroAnalysis(track.id, INTRO_ANALYZER_VERSION);
      expect(hit).not.toBeNull();
      expect(hit?.postMs).toBe(9800);
      expect(hit?.introFloorDb).toBe(-21.5);

      // Analyzer version bump invalidates cache automatically
      expect(db.getTrackIntroAnalysis(track.id, INTRO_ANALYZER_VERSION + 1)).toBeNull();

      // Updating track mtime_ms on rescan invalidates stale cached analysis automatically
      db.upsertTracksBatch([
        {
          rootId,
          relativePath: 'Nocturnal/Sunset.flac',
          fileSize: 2096,
          mtimeMs: 1_700_000_999_000,
          durationMs: 220_000,
          embeddedTitle: 'Sunset',
          embeddedArtist: 'The Midnight',
          embeddedAlbum: 'Nocturnal',
          embeddedGenre: 'Synthwave',
          embeddedYear: 2018,
          artworkHash: null,
          lyricsRelativePath: null,
          availabilityStatus: 'available',
          lastIndexedAt: now,
        },
      ]);
      expect(db.getTrackIntroAnalysis(track.id, INTRO_ANALYZER_VERSION)).toBeNull();

      // Deleting the track cascades cleanly
      expect(db.deleteTrackByRelativePath(rootId, 'Nocturnal/Sunset.flac')).toBe(true);
      expect(
        db.saveTrackIntroAnalysis({
          trackId: track.id,
          mtimeMs: 1_700_000_999_000,
          silenceEndMs: 0,
          energyDropMs: null,
          vocalOnsetMs: null,
          postMs: 5000,
          introFloorDb: -20,
          quietPocketStartMs: 0,
          quietPocketEndMs: 3000,
          analyzerVersion: INTRO_ANALYZER_VERSION,
        }),
      ).toBe(false);
    } finally {
      db.close();
    }
  });

  it('strips trailing standalone assistant closers (Got it. / Sure.) in sanitizeSpokenPhrase', () => {
    expect(
      sanitizeSpokenPhrase('Easing into Midnight Drive for a calm stretch ahead. Got it.'),
    ).toBe('Easing into Midnight Drive for a calm stretch ahead.');
    expect(sanitizeSpokenPhrase("Let's keep rolling right here! Sure.")).toBe(
      "Let's keep rolling right here!",
    );
    expect(sanitizeSpokenPhrase('Yeah, I got it queued up right now.')).toBe(
      'Yeah, I got it queued up right now.',
    );
  });
});
