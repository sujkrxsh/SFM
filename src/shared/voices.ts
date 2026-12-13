export type VoiceEngineKind = 'pocket' | 'kokoro';
export type VoiceGender = 'female' | 'male';
export type VoiceGenderFilter = 'all' | VoiceGender | 'custom';
export type TtsPaceMode = 'relaxed' | 'normal';

export const DEFAULT_TTS_PACE: TtsPaceMode = 'relaxed';
export const DEFAULT_HOST_DISPLAY_NAME = 'SFM Host';

export const VOICE_PROFILE_IDS = [
  // Female — Pocket TTS (5)
  'pocket:azelma',
  'pocket:alba',
  'pocket:fantine',
  'pocket:cosette',
  'pocket:eponine',
  // Female — Kokoro-82M ONNX (7)
  'kokoro:velvet_blend',
  'kokoro:af_nicole',
  'kokoro:af_heart',
  'kokoro:af_bella',
  'kokoro:af_sky',
  'kokoro:bf_emma',
  'kokoro:bf_isabella',
  // Male — Pocket TTS (3)
  'pocket:marius',
  'pocket:javert',
  'pocket:jean',
  // Male — Kokoro-82M ONNX (7)
  'kokoro:midnight_blend',
  'kokoro:am_michael',
  'kokoro:am_onyx',
  'kokoro:am_fenrir',
  'kokoro:am_echo',
  'kokoro:bm_george',
  'kokoro:bm_daniel',
] as const;

export type VoiceProfileId = (typeof VOICE_PROFILE_IDS)[number];
export type CustomVoiceId = `custom:${string}`;
export type AnyVoiceId = VoiceProfileId | CustomVoiceId;

export const CUSTOM_VOICE_ID_REGEX = /^custom:[a-z0-9][a-z0-9_-]{0,63}$/;

export interface CustomVoiceProfile {
  readonly id: CustomVoiceId;
  readonly displayName: string;
  readonly engine: VoiceEngineKind;
  readonly format: 'wav' | 'safetensors' | 'kokoro_pack';
  readonly relativePrimaryPath: string;
  readonly relativeSecondaryPath?: string | null;
  readonly kokoroSpeakerKey?: string | null;
  readonly sha256: string;
  readonly bytes: number;
  readonly orbPalette: readonly [string, string, string];
  readonly avatarUrl: string;
  readonly createdAt: string;
}

export interface VoiceDownloadProgress {
  readonly voiceId: VoiceProfileId;
  readonly filename: string;
  readonly receivedBytes: number;
  readonly totalBytes: number;
  readonly percent: number;
  readonly phase: 'downloading' | 'verifying';
}

export const KOKORO_UPSTREAM_BASE_URL =
  'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0';

export const KOKORO_UPSTREAM_ASSETS = {
  onnx: {
    filename: 'kokoro-v1.0.onnx',
    url: `${KOKORO_UPSTREAM_BASE_URL}/kokoro-v1.0.onnx`,
    minBytes: 1_000_000,
  },
  voices: {
    filename: 'voices-v1.0.bin',
    url: `${KOKORO_UPSTREAM_BASE_URL}/voices-v1.0.bin`,
    minBytes: 100_000,
  },
} as const;

export const POCKET_EMBEDDINGS_UPSTREAM_BASE_URL =
  'https://huggingface.co/kyutai/pocket-tts-without-voice-cloning/resolve/a7056f505a4a8ca72d8b5fb1440071d6f1a35739/languages/en/embeddings';

export const POCKET_VOICES_UPSTREAM_BASE_URL =
  'https://huggingface.co/kyutai/tts-voices/resolve/main';

export const POCKET_PRESET_UPSTREAM_WAV_PATHS: Readonly<Record<string, string>> = {
  azelma: 'vctk/p303_023_enhanced.wav',
  alba: 'alba-mackenna/casual.wav',
  fantine: 'vctk/p244_023_enhanced.wav',
  cosette: 'expresso/ex04-ex02_confused_001_channel1_499s.wav',
  eponine: 'vctk/p262_023_enhanced.wav',
  marius: 'voice-donations/Selfie.wav',
  javert: 'voice-donations/Butter.wav',
  jean: 'ears/p010/freeform_speech_01_enhanced.wav',
};

export function getPocketPresetUpstreamUrl(presetKey: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(POCKET_PRESET_UPSTREAM_WAV_PATHS, presetKey)) {
    return null;
  }
  return `${POCKET_EMBEDDINGS_UPSTREAM_BASE_URL}/${presetKey}.safetensors`;
}

export function getPocketPresetSourceWavUrl(presetKey: string): string | null {
  const rel = POCKET_PRESET_UPSTREAM_WAV_PATHS[presetKey];
  return rel ? `${POCKET_VOICES_UPSTREAM_BASE_URL}/${rel}` : null;
}

export const DEFAULT_VOICE_PROFILE_ID: VoiceProfileId = 'pocket:azelma';

export interface VoiceProfileDefinition {
  readonly id: VoiceProfileId;
  readonly displayName: string;
  readonly gender: VoiceGender;
  readonly engine: VoiceEngineKind;
  readonly presetKey: string;
  readonly tagline: string;
  readonly orbPalette: readonly [string, string, string];
  readonly avatarSeed: string;
  readonly avatarUrl: string;
  readonly sampleRate: 24000;
  readonly defaultSpeed?: number;
}

export interface VoicePresetAvailability {
  readonly id: VoiceProfileId;
  readonly provisioned: boolean;
  readonly available: boolean;
  readonly sha256: string | null;
}

/**
 * Converts a voice or model ID into a safe single-segment filename token
 * for `sfm-media://voice-avatar/<safeId>` and `sfm-media://profile-avatar/<safeId>`.
 */
export function getSafeVoiceAvatarId(voiceId: string): string {
  const cleaned = voiceId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned || 'default_host';
}

export function isValidSafeAvatarId(safeId: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(safeId);
}

export function buildVoiceAvatarUrl(voiceId: string): string {
  return `sfm-media://voice-avatar/${getSafeVoiceAvatarId(voiceId)}`;
}

export function buildProfileAvatarUrl(profileId: string): string {
  return `sfm-media://profile-avatar/${getSafeVoiceAvatarId(profileId)}`;
}

interface RawVoiceProfileSpec {
  id: VoiceProfileId;
  displayName: string;
  gender: VoiceGender;
  engine: VoiceEngineKind;
  presetKey: string;
  tagline: string;
  orbPalette: readonly [string, string, string];
  avatarSeed: string;
  defaultSpeed?: number;
}

const RAW_VOICE_SPECS: readonly RawVoiceProfileSpec[] = [
  // --- Female Voices (12 — all beta voices restored) ---
  {
    id: 'pocket:azelma',
    displayName: 'Azelma',
    gender: 'female',
    engine: 'pocket',
    presetKey: 'azelma',
    tagline: 'Classic late-night host',
    orbPalette: ['#f3c6ff', '#8b74f7', '#5ec8ff'],
    avatarSeed: 'azelma-midnight-prism',
  },
  {
    id: 'pocket:alba',
    displayName: 'Alba',
    gender: 'female',
    engine: 'pocket',
    presetKey: 'alba',
    tagline: 'Warm & calm',
    orbPalette: ['#ffd8b4', '#e88b63', '#f2b886'],
    avatarSeed: 'alba-amber-silk',
  },
  {
    id: 'pocket:fantine',
    displayName: 'Fantine',
    gender: 'female',
    engine: 'pocket',
    presetKey: 'fantine',
    tagline: 'Soft & gentle',
    orbPalette: ['#fbcfe8', '#c084fc', '#93c5fd'],
    avatarSeed: 'fantine-rose-mist',
  },
  {
    id: 'pocket:cosette',
    displayName: 'Cosette',
    gender: 'female',
    engine: 'pocket',
    presetKey: 'cosette',
    tagline: 'Light & airy',
    orbPalette: ['#cffafe', '#67e8f9', '#818cf8'],
    avatarSeed: 'cosette-glass-breeze',
  },
  {
    id: 'pocket:eponine',
    displayName: 'Eponine',
    gender: 'female',
    engine: 'pocket',
    presetKey: 'eponine',
    tagline: 'Smooth & grounded',
    orbPalette: ['#fde68a', '#d97757', '#a78bfa'],
    avatarSeed: 'eponine-velvet-earth',
  },
  {
    id: 'kokoro:velvet_blend',
    displayName: 'Velvet',
    gender: 'female',
    engine: 'kokoro',
    presetKey: 'velvet_blend',
    tagline: 'Warm midnight FM blend',
    orbPalette: ['#f5b7e8', '#9f5cf5', '#4c8ef7'],
    avatarSeed: 'velvet-midnight-blend',
    defaultSpeed: 0.91,
  },
  {
    id: 'kokoro:af_nicole',
    displayName: 'Nicole',
    gender: 'female',
    engine: 'kokoro',
    presetKey: 'af_nicole',
    tagline: 'Hushed, whisper-soft late-night',
    orbPalette: ['#d8b4fe', '#6d5bd0', '#38bdf8'],
    avatarSeed: 'nicole-hushed-indigo',
  },
  {
    id: 'kokoro:af_heart',
    displayName: 'Heart',
    gender: 'female',
    engine: 'kokoro',
    presetKey: 'af_heart',
    tagline: 'Warm & natural',
    orbPalette: ['#fecdd3', '#fb7185', '#f59e0b'],
    avatarSeed: 'heart-coral-glow',
  },
  {
    id: 'kokoro:af_bella',
    displayName: 'Bella',
    gender: 'female',
    engine: 'kokoro',
    presetKey: 'af_bella',
    tagline: 'Smooth velvet FM',
    orbPalette: ['#f9a8d4', '#a855f7', '#ec4899'],
    avatarSeed: 'bella-orchid-fm',
  },
  {
    id: 'kokoro:af_sky',
    displayName: 'Sky',
    gender: 'female',
    engine: 'kokoro',
    presetKey: 'af_sky',
    tagline: 'Soft & airy',
    orbPalette: ['#bae6fd', '#38bdf8', '#a5b4fc'],
    avatarSeed: 'sky-horizon-air',
  },
  {
    id: 'kokoro:bf_emma',
    displayName: 'Emma',
    gender: 'female',
    engine: 'kokoro',
    presetKey: 'bf_emma',
    tagline: 'Calm British host',
    orbPalette: ['#bbf7d0', '#34d399', '#60a5fa'],
    avatarSeed: 'emma-thames-jade',
  },
  {
    id: 'kokoro:bf_isabella',
    displayName: 'Isabella',
    gender: 'female',
    engine: 'kokoro',
    presetKey: 'bf_isabella',
    tagline: 'Mellow British host',
    orbPalette: ['#ddd6fe', '#8b5cf6', '#f472b6'],
    avatarSeed: 'isabella-violet-dusk',
  },

  // --- Male Voices (10 — curated calm FM roster) ---
  {
    id: 'pocket:marius',
    displayName: 'Marius',
    gender: 'male',
    engine: 'pocket',
    presetKey: 'marius',
    tagline: 'Warm & conversational',
    orbPalette: ['#fed7aa', '#ea7c49', '#60a5fa'],
    avatarSeed: 'marius-warm-copper',
  },
  {
    id: 'pocket:javert',
    displayName: 'Javert',
    gender: 'male',
    engine: 'pocket',
    presetKey: 'javert',
    tagline: 'Deep & steady',
    orbPalette: ['#93c5fd', '#3b5bdb', '#4f46e5'],
    avatarSeed: 'javert-cobalt-depth',
  },
  {
    id: 'pocket:jean',
    displayName: 'Jean',
    gender: 'male',
    engine: 'pocket',
    presetKey: 'jean',
    tagline: 'Grounded & mellow',
    orbPalette: ['#a7f3d0', '#10b981', '#3b82f6'],
    avatarSeed: 'jean-pine-horizon',
  },
  {
    id: 'kokoro:midnight_blend',
    displayName: 'Midnight',
    gender: 'male',
    engine: 'kokoro',
    presetKey: 'midnight_blend',
    tagline: 'Warm late-night male FM blend',
    orbPalette: ['#7dd3fc', '#3b82f6', '#7c3aed'],
    avatarSeed: 'midnight-male-blend',
    defaultSpeed: 0.91,
  },
  {
    id: 'kokoro:am_michael',
    displayName: 'Michael',
    gender: 'male',
    engine: 'kokoro',
    presetKey: 'am_michael',
    tagline: 'Classic late-night FM',
    orbPalette: ['#bfdbfe', '#2563eb', '#06b6d4'],
    avatarSeed: 'michael-classic-fm',
  },
  {
    id: 'kokoro:am_onyx',
    displayName: 'Onyx',
    gender: 'male',
    engine: 'kokoro',
    presetKey: 'am_onyx',
    tagline: 'Smooth & low-key',
    orbPalette: ['#c7d2fe', '#4338ca', '#1e293b'],
    avatarSeed: 'onyx-obsidian-silk',
  },
  {
    id: 'kokoro:am_fenrir',
    displayName: 'Fenrir',
    gender: 'male',
    engine: 'kokoro',
    presetKey: 'am_fenrir',
    tagline: 'Deep resonant baritone',
    orbPalette: ['#fca5a5', '#b45309', '#4f46e5'],
    avatarSeed: 'fenrir-ember-baritone',
  },
  {
    id: 'kokoro:am_echo',
    displayName: 'Echo',
    gender: 'male',
    engine: 'kokoro',
    presetKey: 'am_echo',
    tagline: 'Calm & minimal',
    orbPalette: ['#99f6e4', '#14b8a6', '#6366f1'],
    avatarSeed: 'echo-minimal-teal',
  },
  {
    id: 'kokoro:bm_george',
    displayName: 'George',
    gender: 'male',
    engine: 'kokoro',
    presetKey: 'bm_george',
    tagline: 'Composed British host',
    orbPalette: ['#fde68a', '#0f766e', '#38bdf8'],
    avatarSeed: 'george-london-brass',
  },
  {
    id: 'kokoro:bm_daniel',
    displayName: 'Daniel',
    gender: 'male',
    engine: 'kokoro',
    presetKey: 'bm_daniel',
    tagline: 'Mellow British host',
    orbPalette: ['#a5f3fc', '#0284c7', '#818cf8'],
    avatarSeed: 'daniel-mellow-slate',
  },
];

export const VOICE_PROFILES: readonly VoiceProfileDefinition[] = RAW_VOICE_SPECS.map((spec) => ({
  ...spec,
  avatarUrl: buildVoiceAvatarUrl(spec.id),
  sampleRate: 24000,
}));

export const VOICE_PROFILE_BY_ID: Readonly<Record<VoiceProfileId, VoiceProfileDefinition>> =
  Object.fromEntries(VOICE_PROFILES.map((p) => [p.id, p])) as Readonly<
    Record<VoiceProfileId, VoiceProfileDefinition>
  >;

const VOICE_PROFILE_ID_SET = new Set<string>(VOICE_PROFILE_IDS);
const VOICE_PROFILE_BY_SAFE_AVATAR_ID = new Map<string, VoiceProfileDefinition>(
  VOICE_PROFILES.map((p) => [getSafeVoiceAvatarId(p.id), p]),
);

export function isAllowedVoiceProfileId(raw: unknown): raw is VoiceProfileId {
  return typeof raw === 'string' && VOICE_PROFILE_ID_SET.has(raw);
}

export function isCustomVoiceId(raw: unknown): raw is CustomVoiceId {
  return typeof raw === 'string' && CUSTOM_VOICE_ID_REGEX.test(raw);
}

export function isAnyValidVoiceId(raw: unknown): raw is AnyVoiceId {
  return isAllowedVoiceProfileId(raw) || isCustomVoiceId(raw);
}

export function normalizeVoiceId(raw: unknown): AnyVoiceId | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (VOICE_PROFILE_ID_SET.has(trimmed)) return trimmed as VoiceProfileId;
  if (CUSTOM_VOICE_ID_REGEX.test(trimmed)) return trimmed as CustomVoiceId;
  return null;
}

export function getVoiceProfileById(
  voiceId: string | null | undefined,
): VoiceProfileDefinition | null {
  if (!voiceId || !isAllowedVoiceProfileId(voiceId)) return null;
  return VOICE_PROFILE_BY_ID[voiceId];
}

export function getVoiceProfileBySafeAvatarId(safeId: string): VoiceProfileDefinition | null {
  return VOICE_PROFILE_BY_SAFE_AVATAR_ID.get(safeId) ?? null;
}

export function filterVoiceProfiles(
  gender: VoiceGenderFilter = 'all',
  engine?: VoiceEngineKind,
): VoiceProfileDefinition[] {
  if (gender === 'custom') return [];
  return VOICE_PROFILES.filter((p) => {
    if (gender !== 'all' && p.gender !== gender) return false;
    if (engine && p.engine !== engine) return false;
    return true;
  });
}

/** Neutral frosted-glass palettes assigned deterministically to BYO LLM models. */
export const NEUTRAL_ORB_PALETTES: readonly (readonly [string, string, string])[] = [
  ['#a8d8ff', '#5b8ef4', '#56d8e8'],
  ['#b7f0d8', '#3fb89c', '#63c5e6'],
  ['#ffd7b5', '#e58e62', '#f2b880'],
  ['#d4c4ff', '#7b74e8', '#83d4f7'],
  ['#f7c6e0', '#c86fa4', '#8ea8f5'],
  ['#c9e8ff', '#4b98d8', '#8ae0d2'],
  ['#ffe0a3', '#d98c4e', '#e57ea6'],
  ['#aef2ea', '#4f9be8', '#9b82f3'],
];

export const DEFAULT_ORB_PALETTE: readonly [string, string, string] =
  VOICE_PROFILE_BY_ID[DEFAULT_VOICE_PROFILE_ID].orbPalette;

export function pickOrbPaletteForSeed(seed: string): readonly [string, string, string] {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = Math.abs(hash >>> 0) % NEUTRAL_ORB_PALETTES.length;
  return NEUTRAL_ORB_PALETTES[idx];
}

export function hexToRgbTuple(hex: string): [number, number, number] {
  const clean = hex.replace('#', '').trim();
  if (clean.length !== 6) return [175, 198, 255];
  const n = Number.parseInt(clean, 16);
  if (!Number.isFinite(n)) return [175, 198, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
