import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/renderer/audio/audioEngine', () => ({
  audioEngine: {
    getLivePlaybackTimeMs: () => 0,
  },
}));
import { LibraryDatabase } from '../src/main/db/database';
import { DirectorManager } from '../src/main/director/directorManager';
import { normalizeWordTimings, parseLrc } from '../src/main/library/lrcParser';
import { normalizeLrcDocument } from '../src/main/library/lyricsExtractor';
import {
  computeCenteredSplashBounds,
  interpolateWindowBounds,
  SPLASH_WINDOW_HEIGHT,
  SPLASH_WINDOW_WIDTH,
} from '../src/main/windows/windowState';
import { LyricSpeechLane } from '../src/renderer/components/LyricSpeechLane';
import {
  computeWordProgress,
  detectActiveInterlude,
  INTERLUDE_MIN_GAP_MS,
  LANE_CROSSFADE_MS,
  MANUAL_SCROLL_YIELD_MS,
  resolveLaneTransition,
  shouldSnapLyricsScroll,
  SpringScrollController,
} from '../src/renderer/components/lyricScrollController';
import {
  computeSplashProgressPercent,
  createInitialSplashState,
  reduceSplashState,
  SPLASH_TARGET_BLOCKS,
} from '../src/renderer/components/splashStateMachine';
import type { LrcDocument } from '../src/shared/types';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Seamless Synced Lyrics Engine — Normalization, Diacritics, Scroll & Crossfade', () => {
  it('normalizes overlapping, out-of-order Enhanced LRC word timings and clamps final word to next line start', () => {
    const raw = [
      // Inverted & overlapping timestamps: 12.00 -> 11.00 -> 13.50 (overshoots next line at 13.00!)
      '[00:10.00]<00:10.00>Hello <00:12.00>world <00:11.00>today <00:12.80>forever<00:14.50>',
      '[00:13.00]<00:13.00>Next <00:13.50>line',
    ].join('\n');

    const doc = parseLrc(raw);
    expect(doc.wordSynced).toBe(true);
    const words0 = doc.lines[0].words!;
    expect(words0).toHaveLength(4);

    // Every adjacent pair satisfies startMs <= endMs <= next.startMs
    for (let i = 0; i < words0.length; i++) {
      expect(words0[i].startMs).toBeLessThanOrEqual(words0[i].endMs);
      if (i + 1 < words0.length) {
        expect(words0[i].endMs).toBeLessThanOrEqual(words0[i + 1].startMs);
        expect(words0[i].startMs).toBeLessThanOrEqual(words0[i + 1].startMs);
      }
    }

    // Final word on line 0 is clamped cleanly to line 1 start (13000 ms), never 14500 ms
    expect(words0[words0.length - 1].endMs).toBeLessThanOrEqual(13_000);

    // Direct normalizeWordTimings check on badly overlapping raw words
    const fixed = normalizeWordTimings(
      [
        { startMs: 1000, endMs: 2600, text: 'A', trailingSpace: true },
        { startMs: 1800, endMs: 1400, text: 'B', trailingSpace: true },
        { startMs: 1500, endMs: 4900, text: 'C' },
      ],
      1000,
      3000,
    );
    expect(fixed[0].endMs).toBeLessThanOrEqual(fixed[1].startMs);
    expect(fixed[1].startMs).toBeLessThanOrEqual(fixed[1].endMs);
    expect(fixed[1].endMs).toBeLessThanOrEqual(fixed[2].startMs);
    expect(fixed[2].endMs).toBeLessThanOrEqual(3000);

    // Defensive normalizeLrcDocument pass repairs pre-constructed documents too
    const repaired = normalizeLrcDocument({
      metadata: { title: null, artist: null, album: null, offsetMs: 0 },
      synced: true,
      wordSynced: true,
      lines: [
        {
          timeMs: 5000,
          text: 'One Two',
          words: [
            { startMs: 5000, endMs: 7000, text: 'One', trailingSpace: true },
            { startMs: 5800, endMs: 9500, text: 'Two' },
          ],
        },
        { timeMs: 6500, text: 'Next' },
      ],
    });
    expect(repaired.lines[0].words![0].endMs).toBe(5800);
    expect(repaired.lines[0].words![1].endMs).toBe(6500);
  });

  it('renders Latin + Tamil diacritic word groups atomically without mid-word splitting and enforces zero-clip CSS', () => {
    const tamilAndLatinLrc = parseLrc(
      '[00:08.00]<00:08.00>காதல் <00:08.80>விழியில் <00:09.60>தீராத <00:10.40>glory <00:11.10>playing<00:12.00>\n' +
        '[00:20.00]After a long solo',
    );

    const html = renderToStaticMarkup(
      React.createElement(LyricSpeechLane, {
        lyrics: tamilAndLatinLrc,
        currentTimeSec: 9.2,
        isPlaying: true,
        isSpeaking: false,
        speechCues: [],
        speechElapsedMs: null,
        onSeekSec: () => {},
        onCancelSpeech: () => {},
      }),
    );

    // Each word + trailing space is grouped inside an atomic .karaoke-word-group span
    expect(html).toContain('class="karaoke-word-group"');
    expect(html).toContain('data-word-group="true"');
    expect(html).toContain('>காதல்</span><span class="karaoke-word-space"');
    expect(html).toContain('>விழியில்</span><span class="karaoke-word-space"');
    expect(html).toContain('>glory</span><span class="karaoke-word-space"');
    expect(html).toContain('>playing</span></span>');

    // Verify CSS guarantees zero-clip line-height >= 1.45, vertical padding 0.22em, overflow visible, inline-block nowrap
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/styles.css'),
      'utf8',
    );
    expect(css).toMatch(/\.lyric-line-btn\s*\{[^}]*line-height:\s*1\.45/);
    expect(css).toMatch(/\.lyric-line-btn\s*\{[^}]*padding:\s*0\.22em\s+0/);
    expect(css).toMatch(/\.lyric-line-btn\s*\{[^}]*overflow:\s*visible/);
    expect(css).toMatch(
      /\.karaoke-word-group\s*\{[^}]*display:\s*inline-block[^}]*white-space:\s*nowrap/,
    );
    expect(css).toContain('--word-progress');

    // Breathing 3-dot interlude triggers strictly for gaps > 6 s (intro 8 s -> shown; 5.5 s gap -> hidden)
    const introInterlude = detectActiveInterlude(tamilAndLatinLrc.lines, -1, 2000, false);
    expect(introInterlude).toEqual({ afterLineIdx: -1, startMs: 0, endMs: 8000 });

    const midInterlude = detectActiveInterlude(tamilAndLatinLrc.lines, 0, 14_000, false);
    expect(midInterlude).toEqual({ afterLineIdx: 0, startMs: 12_000, endMs: 20_000 });

    const shortGapLines = parseLrc('[00:01.00]<00:01.00>Hi<00:02.00>\n[00:07.50]Soon').lines;
    expect(INTERLUDE_MIN_GAP_MS).toBe(6000);
    expect(detectActiveInterlude(shortGapLines, 0, 4000, false)).toBeNull();
  });

  it('distinguishes immediate seek/track/speech snaps from smooth spring glide and yields 2.5 s on manual scroll', () => {
    // Immediate snap cases
    expect(
      shouldSnapLyricsScroll({
        trackChanged: true,
        fromSpeech: false,
        prevIdx: 0,
        nextIdx: 1,
        timeJumpMs: 200,
        userClickedSeek: false,
        reducedMotion: false,
      }),
    ).toBe(true);

    expect(
      shouldSnapLyricsScroll({
        trackChanged: false,
        fromSpeech: true,
        prevIdx: 3,
        nextIdx: 4,
        timeJumpMs: 200,
        userClickedSeek: false,
        reducedMotion: false,
      }),
    ).toBe(true);

    expect(
      shouldSnapLyricsScroll({
        trackChanged: false,
        fromSpeech: false,
        prevIdx: 2,
        nextIdx: 3,
        timeJumpMs: 2400,
        userClickedSeek: false,
        reducedMotion: false,
      }),
    ).toBe(true);

    // Consecutive normal playback progression -> smooth spring glide (no snap)
    expect(
      shouldSnapLyricsScroll({
        trackChanged: false,
        fromSpeech: false,
        prevIdx: 2,
        nextIdx: 3,
        timeJumpMs: 350,
        userClickedSeek: false,
        reducedMotion: false,
      }),
    ).toBe(false);

    // SpringScrollController behavior
    const spring = new SpringScrollController();
    expect(spring.snapTo(420)).toBe(420);
    expect(spring.isAnimating()).toBe(false);

    // Smooth glide to 540
    spring.setTarget(540, 420, 1000);
    expect(spring.isAnimating()).toBe(true);
    let pos = 420;
    for (let step = 0; step < 90; step++) {
      const next = spring.step(16, 1000 + step * 16);
      if (next !== null) pos = next;
    }
    expect(Math.abs(pos - 540)).toBeLessThan(1);
    expect(spring.isAnimating()).toBe(false);

    // User manually scrolls -> yields for 2.5 s (2500 ms) without fighting
    spring.onUserScroll(800, 5000, MANUAL_SCROLL_YIELD_MS);
    expect(spring.isUserYielding(6000)).toBe(true);
    expect(spring.step(16, 6000, 800)).toBeNull();
    expect(spring.isUserYielding(7499)).toBe(true);

    // After 2.5 s yield expires, smoothly re-centers to target
    expect(spring.isUserYielding(7501)).toBe(false);
    spring.setTarget(540, 800, 7501);
    const resumed = spring.step(16, 7517, 800);
    expect(resumed).not.toBeNull();
    expect(resumed!).toBeLessThan(800);

    // Per-word progress computation (0..1, crisp state transitions)
    const w = { startMs: 1000, endMs: 2000, text: 'Midnight' };
    expect(computeWordProgress(w, 800, true, false)).toEqual({ progress: 0, state: 'upcoming' });
    expect(computeWordProgress(w, 1500, true, false)).toEqual({ progress: 0.5, state: 'active' });
    expect(computeWordProgress(w, 2000, true, false)).toEqual({ progress: 1, state: 'sung' });
    expect(computeWordProgress(w, 2500, false, true)).toEqual({ progress: 1, state: 'sung' });
  });

  it('handles speech <-> lyrics crossfade transitions with 280 ms timing and zero overlapping text', () => {
    expect(resolveLaneTransition('lyrics', 'speech')).toEqual({
      mode: 'speech',
      shouldCrossfade: true,
      shouldSnapLyrics: false,
      crossfadeMs: LANE_CROSSFADE_MS,
    });
    expect(resolveLaneTransition('speech', 'lyrics')).toEqual({
      mode: 'lyrics',
      shouldCrossfade: true,
      shouldSnapLyrics: true,
      crossfadeMs: LANE_CROSSFADE_MS,
    });
    expect(resolveLaneTransition('lyrics', 'lyrics').shouldCrossfade).toBe(false);

    const sampleLyrics: LrcDocument = parseLrc('[00:01.00]Lyric line alpha\n[00:05.00]Lyric line beta');
    const speechHtml = renderToStaticMarkup(
      React.createElement(LyricSpeechLane, {
        lyrics: sampleLyrics,
        currentTimeSec: 2,
        isPlaying: true,
        isSpeaking: true,
        hostDisplayName: 'Azelma',
        speechKind: 'lead-in',
        speechCues: [
          { text: 'Easing into the late shift.', startMs: 0, endMs: 1800 },
          { text: 'Here comes your next cut.', startMs: 1800, endMs: 3600 },
        ],
        speechElapsedMs: 600,
        onSeekSec: () => {},
        onCancelSpeech: () => {},
      }),
    );
    expect(speechHtml).toContain('data-lane-mode="speech"');
    expect(speechHtml).toContain('lane-crossfade-in');
    expect(speechHtml).toContain('Easing into the late shift.');
    expect(speechHtml).not.toContain('Lyric line alpha');

    const lyricsHtml = renderToStaticMarkup(
      React.createElement(LyricSpeechLane, {
        lyrics: sampleLyrics,
        currentTimeSec: 2,
        isPlaying: true,
        isSpeaking: false,
        hostDisplayName: 'Azelma',
        speechKind: null,
        speechCues: [{ text: 'Easing into the late shift.', startMs: 0, endMs: 1800 }],
        speechElapsedMs: null,
        onSeekSec: () => {},
        onCancelSpeech: () => {},
      }),
    );
    expect(lyricsHtml).toContain('data-lane-mode="lyrics"');
    expect(lyricsHtml).toContain('lane-crossfade-in');
    expect(lyricsHtml).toContain('Lyric line alpha');
    expect(lyricsHtml).not.toContain('Easing into the late shift.');
  });
});

describe('Startup 5-Block Pulsing-Orb Splash State Machine & Window Morph', () => {
  it('advances splash -> morphing -> ready across 1..5 progress events and supports Enter Now after block 1', () => {
    let state = createInitialSplashState(true, { targetBlocks: SPLASH_TARGET_BLOCKS });
    expect(state.phase).toBe('splash');
    expect(state.readyCount).toBe(0);
    expect(state.canEnterNow).toBe(false);
    expect(computeSplashProgressPercent(0, 5)).toBe(6);

    // Enter Now is ignored before Block 1 completes
    state = reduceSplashState(state, { type: 'ENTER_NOW' });
    expect(state.phase).toBe('splash');

    // Progress blocks 1..5
    const vibes = [
      'Velvet Nocturne',
      'Analog Drift',
      'Deep Horizon',
      'Solar Echoes',
      'Late Studio Pulse',
    ];
    for (let i = 0; i < 4; i++) {
      state = reduceSplashState(state, {
        type: 'BANK_PROGRESS',
        event: {
          requestId: 'splash-1',
          phase: 'generating',
          blockIndex: i + 1,
          totalBlocks: 5,
          readyCount: i + 1,
          blockVibe: vibes[i],
          sampleArtists: ['Artist A'],
          message: `Curated "${vibes[i]}" (${i + 1}/5)`,
        },
      });
      expect(state.phase).toBe('splash');
      expect(state.readyCount).toBe(i + 1);
      expect(state.canEnterNow).toBe(true);
      expect(state.vibes).toHaveLength(i + 1);
    }

    // Block 5 locks in -> transitions automatically to morphing
    state = reduceSplashState(state, {
      type: 'BANK_PROGRESS',
      event: {
        requestId: 'splash-1',
        phase: 'generating',
        blockIndex: 5,
        totalBlocks: 5,
        readyCount: 5,
        blockVibe: vibes[4],
        sampleArtists: ['Artist B'],
        message: `Curated "${vibes[4]}" (5/5)`,
      },
    });
    expect(state.phase).toBe('morphing');
    expect(state.readyCount).toBe(5);
    expect(state.vibes).toEqual(vibes);
    expect(computeSplashProgressPercent(5, 5)).toBe(100);

    // Morph finishes -> ready
    state = reduceSplashState(state, { type: 'MORPH_COMPLETE' });
    expect(state.phase).toBe('ready');

    // Separate flow: Enter Now early-exit right after Block 1
    let early = createInitialSplashState(true);
    early = reduceSplashState(early, {
      type: 'BANK_PROGRESS',
      event: {
        requestId: 'splash-2',
        phase: 'generating',
        blockIndex: 1,
        totalBlocks: 5,
        readyCount: 1,
        blockVibe: 'Warm Midnight Groove',
        sampleArtists: [],
        message: 'Curated "Warm Midnight Groove" (1/5)',
      },
    });
    expect(early.canEnterNow).toBe(true);
    early = reduceSplashState(early, { type: 'ENTER_NOW' });
    expect(early.phase).toBe('morphing');
    expect(early.earlyExitTriggered).toBe(true);
    early = reduceSplashState(early, { type: 'MORPH_COMPLETE' });
    expect(early.phase).toBe('ready');
  });

  it('auto-advances gracefully when no GGUF model is installed or library has too few tracks', () => {
    let noModel = createInitialSplashState(true, { modelInstalled: false });
    expect(noModel.phase).toBe('splash');
    noModel = reduceSplashState(noModel, { type: 'NO_MODEL_FALLBACK', readyCount: 5 });
    expect(noModel.phase).toBe('morphing');
    expect(noModel.fallbackAutoAdvanced).toBe(true);
    noModel = reduceSplashState(noModel, { type: 'MORPH_COMPLETE' });
    expect(noModel.phase).toBe('ready');

    let fewTracks = createInitialSplashState(true);
    fewTracks = reduceSplashState(fewTracks, { type: 'INSUFFICIENT_TRACKS' });
    expect(fewTracks.phase).toBe('morphing');
    expect(fewTracks.fallbackAutoAdvanced).toBe(true);

    // Disabled splash starts immediately in ready
    expect(createInitialSplashState(false).phase).toBe('ready');
  });

  it('centers 420x460 splash bounds on active display, eases morph bounds cubic-out, and replaces stale bank on startup', async () => {
    const primary = { x: 0, y: 0, width: 1920, height: 1040 };
    const secondary = { x: 1920, y: 0, width: 1440, height: 900 };
    const savedFull = { x: 2040, y: 60, width: 1200, height: 780, isMaximized: false };

    const splashRect = computeCenteredSplashBounds(savedFull, [primary, secondary]);
    expect(splashRect.width).toBe(SPLASH_WINDOW_WIDTH);
    expect(splashRect.height).toBe(SPLASH_WINDOW_HEIGHT);
    expect(splashRect.x).toBe(1920 + Math.round((1440 - 420) / 2));
    expect(splashRect.y).toBe(Math.round((900 - 460) / 2));

    const mid = interpolateWindowBounds(splashRect, savedFull, 0.5);
    // Cubic-out at t=0.5 is 0.875 (snappy expansion)
    expect(mid.width).toBeGreaterThan(1050);
    expect(mid.width).toBeLessThan(savedFull.width);
    const end = interpolateWindowBounds(splashRect, savedFull, 1);
    expect(end).toEqual({
      x: savedFull.x,
      y: savedFull.y,
      width: savedFull.width,
      height: savedFull.height,
    });

    // Verify DirectorManager.generateBlockBank({ targetCount: 5, replaceExisting: true }) refreshes stale ready blocks
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfm-splash-bank-'));
    tempDirs.push(tmp);
    const musicRoot = path.join(tmp, 'SFM');
    fs.mkdirSync(musicRoot, { recursive: true });
    const db = new LibraryDatabase(path.join(tmp, 'library.sqlite'), path.join(tmp, 'art'));
    const { roots } = db.addApprovedRoots([musicRoot]);
    const now = new Date().toISOString();
    db.upsertTracksBatch(
      Array.from({ length: 15 }, (_, idx) => ({
        rootId: roots[0].id,
        relativePath: `Song_${idx + 1}.flac`,
        fileSize: 1000 + idx,
        mtimeMs: 1000,
        durationMs: 180_000,
        embeddedTitle: `Song ${idx + 1}`,
        embeddedArtist: `Artist ${(idx % 5) + 1}`,
        embeddedAlbum: `Album ${Math.floor(idx / 3) + 1}`,
        embeddedGenre: 'Ambient',
        embeddedYear: 2024,
        artworkHash: null,
        lyricsRelativePath: null,
        availabilityStatus: 'available' as const,
        lastIndexedAt: now,
      })),
    );

    const mgr = new DirectorManager({
      db,
      modelsDir: path.join(tmp, 'models'),
      workerScriptPath: path.join(tmp, 'worker.mjs'),
    });

    // Seed an old stale ready block first
    db.insertCuratedBlock({
      blockVibe: 'Stale Yesterday Mix',
      curatorNote: null,
      tracks: [
        { id: 1, outro_bridge: null },
        { id: 2, outro_bridge: null },
        { id: 3, outro_bridge: null },
      ],
      introScript: ['Stale intro line here.'],
      libraryRevision: db.getLibraryRevision(),
      status: 'ready',
    });

    const summary = await mgr.generateBlockBank({
      requestId: 'splash-refresh-5',
      targetCount: 5,
      replaceExisting: true,
    });
    expect(summary.readyCount).toBe(5);
    expect(summary.blocks.some((b) => b.blockVibe === 'Stale Yesterday Mix')).toBe(false);

    db.close();
  });
});
