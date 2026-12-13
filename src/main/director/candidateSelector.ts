import path from 'node:path';
import type {
  DirectorPlanMode,
  RawDirectorPlan,
  SessionTrackFeedback,
} from '../../shared/director';
import type { TrackRecord } from '../../shared/types';
import { clampDirectorTrackCount } from './directorGrammar';
import { buildTwoBeatFmTransition, shouldIncludeStationId } from './fmTransitions';

/** Hard ceiling for focused high-signal director candidate slices (48-64 target band). */
export const MAX_DIRECTOR_CANDIDATES = 64;
/** Default focused candidate count right inside the 48-64 high-signal sweet spot. */
export const FOCUSED_DIRECTOR_CANDIDATES = 56;
/** Tighter single-shift candidate slice (44-52 band) for fast interactive mood shifts. */
export const SHIFT_DIRECTOR_CANDIDATES = 48;

export interface CompactCandidate {
  id: number;
  title: string;
  artist: string;
  album: string;
  genre: string;
  folderFile: string;
  tags: string;
  composer?: string;
  year?: number | null;
  bpm?: number | null;
  lyricSnippet?: string;
  introFloorDb?: number | null;
}

export interface CandidateSliceOptions {
  seedTrackId: number | null;
  seedTrack?: TrackRecord | null;
  mode?: DirectorPlanMode;
  moodPrompt?: string;
  previousVibe?: string;
  excludeTrackIds?: number[];
  recentTrackIds?: number[];
  sessionHistory?: readonly SessionTrackFeedback[];
  maxCandidates?: number;
  /** Usage counts of tracks across existing ready blocks in the curated bank. */
  bankTrackUsage?: ReadonlyMap<number, number>;
  /** Track IDs already used as Track 1 openers in existing ready blocks. */
  bankOpenerIds?: ReadonlySet<number>;
  /** Optional deterministic spread salt for multi-block batch generation. */
  spreadSeed?: number;
  /** Optional cached intro loudness floor map (dBFS) per track ID. */
  introFloorByTrackId?: ReadonlyMap<number, number>;
}

export interface ArtistMixSliceOptions {
  artistQuery: string;
  targetCount?: number;
  excludeTrackIds?: number[];
  recentTrackIds?: number[];
  maxCandidates?: number;
  introFloorByTrackId?: ReadonlyMap<number, number>;
}

export interface ArtistMixSliceResult {
  candidates: CompactCandidate[];
  eligibleTracks: TrackRecord[];
  matchedArtistTracks: TrackRecord[];
  pinnedTrackIds: number[];
  canonicalArtistName: string;
  targetCount: number;
}

function formatFolderAndFile(relativePath: string): string {
  const norm = relativePath.replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 2) return parts.join('/');
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function getSubfolder(relativePath: string): string {
  const dir = path.posix.dirname(relativePath.replace(/\\/g, '/'));
  return dir === '.' ? '' : dir.toLowerCase();
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);
}

function getAnnotationTagString(
  ann: Record<string, { value: string; source: string }> | undefined,
): string {
  if (!ann) return '';
  const tagParts: string[] = [];
  if (ann.vibe?.value) tagParts.push(`vibe:${ann.vibe.value}`);
  if (ann.energy?.value) tagParts.push(`energy:${ann.energy.value}`);
  if (ann.era?.value) tagParts.push(`era:${ann.era.value}`);
  return tagParts.join(', ').slice(0, 80);
}

function toCompactCandidate(
  t: TrackRecord,
  annotationsByTrackId: ReadonlyMap<number, Record<string, { value: string; source: string }>>,
  introFloorByTrackId?: ReadonlyMap<number, number>,
): CompactCandidate {
  const ann = annotationsByTrackId.get(t.id);
  return {
    id: t.id,
    title: t.displayTitle.slice(0, 60),
    artist: t.displayArtist.slice(0, 50),
    album: t.displayAlbum.slice(0, 50),
    genre: (t.embeddedGenre ?? '').slice(0, 32),
    folderFile: formatFolderAndFile(t.relativePath).slice(0, 72),
    tags: getAnnotationTagString(ann),
    composer: t.embeddedComposer ? t.embeddedComposer.slice(0, 48) : undefined,
    year: t.embeddedYear ?? null,
    bpm: t.embeddedBpm ?? null,
    lyricSnippet: t.lyricSnippet ? t.lyricSnippet.slice(0, 120) : undefined,
    introFloorDb: introFloorByTrackId?.get(t.id) ?? null,
  };
}

function pickDiverseFromRanked(
  ranked: readonly TrackRecord[],
  targetCount: number,
  alreadySelectedIds: Set<number>,
  maxPerArtist = 3,
): TrackRecord[] {
  const artistCounts = new Map<string, number>();
  const picked: TrackRecord[] = [];
  const deferred: TrackRecord[] = [];

  for (const track of ranked) {
    if (picked.length >= targetCount) break;
    if (alreadySelectedIds.has(track.id)) continue;
    const key = track.displayArtist.toLowerCase();
    const cnt = artistCounts.get(key) ?? 0;
    if (cnt < maxPerArtist) {
      artistCounts.set(key, cnt + 1);
      alreadySelectedIds.add(track.id);
      picked.push(track);
    } else {
      deferred.push(track);
    }
  }

  for (const track of deferred) {
    if (picked.length >= targetCount) break;
    if (alreadySelectedIds.has(track.id)) continue;
    alreadySelectedIds.add(track.id);
    picked.push(track);
  }

  return picked;
}

/**
 * Checks whether a track matches a case-insensitive artist/composer/featured query.
 */
export function trackMatchesArtistQuery(track: TrackRecord, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return false;
  const haystacks = [
    track.displayArtist,
    track.embeddedArtist ?? '',
    track.embeddedAlbumArtist ?? '',
    track.embeddedComposer ?? '',
    track.displayTitle,
  ];
  return haystacks.some((h) => h.toLowerCase().includes(q));
}

/**
 * Builds a dedicated 10-song (or library-capped) artist mix candidate slice:
 * - Abundant artist (>= 10 tracks): anchors 6-8 tracks by the artist plus 2-4 complementary
 *   sonic/composer/genre bridges (and offers up to 10+ artist tracks in the LLM menu).
 * - Sparse artist (2-3 tracks): pins ALL matching tracks early and pads the
 *   remaining slots with vibe/composer/genre/era-matched library tracks up to 10 songs.
 */
export function selectArtistMixSlice(
  allAvailableTracks: readonly TrackRecord[],
  annotationsByTrackId: ReadonlyMap<number, Record<string, { value: string; source: string }>>,
  options: ArtistMixSliceOptions,
): ArtistMixSliceResult {
  const playable = allAvailableTracks.filter((t) => !t.unsupportedCodec);
  const hardExclude = new Set<number>(options.excludeTrackIds ?? []);
  const recentSet = new Set<number>(options.recentTrackIds ?? []);
  const pool = playable.filter((t) => !hardExclude.has(t.id));

  const targetCount = Math.min(
    clampDirectorTrackCount(options.targetCount ?? 10),
    Math.max(1, pool.length),
  );
  const maxCap = Math.min(options.maxCandidates ?? FOCUSED_DIRECTOR_CANDIDATES, MAX_DIRECTOR_CANDIDATES);

  const matched = pool
    .filter((t) => trackMatchesArtistQuery(t, options.artistQuery))
    .sort((a, b) => {
      // Prefer exact primary artist matches over title-only mentions, and less-played tracks first
      const q = options.artistQuery.trim().toLowerCase();
      const aPrimary = a.displayArtist.toLowerCase().includes(q) ? 1 : 0;
      const bPrimary = b.displayArtist.toLowerCase().includes(q) ? 1 : 0;
      if (aPrimary !== bPrimary) return bPrimary - aPrimary;
      const playA = a.playCount ?? 0;
      const playB = b.playCount ?? 0;
      if (playA !== playB) return playA - playB;
      return a.id - b.id;
    });

  // Determine canonical display label for the artist
  const canonicalArtistName =
    matched.find((t) =>
      t.displayArtist.toLowerCase().includes(options.artistQuery.trim().toLowerCase()),
    )?.displayArtist ?? options.artistQuery.trim();

  // Gather sonic/composer/genre/era signature from the matched artist tracks for smart padding
  const matchedGenres = new Set(
    matched.map((t) => (t.embeddedGenre ?? '').toLowerCase()).filter(Boolean),
  );
  const matchedComposers = new Set(
    matched
      .flatMap((t) => (t.embeddedComposer ?? '').split(/[,;&]/))
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length >= 3),
  );
  const matchedFolders = new Set(matched.map((t) => getSubfolder(t.relativePath)).filter(Boolean));
  const matchedYears = matched
    .map((t) => t.embeddedYear)
    .filter((y): y is number => typeof y === 'number' && y > 1900);
  const avgYear =
    matchedYears.length > 0
      ? matchedYears.reduce((sum, y) => sum + y, 0) / matchedYears.length
      : null;
  const matchedTags = new Set(
    matched.flatMap((t) => tokenize(getAnnotationTagString(annotationsByTrackId.get(t.id)))),
  );

  const matchedIdSet = new Set(matched.map((t) => t.id));
  const companions = pool
    .filter((t) => !matchedIdSet.has(t.id))
    .map((t) => {
      let score = 0;
      const g = (t.embeddedGenre ?? '').toLowerCase();
      const comp = (t.embeddedComposer ?? '').toLowerCase();
      const folder = getSubfolder(t.relativePath);
      const annStr = getAnnotationTagString(annotationsByTrackId.get(t.id)).toLowerCase();

      if (g && matchedGenres.has(g)) score += 9;
      for (const mc of matchedComposers) {
        if (comp.includes(mc)) score += 10;
      }
      if (folder && matchedFolders.has(folder)) score += 4;
      for (const tag of matchedTags) {
        if (annStr.includes(tag)) score += 4;
      }
      if (avgYear !== null && t.embeddedYear) {
        const diff = Math.abs(t.embeddedYear - avgYear);
        if (diff <= 3) score += 4;
        else if (diff <= 7) score += 2;
      }
      if (recentSet.has(t.id)) score -= 5;
      score -= Math.min(6, (t.playCount ?? 0) * 1.5);
      const tie = ((t.id * 2654435761) >>> 0) % 101;
      return { track: t, score, tie };
    })
    .sort((a, b) => b.score - a.score || b.tie - a.tie)
    .map((x) => x.track);

  // Sparse artist (< targetCount): pin ALL matched tracks!
  // Abundant artist (>= targetCount): pin 6-8 artist tracks so the mix stays focused with room for 2-4 bridges.
  const pinnedTracks =
    matched.length < targetCount
      ? matched
      : matched.slice(0, Math.min(8, matched.length));
  const pinnedTrackIds = pinnedTracks.map((t) => t.id);

  const selectedIds = new Set<number>();
  const selected: TrackRecord[] = [];
  const artistMenuCap = Math.min(matched.length, Math.max(12, Math.floor(maxCap * 0.45)));
  for (const t of matched.slice(0, artistMenuCap)) {
    if (!selectedIds.has(t.id)) {
      selectedIds.add(t.id);
      selected.push(t);
    }
  }
  const companionMenuTarget = Math.max(0, maxCap - selected.length);
  const pickedCompanions = pickDiverseFromRanked(companions, companionMenuTarget, selectedIds, 3);
  selected.push(...pickedCompanions);

  const candidates = selected.map((t) =>
    toCompactCandidate(t, annotationsByTrackId, options.introFloorByTrackId),
  );

  return {
    candidates,
    eligibleTracks: selected,
    matchedArtistTracks: matched,
    pinnedTrackIds,
    canonicalArtistName,
    targetCount,
  };
}

/**
 * Deterministically builds a focused 48-64 high-signal candidate slice for the local LLM director
 * with Fair Library Rotation:
 * - Filters out Chromium-unsupported codecs (e.g. ALAC `.m4a`).
 * - Reserves ~45% of candidate slots specifically for unplayed (`playCount === 0`) or
 *   least-recently-played tracks that respect avoid-artist/genre cooldowns.
 * - Applies exposure-decay penalty for frequently played tracks and rolling recent-artist cooldown.
 */
export function selectCandidateSlice(
  allAvailableTracks: readonly TrackRecord[],
  annotationsByTrackId: ReadonlyMap<number, Record<string, { value: string; source: string }>>,
  options: CandidateSliceOptions,
): { candidates: CompactCandidate[]; eligibleTracks: TrackRecord[] } {
  const maxCap = Math.min(
    options.maxCandidates ?? FOCUSED_DIRECTOR_CANDIDATES,
    MAX_DIRECTOR_CANDIDATES,
  );
  const hardExclude = new Set<number>(options.excludeTrackIds ?? []);
  if (options.seedTrackId !== null) {
    hardExclude.add(options.seedTrackId);
  }
  const recentSet = new Set<number>(options.recentTrackIds ?? []);

  // Never queue Chromium-unplayable codecs (such as ALAC .m4a) into AI radio sets
  const playableTracks = allAvailableTracks.filter((t) => !t.unsupportedCodec);
  const withoutHardExcluded = playableTracks.filter((t) => !hardExclude.has(t.id));
  const freshPool = withoutHardExcluded.filter((t) => !recentSet.has(t.id));

  // If excluding recent history leaves fewer than 5 tracks, fall back to the full non-seed pool
  const pool = freshPool.length >= 5 ? freshPool : withoutHardExcluded;

  const seedTrack =
    options.seedTrack ??
    (options.seedTrackId !== null
      ? allAvailableTracks.find((t) => t.id === options.seedTrackId) ?? null
      : null);

  const mode: DirectorPlanMode = options.mode ?? 'seed';
  const moodPrompt = (options.moodPrompt ?? '').trim();
  const moodTokens = tokenize(moodPrompt);
  const prevVibeTokens = tokenize(options.previousVibe ?? '');

  const seedArtist =
    seedTrack && seedTrack.displayArtist !== 'Unknown Artist'
      ? seedTrack.displayArtist.toLowerCase()
      : '';
  const seedAlbum =
    seedTrack && seedTrack.displayAlbum !== 'Unknown Album'
      ? seedTrack.displayAlbum.toLowerCase()
      : '';
  const seedGenre = (seedTrack?.embeddedGenre ?? '').toLowerCase();
  const seedComposer = (seedTrack?.embeddedComposer ?? '').toLowerCase();
  const seedFolder = seedTrack ? getSubfolder(seedTrack.relativePath) : '';
  const seedTagTokens = seedTrack
    ? tokenize(getAnnotationTagString(annotationsByTrackId.get(seedTrack.id)))
    : [];

  // Rolling artist cooldown from recently played track IDs
  const trackById = new Map<number, TrackRecord>();
  for (const t of playableTracks) trackById.set(t.id, t);
  const recentArtistCounts = new Map<string, number>();
  for (const rid of (options.recentTrackIds ?? []).slice(0, 12)) {
    const rt = trackById.get(rid);
    if (rt && rt.displayArtist !== 'Unknown Artist') {
      const k = rt.displayArtist.toLowerCase();
      recentArtistCounts.set(k, (recentArtistCounts.get(k) ?? 0) + 1);
    }
  }

  // Extract session feedback signals
  const likedArtists = new Set<string>();
  const likedGenres = new Set<string>();
  const avoidArtists = new Set<string>();
  const avoidGenres = new Set<string>();

  for (const fb of options.sessionHistory ?? []) {
    const a = fb.artist && fb.artist !== 'Unknown Artist' ? fb.artist.toLowerCase() : '';
    const g = fb.genre ? fb.genre.toLowerCase() : '';
    if (fb.outcome === 'completed') {
      if (a) likedArtists.add(a);
      if (g) likedGenres.add(g);
    } else {
      if (a) avoidArtists.add(a);
      if (g) avoidGenres.add(g);
    }
  }

  const nowMs = Date.now();
  const scored = pool.map((t) => {
    const artist = t.displayArtist !== 'Unknown Artist' ? t.displayArtist.toLowerCase() : '';
    const album = t.displayAlbum !== 'Unknown Album' ? t.displayAlbum.toLowerCase() : '';
    const genre = (t.embeddedGenre ?? '').toLowerCase();
    const composer = (t.embeddedComposer ?? '').toLowerCase();
    const folder = getSubfolder(t.relativePath);
    const annStr = getAnnotationTagString(annotationsByTrackId.get(t.id)).toLowerCase();
    const fullText =
      `${t.displayTitle} ${artist} ${album} ${genre} ${composer} ${folder} ${annStr}`.toLowerCase();

    let primaryScore = 0;
    let bridgeScore = 0;

    if (mode === 'shift' && moodTokens.length > 0) {
      for (const tok of moodTokens) {
        if (annStr.includes(tok) || genre.includes(tok)) primaryScore += 8;
        else if (fullText.includes(tok)) primaryScore += 5;
      }
      if (artist && avoidArtists.has(artist)) primaryScore -= 5;
      if (genre && avoidGenres.has(genre)) primaryScore -= 4;
      if (seedArtist && artist === seedArtist) primaryScore -= 2;
    } else if (mode === 'shift') {
      if (seedArtist && artist && artist === seedArtist) primaryScore -= 9;
      if (seedGenre && genre && genre === seedGenre) primaryScore -= 6;
      if (seedFolder && folder && folder === seedFolder) primaryScore -= 4;
      if (artist && avoidArtists.has(artist)) primaryScore -= 10;
      if (genre && avoidGenres.has(genre)) primaryScore -= 7;
      for (const tok of prevVibeTokens) {
        if (annStr.includes(tok) || genre.includes(tok) || folder.includes(tok)) {
          primaryScore -= 4;
        }
      }
      if (seedGenre && genre && genre !== seedGenre) primaryScore += 5;
      if (seedFolder && folder && folder !== seedFolder) primaryScore += 3;
      if (artist && likedArtists.has(artist) && !avoidArtists.has(artist) && artist !== seedArtist) {
        primaryScore += 2;
      }
    } else {
      if (seedGenre && genre && genre === seedGenre) primaryScore += 6;
      if (seedComposer && composer && composer === seedComposer) primaryScore += 4;
      if (seedFolder && folder && folder === seedFolder) primaryScore += 4;
      if (seedArtist && artist && artist === seedArtist) primaryScore += 3;
      if (seedAlbum && album && album === seedAlbum) primaryScore += 2;
      for (const tok of seedTagTokens) {
        if (annStr.includes(tok)) primaryScore += 4;
      }
      for (const tok of moodTokens) {
        if (annStr.includes(tok) || fullText.includes(tok)) primaryScore += 5;
      }
      if (artist && likedArtists.has(artist)) primaryScore += 3;
      if (genre && likedGenres.has(genre)) primaryScore += 3;
      if (artist && avoidArtists.has(artist)) primaryScore -= 7;
      if (genre && avoidGenres.has(genre)) primaryScore -= 5;
      if (annStr.length > 0) primaryScore += 1;

      if (seedArtist && artist && artist !== seedArtist) bridgeScore += 4;
      if (seedFolder && folder && folder !== seedFolder) bridgeScore += 2;
      if (seedGenre && genre && genre === seedGenre) bridgeScore += 2;
      if (artist && avoidArtists.has(artist)) bridgeScore -= 8;
      if (genre && avoidGenres.has(genre)) bridgeScore -= 6;
    }

    // Fair rotation: exposure-decay penalty for frequently/recently played tracks & artists
    const playCount = t.playCount ?? 0;
    const playDecay = Math.min(10, playCount * 2.2);
    primaryScore -= playDecay;
    bridgeScore -= playDecay;

    const recentArtistHits = artist ? recentArtistCounts.get(artist) ?? 0 : 0;
    if (recentArtistHits > 0) {
      primaryScore -= Math.min(8, recentArtistHits * 2.5);
      bridgeScore -= Math.min(8, recentArtistHits * 3);
    }

    // Freshness score for the dedicated 45% unplayed/least-recently-played discovery band
    let freshnessScore = playCount === 0 ? 20 : Math.max(0, 12 - playCount * 3);
    if (!t.lastPlayedAt) {
      freshnessScore += 6;
    } else {
      const parsedMs = Date.parse(t.lastPlayedAt);
      if (Number.isFinite(parsedMs)) {
        const ageHours = Math.max(0, (nowMs - parsedMs) / 3_600_000);
        freshnessScore += Math.min(6, ageHours / 12);
      }
    }
    if (artist && avoidArtists.has(artist)) freshnessScore -= 18;
    if (genre && avoidGenres.has(genre)) freshnessScore -= 12;
    if (recentArtistHits > 0) freshnessScore -= recentArtistHits * 3;
    // Keep mood/genre relevance strong even in the freshness band
    if (mode === 'shift' && moodTokens.length > 0) {
      freshnessScore += primaryScore * 0.6;
    } else if ((mode === 'seed' || mode === 'continue') && seedGenre && genre === seedGenre) {
      freshnessScore += 2.5;
    }

    // Penalize tracks already over-represented in the curated block bank
    const bankCount = options.bankTrackUsage?.get(t.id) ?? 0;
    if (bankCount >= 2) {
      primaryScore -= 12;
      bridgeScore -= 10;
      freshnessScore -= 14;
    } else if (bankCount === 1) {
      primaryScore -= 4;
      bridgeScore -= 3;
      freshnessScore -= 6;
    }
    if (options.bankOpenerIds?.has(t.id)) {
      primaryScore -= 5;
      freshnessScore -= 5;
    }

    const salt = ((options.seedTrackId ?? 17) + (options.spreadSeed ?? 0) * 31) * 40503;
    const tie = (((t.id * 2654435761) ^ salt) >>> 0) % 101;
    return { track: t, primaryScore, bridgeScore, freshnessScore, tie };
  });

  const selectedIds = new Set<number>();
  let selected: TrackRecord[] = [];

  // Reserve 45% of candidate slots for unplayed / least-recently-played tracks (Fair Rotation)
  const freshnessTarget = Math.min(pool.length, Math.round(maxCap * 0.45));
  const primaryBudget = Math.max(0, Math.min(pool.length, maxCap) - freshnessTarget);

  if (mode === 'seed' || mode === 'continue') {
    const neighborTarget = Math.round(primaryBudget * 0.7);
    const byNeighbor = [...scored]
      .sort((a, b) => b.primaryScore - a.primaryScore || b.tie - a.tie)
      .map((s) => s.track);
    const neighbors = pickDiverseFromRanked(byNeighbor, neighborTarget, selectedIds, 2);

    const bridgeTarget = Math.max(0, primaryBudget - neighbors.length);
    const byBridge = [...scored]
      .sort((a, b) => b.bridgeScore - a.bridgeScore || b.tie - a.tie)
      .map((s) => s.track);
    const bridges = pickDiverseFromRanked(byBridge, bridgeTarget, selectedIds, 2);

    const byFreshness = [...scored]
      .sort((a, b) => b.freshnessScore - a.freshnessScore || b.tie - a.tie)
      .map((s) => s.track);
    const freshPicks = pickDiverseFromRanked(
      byFreshness,
      Math.max(0, Math.min(pool.length, maxCap) - neighbors.length - bridges.length),
      selectedIds,
      2,
    );

    selected = [...neighbors, ...freshPicks, ...bridges];
  } else {
    const byShift = [...scored]
      .sort((a, b) => b.primaryScore - a.primaryScore || b.tie - a.tie)
      .map((s) => s.track);
    const primaryPicks = pickDiverseFromRanked(byShift, primaryBudget, selectedIds, 2);

    const byFreshness = [...scored]
      .sort((a, b) => b.freshnessScore - a.freshnessScore || b.tie - a.tie)
      .map((s) => s.track);
    const freshPicks = pickDiverseFromRanked(
      byFreshness,
      Math.max(0, Math.min(pool.length, maxCap) - primaryPicks.length),
      selectedIds,
      2,
    );
    selected = [...primaryPicks, ...freshPicks];
  }

  const candidates = selected.map((t) =>
    toCompactCandidate(t, annotationsByTrackId, options.introFloorByTrackId),
  );

  return { candidates, eligibleTracks: selected };
}

/**
 * Formats candidate lines as natural compact prose with rich musical context
 * (composer, year, subtle lyrical mood snippet, soft/loud intro hint) and ZERO
 * key-value labels (`title:`, `vibe:`, `genre:`) or pipe delimiters so local LLMs
 * never echo metadata fields verbatim into spoken radio copy.
 */
export function formatCandidateTable(candidates: readonly CompactCandidate[]): string {
  return candidates
    .map((c) => {
      const cleanTitle = c.title.replace(/_/g, ' ').trim();
      const hasArtist = c.artist && c.artist !== 'Unknown Artist';
      const hasAlbum = c.album && c.album !== 'Unknown Album';
      const folderHint = c.folderFile.includes('/')
        ? c.folderFile.split('/')[0].replace(/_/g, ' ').trim()
        : '';

      let line = `${c.id}) "${cleanTitle}"`;
      if (hasArtist) line += ` by ${c.artist}`;
      if (hasAlbum && c.album.toLowerCase() !== cleanTitle.toLowerCase()) {
        line += ` — ${c.album}`;
      }

      const descriptors: string[] = [];
      if (c.genre) descriptors.push(c.genre);
      else if (folderHint) descriptors.push(folderHint);
      if (c.year && c.year > 1900) descriptors.push(String(c.year));
      if (
        c.composer &&
        c.composer.toLowerCase() !== c.artist.toLowerCase()
      ) {
        descriptors.push(`composed by ${c.composer}`);
      }
      if (c.bpm && c.bpm > 40 && c.bpm < 240) {
        descriptors.push(`${c.bpm} BPM`);
      }
      if (typeof c.introFloorDb === 'number') {
        if (c.introFloorDb <= -32) descriptors.push('soft intro');
        else if (c.introFloorDb >= -16) descriptors.push('punchy intro');
      }
      if (c.tags) {
        const cleanTags = c.tags
          .split(',')
          .map((part) => part.trim().replace(/^[a-z_]+\s*:\s*/i, '').trim())
          .filter(Boolean);
        descriptors.push(...cleanTags);
      }
      if (descriptors.length > 0) {
        line += ` (${descriptors.join(', ')})`;
      }
      if (c.lyricSnippet) {
        const safeSnippet = c.lyricSnippet.replace(/[:|]/g, ' ').replace(/\s+/g, ' ').trim();
        if (safeSnippet) {
          line += ` — "${safeSnippet.slice(0, 72)}"`;
        }
      }
      return line;
    })
    .join('\n');
}

export interface FallbackPlanOptions {
  targetTrackCount?: number;
  userRequestText?: string;
  artistMixContext?: {
    artistName: string;
    matchedCount: number;
    targetCount: number;
    pinnedTrackIds: number[];
  } | null;
}

/**
 * Fast deterministic local fallback planner when GGUF is unavailable, < 3 tracks exist,
 * or the worker timeout/error triggers. Produces authentic 2-beat FM intro + mid-set links
 * and respects `targetTrackCount` (`3..10`) and sparse artist mix anchoring.
 */
export function buildDeterministicFallbackPlan(
  seedTrack: TrackRecord | null,
  eligibleTracks: readonly TrackRecord[],
  mode: DirectorPlanMode,
  moodPrompt?: string,
  options?: FallbackPlanOptions,
): RawDirectorPlan {
  const playableEligible = eligibleTracks.filter((t) => !t.unsupportedCodec);
  if (playableEligible.length === 0) {
    return {
      curator_note: 'No additional playable tracks available; holding local rotation.',
      block_vibe: moodPrompt?.trim().slice(0, 80) || 'Local Rotation',
      intro_script: ['Keeping your SFM rotation flowing smoothly.'],
      tracks: [],
    };
  }

  const desiredCount = Math.min(
    clampDirectorTrackCount(options?.targetTrackCount ?? 5),
    playableEligible.length,
  );

  const seedGenre = (seedTrack?.embeddedGenre ?? '').toLowerCase();
  const seedArtist = (seedTrack?.displayArtist ?? '').toLowerCase();
  const seedFolder = seedTrack ? getSubfolder(seedTrack.relativePath) : '';
  const promptTokens = tokenize(moodPrompt ?? '');
  const pinnedSet = new Set(options?.artistMixContext?.pinnedTrackIds ?? []);

  const scored = playableEligible.map((t, idx) => {
    let score = 0;
    const g = (t.embeddedGenre ?? '').toLowerCase();
    const a = t.displayArtist.toLowerCase();
    const f = getSubfolder(t.relativePath);
    const hay = `${t.displayTitle} ${t.displayArtist} ${t.displayAlbum} ${g} ${t.embeddedComposer ?? ''} ${t.relativePath}`.toLowerCase();

    if (pinnedSet.has(t.id)) {
      score += 40;
    } else if (mode === 'shift') {
      if (seedGenre && g && g !== seedGenre) score += 3;
      if (seedArtist && a !== seedArtist) score += 2;
    } else {
      if (seedGenre && g && g === seedGenre) score += 4;
      if (seedFolder && f && f === seedFolder) score += 2;
      if (seedArtist && a === seedArtist) score += 1;
    }

    for (const tok of promptTokens) {
      if (hay.includes(tok)) score += 5;
    }

    // Fair rotation: favor unplayed / less-played tracks
    score -= Math.min(8, (t.playCount ?? 0) * 2);

    const tie = ((t.id * 2654435761) >>> 0) % 97;
    return { track: t, score, tie, idx };
  });

  scored.sort((a, b) => b.score - a.score || a.tie - b.tie);
  const chosen = scored.slice(0, desiredCount).map((s) => s.track);

  const vibeLabel = options?.artistMixContext
    ? `${options.artistMixContext.artistName} Mix`
    : moodPrompt && moodPrompt.trim().length > 0
      ? moodPrompt.trim().slice(0, 80)
      : seedTrack?.embeddedGenre
        ? `${seedTrack.embeddedGenre} Rotation`
        : 'Late-Night Local Mix';

  const first = chosen[0];
  const cleanTitle = first.displayTitle.replace(/_/g, ' ').trim();
  const introScript = buildTwoBeatFmTransition(seedTrack, first, {
    blockVibe: vibeLabel,
    userMoodRequest: options?.userRequestText ?? (mode === 'shift' ? moodPrompt : undefined),
    artistMixNote: options?.artistMixContext
      ? {
          artistName: options.artistMixContext.artistName,
          matchedCount: options.artistMixContext.matchedCount,
          targetCount: chosen.length,
        }
      : null,
    forceStationId: shouldIncludeStationId(first.id + (seedTrack?.id ?? 0)),
    seedOffset: first.id,
  });

  // Populate ~50% of mid-set transitions with 2-beat FM back-sell/forward-sell bridges
  const tracks = chosen.map((t, idx) => {
    const nextTrack = idx + 1 < chosen.length ? chosen[idx + 1] : null;
    if (!nextTrack) {
      return { id: t.id, outro_bridge: null };
    }
    const shouldSpeak = idx % 2 === 0;
    return {
      id: t.id,
      outro_bridge: shouldSpeak
        ? buildTwoBeatFmTransition(t, nextTrack, {
            blockVibe: vibeLabel,
            forceStationId: shouldIncludeStationId(t.id + nextTrack.id + idx),
            seedOffset: t.id * 3 + idx,
          })
        : null,
    };
  });

  return {
    curator_note: `Deterministic local ${mode} run (${chosen.length} tracks) anchored by ${cleanTitle}.`,
    block_vibe: vibeLabel,
    intro_script: introScript,
    tracks,
  };
}
