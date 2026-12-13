import { describe, expect, it } from 'vitest';
import {
  BroadcastDirector,
  type BroadcastAudioAdapter,
} from '../src/renderer/audio/broadcastDirector';
import type { DirectorPlanResult } from '../src/shared/director';
import type { TtsBinaryPayload } from '../src/shared/ttsFrame';
import type { TrackRecord } from '../src/shared/types';

function makeTrack(id: number): TrackRecord {
  return {
    id,
    rootId: 1,
    relativePath: `t${id}.mp3`,
    fileSize: 1000,
    mtimeMs: 1000,
    durationMs: 180000,
    embeddedTitle: `Track ${id}`,
    embeddedArtist: `Artist ${id}`,
    embeddedAlbum: 'Album',
    embeddedGenre: 'Synthwave',
    embeddedYear: 2020,
    displayTitle: `Track ${id}`,
    displayArtist: `Artist ${id}`,
    displayAlbum: 'Album',
    titleIsFallback: false,
    artworkHash: null,
    lyricsRelativePath: null,
    availabilityStatus: 'available',
    lastIndexedAt: '2026-12-07T00:00:00Z',
    audioUrl: `sfm-media://track/${id}`,
    artworkUrl: null,
  };
}

function makeFakeVoice(requestId: string): TtsBinaryPayload {
  return {
    meta: {
      requestId,
      sampleRate: 24000,
      channels: 1,
      sampleFormat: 'pcm_s16le',
      durationMs: 1000,
      cues: [{ startMs: 0, endMs: 1000, text: 'Midnight transition.' }],
    },
    wavBytes: new Uint8Array(64),
  };
}

describe('BroadcastDirector — seed choreography, transition speech, lookahead & DJ shift', () => {
  it('starts seed immediately, plans in background, speaks on Track 0->1 transition, and triggers lookahead on last track', async () => {
    const events: string[] = [];
    let requestIdCounter = 0;
    let queue: TrackRecord[] = [];
    let vibeLabel = 'Initial';
    let currentTrack: TrackRecord | null = null;

    const audio: BroadcastAudioAdapter = {
      async playSeed(track) {
        events.push(`playSeed:${track.id}`);
        currentTrack = track;
        queue = [track];
      },
      applyPlannedUpcoming(vibe, tracks, append) {
        vibeLabel = vibe;
        events.push(`applyUpcoming:${append ? 'append' : 'replace'}:${tracks.map((t) => t.id).join(',')}`);
        queue = append ? [...queue, ...tracks] : [queue[0], ...tracks];
      },
      fadeOutForDjShift() {
        requestIdCounter += 1;
        events.push(`fadeOutShift:${requestIdCounter}`);
        return requestIdCounter;
      },
      async startPlannedShiftBlock(vibe, tracks) {
        vibeLabel = vibe;
        queue = tracks;
        currentTrack = tracks[0] ?? null;
        events.push(`startShiftBlock:${tracks.map((t) => t.id).join(',')}`);
      },
      setBroadcastPlanning() {
        requestIdCounter += 1;
        return requestIdCounter;
      },
      markBroadcastIdle() {},
      async playPreparedVoice(_reqNum, payload) {
        events.push(`playVoice:${payload.meta.requestId}`);
        return { ok: true, sampleRate: 24000 };
      },
      getCurrentTrack: () => currentTrack,
      getSnapshot: () => ({
        vibeLabel,
        moodPrompt: '',
        queue,
        queueIndex: 0,
        broadcast: { requestId: requestIdCounter },
      }),
    };

    const t1 = makeTrack(1);
    const t2 = makeTrack(2);
    const t3 = makeTrack(3);
    const t4 = makeTrack(4);
    const t5 = makeTrack(5);
    const t6 = makeTrack(6);
    const t7 = makeTrack(7);

    const planModes: string[] = [];
    const cancelledPlans: string[] = [];
    const cancelledTts: string[] = [];

    const director = new BroadcastDirector({
      audio,
      getLibraryRevision: () => 2,
      isVoiceReady: () => true,
      async planBlock(payload) {
        planModes.push(payload.mode);
        const tracks =
          payload.mode === 'continue'
            ? [
                { track: t5, outroBridge: null },
                { track: t6, outroBridge: null },
                { track: t7, outroBridge: null },
              ]
            : [
                { track: t2, outroBridge: null },
                { track: t3, outroBridge: null },
                { track: t4, outroBridge: null },
              ];
        const plan: DirectorPlanResult = {
          requestId: payload.requestId,
          libraryRevision: 2,
          mode: payload.mode,
          source: 'llm',
          fallbackReason: null,
          blockVibe: payload.moodPrompt || 'Midnight Glow',
          introScript: ['Into the late-night pulse.'],
          tracks,
          annotationsPersisted: 0,
          planMs: 120,
          gpuBackend: 'vulkan',
        };
        return { ok: true, data: plan };
      },
      async cancelPlan(id) {
        if (id) cancelledPlans.push(id);
      },
      async synthesizeTts(reqId) {
        return { ok: true, data: { cancelled: false, payload: makeFakeVoice(reqId) } };
      },
      async cancelTts(id) {
        cancelledTts.push(id);
      },
    });

    // 1. Start from seed -> seed plays FIRST, then plan populates [2,3,4]
    await director.startFromSeed(t1);
    expect(events[0]).toBe('playSeed:1');
    expect(events[1]).toBe('applyUpcoming:replace:2,3,4');

    // 2. Track 0 -> Track 1 transition fires pre-rendered intro speech
    await director.handleTrackTransition({
      outgoingTrack: t1,
      incomingTrack: t2,
      queueIndex: 1,
      queueLength: 4,
    });
    expect(events.some((e) => e.startsWith('playVoice:tts-intro-'))).toBe(true);

    // 3. Entering final track of block triggers automatic lookahead continuation
    await director.handleTrackTransition({
      outgoingTrack: t3,
      incomingTrack: t4,
      queueIndex: 3,
      queueLength: 4,
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(planModes).toContain('continue');
    expect(events).toContain('applyUpcoming:append:5,6,7');

    // 4. DJ shift interrupt with mood steering fades out, shifts block, and speaks fresh intro
    await director.triggerShift('warm analog rain');
    expect(planModes).toContain('shift');
    expect(events.some((e) => e.startsWith('fadeOutShift:'))).toBe(true);
    expect(events.some((e) => e.startsWith('startShiftBlock:'))).toBe(true);
    expect(events.some((e) => e.startsWith('playVoice:tts-shift-'))).toBe(true);
    expect(vibeLabel).toBe('warm analog rain');
  });
});
