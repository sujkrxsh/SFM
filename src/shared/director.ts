import { z } from 'zod';
import type { InitErrorReport, ModelCopyProgress, TrackRecord } from './types';

export type DirectorWrapperKind = 'auto' | 'qwen35' | 'gemma4';
export type DirectorModelTier = 'compact' | 'standard' | 'large';
export type DirectorPlanMode = 'seed' | 'continue' | 'shift';
export type DirectorWorkerState = 'idle' | 'planning' | 'importing';
export type SessionTrackOutcome = 'completed' | 'skipped_early' | 'shifted_away';

export const CURATED_BANK_TARGET_COUNT = 5;

export type CuratedBlockStatus = 'ready' | 'active' | 'consumed';

export interface CuratedBlockRecord {
  id: number;
  blockVibe: string;
  curatorNote: string | null;
  tracks: Array<{
    track: TrackRecord;
    outroBridge: string[] | null;
  }>;
  introScript: string[];
  libraryRevision: number;
  status: CuratedBlockStatus;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface BlockBankSummary {
  readyCount: number;
  targetCount: number;
  libraryRevision: number;
  blocks: Array<{
    id: number;
    blockVibe: string;
    trackCount: number;
    status: CuratedBlockStatus;
    sampleArtists: string[];
  }>;
}

export interface BlockBankProgressEvent {
  requestId: string;
  phase: 'starting' | 'generating' | 'completed' | 'cancelled' | 'error';
  blockIndex: number;
  totalBlocks: number;
  readyCount: number;
  blockVibe: string | null;
  sampleArtists: string[];
  message: string | null;
}

export interface SessionTrackFeedback {
  trackId: number;
  title: string;
  artist: string;
  album: string;
  genre: string;
  outcome: SessionTrackOutcome;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Formats the listener's local day-of-week, time-of-day bucket, and 12-hour clock
 * (e.g. "Monday evening, 8:05 PM") so the radio host matches the actual local hour.
 */
export function formatLocalClockLabel(now: Date = new Date()): string {
  const day = WEEKDAYS[now.getDay()] ?? 'Today';
  const hour24 = now.getHours();
  const minute = now.getMinutes();
  const bucket =
    hour24 < 5
      ? 'late night'
      : hour24 < 8
        ? 'early morning'
        : hour24 < 11
          ? 'morning'
          : hour24 < 14
            ? 'midday'
            : hour24 < 17
              ? 'afternoon'
              : hour24 < 21
                ? 'evening'
                : 'night';
  const ampm = hour24 >= 12 ? 'PM' : 'AM';
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const minPad = String(minute).padStart(2, '0');
  return `${day} ${bucket}, ${hour12}:${minPad} ${ampm}`;
}

export interface InstalledLlmModel {
  id: string;
  displayName: string;
  filename: string;
  wrapper: DirectorWrapperKind;
  tier: DirectorModelTier;
  bytes: number;
  sha256: string;
  installedAt: string;
  orbPalette: readonly [string, string, string];
  avatarUrl: string;
}

export function inferLlmMetadata(
  filename: string,
  bytes: number,
): {
  displayName: string;
  wrapper: DirectorWrapperKind;
  tier: DirectorModelTier;
} {
  const lower = filename.toLowerCase();
  let wrapper: DirectorWrapperKind = 'auto';
  if (/gemma[-_.]?4/.test(lower)) {
    wrapper = 'gemma4';
  } else if (/qwen[-_.]?3\.?5/.test(lower)) {
    wrapper = 'qwen35';
  }

  const gb = bytes / (1024 * 1024 * 1024);
  let tier: DirectorModelTier = 'standard';
  if (gb < 2.2) tier = 'compact';
  else if (gb >= 6.0) tier = 'large';

  const displayName =
    filename
      .replace(/\.gguf$/i, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 64) || 'Local GGUF Model';

  return { displayName, wrapper, tier };
}

export interface DirectorStatus {
  activeModelId: string | null;
  installedModels: InstalledLlmModel[];
  modelsDir: string;
  modelReady: boolean;
  workerState: DirectorWorkerState;
  lastPlanMs: number | null;
  lastGpuBackend: string | null;
  lastFallbackReason: string | null;
  lastCuratorNote?: string | null;
  copyProgress: ModelCopyProgress | null;
  lastError: InitErrorReport | null;
  message: string | null;
}

export interface DirectorTrackPlanItem {
  id: number;
  outro_bridge: string[] | null;
}

export interface DirectorInferredTagItem {
  track_id: number;
  vibe?: string | null;
  energy?: string | null;
  era?: string | null;
}

export interface RawDirectorPlan {
  curator_note?: string;
  block_vibe: string;
  intro_script: string[];
  tracks: DirectorTrackPlanItem[];
  inferred_tags?: DirectorInferredTagItem[];
}

export interface DirectorPlanResult {
  requestId: string;
  libraryRevision: number;
  mode: DirectorPlanMode;
  source: 'llm' | 'fallback';
  fallbackReason: string | null;
  curatorNote?: string | null;
  blockVibe: string;
  introScript: string[];
  tracks: Array<{
    track: TrackRecord;
    outroBridge: string[] | null;
  }>;
  annotationsPersisted: number;
  planMs: number;
  gpuBackend: string | null;
  staleRejected?: boolean;
}

export const RawDirectorPlanSchema = z.object({
  curator_note: z.string().trim().min(1).max(200).optional(),
  block_vibe: z.string().trim().min(1).max(80),
  intro_script: z.array(z.string().trim().min(1).max(200)).min(1).max(3),
  tracks: z
    .array(
      z.object({
        id: z.number().int().positive(),
        outro_bridge: z.union([
          z.null(),
          z.array(z.string().trim().min(1).max(200)).min(1).max(2),
        ]),
      }),
    )
    .min(3)
    .max(10),
  inferred_tags: z
    .array(
      z.object({
        track_id: z.number().int().positive(),
        vibe: z.string().trim().max(80).nullable().optional(),
        energy: z.string().trim().max(40).nullable().optional(),
        era: z.string().trim().max(40).nullable().optional(),
      }),
    )
    .max(10)
    .optional(),
});

/**
 * Strips accidental markdown, emojis, and JSON punctuation bleed so spoken scripts are
 * clean and phonetic-friendly for local TTS—while preserving natural contractions
 * (`we're`, `ain't`, `'cause`), ellipses (`...`), and em-dashes (`—`).
 */
export function sanitizeSpokenPhrase(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F-\u009F\uFFFD]/g, ' ')
    .replace(/[_|/\[\]{}\\]+/g, ' ')
    .replace(/[*`#~]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\uFE0F/g, '')
    .replace(/^[.,;:"\s]+/, '')
    .replace(/[,;:"\s]+$/, '')
    .replace(/([.!?])\s+[.!?]+$/, '$1')
    .replace(/([.!?])\s+(?:got it|sure|understood|roger that|done)[.!?\s]*$/i, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

const METADATA_LEAK_REGEX =
  /\b(title|track|vibe|era|genre|duration|artist|album)\s*[:=-]|\||\b\d+\s*min\b|\bunknown\s+(artist|album)\b|\b(?:inferred[\s_]?tags|curator[\s_]?note|block[\s_]?vibe|intro[\s_]?script|outro[\s_]?bridge|track[\s_]?id|tracks[\s_]?json|json)\b/i;

export function containsMetadataLeakage(phrase: string): boolean {
  return METADATA_LEAK_REGEX.test(phrase);
}

export function isDegenerateSpokenPhrase(phrase: string): boolean {
  if (containsMetadataLeakage(phrase)) return true;
  const clean = sanitizeSpokenPhrase(phrase);
  if (clean.length < 12) return true;
  if (containsMetadataLeakage(clean)) return true;
  const words = clean.match(/[A-Za-z0-9][A-Za-z0-9']*/g) ?? [];
  return words.length < 3;
}

/**
 * Runtime Zod + semantic validator (never trust grammar alone).
 * Rejects duplicate track IDs, seed track inclusion, unknown/out-of-enum IDs, and degenerate phrases.
 */
export function validateRawDirectorPlan(
  rawJson: unknown,
  eligibleIds: ReadonlySet<number>,
  seedTrackId: number | null,
  fallbackIntro?: string,
  bounds?: { minTracks?: number; maxTracks?: number },
): { ok: true; plan: RawDirectorPlan } | { ok: false; errors: string[] } {
  const parsed = RawDirectorPlanSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`),
    };
  }

  const errors: string[] = [];
  const data = parsed.data;
  const minTracks = bounds?.minTracks ?? 3;
  const maxTracks = bounds?.maxTracks ?? 10;
  if (data.tracks.length < minTracks || data.tracks.length > maxTracks) {
    errors.push(`Track count ${data.tracks.length} outside allowed range [${minTracks}, ${maxTracks}]`);
  }
  const seen = new Set<number>();

  for (const item of data.tracks) {
    if (seedTrackId !== null && item.id === seedTrackId) {
      errors.push(`Seed track id ${item.id} cannot be repeated in upcoming tracks`);
    }
    if (!eligibleIds.has(item.id)) {
      errors.push(`Track id ${item.id} is not in the eligible candidate pool`);
    }
    if (seen.has(item.id)) {
      errors.push(`Duplicate track id ${item.id}`);
    }
    seen.add(item.id);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const validIntro = data.intro_script
    .map(sanitizeSpokenPhrase)
    .filter((s) => !isDegenerateSpokenPhrase(s));

  const intro_script =
    validIntro.length > 0
      ? validIntro
      : fallbackIntro && !isDegenerateSpokenPhrase(fallbackIntro)
        ? [sanitizeSpokenPhrase(fallbackIntro)]
        : [];

  if (intro_script.length === 0) {
    return { ok: false, errors: ['intro_script rejected as empty or degenerate'] };
  }

  const cleanCuratorNote = data.curator_note
    ? sanitizeSpokenPhrase(data.curator_note).slice(0, 160) || undefined
    : undefined;

  const sanitized: RawDirectorPlan = {
    curator_note: cleanCuratorNote,
    block_vibe: sanitizeSpokenPhrase(data.block_vibe).slice(0, 80) || 'Late-Night Local Mix',
    intro_script,
    tracks: data.tracks.map((t, idx) => {
      // Contract: the final track in a set has no tracks[i + 1], so its outro_bridge MUST always be null.
      if (idx === data.tracks.length - 1 || t.outro_bridge === null) {
        return { id: t.id, outro_bridge: null };
      }
      const validBridge = t.outro_bridge
        .map(sanitizeSpokenPhrase)
        .filter((s) => !isDegenerateSpokenPhrase(s));
      return {
        id: t.id,
        outro_bridge: validBridge.length > 0 ? validBridge : null,
      };
    }),
    inferred_tags: data.inferred_tags?.filter((tag) => eligibleIds.has(tag.track_id)),
  };

  return { ok: true, plan: sanitized };
}
