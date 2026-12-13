import type { DirectorTrackPlanItem, RawDirectorPlan } from '../../shared/director';
import type { TrackRecord } from '../../shared/types';
import { clampDirectorTrackCount } from './directorGrammar';
import { buildTwoBeatFmTransition, shouldIncludeStationId } from './fmTransitions';

/**
 * Controlled overlap ceiling across ready blocks in the curated bank (~25% max pairwise overlap).
 */
export const MAX_BANK_PAIRWISE_OVERLAP_RATIO = 0.25;

export interface ExistingBankBlockShape {
  blockVibe: string;
  trackIds: number[];
}

export interface BankDiversityCheckResult {
  ok: boolean;
  reason?: string;
}

/**
 * Validates that a candidate curated block satisfies anti-repetition constraints against
 * existing ready/active blocks in the bank:
 * - Strictly forbids repeating the same Track 1 opener when unseen tracks exist.
 * - Forbids duplicate blocks (>= 50% shared tracks).
 * - Enforces <= 25% pairwise track overlap whenever the library has enough tracks (>= 12).
 */
export function checkBlockBankDiversity(
  candidateTrackIds: readonly number[],
  existingBlocks: readonly ExistingBankBlockShape[],
  totalAvailableTracks: number,
): BankDiversityCheckResult {
  if (candidateTrackIds.length < 2) {
    return { ok: false, reason: 'Block must contain at least 2 tracks' };
  }

  const candidateOpener = candidateTrackIds[0];
  const existingOpeners = new Set(existingBlocks.map((b) => b.trackIds[0]).filter((id) => id > 0));

  // Forbid same Track 1 opener whenever unused openers remain in the library
  if (existingOpeners.has(candidateOpener) && existingOpeners.size < totalAvailableTracks) {
    return { ok: false, reason: `Duplicate Track 1 opener (${candidateOpener})` };
  }

  const candidateSet = new Set(candidateTrackIds);
  const enforceTightOverlap = totalAvailableTracks >= 12;

  for (const existing of existingBlocks) {
    if (existing.trackIds.length === 0) continue;
    let shared = 0;
    for (const id of existing.trackIds) {
      if (candidateSet.has(id)) shared += 1;
    }

    const denom = Math.min(candidateTrackIds.length, existing.trackIds.length);
    const ratio = denom > 0 ? shared / denom : 0;

    // Strictly forbid duplicate / near-duplicate blocks on all library sizes > 4
    if (totalAvailableTracks > 4 && (shared === denom || ratio >= 0.6)) {
      return { ok: false, reason: `Duplicate block overlap (${shared}/${denom})` };
    }

    // Controlled <= 25% overlap when library has >= 12 tracks (allows 1 shared signature track in 4-track blocks)
    if (enforceTightOverlap && ratio > MAX_BANK_PAIRWISE_OVERLAP_RATIO) {
      return {
        ok: false,
        reason: `Pairwise overlap ${(ratio * 100).toFixed(0)}% exceeds 25% limit`,
      };
    }
  }

  return { ok: true };
}

/**
 * Builds a deterministic, diversity-respecting curated block from `allTracks` when the local
 * LLM is unavailable or a generated batch item violates anti-repetition constraints.
 */
export function buildDiverseFallbackBankBlock(
  allTracks: readonly TrackRecord[],
  existingBlocks: readonly ExistingBankBlockShape[],
  blockIndex: number,
  targetTrackCount = 5,
): RawDirectorPlan {
  const usageCounts = new Map<number, number>();
  const existingOpeners = new Set<number>();
  for (const b of existingBlocks) {
    if (b.trackIds[0]) existingOpeners.add(b.trackIds[0]);
    for (const id of b.trackIds) {
      usageCounts.set(id, (usageCounts.get(id) ?? 0) + 1);
    }
  }

  const clampedTarget = clampDirectorTrackCount(targetTrackCount);
  const desiredCount = Math.min(clampedTarget, Math.max(1, allTracks.length));
  const seedOffset = (blockIndex + 1) * 7919;

  // Score tracks: strongly prefer unplayed & unused tracks, oldest lastPlayedAt, diversify artists
  const ranked = [...allTracks].sort((a, b) => {
    const useA = usageCounts.get(a.id) ?? 0;
    const useB = usageCounts.get(b.id) ?? 0;
    if (useA !== useB) return useA - useB;
    const playA = a.playCount ?? 0;
    const playB = b.playCount ?? 0;
    if (playA !== playB) return playA - playB;
    const lastA = a.lastPlayedAt ?? '';
    const lastB = b.lastPlayedAt ?? '';
    if (lastA !== lastB) return lastA < lastB ? -1 : 1;
    const hashA = (((a.id * 2654435761) ^ seedOffset) >>> 0) % 997;
    const hashB = (((b.id * 2654435761) ^ seedOffset) >>> 0) % 997;
    return hashB - hashA;
  });

  // Pick Track 1 opener strictly from non-opener tracks if any remain
  const opener =
    ranked.find((t) => !existingOpeners.has(t.id)) ?? ranked[0];

  const picked: TrackRecord[] = opener ? [opener] : [];
  const pickedIds = new Set<number>(picked.map((t) => t.id));
  const pickedArtists = new Set<string>(
    picked
      .map((t) => t.displayArtist.toLowerCase())
      .filter((a) => a && a !== 'unknown artist'),
  );

  // Fill remaining slots preferring fresh artists & keeping pairwise overlap <= 25%
  for (const pass of [0, 1]) {
    for (const track of ranked) {
      if (picked.length >= desiredCount) break;
      if (pickedIds.has(track.id)) continue;
      const artistKey = track.displayArtist.toLowerCase();
      if (pass === 0 && artistKey && artistKey !== 'unknown artist' && pickedArtists.has(artistKey)) {
        continue;
      }
      const trialIds = [...picked.map((t) => t.id), track.id];
      if (
        pass === 0 &&
        trialIds.length >= 2 &&
        allTracks.length >= 12 &&
        !checkBlockBankDiversity(trialIds, existingBlocks, allTracks.length).ok
      ) {
        continue;
      }
      picked.push(track);
      pickedIds.add(track.id);
      if (artistKey && artistKey !== 'unknown artist') {
        pickedArtists.add(artistKey);
      }
    }
  }

  const VIBE_ARCHETYPES = [
    'Late-Night Velvet Drift',
    'Warm Analog Pulse',
    'After-Hours Deep Cuts',
    'Quiet Horizon Groove',
    'Midnight Glow Session',
    'Low-Lit Studio Flow',
    'Slow Burn Nocturne',
    'Golden Hour Wind-Down',
  ];

  const first = picked[0];
  const primaryGenre = picked.find((t) => t.embeddedGenre?.trim())?.embeddedGenre?.trim();
  const baseVibe = VIBE_ARCHETYPES[blockIndex % VIBE_ARCHETYPES.length];
  const blockVibe =
    primaryGenre && !existingBlocks.some((b) => b.blockVibe.toLowerCase().includes(primaryGenre.toLowerCase()))
      ? `${primaryGenre} — ${baseVibe}`
      : baseVibe;

  const introScript = first
    ? buildTwoBeatFmTransition(null, first, {
        blockVibe,
        forceStationId: shouldIncludeStationId(blockIndex + first.id),
        seedOffset: blockIndex + 1,
      })
    : ['Alright, letting the next stretch settle in nice and easy.'];

  // Populate authentic 2-beat FM mid-set links on ~50% of transitions (not after final track)
  const tracks: DirectorTrackPlanItem[] = picked.map((t, idx) => {
    const nextTrack = idx + 1 < picked.length ? picked[idx + 1] : null;
    if (!nextTrack) {
      return { id: t.id, outro_bridge: null };
    }
    const shouldSpeak = idx % 2 === 0;
    const bridge = shouldSpeak
      ? buildTwoBeatFmTransition(t, nextTrack, {
          blockVibe,
          forceStationId: shouldIncludeStationId(blockIndex * 7 + idx + nextTrack.id),
          seedOffset: blockIndex * 11 + idx,
        })
      : null;
    return {
      id: t.id,
      outro_bridge: bridge,
    };
  });

  return {
    curator_note: `Assembling a fresh ${picked.length}-track contrast set (${blockVibe}) prioritizing unplayed cuts and balanced rotation.`,
    block_vibe: blockVibe,
    tracks,
    intro_script: introScript,
    inferred_tags: [],
  };
}

/**
 * Scores a ready curated block for instant shift selection: maximizes vibe contrast away from
 * `previousVibe`, avoids repeating `currentTrackId` as opener, and prefers least-recently-used blocks.
 */
export function scoreReadyBlockForShift(
  block: {
    blockVibe: string;
    trackIds: number[];
    lastUsedAt: string | null;
    createdAt: string;
  },
  options: {
    previousVibe?: string;
    currentTrackId?: number | null;
    excludeTrackIds?: readonly number[];
  },
): number {
  let score = 100;
  const prevTokens = (options.previousVibe ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);
  const vibeLower = block.blockVibe.toLowerCase();

  for (const tok of prevTokens) {
    if (vibeLower.includes(tok)) {
      score -= 18;
    }
  }
  if (
    options.previousVibe &&
    vibeLower.trim() === options.previousVibe.trim().toLowerCase()
  ) {
    score -= 40;
  }

  if (options.currentTrackId != null) {
    if (block.trackIds[0] === options.currentTrackId) score -= 50;
    else if (block.trackIds.includes(options.currentTrackId)) score -= 12;
  }

  const excludeSet = new Set(options.excludeTrackIds ?? []);
  for (const id of block.trackIds) {
    if (excludeSet.has(id)) score -= 8;
  }

  // Prefer never-used blocks over previously recycled ones
  if (!block.lastUsedAt) {
    score += 10;
  }

  return score;
}
