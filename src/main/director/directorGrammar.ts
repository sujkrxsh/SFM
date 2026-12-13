/**
 * Builds a compact, single-line llama.cpp GBNF grammar for the local LLM director.
 *
 * Autoregressive field ordering:
 *   1. `curator_note` (20..160 chars) — silent 1-sentence reasoning scratchpad
 *   2. `block_vibe` — short human vibe label
 *   3. `tracks` (`targetTrackCount` items in `[3..10]`, constrained to `eligibleIds`) — picked BEFORE host speaks
 *      - Intermediate slots allow optional 1-2 sentence `outro_bridge` (40-60% mid-set FM radio links)
 *   4. `intro_script` (1-2 sentences, up to 200 chars each) — two-beat back-sell + forward-sell lead-in
 *   5. `inferred_tags` — compact vibe/energy/era tags persisted to SQLite (`source = 'llm'`)
 *
 * Forbids JSON syntax bleed (`[`, `]`, `{`, `}`, `"`, `\`) and metadata delimiters (`|`, `:`, `/`)
 * directly inside spoken strings (`intro_script` and `outro_bridge`) at decode time.
 */
export const MIN_DIRECTOR_TRACKS = 3;
export const MAX_DIRECTOR_TRACKS = 10;

export function clampDirectorTrackCount(
  target: number,
  eligibleCount: number = MAX_DIRECTOR_TRACKS,
): number {
  const safeEligible = Math.max(1, eligibleCount);
  const clampedTarget = Math.max(
    MIN_DIRECTOR_TRACKS,
    Math.min(MAX_DIRECTOR_TRACKS, Math.round(target)),
  );
  if (safeEligible < MIN_DIRECTOR_TRACKS) {
    return safeEligible;
  }
  return Math.min(clampedTarget, safeEligible);
}

/**
 * Scales generation token ceiling dynamically with `tracksPerSet` so larger sets (up to 10 tracks
 * with 40-60% two-beat mid-set radio transitions) never truncate mid-JSON.
 */
export function computeDirectorMaxTokens(targetTrackCount: number): number {
  const clamped = Math.max(MIN_DIRECTOR_TRACKS, Math.min(MAX_DIRECTOR_TRACKS, Math.round(targetTrackCount)));
  return 190 + clamped * 36;
}

export function buildDirectorGbnf(
  eligibleIds: readonly number[],
  targetTrackCount = 5,
): string {
  if (eligibleIds.length === 0) {
    throw new Error('Cannot build director GBNF grammar with an empty eligibleIds list');
  }

  const uniqueIds = Array.from(new Set(eligibleIds));
  const idUnion = uniqueIds.map((id) => `"${id}"`).join(' | ');
  const exactCount = clampDirectorTrackCount(targetTrackCount, uniqueIds.length);

  // Allow optional two-beat outro_bridge on all intermediate transitions (0 .. exactCount-2),
  // while keeping the final track's outro_bridge null so the next set's intro_script owns the handoff.
  const trackSlots: string[] = [];
  for (let i = 0; i < exactCount; i += 1) {
    trackSlots.push(i < exactCount - 1 ? 'track-opt' : 'track-null');
  }
  const tracksRuleBody = trackSlots.join(' "," ');

  return [
    `root ::= "{" "\\"curator_note\\":\\"" note-str "\\"," "\\"block_vibe\\":\\"" vibe-str "\\"," "\\"tracks\\":[" ${tracksRuleBody} "]," "\\"intro_script\\":" spoken-arr "," "\\"inferred_tags\\":[" tag "]" "}"`,
    'track-null ::= "{\\"id\\":" track-id ",\\"outro_bridge\\":null}"',
    'track-opt ::= "{\\"id\\":" track-id ",\\"outro_bridge\\":" outro "}"',
    'outro ::= "null" | spoken-arr',
    'spoken-arr ::= "[\\"" spoken-str "\\"" ("," "\\"" spoken-str "\\"")? "]"',
    'tag ::= "{\\"track_id\\":" track-id ",\\"vibe\\":\\"" short-str "\\",\\"energy\\":\\"" tiny-str "\\",\\"era\\":\\"" tiny-str "\\"}"',
    `track-id ::= ${idUnion}`,
    'note-str ::= safe-start safe-char{0,158}',
    'vibe-str ::= safe-start safe-char{0,58}',
    'spoken-str ::= spoken-start spoken-char{0,198} spoken-end?',
    'short-str ::= safe-start safe-char{0,28}',
    'tiny-str ::= safe-start safe-char{0,14}',
    'safe-start ::= [A-Za-z0-9]',
    'safe-char ::= [^"\\\\\\[\\]{}\\r\\n]',
    'spoken-start ::= [A-Za-z0-9]',
    'spoken-char ::= [^"\\\\\\[\\]{}|:/\\r\\n]',
    'spoken-end ::= [.!?]',
  ].join('\n');
}
