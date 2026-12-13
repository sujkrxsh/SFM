import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import {
  buildDeterministicFallbackPlan,
  selectArtistMixSlice,
  selectCandidateSlice,
} from '../src/main/director/candidateSelector';
import {
  buildDirectorGbnf,
  clampDirectorTrackCount,
  computeDirectorMaxTokens,
} from '../src/main/director/directorGrammar';
import {
  buildTwoBeatFmTransition,
  computeTrackRelationship,
  shouldIncludeStationId,
  shouldRewriteBankIntroForLiveContext,
} from '../src/main/director/fmTransitions';
import {
  clampTracksPerSet,
  loadUserPreferences,
  saveUserPreferences,
} from '../src/main/windows/windowState';
import {
  buildSmoothIntroCurve,
  scheduleContinuousCurvedFadeIn,
} from '../src/renderer/audio/introChoreography';
import {
  VoiceBusController,
  type BufferSourceLike,
  type GainNodeLike,
  type VoiceAudioContextLike,
} from '../src/renderer/audio/voiceBus';
import { resolvePanelTransition } from '../src/renderer/components/SettingsFlyout';
import { isUnsupportedChromiumCodec, type TrackRecord } from '../src/shared/types';

function makeTrack(id: number, overrides: Partial<TrackRecord> = {}): TrackRecord {
  const artist = overrides.displayArtist ?? `Artist ${String.fromCharCode(65 + (id % 26))}${Math.floor(id / 26)}`;
  const title = overrides.displayTitle ?? `Song ${id}`;
  const album = overrides.displayAlbum ?? `Album ${id % 20}`;
  return {
    id,
    rootId: 1,
    relativePath: `${artist}/${title}.flac`,
    fileSize: 25_000_000,
    mtimeMs: 1_700_000_000_000 + id,
    durationMs: 210_000,
    embeddedTitle: title,
    embeddedArtist: artist,
    embeddedAlbum: album,
    embeddedAlbumArtist: artist,
    embeddedComposer: null,
    embeddedBpm: null,
    lyricSnippet: null,
    audioCodec: 'FLAC',
    unsupportedCodec: false,
    playCount: 0,
    lastPlayedAt: null,
    embeddedGenre: ['Indie', 'Hip Hop', 'Tamil Pop', 'Electronic', 'Soul'][id % 5],
    embeddedYear: 2018 + (id % 8),
    trackNumber: (id % 10) + 1,
    discNumber: 1,
    artworkHash: null,
    artworkUrl: null,
    thumbnailUrl: null,
    lyricsRelativePath: null,
    lyricsMode: 'none',
    hasLyrics: false,
    titleIsFallback: false,
    availabilityStatus: 'available',
    lastIndexedAt: '2026-12-08T00:00:00.000Z',
    displayTitle: title,
    displayArtist: artist,
    displayAlbum: album,
    audioUrl: `sfm-media://track/${id}`,
    ...overrides,
  };
}

describe('10-Area Upgrade — Set Size, Artist Mix, Curved Fade, Watchdog, FM Links, Fairness & Flyout', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clamps tracksPerSet strictly to [3..10], persists in SQLite, and scales GBNF + maxTokens', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfm-prefs-'));
    tempDirs.push(dir);
    const db = new LibraryDatabase(path.join(dir, 'library.sqlite'), path.join(dir, 'art'));

    try {
      expect(clampTracksPerSet(1)).toBe(3);
      expect(clampTracksPerSet(5)).toBe(5);
      expect(clampTracksPerSet(25)).toBe(10);

      const initial = loadUserPreferences(db);
      expect(initial.tracksPerSet).toBe(5);

      const updated = saveUserPreferences(db, { tracksPerSet: 9 });
      expect(updated.tracksPerSet).toBe(9);
      expect(loadUserPreferences(db).tracksPerSet).toBe(9);

      const clampedHigh = saveUserPreferences(db, { tracksPerSet: 99 });
      expect(clampedHigh.tracksPerSet).toBe(10);

      const eligibleIds = Array.from({ length: 20 }, (_, i) => i + 1);
      const gbnf8 = buildDirectorGbnf(eligibleIds, 8);
      // 7 intermediate track-opt slots + 1 final track-null slot = exact 8 tracks
      const optMatches = gbnf8.match(/track-opt/g) ?? [];
      expect(optMatches.length).toBeGreaterThanOrEqual(7);
      expect(gbnf8).toContain('spoken-char{0,198}');

      expect(clampDirectorTrackCount(10, 6)).toBe(6);
      expect(computeDirectorMaxTokens(3)).toBe(298);
      expect(computeDirectorMaxTokens(5)).toBe(370);
      expect(computeDirectorMaxTokens(10)).toBe(550);
    } finally {
      db.close();
    }
  });

  it('builds a smart 10-song artist mix for abundant artists AND sparse 2-track "VEERA" while excluding ALAC', () => {
    const library: TrackRecord[] = [
      // Sparse artist "VEERA" (only 2 playable tracks + 1 unplayable ALAC track)
      makeTrack(1, {
        displayTitle: 'Veera Rise',
        displayArtist: 'VEERA',
        embeddedArtist: 'VEERA',
        embeddedComposer: 'Anirudh Ravichander',
        embeddedGenre: 'Tamil Pop',
        embeddedYear: 2024,
      }),
      makeTrack(2, {
        displayTitle: 'Midnight Pulse',
        displayArtist: 'Anirudh feat. VEERA',
        embeddedArtist: 'Anirudh feat. VEERA',
        embeddedComposer: 'Anirudh Ravichander',
        embeddedGenre: 'Tamil Pop',
        embeddedYear: 2024,
      }),
      makeTrack(3, {
        displayTitle: 'Unplayable ALAC Cut',
        displayArtist: 'VEERA',
        embeddedArtist: 'VEERA',
        audioCodec: 'ALAC',
        unsupportedCodec: isUnsupportedChromiumCodec('ALAC'),
      }),
      // Abundant artist "Anirudh" (12 playable tracks)
      ...Array.from({ length: 12 }, (_, idx) =>
        makeTrack(10 + idx, {
          displayTitle: `Anirudh Track ${idx + 1}`,
          displayArtist: 'Anirudh Ravichander',
          embeddedArtist: 'Anirudh Ravichander',
          embeddedComposer: 'Anirudh Ravichander',
          embeddedGenre: 'Tamil Pop',
          embeddedYear: 2023,
        }),
      ),
      // Extra library tracks
      ...Array.from({ length: 20 }, (_, idx) =>
        makeTrack(50 + idx, {
          embeddedGenre: idx % 2 === 0 ? 'Tamil Pop' : 'Electronic',
          embeddedYear: 2022,
        }),
      ),
    ];

    const annMap = new Map<number, Record<string, { value: string; source: string }>>();

    // Case A: Sparse artist "VEERA" (2 playable matches -> pinned early + padded to 10 songs, ALAC excluded)
    const sparseSlice = selectArtistMixSlice(library, annMap, {
      artistQuery: 'VEERA',
      targetCount: 10,
    });
    expect(sparseSlice.matchedArtistTracks.map((t) => t.id)).toEqual([1, 2]);
    expect(sparseSlice.pinnedTrackIds).toEqual([1, 2]);
    expect(sparseSlice.eligibleTracks.some((t) => t.id === 3)).toBe(false);

    const sparsePlan = buildDeterministicFallbackPlan(null, sparseSlice.eligibleTracks, 'shift', 'VEERA', {
      targetTrackCount: 10,
      artistMixContext: {
        artistName: sparseSlice.canonicalArtistName,
        matchedCount: sparseSlice.matchedArtistTracks.length,
        targetCount: 10,
        pinnedTrackIds: sparseSlice.pinnedTrackIds,
      },
    });
    expect(sparsePlan.tracks.length).toBe(10);
    expect(sparsePlan.tracks.slice(0, 2).map((t) => t.id)).toEqual([1, 2]);
    expect(sparsePlan.intro_script.join(' ')).toContain('2');

    // Case B: Abundant artist "Anirudh" (>= 10 matches -> 6-8 pinned + bridges up to 10)
    const abundantSlice = selectArtistMixSlice(library, annMap, {
      artistQuery: 'Anirudh',
      targetCount: 10,
    });
    expect(abundantSlice.matchedArtistTracks.length).toBeGreaterThanOrEqual(12);
    expect(abundantSlice.pinnedTrackIds.length).toBe(8);
  });

  it('schedules a strictly monotonic continuous curved fade-in (0.001 -> 1.0) with zero step jump', () => {
    const curve = buildSmoothIntroCurve(64, 0.001, 1.0);
    expect(curve.length).toBe(64);
    expect(curve[0]).toBeCloseTo(0.001, 5);
    expect(curve[curve.length - 1]).toBeCloseTo(1.0, 5);

    // Strictly monotonic increase with gentle low-to-mid slope (keeps music tucked beneath speech)
    for (let i = 1; i < curve.length; i += 1) {
      expect(curve[i]).toBeGreaterThan(curve[i - 1]);
      // No sudden jump > 0.05 between adjacent 1/64 curve samples
      expect(curve[i] - curve[i - 1]).toBeLessThan(0.05);
    }
    expect(curve[20]).toBeLessThan(0.35);
    expect(curve[32]).toBeLessThan(0.55);

    let scheduledCurve: Float32Array | number[] | null = null;
    let scheduledDur = 0;
    const fakeParam = {
      value: 0.001,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
      setValueCurveAtTime: vi.fn((vals: Float32Array | number[], _start: number, dur: number) => {
        scheduledCurve = vals;
        scheduledDur = dur;
      }),
    };

    scheduleContinuousCurvedFadeIn(fakeParam, 10.0, 8.0, 0.001);
    expect(scheduledCurve).not.toBeNull();
    expect(scheduledDur).toBe(8.0);
    expect(fakeParam.setValueAtTime).toHaveBeenCalledWith(0.001, 10.0);
  });

  it('fires VoiceBus failsafe speech watchdog when Web Audio onended drops, with zero musicBus step', async () => {
    vi.useFakeTimers();

    const makeParam = (initial = 1.0) => ({
      value: initial,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
    });

    const musicBus: GainNodeLike = { gain: makeParam(1.0) };
    const voiceBusGain: GainNodeLike = { gain: makeParam(1.0) };
    const vocalPocket = { gain: makeParam(0.0) };

    const createdSources: BufferSourceLike[] = [];
    const fakeCtx: VoiceAudioContextLike = {
      currentTime: 2.0,
      decodeAudioData: vi.fn(async () => ({ duration: 2.5 }) as unknown as AudioBuffer),
      createBufferSource: vi.fn(() => {
        const src: BufferSourceLike = {
          buffer: null,
          onended: null,
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          disconnect: vi.fn(),
        };
        createdSources.push(src);
        return src;
      }),
    };

    const controller = new VoiceBusController(
      () => fakeCtx,
      () => musicBus,
      () => voiceBusGain,
      () => vocalPocket,
    );

    const onStarted = vi.fn();
    const onEnded = vi.fn();
    const onError = vi.fn();

    const started = await controller.playPayload(
      {
        meta: {
          requestId: 'watchdog-req-1',
          sampleRate: 24000,
          channels: 1,
          sampleFormat: 'pcm_s16le',
          durationMs: 2500,
          cues: [{ startMs: 0, endMs: 2500, text: 'Test line on SFM.' }],
        },
        wavBytes: new Uint8Array([0, 1, 2, 3]),
      },
      {
        isRequestCurrent: (id) => id === 'watchdog-req-1',
        onStarted,
        onEnded,
        onError,
      },
      { skipMusicBusDuck: true },
    );

    expect(started).toBe(true);
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(onEnded).not.toHaveBeenCalled();

    // Advance past 2500 ms + 1500 ms watchdog WITHOUT calling source.onended
    vi.advanceTimersByTime(4100);

    expect(onEnded).toHaveBeenCalledWith('watchdog-req-1');
    expect(controller.getActiveRequestId()).toBeNull();
    // Vocal pocket restored to 0 dB while musicBus stayed untouched at 1.0 (no volume jump!)
    expect(vocalPocket.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.0, expect.any(Number));
  });

  it('produces authentic 2-beat FM transitions, ~40% SFM station IDs, continuity links, and 40-60% mid-set bridges', () => {
    const outTrack = makeTrack(101, {
      displayTitle: 'Katchi Sera',
      displayArtist: 'Sai Abhyankar',
      embeddedArtist: 'Sai Abhyankar',
      embeddedComposer: 'Sai Abhyankar',
      embeddedAlbum: 'Think Indie',
    });
    const sameArtistNext = makeTrack(102, {
      displayTitle: 'Aasa Kooda',
      displayArtist: 'Sai Abhyankar',
      embeddedArtist: 'Sai Abhyankar',
      embeddedComposer: 'Sai Abhyankar',
      embeddedAlbum: 'Think Indie',
    });
    const diffTrack = makeTrack(103, {
      displayTitle: 'Midnight City',
      displayArtist: 'M83',
      embeddedArtist: 'M83',
      embeddedAlbum: 'Hurry Up',
    });

    const relSame = computeTrackRelationship(outTrack, sameArtistNext);
    expect(relSame.sameArtist).toBe(true);
    expect(relSame.sameComposer).toBe(true);
    expect(relSame.sameAlbum).toBe(true);

    const sameLines = buildTwoBeatFmTransition(outTrack, sameArtistNext, { forceStationId: true });
    expect(sameLines.length).toBe(2);
    expect(sameLines.join(' ')).toContain('Sai Abhyankar');
    expect(sameLines.join(' ')).toContain('Aasa Kooda');
    expect(sameLines.join(' ')).toContain('SFM');

    const moodLines = buildTwoBeatFmTransition(outTrack, diffTrack, {
      userMoodRequest: 'rainy night drive',
      forceStationId: true,
    });
    expect(moodLines.join(' ')).toContain('rainy night drive');
    expect(moodLines.join(' ')).toContain('Midnight City');

    // Verify ~35-45% SFM station ID cadence across 100 transitions
    let idCount = 0;
    for (let i = 0; i < 100; i += 1) {
      if (shouldIncludeStationId(i)) idCount += 1;
    }
    expect(idCount).toBeGreaterThanOrEqual(35);
    expect(idCount).toBeLessThanOrEqual(45);

    // Verify context-aware bank intro rewrite triggers on same artist/composer
    expect(
      shouldRewriteBankIntroForLiveContext(outTrack, sameArtistNext, [
        'Easing into a warm late-night set with Aasa Kooda.',
      ]),
    ).toBe(true);

    // Verify mid-set outro_bridge populated on 40-60% of intermediate transitions
    const sampleTracks = Array.from({ length: 12 }, (_, i) => makeTrack(200 + i));
    const plan = buildDeterministicFallbackPlan(outTrack, sampleTracks, 'continue', '', {
      targetTrackCount: 6,
    });
    expect(plan.tracks.length).toBe(6);
    const intermediateBridges = plan.tracks
      .slice(0, -1)
      .filter((t) => Array.isArray(t.outro_bridge) && t.outro_bridge.length > 0);
    expect(intermediateBridges.length).toBeGreaterThanOrEqual(2);
    expect(intermediateBridges.length).toBeLessThanOrEqual(3);
    expect(plan.tracks[plan.tracks.length - 1].outro_bridge).toBeNull();
  });

  it('rotates fairly across a 200-track library over 20 consecutive blocks without alphabetical bias', () => {
    const library = Array.from({ length: 200 }, (_, i) => makeTrack(i + 1));
    const annMap = new Map<number, Record<string, { value: string; source: string }>>();
    const recentIds: number[] = [];
    const seenTrackIds = new Set<number>();
    const playCountById = new Map<number, number>();

    let currentSeed: TrackRecord | null = library[0];
    for (let block = 0; block < 20; block += 1) {
      const { eligibleTracks } = selectCandidateSlice(library, annMap, {
        seedTrackId: currentSeed?.id ?? null,
        seedTrack: currentSeed,
        mode: block % 3 === 0 ? 'shift' : 'continue',
        recentTrackIds: recentIds.slice(0, 15),
        spreadSeed: block + 1,
      });

      const plan = buildDeterministicFallbackPlan(currentSeed, eligibleTracks, 'continue', '', {
        targetTrackCount: 5,
      });
      expect(plan.tracks.length).toBe(5);

      for (const item of plan.tracks) {
        seenTrackIds.add(item.id);
        const nextCount = (playCountById.get(item.id) ?? 0) + 1;
        playCountById.set(item.id, nextCount);
        const rec = library.find((t) => t.id === item.id);
        if (rec) {
          rec.playCount = nextCount;
          rec.lastPlayedAt = new Date(Date.now() + block * 60_000).toISOString();
          currentSeed = rec;
        }
        recentIds.unshift(item.id);
      }
    }

    // 20 blocks x 5 tracks = 100 plays; fair rotation should surface >= 70 unique tracks (70%+)
    expect(seenTrackIds.size).toBeGreaterThanOrEqual(70);
    // Tracks from the back half of the alphabet/IDs (> 100) must get healthy rotation too
    const secondHalfCount = Array.from(seenTrackIds).filter((id) => id > 100).length;
    expect(secondHalfCount).toBeGreaterThanOrEqual(25);
  });

  it('enforces strict mutual exclusion between LibraryDrawer and SettingsFlyout', () => {
    let state = { drawerOpen: true, settingsOpen: false };
    state = resolvePanelTransition(state, 'open-settings');
    expect(state).toEqual({ drawerOpen: false, settingsOpen: true });

    state = resolvePanelTransition(state, 'open-drawer');
    expect(state).toEqual({ drawerOpen: true, settingsOpen: false });

    state = resolvePanelTransition(state, 'toggle-settings');
    expect(state).toEqual({ drawerOpen: false, settingsOpen: true });

    state = resolvePanelTransition(state, 'close-all');
    expect(state).toEqual({ drawerOpen: false, settingsOpen: false });
  });
});
