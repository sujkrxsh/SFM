import type { LrcDocument, LrcLine, LrcWord } from '../../shared/types';

const LINE_TIMESTAMP_REGEX = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const WORD_ANGLE_TAG_REGEX = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>/g;
const META_REGEX = /^\[(ti|ar|al|offset):([^\]]*)\]$/i;

function parseTimestampParts(minsStr: string, secsStr: string, fracStr?: string): number | null {
  const mins = Number.parseInt(minsStr, 10);
  const secs = Number.parseInt(secsStr, 10);
  if (!Number.isFinite(mins) || !Number.isFinite(secs) || secs >= 60) {
    return null;
  }
  const f = fracStr ?? '0';
  let msPart = 0;
  if (f.length === 1) msPart = Number.parseInt(f, 10) * 100;
  else if (f.length === 2) msPart = Number.parseInt(f, 10) * 10;
  else msPart = Number.parseInt(f.slice(0, 3), 10);

  return mins * 60_000 + secs * 1000 + msPart;
}

interface RawWordToken {
  startMs: number;
  explicitEndMs: number | null;
  text: string;
  trailingSpace: boolean;
}

/**
 * Parses Enhanced LRC word/syllable tags (`<mm:ss.xx>` or `<mm:ss.xxx>`) inside a line body,
 * accurately capturing trailing `<mm:ss.xx>` end-markers (e.g., `<00:31.31>Once <00:32.41>upon<00:33.10>`).
 */
function parseAngleWordTokens(body: string, lineStartMs: number): RawWordToken[] | null {
  WORD_ANGLE_TAG_REGEX.lastIndex = 0;
  const tags: Array<{ index: number; endIndex: number; ms: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = WORD_ANGLE_TAG_REGEX.exec(body)) !== null) {
    const ms = parseTimestampParts(m[1], m[2], m[3]);
    if (ms !== null) {
      tags.push({ index: m.index, endIndex: m.index + m[0].length, ms });
    }
  }
  if (tags.length === 0) return null;

  const tokens: RawWordToken[] = [];

  // Optional leading text before the first <mm:ss.xx> tag inherits lineStartMs
  if (tags[0].index > 0) {
    const preRaw = body.slice(0, tags[0].index);
    const preTrim = preRaw.trim();
    if (preTrim) {
      tokens.push({
        startMs: lineStartMs,
        explicitEndMs: tags[0].ms,
        text: preTrim,
        trailingSpace: /\s$/.test(preRaw),
      });
    }
  }

  for (let i = 0; i < tags.length; i++) {
    const curTag = tags[i];
    const nextTag = tags[i + 1] ?? null;
    const rawSlice = body.slice(curTag.endIndex, nextTag ? nextTag.index : body.length);
    const trimmed = rawSlice.trim();

    if (!trimmed) {
      // Trailing end-marker (e.g. `time<00:34.52>`) sets exact endMs on the preceding word
      if (tokens.length > 0 && curTag.ms >= tokens[tokens.length - 1].startMs) {
        tokens[tokens.length - 1].explicitEndMs = curTag.ms;
      }
      continue;
    }

    tokens.push({
      startMs: curTag.ms,
      explicitEndMs: nextTag && nextTag.ms >= curTag.ms ? nextTag.ms : null,
      text: trimmed,
      trailingSpace: /\s$/.test(rawSlice),
    });
  }

  return tokens.length > 0 ? tokens : null;
}

/**
 * Parses inline `[mm:ss.xx]word [mm:ss.xx]word` sequences (when timestamps are interleaved
 * with text rather than stacked consecutively as chorus prefixes).
 */
function parseBracketWordTokens(trimmedLine: string): { lineStartMs: number; tokens: RawWordToken[] } | null {
  LINE_TIMESTAMP_REGEX.lastIndex = 0;
  const matches: Array<{ index: number; endIndex: number; ms: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = LINE_TIMESTAMP_REGEX.exec(trimmedLine)) !== null) {
    const ms = parseTimestampParts(m[1], m[2], m[3]);
    if (ms !== null) {
      matches.push({ index: m.index, endIndex: m.index + m[0].length, ms });
    }
  }
  if (matches.length < 2) return null;

  // Check if there is non-whitespace text between at least one pair of adjacent bracket timestamps
  let hasInterleavedText = false;
  for (let i = 0; i < matches.length - 1; i++) {
    const between = trimmedLine.slice(matches[i].endIndex, matches[i + 1].index);
    if (between.trim().length > 0) {
      hasInterleavedText = true;
      break;
    }
  }
  if (!hasInterleavedText) return null;

  const tokens: RawWordToken[] = [];
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const next = matches[i + 1] ?? null;
    const rawSlice = trimmedLine.slice(cur.endIndex, next ? next.index : trimmedLine.length);
    const trimmed = rawSlice.trim();
    if (!trimmed) {
      if (tokens.length > 0 && cur.ms >= tokens[tokens.length - 1].startMs) {
        tokens[tokens.length - 1].explicitEndMs = cur.ms;
      }
      continue;
    }
    tokens.push({
      startMs: cur.ms,
      explicitEndMs: next && next.ms >= cur.ms ? next.ms : null,
      text: trimmed,
      trailingSpace: /\s$/.test(rawSlice),
    });
  }

  if (tokens.length === 0) return null;
  return { lineStartMs: matches[0].ms, tokens };
}

/**
 * Normalizes word-level Enhanced LRC timestamps so:
 * - Word start times are monotonically non-decreasing (`word[i].startMs <= word[i+1].startMs`)
 * - Adjacent words never overlap or invert (`word[i].startMs <= word[i].endMs <= word[i+1].startMs`)
 * - The final word's end timestamp clamps cleanly to the line's end boundary (`nextLineStartMs`)
 */
export function normalizeWordTimings(
  words: readonly LrcWord[],
  lineStartMs: number,
  nextLineStartMs: number | null,
): LrcWord[] {
  const n = words.length;
  if (n === 0) return [];

  const minStart = Math.max(0, Math.round(lineStartMs));
  const clampedLineEnd =
    nextLineStartMs !== null && Number.isFinite(nextLineStartMs)
      ? Math.max(minStart, Math.round(nextLineStartMs))
      : null;

  // Pass 1: Enforce monotonic non-decreasing startMs within [0, clampedLineEnd]
  const starts: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const rawStart = Number.isFinite(words[i].startMs) ? Math.max(0, Math.round(words[i].startMs)) : minStart;
    let s = i === 0 ? rawStart : Math.max(rawStart, starts[i - 1]);
    if (clampedLineEnd !== null) {
      s = Math.min(s, clampedLineEnd);
    }
    starts[i] = s;
  }

  // Pass 2: Spread any collided startMs runs (caused by inverted/duplicate tags) smoothly before next bound
  let runStart = 0;
  while (runStart < n) {
    let runEnd = runStart;
    while (runEnd + 1 < n && starts[runEnd + 1] === starts[runStart]) {
      runEnd += 1;
    }
    if (runEnd > runStart) {
      const count = runEnd - runStart + 1;
      const base = starts[runStart];
      const upper =
        runEnd + 1 < n
          ? starts[runEnd + 1]
          : clampedLineEnd !== null && clampedLineEnd > base
            ? clampedLineEnd
            : base + count * 180;
      const span = Math.max(0, upper - base);
      if (span >= count) {
        for (let k = 0; k < count; k++) {
          starts[runStart + k] = Math.round(base + (span * k) / count);
        }
      }
    }
    runStart = runEnd + 1;
  }

  // Pass 3: Clamp endMs so word[i].startMs <= word[i].endMs <= word[i+1].startMs and final <= lineEndMs
  const normalized: LrcWord[] = [];
  for (let i = 0; i < n; i++) {
    const startMs = starts[i];
    const nextStartMs = i + 1 < n ? starts[i + 1] : null;
    const rawEnd = Number.isFinite(words[i].endMs) ? Math.round(words[i].endMs) : startMs;

    let endMs: number;
    if (nextStartMs !== null) {
      // Never overlap or invert relative to next word
      if (rawEnd < startMs) {
        endMs = nextStartMs;
      } else {
        endMs = Math.min(rawEnd, nextStartMs);
      }
      endMs = Math.max(startMs, Math.min(endMs, nextStartMs));
    } else {
      // Final word on line: clamp cleanly to nextLineStartMs if present
      const fallbackDur = Math.max(240, Math.min(2200, words[i].text.length * 140));
      const candidateEnd = rawEnd > startMs ? rawEnd : startMs + fallbackDur;
      if (clampedLineEnd !== null) {
        endMs = Math.max(startMs, Math.min(candidateEnd, clampedLineEnd));
      } else {
        endMs = Math.max(startMs, candidateEnd);
      }
    }

    const word: LrcWord = { startMs, endMs, text: words[i].text };
    if (words[i].trailingSpace) {
      word.trailingSpace = true;
    }
    normalized.push(word);
  }

  return normalized;
}

function finalizeWords(
  tokens: RawWordToken[],
  lineStartMs: number,
  nextLineStartMs: number | null,
  offsetMs: number,
): LrcWord[] {
  const rawWords: LrcWord[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const nextTok = tokens[i + 1] ?? null;
    const startMs = Math.max(0, tok.startMs - offsetMs);

    let endMs: number;
    if (tok.explicitEndMs !== null && tok.explicitEndMs >= tok.startMs) {
      endMs = Math.max(startMs, tok.explicitEndMs - offsetMs);
    } else if (nextTok && nextTok.startMs >= tok.startMs) {
      endMs = Math.max(startMs, nextTok.startMs - offsetMs);
    } else {
      const estDuration = Math.max(420, Math.min(2200, tok.text.length * 140));
      const boundedByNextLine =
        nextLineStartMs !== null && nextLineStartMs > startMs
          ? Math.min(nextLineStartMs, startMs + estDuration)
          : startMs + estDuration;
      endMs = Math.max(startMs, boundedByNextLine);
    }

    const word: LrcWord = { startMs, endMs, text: tok.text };
    if (tok.trailingSpace) {
      word.trailingSpace = true;
    }
    rawWords.push(word);
  }

  return normalizeWordTimings(rawWords, lineStartMs, nextLineStartMs);
}

function joinWordTexts(tokens: RawWordToken[]): string {
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    out += tokens[i].text;
    if (i < tokens.length - 1 && tokens[i].trailingSpace) {
      out += ' ';
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Safely parses local or embedded .lrc text into sorted timestamped lines.
 * - Supports Enhanced LRC word/syllable timestamps (`<mm:ss.xx>`, `<mm:ss.xxx>`, and trailing end markers)
 * - Supports interleaved `[mm:ss.xx]word [mm:ss.xx]word` sequences
 * - Supports multiple stacked prefix timestamps on a single line (`[00:12.00][01:05.50]Chorus`)
 * - Supports positive and negative `[offset:ms]`
 * - Preserves clean plain `text` on every line for fallback and accessibility
 */
export function parseLrc(rawText: string): LrcDocument {
  const metadata: LrcDocument['metadata'] = {
    title: null,
    artist: null,
    album: null,
    offsetMs: 0,
  };

  interface PendingLine {
    rawTimeMs: number;
    text: string;
    rawWords: RawWordToken[] | null;
  }

  const pendingLines: PendingLine[] = [];
  const sourceLines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);

  for (const rawLine of sourceLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const metaMatch = META_REGEX.exec(trimmed);
    if (metaMatch) {
      const key = metaMatch[1].toLowerCase();
      const val = metaMatch[2].trim();
      if (key === 'ti' && val) metadata.title = val;
      else if (key === 'ar' && val) metadata.artist = val;
      else if (key === 'al' && val) metadata.album = val;
      else if (key === 'offset') {
        const parsed = Number.parseInt(val, 10);
        if (Number.isFinite(parsed)) {
          metadata.offsetMs = parsed;
        }
      }
      continue;
    }

    // 1. Check inline bracket-word sequence (`[00:01.00]Hello [00:01.40]world`)
    const bracketWords = parseBracketWordTokens(trimmed);
    if (bracketWords) {
      pendingLines.push({
        rawTimeMs: bracketWords.lineStartMs,
        text: joinWordTexts(bracketWords.tokens),
        rawWords: bracketWords.tokens,
      });
      continue;
    }

    // 2. Standard line timestamps (`[00:10.50]` or stacked `[00:10.50][01:02.25]`)
    const timestamps: number[] = [];
    LINE_TIMESTAMP_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = LINE_TIMESTAMP_REGEX.exec(trimmed)) !== null) {
      const ts = parseTimestampParts(match[1], match[2], match[3]);
      if (ts !== null) {
        timestamps.push(ts);
      }
    }

    if (timestamps.length === 0) {
      continue;
    }

    const body = trimmed.replace(LINE_TIMESTAMP_REGEX, '').trim();

    for (const ts of timestamps) {
      // Only extract <mm:ss.xx> word tokens when line isn't duplicated at different chorus offsets,
      // or if timestamps.length === 1 (standard Enhanced LRC)
      const angleWords = timestamps.length === 1 ? parseAngleWordTokens(body, ts) : null;
      const plainText = angleWords
        ? joinWordTexts(angleWords)
        : body.replace(WORD_ANGLE_TAG_REGEX, '').replace(/\s+/g, ' ').trim();

      pendingLines.push({
        rawTimeMs: ts,
        text: plainText,
        rawWords: angleWords,
      });
    }
  }

  const offset = metadata.offsetMs;
  pendingLines.sort((a, b) => a.rawTimeMs - b.rawTimeMs);

  let anyWordSynced = false;
  const adjusted: LrcLine[] = pendingLines.map((item, idx) => {
    const timeMs = Math.max(0, item.rawTimeMs - offset);
    const nextLineTimeMs =
      idx + 1 < pendingLines.length ? Math.max(0, pendingLines[idx + 1].rawTimeMs - offset) : null;

    if (item.rawWords && item.rawWords.length > 0) {
      anyWordSynced = true;
      return {
        timeMs,
        text: item.text,
        words: finalizeWords(item.rawWords, timeMs, nextLineTimeMs, offset),
      };
    }

    return {
      timeMs,
      text: item.text,
    };
  });

  return {
    metadata,
    lines: adjusted,
    synced: true,
    wordSynced: anyWordSynced,
  };
}

/**
 * Splits plain unsynced lyrics text into clean display lines without timestamps.
 * Strips stray LRC metadata headers or Enhanced LRC word tags; returns null if empty.
 */
export function parseUnsyncedLyrics(rawText: string): LrcDocument | null {
  const metadata: LrcDocument['metadata'] = {
    title: null,
    artist: null,
    album: null,
    offsetMs: 0,
  };
  const lines: LrcLine[] = [];
  const sourceLines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);

  for (const rawLine of sourceLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (META_REGEX.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(LINE_TIMESTAMP_REGEX, '')
      .replace(WORD_ANGLE_TAG_REGEX, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) continue;
    lines.push({ timeMs: 0, text: cleaned });
  }

  if (lines.length === 0) return null;
  return {
    metadata,
    lines,
    synced: false,
    wordSynced: false,
  };
}

/**
 * Finds the active lyric line index for a given playback position in milliseconds.
 * Returns -1 before the first timestamp or when lines is empty.
 */
export function findActiveLrcLineIndex(lines: LrcLine[], currentTimeMs: number): number {
  if (lines.length === 0 || currentTimeMs < lines[0].timeMs) {
    return -1;
  }
  let low = 0;
  let high = lines.length - 1;
  let ans = 0;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (lines[mid].timeMs <= currentTimeMs) {
      ans = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return ans;
}
