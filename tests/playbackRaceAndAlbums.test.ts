import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import {
  classifyPlayRejection,
  DeckLoadCoordinator,
  isAbortError,
  MEDIA_ERR_ABORTED,
  shouldAutoSkipMediaErrorEvent,
} from '../src/renderer/audio/playbackGuard';
import {
  computeNormalizedVoiceAmplitude,
  VoiceBusController,
  type AnalyserNodeLike,
  type BufferSourceLike,
  type GainNodeLike,
  type VoiceAudioContextLike,
} from '../src/renderer/audio/voiceBus';
import type { TtsBinaryPayload } from '../src/shared/ttsFrame';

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

describe('AbortError & playback load generation guard', () => {
  it('suppresses Chromium AbortError and stale loadToken/sessionToken rejections without auto-skip', () => {
    const abortErr = Object.assign(
      new Error('The play() request was interrupted by a new load request. https://goo.gl/LdLk22'),
      { name: 'AbortError' },
    );

    expect(isAbortError(abortErr)).toBe(true);
    expect(
      classifyPlayRejection(abortErr, {
        expectedDeckToken: 4,
        currentDeckToken: 4,
        expectedSessionToken: 9,
        currentSessionToken: 9,
        mediaErrorCode: null,
      }),
    ).toBe('ignore_superseded');

    // Even a generic error on an older deckToken or sessionToken is ignored as superseded
    expect(
      classifyPlayRejection(new Error('Generic interrupted load'), {
        expectedDeckToken: 3,
        currentDeckToken: 4,
        expectedSessionToken: 9,
        currentSessionToken: 9,
      }),
    ).toBe('ignore_superseded');

    expect(
      classifyPlayRejection(new Error('Generic interrupted load'), {
        expectedDeckToken: 4,
        currentDeckToken: 4,
        expectedSessionToken: 8,
        currentSessionToken: 9,
      }),
    ).toBe('ignore_superseded');

    expect(
      classifyPlayRejection(new Error('Aborted media fetch'), {
        expectedDeckToken: 4,
        currentDeckToken: 4,
        expectedSessionToken: 9,
        currentSessionToken: 9,
        mediaErrorCode: MEDIA_ERR_ABORTED,
      }),
    ).toBe('ignore_superseded');
  });

  it('auto-skips genuine decode / missing / unsupported errors only when tokens are current', () => {
    const notSupported = Object.assign(new Error('Failed to load because no supported source was found.'), {
      name: 'NotSupportedError',
    });

    expect(
      classifyPlayRejection(notSupported, {
        expectedDeckToken: 5,
        currentDeckToken: 5,
        expectedSessionToken: 12,
        currentSessionToken: 12,
        mediaErrorCode: 4, // MEDIA_ERR_SRC_NOT_SUPPORTED
      }),
    ).toBe('genuine_media_error');

    expect(
      shouldAutoSkipMediaErrorEvent({
        hasSrcAttr: true,
        expectedDeckToken: 5,
        currentDeckToken: 5,
        mediaErrorCode: 3, // MEDIA_ERR_DECODE
        isActiveDeck: true,
      }),
    ).toBe(true);

    // Stale token, empty src, MEDIA_ERR_ABORTED, or inactive deck must NEVER auto-skip
    expect(
      shouldAutoSkipMediaErrorEvent({
        hasSrcAttr: false,
        expectedDeckToken: 5,
        currentDeckToken: 5,
        mediaErrorCode: 4,
        isActiveDeck: true,
      }),
    ).toBe(false);

    expect(
      shouldAutoSkipMediaErrorEvent({
        hasSrcAttr: true,
        expectedDeckToken: 4,
        currentDeckToken: 5,
        mediaErrorCode: 3,
        isActiveDeck: true,
      }),
    ).toBe(false);

    expect(
      shouldAutoSkipMediaErrorEvent({
        hasSrcAttr: true,
        expectedDeckToken: 5,
        currentDeckToken: 5,
        mediaErrorCode: MEDIA_ERR_ABORTED,
        isActiveDeck: true,
      }),
    ).toBe(false);

    expect(
      shouldAutoSkipMediaErrorEvent({
        hasSrcAttr: true,
        expectedDeckToken: 5,
        currentDeckToken: 5,
        mediaErrorCode: 3,
        isActiveDeck: false,
      }),
    ).toBe(false);
  });

  it('cancels stale per-deck fade-out cleanup timers during rapid A -> B -> C switches', () => {
    vi.useFakeTimers();
    const guard = new DeckLoadCoordinator();

    // Load Track A on Deck A
    const loadA = guard.beginDeckLoad('A');
    expect(loadA.deckToken).toBe(1);

    // Transition to Track B on Deck B and schedule Deck A buffer cleanup after 1200 ms
    const loadB = guard.beginDeckLoad('B');
    expect(loadB.deckToken).toBe(1);

    let deckACleanupFired = false;
    guard.scheduleDeckCleanup('A', loadA.deckToken, 1200, () => {
      deckACleanupFired = true;
    });

    // Rapidly click Track C at 300 ms -> reuses Deck A before old cleanup fires
    vi.advanceTimersByTime(300);
    const loadC = guard.beginDeckLoad('A');
    expect(loadC.deckToken).toBe(2);
    expect(loadC.sessionToken).toBeGreaterThan(loadB.sessionToken);

    // Advance well past original 1200 ms timeout -> stale Deck A cleanup must NEVER fire
    vi.advanceTimersByTime(5000);
    expect(deckACleanupFired).toBe(false);

    // Schedule cleanup on Deck B for Track B -> should fire cleanly because Deck B was not reused
    let deckBCleanupFired = false;
    guard.scheduleDeckCleanup('B', loadB.deckToken, 400, () => {
      deckBCleanupFired = true;
    });
    vi.advanceTimersByTime(450);
    expect(deckBCleanupFired).toBe(true);
  });
});

describe('VoiceBus AnalyserNode getVoiceAmplitude()', () => {
  function createMockParam(initial = 1) {
    return {
      value: initial,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
    };
  }

  it('returns 0 when silent/stopped and normalized (0, 1] amplitude while speaking', async () => {
    // Pure DSP helper checks
    const silentSamples = new Uint8Array(256).fill(128);
    expect(computeNormalizedVoiceAmplitude(silentSamples)).toBe(0);

    const sineSamples = new Uint8Array(256);
    for (let i = 0; i < sineSamples.length; i++) {
      sineSamples[i] = Math.round(128 + Math.sin((i / 256) * Math.PI * 8) * 64);
    }
    const sineAmp = computeNormalizedVoiceAmplitude(sineSamples);
    expect(sineAmp).toBeGreaterThan(0.2);
    expect(sineAmp).toBeLessThanOrEqual(1);

    const loudSamples = new Uint8Array(256);
    for (let i = 0; i < loudSamples.length; i++) {
      loudSamples[i] = i % 2 === 0 ? 255 : 0;
    }
    expect(computeNormalizedVoiceAmplitude(loudSamples)).toBe(1);

    // VoiceBusController integration with mock AnalyserNode
    let activeSamples = silentSamples;
    const mockAnalyser: AnalyserNodeLike = {
      fftSize: 256,
      getByteTimeDomainData(target: Uint8Array) {
        target.set(activeSamples.subarray(0, target.length));
      },
    };

    const musicGain: GainNodeLike = { gain: createMockParam(1) };
    const voiceGain: GainNodeLike = { gain: createMockParam(1) };
    let createdSource: BufferSourceLike | null = null;
    const mockCtx: VoiceAudioContextLike = {
      currentTime: 10,
      decodeAudioData: async () => ({ duration: 2.5 }) as AudioBuffer,
      createBufferSource: () => {
        createdSource = {
          buffer: null,
          onended: null,
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          disconnect: vi.fn(),
        };
        return createdSource;
      },
    };

    const bus = new VoiceBusController(
      () => mockCtx,
      () => musicGain,
      () => voiceGain,
      () => null,
      () => mockAnalyser,
    );

    // Idle before speech -> strictly 0
    expect(bus.getVoiceAmplitude()).toBe(0);

    const payload: TtsBinaryPayload = {
      meta: {
        requestId: 'amp-test-1',
        sampleRate: 24000,
        channels: 1,
        sampleFormat: 'pcm_s16le',
        durationMs: 2500,
        cues: [{ text: 'Midnight vibes.', startMs: 0, endMs: 2500 }],
      },
      wavBytes: new Uint8Array([82, 73, 70, 70]),
    };

    const started = await bus.playPayload(payload, {
      isRequestCurrent: () => true,
      onStarted: () => {},
      onEnded: () => {},
      onError: () => {},
    });
    expect(started).toBe(true);

    // Silent frame while source active -> 0
    activeSamples = silentSamples;
    expect(bus.getVoiceAmplitude()).toBe(0);

    // Active speech frame -> normalized (0, 1]
    activeSamples = sineSamples;
    const a1 = bus.getVoiceAmplitude();
    const a2 = bus.getVoiceAmplitude();
    expect(a1).toBeGreaterThan(0);
    expect(a1).toBeLessThanOrEqual(1);
    expect(a2).toBeGreaterThan(a1); // smooth attack toward target level
    expect(a2).toBeLessThanOrEqual(1);

    // Immediately returns 0 when stopped
    bus.stopImmediate();
    expect(bus.getVoiceAmplitude()).toBe(0);
  });
});

describe('SQLite listAlbums() and getAlbumTracks()', () => {
  it('aggregates albums, orders by disc/track number, groups missing tags, filters search, and reflects live updates', () => {
    const tmp = makeTempDir('sfm-albums-');
    const musicRoot = path.join(tmp, 'SFM');
    fs.mkdirSync(musicRoot, { recursive: true });
    const db = new LibraryDatabase(path.join(tmp, 'library.sqlite'), path.join(tmp, 'art'));

    const added = db.addApprovedRoots([musicRoot]);
    const rootId = added.roots[0].id;
    const now = new Date().toISOString();

    db.upsertTracksBatch([
      {
        rootId,
        relativePath: 'After Hours/10 - Escape From LA.flac',
        fileSize: 2000,
        mtimeMs: 1000,
        durationMs: 355000,
        embeddedTitle: 'Escape From LA',
        embeddedArtist: 'The Weeknd',
        embeddedAlbum: 'After Hours',
        embeddedGenre: 'R&B',
        embeddedYear: 2020,
        trackNumber: 10,
        discNumber: 1,
        artworkHash: 'art_after_hours',
        lyricsRelativePath: null,
        availabilityStatus: 'available',
        lastIndexedAt: now,
      },
      {
        rootId,
        relativePath: 'After Hours/01 - Alone Again.flac',
        fileSize: 1800,
        mtimeMs: 1000,
        durationMs: 250000,
        embeddedTitle: 'Alone Again',
        embeddedArtist: 'The Weeknd',
        embeddedAlbum: 'After Hours',
        embeddedGenre: 'R&B',
        embeddedYear: 2020,
        trackNumber: 1,
        discNumber: 1,
        artworkHash: 'art_after_hours',
        lyricsRelativePath: null,
        availabilityStatus: 'available',
        lastIndexedAt: now,
      },
      {
        rootId,
        relativePath: 'After Hours/02 - Too Late.flac',
        fileSize: 1900,
        mtimeMs: 1000,
        durationMs: 239000,
        embeddedTitle: 'Too Late',
        embeddedArtist: 'The Weeknd feat. Guest',
        embeddedAlbum: 'After Hours',
        embeddedGenre: 'R&B',
        embeddedYear: 2020,
        trackNumber: 2,
        discNumber: 1,
        artworkHash: 'art_after_hours',
        lyricsRelativePath: null,
        availabilityStatus: 'available',
        lastIndexedAt: now,
      },
      {
        rootId,
        relativePath: 'After Hours/2-01 - Bonus.flac',
        fileSize: 1500,
        mtimeMs: 1000,
        durationMs: 180000,
        embeddedTitle: 'Bonus Interlude',
        embeddedArtist: 'The Weeknd',
        embeddedAlbum: 'After Hours',
        embeddedGenre: 'R&B',
        embeddedYear: 2020,
        trackNumber: 1,
        discNumber: 2,
        artworkHash: 'art_after_hours',
        lyricsRelativePath: null,
        availabilityStatus: 'available',
        lastIndexedAt: now,
      },
      // Missing album tag inside subfolder -> grouped by subfolder name
      {
        rootId,
        relativePath: 'Lo-Fi Nights/rain.mp3',
        fileSize: 1000,
        mtimeMs: 1000,
        durationMs: 120000,
        embeddedTitle: 'Rain Window',
        embeddedArtist: 'Nocturne',
        embeddedAlbum: null,
        embeddedGenre: 'Lo-Fi',
        embeddedYear: 2024,
        trackNumber: 2,
        discNumber: null,
        artworkHash: null,
        lyricsRelativePath: null,
        availabilityStatus: 'available',
        lastIndexedAt: now,
      },
      {
        rootId,
        relativePath: 'Lo-Fi Nights/mist.mp3',
        fileSize: 1000,
        mtimeMs: 1000,
        durationMs: 110000,
        embeddedTitle: 'Mist Walk',
        embeddedArtist: 'Nocturne',
        embeddedAlbum: '',
        embeddedGenre: 'Lo-Fi',
        embeddedYear: 2024,
        trackNumber: 1,
        discNumber: null,
        artworkHash: null,
        lyricsRelativePath: null,
        availabilityStatus: 'available',
        lastIndexedAt: now,
      },
      // Loose root track without album tag -> grouped under "Singles & Unsorted"
      {
        rootId,
        relativePath: 'Loose_Single.wav',
        fileSize: 900,
        mtimeMs: 1000,
        durationMs: 95000,
        embeddedTitle: 'Loose Single',
        embeddedArtist: 'Soloist',
        embeddedAlbum: null,
        embeddedGenre: null,
        embeddedYear: null,
        trackNumber: null,
        discNumber: null,
        artworkHash: null,
        lyricsRelativePath: null,
        availabilityStatus: 'available',
        lastIndexedAt: now,
      },
    ]);

    const albums = db.listAlbums();
    expect(albums.map((a) => a.albumTitle)).toEqual([
      'After Hours',
      'Lo-Fi Nights',
      'Singles & Unsorted',
    ]);

    const afterHours = albums[0];
    expect(afterHours.albumKey).toBe('album:after hours');
    expect(afterHours.artist).toBe('The Weeknd');
    expect(afterHours.trackCount).toBe(4);
    expect(afterHours.totalDurationMs).toBe(355000 + 250000 + 239000 + 180000);
    expect(afterHours.year).toBe(2020);
    expect(afterHours.artworkUrl).toBe('sfm-media://art/art_after_hours');

    // Disc & track ordering check
    const ordered = db.getAlbumTracks(afterHours.albumKey);
    expect(ordered.map((t) => `${t.discNumber}-${t.trackNumber}:${t.displayTitle}`)).toEqual([
      '1-1:Alone Again',
      '1-2:Too Late',
      '1-10:Escape From LA',
      '2-1:Bonus Interlude',
    ]);

    // Subfolder grouping + ordering check
    const lofiTracks = db.getAlbumTracks('folder:lo-fi nights');
    expect(lofiTracks.map((t) => t.displayTitle)).toEqual(['Mist Walk', 'Rain Window']);

    // Search filtering by inner track title still returns full album count
    const byTrackTitle = db.listAlbums('Escape From LA');
    expect(byTrackTitle).toHaveLength(1);
    expect(byTrackTitle[0].albumTitle).toBe('After Hours');
    expect(byTrackTitle[0].trackCount).toBe(4);

    // Search filtering by artist
    const byArtist = db.listAlbums('Nocturne');
    expect(byArtist).toHaveLength(1);
    expect(byArtist[0].albumTitle).toBe('Lo-Fi Nights');

    // Live deletion updates album aggregation immediately
    db.deleteTrackByRelativePath(rootId, 'Loose_Single.wav');
    expect(db.listAlbums().map((a) => a.albumTitle)).toEqual(['After Hours', 'Lo-Fi Nights']);

    db.close();
  });
});
