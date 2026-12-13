import type { TrackRecord } from './types';

export interface TrackRelationshipHints {
  sameArtist: boolean;
  sameComposer: boolean;
  sameAlbum: boolean;
  energyShift: 'lift' | 'mellow' | 'steady';
  vibeShift: boolean;
  sharedName: string | null;
  summaryHint: string;
}

function cleanDisplay(raw: string | null | undefined): string {
  return (raw ?? '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeTokens(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/\s*(?:,|;|feat\.?|ft\.?|&|\band\b)\s*/i)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.toLowerCase() !== 'unknown artist' && s.toLowerCase() !== 'unknown album');
}

function findSharedCredit(a: string | null | undefined, b: string | null | undefined): string | null {
  const ta = normalizeTokens(a);
  const tb = new Set(normalizeTokens(b).map((s) => s.toLowerCase()));
  for (const item of ta) {
    if (tb.has(item.toLowerCase())) return item;
  }
  return null;
}

/**
 * Computes rich musical continuity & shift hints between an outgoing and incoming track
 * (same artist, same composer, same album, energy/vibe shift).
 */
export function computeTrackRelationship(
  outgoing: TrackRecord | null | undefined,
  incoming: TrackRecord | null | undefined,
  outgoingFloorDb?: number | null,
  incomingFloorDb?: number | null,
): TrackRelationshipHints {
  if (!outgoing || !incoming) {
    return {
      sameArtist: false,
      sameComposer: false,
      sameAlbum: false,
      energyShift: 'steady',
      vibeShift: false,
      sharedName: null,
      summaryHint: '',
    };
  }

  const sharedArtist =
    findSharedCredit(outgoing.embeddedArtist, incoming.embeddedArtist) ??
    findSharedCredit(outgoing.embeddedAlbumArtist, incoming.embeddedAlbumArtist);
  const sharedComposer =
    findSharedCredit(outgoing.embeddedComposer, incoming.embeddedComposer) ??
    findSharedCredit(outgoing.embeddedComposer, incoming.embeddedArtist) ??
    findSharedCredit(outgoing.embeddedArtist, incoming.embeddedComposer);

  const outAlbum = cleanDisplay(outgoing.embeddedAlbum).toLowerCase();
  const inAlbum = cleanDisplay(incoming.embeddedAlbum).toLowerCase();
  const sameAlbum = Boolean(outAlbum && inAlbum && outAlbum === inAlbum);

  let energyShift: 'lift' | 'mellow' | 'steady' = 'steady';
  if (typeof outgoingFloorDb === 'number' && typeof incomingFloorDb === 'number') {
    const delta = incomingFloorDb - outgoingFloorDb;
    if (delta >= 4.0) energyShift = 'lift';
    else if (delta <= -4.0) energyShift = 'mellow';
  } else if (outgoing.embeddedBpm && incoming.embeddedBpm) {
    const delta = incoming.embeddedBpm - outgoing.embeddedBpm;
    if (delta >= 15) energyShift = 'lift';
    else if (delta <= -15) energyShift = 'mellow';
  }

  const outGenre = (outgoing.embeddedGenre ?? '').trim().toLowerCase();
  const inGenre = (incoming.embeddedGenre ?? '').trim().toLowerCase();
  const vibeShift = Boolean((outGenre && inGenre && outGenre !== inGenre) || energyShift !== 'steady');

  const sharedName = sharedArtist ?? sharedComposer ?? null;
  const hintParts: string[] = [];
  if (sharedArtist) hintParts.push(`same artist (${sharedArtist})`);
  else if (sharedComposer) hintParts.push(`same composer (${sharedComposer})`);
  if (sameAlbum) hintParts.push(`same album (${cleanDisplay(incoming.displayAlbum)})`);
  if (energyShift === 'lift') hintParts.push('energy lifts up');
  else if (energyShift === 'mellow') hintParts.push('energy softens down');
  else if (vibeShift) hintParts.push('genre/mood pivot');

  return {
    sameArtist: Boolean(sharedArtist),
    sameComposer: Boolean(sharedComposer),
    sameAlbum,
    energyShift,
    vibeShift,
    sharedName,
    summaryHint: hintParts.join(', '),
  };
}

/**
 * Deterministic ~40% cadence check for weaving the "SFM" station ID naturally
 * into FM transitions (roughly 35-45%, never robotic or every single track).
 */
export function shouldIncludeStationId(seed: number): boolean {
  const bucket = Math.abs((seed * 2654435761) >>> 0) % 10;
  return bucket < 4; // exact 40% frequency across uniform seeds
}

export interface TwoBeatFmTransitionOptions {
  blockVibe?: string | null;
  userMoodRequest?: string | null;
  artistMixNote?: {
    artistName: string;
    matchedCount: number;
    targetCount: number;
  } | null;
  clockBucket?: string | null;
  recentHostLines?: readonly string[];
  forceStationId?: boolean;
  seedOffset?: number;
}

/**
 * Builds an authentic, intimate 2-sentence FM radio link (`[beat1, beat2]`):
 * - Beat 1: back-sell / context acknowledging the outgoing track, continuity, or personal mood request.
 * - Beat 2: forward-sell teasing the incoming song, weaving "SFM" naturally ~40% of the time.
 */
export function buildTwoBeatFmTransition(
  outgoing: TrackRecord | null,
  incoming: TrackRecord,
  options: TwoBeatFmTransitionOptions = {},
): string[] {
  const inTitle = cleanDisplay(incoming.displayTitle);
  const inArtist =
    incoming.displayArtist && incoming.displayArtist !== 'Unknown Artist'
      ? cleanDisplay(incoming.displayArtist)
      : null;
  const inAlbum =
    incoming.displayAlbum &&
    incoming.displayAlbum !== 'Unknown Album' &&
    incoming.displayAlbum.toLowerCase() !== inTitle.toLowerCase()
      ? cleanDisplay(incoming.displayAlbum)
      : null;

  const outTitle = outgoing ? cleanDisplay(outgoing.displayTitle) : null;
  const outArtist =
    outgoing && outgoing.displayArtist && outgoing.displayArtist !== 'Unknown Artist'
      ? cleanDisplay(outgoing.displayArtist)
      : null;

  const rel = computeTrackRelationship(outgoing, incoming);
  const seed = (outgoing?.id ?? 13) * 31 + incoming.id * 17 + (options.seedOffset ?? 0);
  const useStationId =
    options.forceStationId !== undefined ? options.forceStationId : shouldIncludeStationId(seed);
  const clockPhrase = options.clockBucket?.trim() || 'the late hours';
  const moodReq = options.userMoodRequest?.trim() || '';

  // 0. Dedicated Artist Mix intro (acknowledging exact track count when sparse)
  if (options.artistMixNote) {
    const { artistName, matchedCount, targetCount } = options.artistMixNote;
    const cleanArtist = cleanDisplay(artistName);
    const beat1 =
      matchedCount < targetCount
        ? `Pulling all ${matchedCount} of your ${cleanArtist} tracks into a ${targetCount}-song mix and carrying that sound forward.`
        : `Locking into a ${targetCount}-song ${cleanArtist} run right here.`;
    const beat2 = useStationId
      ? `Kicking it off on SFM with ${inTitle}${inArtist ? ` by ${inArtist}` : ''}.`
      : `Starting this stretch with ${inTitle}${inArtist ? ` from ${inArtist}` : ''}.`;
    return [beat1.slice(0, 198), beat2.slice(0, 198)];
  }

  // 1. Personal, conversational reply when the user typed a specific mood/vibe request
  if (moodReq) {
    const cleanMood = moodReq
      .replace(/["\\|:/{}[\]_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const beat1 = `Pulling up ${cleanMood} right now—let's sink right into this mood.`;
    const beat2 = useStationId
      ? inArtist
        ? `Starting us off on SFM with ${inTitle} from ${inArtist}.`
        : `Starting us off on SFM with ${inTitle}.`
      : inArtist
        ? `Opening this stretch with ${inArtist} and ${inTitle}.`
        : `Opening this stretch with ${inTitle}.`;
    return [beat1.slice(0, 198), beat2.slice(0, 198)];
  }

  // 2. Same artist or composer continuity
  if ((rel.sameArtist || rel.sameComposer) && rel.sharedName) {
    const beat1 = rel.sameAlbum && inAlbum
      ? `Staying right inside ${inAlbum} with ${rel.sharedName} for one more.`
      : `We're switching up the flow, back on ${rel.sharedName}.`;
    const beat2 = useStationId
      ? `Here's ${inTitle} next on SFM.`
      : `Here's ${inTitle}.`;
    return [beat1.slice(0, 198), beat2.slice(0, 198)];
  }

  // 3. Vibe / genre / era pivot with clear outgoing back-sell
  const recentJoined = (options.recentHostLines ?? []).join(' ').toLowerCase();
  const candidates: Array<[string, string]> = [];

  if (outTitle && outArtist) {
    candidates.push([
      `That was ${outTitle} from ${outArtist}.`,
      useStationId
        ? `Coming up next on SFM, ${inTitle}${inArtist ? ` by ${inArtist}` : ''}.`
        : `Sliding straight into ${inTitle}${inArtist ? ` from ${inArtist}` : ''}.`,
    ]);
    candidates.push([
      `Easing through ${clockPhrase} with ${outTitle} by ${outArtist}.`,
      useStationId
        ? `Rolling right into ${inTitle} next on SFM.`
        : `Letting ${inTitle}${inArtist ? ` by ${inArtist}` : ''} carry the room from here.`,
    ]);
    candidates.push([
      `Letting ${outTitle} fade out for a second.`,
      options.blockVibe && options.blockVibe.trim()
        ? `Switching gears into ${options.blockVibe.trim().toLowerCase()} with ${inTitle}.`
        : `Next up${useStationId ? ' on SFM' : ''}, ${inTitle}${inAlbum ? ` off ${inAlbum}` : ''}.`,
    ]);
    candidates.push([
      `Still sitting in that pocket after ${outTitle}.`,
      useStationId
        ? `Next up on SFM, ${inTitle}${inAlbum ? ` from ${inAlbum}` : ''}.`
        : `Keeping it rolling with ${inTitle}${inArtist ? ` by ${inArtist}` : ''}.`,
    ]);
  } else if (outTitle) {
    candidates.push([
      `Letting ${outTitle} settle out nice and slow.`,
      useStationId
        ? `Coming up next on SFM, ${inTitle}${inArtist ? ` by ${inArtist}` : ''}.`
        : `Here's ${inTitle}${inArtist ? ` from ${inArtist}` : ''} right behind it.`,
    ]);
  } else {
    candidates.push([
      options.blockVibe
        ? `Dialing into ${options.blockVibe.trim().toLowerCase()} for ${clockPhrase}.`
        : `Settling into ${clockPhrase} right here.`,
      useStationId
        ? `Opening up on SFM with ${inTitle}${inArtist ? ` by ${inArtist}` : ''}.`
        : `Starting this run with ${inTitle}${inArtist ? ` from ${inArtist}` : ''}.`,
    ]);
  }

  // Pick a template whose opening hasn't been used in recentHostLines
  const startIdx = Math.abs(seed) % candidates.length;
  for (let offset = 0; offset < candidates.length; offset += 1) {
    const pair = candidates[(startIdx + offset) % candidates.length];
    const opening = pair[0].slice(0, 20).toLowerCase();
    if (!recentJoined.includes(opening)) {
      return [pair[0].slice(0, 198), pair[1].slice(0, 198)];
    }
  }
  const fallback = candidates[startIdx];
  return [fallback[0].slice(0, 198), fallback[1].slice(0, 198)];
}

/**
 * Decides whether a pre-generated curated bank block's static `intro_script` should be
 * dynamically rewritten to reflect the live outgoing track (e.g. same artist/composer
 * continuity or adding a real back-sell of the outgoing song).
 */
export function shouldRewriteBankIntroForLiveContext(
  outgoing: TrackRecord | null,
  incoming: TrackRecord,
  prewrittenIntro: readonly string[],
): boolean {
  if (!outgoing) return false;
  const rel = computeTrackRelationship(outgoing, incoming);
  if (rel.sameArtist || rel.sameComposer || rel.sameAlbum) {
    return true;
  }
  const joined = prewrittenIntro.join(' ').toLowerCase();
  const outTitle = cleanDisplay(outgoing.displayTitle).toLowerCase();
  // If prewritten bank intro doesn't mention the live outgoing track and has < 2 beats, rewrite for two-beat back-sell
  if (prewrittenIntro.length < 2 && outTitle.length >= 3 && !joined.includes(outTitle)) {
    return true;
  }
  return false;
}

const PLACEHOLDER_ECHO_REGEX = /<\s*(?:artist|album|track|title|outgoing|incoming)[a-z]*\s*>/i;

const SCHEMA_LEAK_REGEX =
  /[{}\[\]]|\b(?:inferred[\s_]?tags|curator[\s_]?note|block[\s_]?vibe|intro[\s_]?script|outro[\s_]?bridge|track[\s_]?id|tracks[\s_]?json|json)\b/i;

const CONTROL_MOJIBAKE_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/;

const MIDWORD_DIGIT_MASHUP_REGEX = /(?:[a-z]{2,}\d+[A-Z]{2,}|\d+[A-Z]{3,}|[A-Z]{2,}\d+[A-Z]{2,})/;

const GLUED_FEAT_REGEX = /[A-Za-z]feat[A-Z]/;

const INTERNAL_CASE_FLIP_REGEX = /(?:[a-z][A-Z]|[A-Z]{2}[a-z])/g;

const FORWARD_SELL_CUE_REGEX =
  /\b(?:coming up next|next up|up next|here'?s|sliding\s+(?:straight\s+)?into|rolling\s+(?:right\s+)?into|easing\s+(?:right\s+)?into|straight\s+into|into|dropping|kicking\s+(?:it\s+)?off\s+with|opening\s+(?:up\s+)?(?:this\s+\w+\s+)?with|starting\s+(?:us\s+off|this\s+\w+)\s+with|spinning)\b/i;

function isTokenVerbatimInTrack(
  token: string,
  actualFromTrack: TrackRecord | null | undefined,
  actualNextTrack: TrackRecord | null | undefined,
): boolean {
  if (!token) return false;
  const lower = token.toLowerCase();
  const candidates: Array<string | null | undefined> = [];
  for (const t of [actualFromTrack, actualNextTrack]) {
    if (!t) continue;
    candidates.push(t.displayTitle, t.displayArtist, t.displayAlbum, t.embeddedComposer);
  }
  return candidates.some((field) => typeof field === 'string' && field.toLowerCase().includes(lower));
}

export type LeakOrGibberishReason =
  | 'schema_leak'
  | 'glued_gibberish'
  | 'abnormal_spacing_or_mojibake';

/**
 * Inspects a spoken host script for leaked JSON schema keys, mashed/glued metadata tokens,
 * unbroken gibberish (> 24 chars), control mojibake, or abnormally low space density.
 */
export function detectScriptLeakOrGibberish(
  joinedScript: string,
  actualFromTrack: TrackRecord | null | undefined,
  actualNextTrack: TrackRecord | null | undefined,
): LeakOrGibberishReason | null {
  if (!joinedScript) return null;

  // 1. Control chars / mojibake
  if (CONTROL_MOJIBAKE_REGEX.test(joinedScript)) {
    return 'abnormal_spacing_or_mojibake';
  }

  // 2. Internal JSON schema keys / braces / brackets
  if (SCHEMA_LEAK_REGEX.test(joinedScript)) {
    return 'schema_leak';
  }

  // 3. Abnormal space ratio: scripts > 30 chars must have at least 1 space per 18 chars
  const trimmed = joinedScript.trim();
  if (trimmed.length > 30) {
    const spaces = (trimmed.match(/ /g) ?? []).length;
    if (spaces < trimmed.length / 18) {
      return 'abnormal_spacing_or_mojibake';
    }
  }

  // 4. Per-token glued / mashed metadata detection (unless verbatim in real track/artist metadata)
  const rawTokens = trimmed.split(/\s+/);
  for (const rawTok of rawTokens) {
    const tok = rawTok.replace(
      /^[^A-Za-z0-9\p{L}\p{N}]+|[^A-Za-z0-9\p{L}\p{N}]+$/gu,
      '',
    );
    if (!tok) continue;
    if (isTokenVerbatimInTrack(tok, actualFromTrack, actualNextTrack)) {
      continue;
    }
    if (MIDWORD_DIGIT_MASHUP_REGEX.test(tok)) {
      return 'glued_gibberish';
    }
    if (GLUED_FEAT_REGEX.test(tok)) {
      return 'glued_gibberish';
    }
    const flips = tok.match(INTERNAL_CASE_FLIP_REGEX);
    if (flips && flips.length >= 3) {
      return 'glued_gibberish';
    }
    if (tok.length > 24) {
      return 'glued_gibberish';
    }
  }

  return null;
}

function normalizeForTitleMatch(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripParentheticalSuffix(raw: string): string {
  return raw
    .replace(/\s*[\(\[][^\)\]]*[\)\]]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholePhrase(normalizedScript: string, normalizedTitle: string): boolean {
  if (!normalizedScript || !normalizedTitle) return false;
  const re = new RegExp(`(?:^| )${escapeRegExp(normalizedTitle)}(?: |$)`);
  return re.test(normalizedScript);
}

/**
 * Extracts normalized matchable title forms (full title + base title before parentheses/brackets)
 * for ground-truth title verification.
 */
export function extractTrackTitleForms(
  track: TrackRecord | null | undefined,
  minLength = 1,
): string[] {
  if (!track) return [];
  const raw = cleanDisplay(track.displayTitle);
  const full = normalizeForTitleMatch(raw);
  const base = normalizeForTitleMatch(stripParentheticalSuffix(raw));
  const out: string[] = [];
  if (full.length >= minLength) out.push(full);
  if (base.length >= minLength && base !== full) out.push(base);
  return out;
}

export type ScriptRepairReason =
  | 'ok'
  | 'empty_kept'
  | 'final_track_cleared'
  | 'array_shifted'
  | 'placeholder_echo'
  | 'schema_leak'
  | 'glued_gibberish'
  | 'abnormal_spacing_or_mojibake'
  | 'wrong_track_title'
  | 'missing_target_title';

export interface VerifyTrackScriptOptions {
  script: readonly string[] | null;
  actualFromTrack: TrackRecord | null;
  actualNextTrack: TrackRecord | null;
  otherTracks: readonly TrackRecord[];
  forceRebuild?: boolean;
  allowEmpty?: boolean;
  transitionOptions?: TwoBeatFmTransitionOptions;
}

export interface VerifyTrackScriptResult {
  script: string[] | null;
  repaired: boolean;
  reason: ScriptRepairReason;
  wrongTitleDetected?: string;
}

/**
 * Ground-truth script verifier & deterministic repair guard.
 * Guarantees spoken `intro_script` and `outro_bridge` lines can NEVER announce the wrong song:
 * 1. Final track (`actualNextTrack === null`) always clears `outro_bridge` to `null`.
 * 2. Array shifts (`forceRebuild`) deterministically rebuild the transition for the real pair.
 * 3. Rejects any script naming a wrong track title from the set/candidate pool (`> 3` chars).
 * 4. Rejects any script using forward-sell cue phrases ("coming up next", "here's", "sliding into", etc.)
 *    that fails to mention `actualNextTrack`'s real title (or cleaned base title).
 */
export function verifyAndRepairTrackScript(
  opts: VerifyTrackScriptOptions,
): VerifyTrackScriptResult {
  const {
    script,
    actualFromTrack,
    actualNextTrack,
    otherTracks,
    forceRebuild = false,
    allowEmpty = false,
    transitionOptions = {},
  } = opts;

  if (!actualNextTrack) {
    const hadContent = Boolean(script && script.length > 0);
    return {
      script: null,
      repaired: hadContent,
      reason: hadContent ? 'final_track_cleared' : 'empty_kept',
    };
  }

  const cleanedLines = (script ?? []).map((s) => s.trim()).filter(Boolean);
  if (cleanedLines.length === 0) {
    if (allowEmpty && !forceRebuild) {
      return { script: null, repaired: false, reason: 'empty_kept' };
    }
    return {
      script: buildTwoBeatFmTransition(actualFromTrack, actualNextTrack, transitionOptions),
      repaired: true,
      reason: forceRebuild ? 'array_shifted' : 'missing_target_title',
    };
  }

  if (forceRebuild) {
    return {
      script: buildTwoBeatFmTransition(actualFromTrack, actualNextTrack, transitionOptions),
      repaired: true,
      reason: 'array_shifted',
    };
  }

  const joined = cleanedLines.join(' ');
  if (PLACEHOLDER_ECHO_REGEX.test(joined)) {
    return {
      script: buildTwoBeatFmTransition(actualFromTrack, actualNextTrack, transitionOptions),
      repaired: true,
      reason: 'placeholder_echo',
    };
  }

  const leakReason = detectScriptLeakOrGibberish(joined, actualFromTrack, actualNextTrack);
  if (leakReason) {
    return {
      script: buildTwoBeatFmTransition(actualFromTrack, actualNextTrack, transitionOptions),
      repaired: true,
      reason: leakReason,
    };
  }

  const normalizedScript = normalizeForTitleMatch(joined);
  const allowedForms = [
    ...extractTrackTitleForms(actualFromTrack, 1),
    ...extractTrackTitleForms(actualNextTrack, 1),
  ];
  const allowedSet = new Set(allowedForms);

  // 1. Wrong-song title detection across all other tracks in the set + candidate menu
  for (const other of otherTracks) {
    if (!other) continue;
    if (other.id === actualNextTrack.id) continue;
    if (actualFromTrack && other.id === actualFromTrack.id) continue;

    const otherForms = extractTrackTitleForms(other, 4); // ignore ultra-short <= 3 char stopword titles
    for (const otherTitle of otherForms) {
      if (allowedSet.has(otherTitle)) continue;
      // Avoid false positives when another song's title is a substring of the actual from/next song title
      if (allowedForms.some((allowed) => allowed.includes(otherTitle))) continue;

      if (containsWholePhrase(normalizedScript, otherTitle)) {
        return {
          script: buildTwoBeatFmTransition(actualFromTrack, actualNextTrack, transitionOptions),
          repaired: true,
          reason: 'wrong_track_title',
          wrongTitleDetected: other.displayTitle,
        };
      }
    }
  }

  // 2. Forward-sell cue phrase verification: if announcing an upcoming song, it MUST name actualNextTrack
  if (FORWARD_SELL_CUE_REGEX.test(joined)) {
    const targetForms = extractTrackTitleForms(actualNextTrack, 1);
    const mentionsTarget =
      targetForms.length === 0 ||
      targetForms.some((t) => containsWholePhrase(normalizedScript, t));
    if (!mentionsTarget) {
      return {
        script: buildTwoBeatFmTransition(actualFromTrack, actualNextTrack, transitionOptions),
        repaired: true,
        reason: 'missing_target_title',
      };
    }
  }

  return {
    script: cleanedLines,
    repaired: false,
    reason: 'ok',
  };
}

export interface VerifiedPlanTrackEntry {
  track: TrackRecord;
  outroBridge: string[] | null;
}

/**
 * Post-validation / post-hydration ground-truth verifier for an entire curated set:
 * runs strictly AFTER all filtering, deduplication, ALAC removal, pinned-artist prepending,
 * and block-bank hydration so `introScript` and every `tracks[i].outroBridge` strictly match
 * the finalized playback order (`tracks[last].outroBridge === null`).
 */
export function verifyAndRepairPlanScripts(params: {
  introScript: readonly string[];
  tracks: readonly VerifiedPlanTrackEntry[];
  originalTrackIds?: readonly number[];
  liveOutgoingTrack?: TrackRecord | null;
  candidatePool?: readonly TrackRecord[];
  blockVibe?: string | null;
  userMoodRequest?: string | null;
  artistMixNote?: TwoBeatFmTransitionOptions['artistMixNote'];
  recentHostLines?: readonly string[];
  forceIntroRebuild?: boolean;
}): {
  introScript: string[];
  tracks: VerifiedPlanTrackEntry[];
  repairedCount: number;
} {
  const {
    introScript,
    tracks,
    originalTrackIds,
    liveOutgoingTrack = null,
    candidatePool = [],
    blockVibe = null,
    userMoodRequest = null,
    artistMixNote = null,
    recentHostLines = [],
    forceIntroRebuild = false,
  } = params;

  if (tracks.length === 0) {
    return { introScript: [], tracks: [], repairedCount: 0 };
  }

  // Build deduplicated pool of all tracks in set + candidate menu for wrong-song detection
  const poolById = new Map<number, TrackRecord>();
  for (const item of tracks) poolById.set(item.track.id, item.track);
  for (const cand of candidatePool) poolById.set(cand.id, cand);
  const allOtherPool = Array.from(poolById.values());

  let repairedCount = 0;

  // 1. Verify / repair intro_script -> tracks[0]
  const firstTrack = tracks[0].track;
  const introShifted =
    Boolean(originalTrackIds && originalTrackIds.length > 0 && originalTrackIds[0] !== firstTrack.id);

  const introCheck = verifyAndRepairTrackScript({
    script: introScript,
    actualFromTrack: liveOutgoingTrack,
    actualNextTrack: firstTrack,
    otherTracks: allOtherPool,
    forceRebuild: forceIntroRebuild || introShifted,
    allowEmpty: false,
    transitionOptions: {
      blockVibe,
      userMoodRequest,
      artistMixNote,
      recentHostLines,
      forceStationId: shouldIncludeStationId(firstTrack.id + (liveOutgoingTrack?.id ?? 0)),
      seedOffset: firstTrack.id,
    },
  });
  if (introCheck.repaired) repairedCount += 1;

  // 2. Verify / repair each tracks[i].outroBridge -> (tracks[i] -> tracks[i + 1])
  const repairedTracks: VerifiedPlanTrackEntry[] = tracks.map((entry, idx) => {
    const nextEntry = idx + 1 < tracks.length ? tracks[idx + 1] : null;
    if (!nextEntry) {
      // Final track MUST ALWAYS have empty/null outroBridge
      if (entry.outroBridge && entry.outroBridge.length > 0) {
        repairedCount += 1;
      }
      return { track: entry.track, outroBridge: null };
    }

    const hadBridge = Boolean(entry.outroBridge && entry.outroBridge.length > 0);
    if (!hadBridge) {
      return { track: entry.track, outroBridge: null };
    }

    let pairShifted = false;
    if (originalTrackIds && originalTrackIds.length > 0) {
      const origIdx = originalTrackIds.indexOf(entry.track.id);
      if (origIdx < 0 || originalTrackIds[origIdx + 1] !== nextEntry.track.id) {
        pairShifted = true;
      }
    }

    const bridgeCheck = verifyAndRepairTrackScript({
      script: entry.outroBridge,
      actualFromTrack: entry.track,
      actualNextTrack: nextEntry.track,
      otherTracks: allOtherPool,
      forceRebuild: pairShifted,
      allowEmpty: true,
      transitionOptions: {
        blockVibe,
        recentHostLines,
        forceStationId: shouldIncludeStationId(entry.track.id + nextEntry.track.id + idx),
        seedOffset: entry.track.id * 7 + idx,
      },
    });
    if (bridgeCheck.repaired) repairedCount += 1;

    return {
      track: entry.track,
      outroBridge: bridgeCheck.script,
    };
  });

  return {
    introScript: introCheck.script ?? [],
    tracks: repairedTracks,
    repairedCount,
  };
}
