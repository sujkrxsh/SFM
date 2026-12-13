import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LibraryDatabase } from '../src/main/db/database';
import {
  BumperCache,
  computeBumperCacheKey,
  GENERAL_SHIFT_BUMPERS,
} from '../src/main/tts/bumperCache';
import { isValidAvatarPng, VoiceAvatarCache } from '../src/main/tts/voiceAvatarCache';
import {
  DEFAULT_USER_PREFERENCES,
  loadUserPreferences,
  saveUserPreferences,
} from '../src/main/windows/windowState';
import {
  applyStudioMicWarmth,
  createStudioMicChain,
  STUDIO_MIC_DEFAULTS,
  type AudioParamLike,
  type BiquadFilterLike,
  type DynamicsCompressorLike,
  type StudioMicAudioContextLike,
} from '../src/renderer/audio/voiceBus';
import { VoiceProfileIdSchema } from '../src/shared/ipc';
import type { TtsBinaryPayload } from '../src/shared/ttsFrame';
import {
  filterVoiceProfiles,
  getSafeVoiceAvatarId,
  isAllowedVoiceProfileId,
  normalizeVoiceId,
  VOICE_PROFILE_IDS,
  VOICE_PROFILES,
} from '../src/shared/voices';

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

function makeFakePayload(requestId: string, text: string): TtsBinaryPayload {
  const wav = new Uint8Array(64);
  wav[0] = 82;
  wav[1] = 73;
  wav[2] = 70;
  wav[3] = 70;
  return {
    meta: {
      requestId,
      sampleRate: 24000,
      channels: 1,
      sampleFormat: 'pcm16',
      durationMs: 1400,
      cues: [{ text, startMs: 0, endMs: 1400 }],
    },
    wavBytes: wav,
  };
}

function makeParam(initial = 0): AudioParamLike {
  const p: AudioParamLike = {
    value: initial,
    cancelScheduledValues: () => {},
    setValueAtTime: (v: number) => {
      p.value = v;
    },
    linearRampToValueAtTime: (v: number) => {
      p.value = v;
    },
  };
  return p;
}

describe('Curated 22-Voice Female & Male Allowlist & Glass Avatars (voices.ts)', () => {
  it('enforces the exact 22-voice female (12) + male (10) roster, filters cleanly, and rejects unlisted/traversal IDs', () => {
    expect(VOICE_PROFILE_IDS.length).toBe(22);
    expect(VOICE_PROFILES.length).toBe(22);

    const female = filterVoiceProfiles('female');
    const male = filterVoiceProfiles('male');
    const all = filterVoiceProfiles('all');

    expect(female.length).toBe(12);
    expect(male.length).toBe(10);
    expect(all.length).toBe(22);

    // Verify all 12 beta female voices & 10 curated male voices exist
    const ids = new Set(VOICE_PROFILE_IDS);
    for (const expectedFemale of [
      'pocket:azelma',
      'pocket:alba',
      'pocket:fantine',
      'pocket:cosette',
      'pocket:eponine',
      'kokoro:velvet_blend',
      'kokoro:af_nicole',
      'kokoro:af_heart',
      'kokoro:af_bella',
      'kokoro:af_sky',
      'kokoro:bf_emma',
      'kokoro:bf_isabella',
    ]) {
      expect(ids.has(expectedFemale as (typeof VOICE_PROFILE_IDS)[number])).toBe(true);
    }

    for (const expectedMale of [
      'pocket:marius',
      'pocket:javert',
      'pocket:jean',
      'kokoro:midnight_blend',
      'kokoro:am_michael',
      'kokoro:am_onyx',
      'kokoro:am_fenrir',
      'kokoro:am_echo',
      'kokoro:bm_george',
      'kokoro:bm_daniel',
    ]) {
      expect(ids.has(expectedMale as (typeof VOICE_PROFILE_IDS)[number])).toBe(true);
    }

    // Distinct palettes and valid local avatar URLs for every voice
    const paletteSignatures = new Set(VOICE_PROFILES.map((v) => v.orbPalette.join(',')));
    expect(paletteSignatures.size).toBe(22);

    for (const profile of VOICE_PROFILES) {
      expect(isAllowedVoiceProfileId(profile.id)).toBe(true);
      expect(normalizeVoiceId(profile.id)).toBe(profile.id);
      expect(VoiceProfileIdSchema.safeParse(profile.id).success).toBe(true);
      expect(getSafeVoiceAvatarId(profile.id)).toMatch(/^[a-z0-9_-]+$/);
      expect(profile.avatarUrl).toMatch(/^sfm-media:\/\/voice-avatar\/[a-z0-9_-]+$/);
    }

    // Generate all 22 local frosted-glass PNG emblems offline (0 network calls)
    const avatarDir = makeTempDir('sfm-22-avatars-');
    const avatarCache = new VoiceAvatarCache(avatarDir);
    const pngPaths = avatarCache.ensureAllPresetAvatars();
    expect(pngPaths.length).toBe(22);
    for (const pngPath of pngPaths) {
      expect(fs.existsSync(pngPath)).toBe(true);
      expect(isValidAvatarPng(fs.readFileSync(pngPath))).toBe(true);
    }

    // Reject unlisted, arbitrary, and path-traversal IDs
    const badInputs = [
      'pocket:custom-unlisted',
      'kokoro:af_unlisted',
      '../evil.wav',
      'C:\\Windows\\System32\\cmd.exe',
      'pocket:../bad',
      '',
      null,
      123,
    ];
    for (const bad of badInputs) {
      expect(isAllowedVoiceProfileId(bad)).toBe(false);
      expect(normalizeVoiceId(bad)).toBeNull();
      expect(VoiceProfileIdSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('Per-Voice BumperCache Isolation Across Female & Male Hosts (bumperCache.ts)', () => {
  it('isolates disk hashes across female/male presets (including velvet_blend & midnight_blend) and never returns stale bumpers', async () => {
    const dir = makeTempDir('sfm-multivoice-bumpers-');
    const line = GENERAL_SHIFT_BUMPERS[0];

    const kAzelmaCalm = computeBumperCacheKey(line, 'sha-1', 0.66, 'pocket:azelma', 'pocket-v1', 'temp=0.66');
    const kMariusCalm = computeBumperCacheKey(line, 'sha-1', 0.66, 'pocket:marius', 'pocket-v1', 'temp=0.66');
    const kAzelmaExp = computeBumperCacheKey(line, 'sha-1', 0.78, 'pocket:azelma', 'pocket-v1', 'temp=0.78');
    const kVelvet = computeBumperCacheKey(line, 'sha-kokoro', 0.66, 'kokoro:velvet_blend', 'kokoro-onnx-v1.0', 'speed=0.91');
    const kMidnight = computeBumperCacheKey(line, 'sha-kokoro', 0.66, 'kokoro:midnight_blend', 'kokoro-onnx-v1.0', 'speed=0.91');
    const kSha2 = computeBumperCacheKey(line, 'sha-2', 0.66, 'pocket:azelma', 'pocket-v1', 'temp=0.66');

    expect(new Set([kAzelmaCalm, kMariusCalm, kAzelmaExp, kVelvet, kMidnight, kSha2]).size).toBe(6);

    const cache = new BumperCache({
      bumpersDir: path.join(dir, 'bumpers'),
      idleGapMs: 1,
      resumeDelayMs: 5,
      adapter: {
        isReady: () => true,
        synthesizeBackground: async (reqId, phrases) => ({
          cancelled: false,
          payload: makeFakePayload(reqId, phrases[0]),
        }),
        cancelBackground: async () => true,
      },
    });

    cache.startBackgroundPrecompile({
      voiceProfileId: 'kokoro:velvet_blend',
      engineVersion: 'kokoro-onnx-v1.0',
      voiceSha256: 'sha-kokoro',
      paceParam: 'speed=0.91',
    });

    const deadline = Date.now() + 2500;
    while (cache.getCachedCount('sha-kokoro').general < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(cache.getShiftBumper('general')).not.toBeNull();

    // Switch active host from female Velvet to male Midnight -> must NEVER play Velvet's cached bumper!
    cache.setVoiceContext({
      voiceProfileId: 'kokoro:midnight_blend',
      engineVersion: 'kokoro-onnx-v1.0',
      voiceSha256: 'sha-kokoro',
      paceParam: 'speed=0.91',
    });
    expect(cache.getShiftBumper('general')).toBeNull();
    await cache.stop();
  });
});

describe('SQLite Voice & Studio Mic Preferences Persistence', () => {
  it('defaults to null voice / relaxed / studioMicWarmth=true and persists curated female/male selections', () => {
    const dir = makeTempDir('sfm-voice-prefs-');
    const db = new LibraryDatabase(path.join(dir, 'sfm.sqlite'), path.join(dir, 'art'));
    try {
      const initial = loadUserPreferences(db);
      expect(initial.selectedVoiceId).toBeNull();
      expect(initial.ttsPace).toBe('relaxed');
      expect(initial.studioMicWarmth).toBe(true);
      expect(initial).toEqual(DEFAULT_USER_PREFERENCES);

      saveUserPreferences(db, {
        selectedVoiceId: 'kokoro:midnight_blend',
        ttsPace: 'normal',
        studioMicWarmth: false,
      });

      const reloaded = loadUserPreferences(db);
      expect(reloaded.selectedVoiceId).toBe('kokoro:midnight_blend');
      expect(reloaded.ttsPace).toBe('normal');
      expect(reloaded.studioMicWarmth).toBe(false);

      // Unlisted or traversal voice value in DB falls back safely to null
      db.setAppState('user_preferences', JSON.stringify({ selectedVoiceId: 'pocket:unlisted_hack' }));
      expect(loadUserPreferences(db).selectedVoiceId).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe('Warm Studio Mic Web Audio Mastering Chain (voiceBus.ts)', () => {
  it('wires lowshelf (+2 dB @ 180 Hz), sibilance dip (-2.5 dB @ 5500 Hz Q=1.4), 11500 Hz lowpass, and compressor in series and bypasses cleanly', () => {
    const connections: Array<[unknown, unknown]> = [];
    const ctx: StudioMicAudioContextLike = {
      currentTime: 10.0,
      createBiquadFilter: () => {
        const node: BiquadFilterLike = {
          type: 'lowpass',
          frequency: makeParam(1000),
          Q: makeParam(1),
          gain: makeParam(0),
          connect: (dest: unknown) => {
            connections.push([node, dest]);
            return dest;
          },
        };
        return node;
      },
      createDynamicsCompressor: () => {
        const node: DynamicsCompressorLike = {
          threshold: makeParam(-24),
          knee: makeParam(30),
          ratio: makeParam(12),
          attack: makeParam(0.003),
          release: makeParam(0.25),
          connect: (dest: unknown) => {
            connections.push([node, dest]);
            return dest;
          },
        };
        return node;
      },
    };

    const chain = createStudioMicChain(ctx, true);

    expect(chain.input).toBe(chain.lowShelf);
    expect(chain.output).toBe(chain.presenceComp);
    expect(connections).toEqual([
      [chain.lowShelf, chain.sibilanceDip],
      [chain.sibilanceDip, chain.airRollOff],
      [chain.airRollOff, chain.presenceComp],
    ]);

    expect(chain.lowShelf.type).toBe('lowshelf');
    expect(chain.lowShelf.frequency?.value).toBe(STUDIO_MIC_DEFAULTS.LOW_SHELF_HZ);
    expect(chain.lowShelf.gain.value).toBe(STUDIO_MIC_DEFAULTS.LOW_SHELF_DB);

    expect(chain.sibilanceDip.type).toBe('peaking');
    expect(chain.sibilanceDip.frequency?.value).toBe(STUDIO_MIC_DEFAULTS.SIBILANCE_HZ);
    expect(chain.sibilanceDip.Q?.value).toBe(STUDIO_MIC_DEFAULTS.SIBILANCE_Q);
    expect(chain.sibilanceDip.gain.value).toBe(STUDIO_MIC_DEFAULTS.SIBILANCE_DB);

    expect(chain.airRollOff.type).toBe('lowpass');
    expect(chain.airRollOff.frequency?.value).toBe(STUDIO_MIC_DEFAULTS.AIR_LOWPASS_HZ);

    expect(chain.presenceComp.threshold.value).toBe(STUDIO_MIC_DEFAULTS.COMP_THRESHOLD_DB);
    expect(chain.presenceComp.ratio.value).toBe(STUDIO_MIC_DEFAULTS.COMP_RATIO);
    expect(chain.presenceComp.attack.value).toBe(STUDIO_MIC_DEFAULTS.COMP_ATTACK_SEC);
    expect(chain.presenceComp.release.value).toBe(STUDIO_MIC_DEFAULTS.COMP_RELEASE_SEC);

    applyStudioMicWarmth(chain, false, 12.0);
    expect(chain.lowShelf.gain.value).toBe(0.0);
    expect(chain.sibilanceDip.gain.value).toBe(0.0);
    expect(chain.airRollOff.frequency?.value).toBe(STUDIO_MIC_DEFAULTS.BYPASS_LOWPASS_HZ);
    expect(chain.presenceComp.threshold.value).toBe(0.0);
    expect(chain.presenceComp.ratio.value).toBe(1.0);
  });
});
