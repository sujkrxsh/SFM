import fs from 'node:fs';
import { parseFile, type IAudioMetadata } from 'music-metadata';
import type { LrcDocument, LrcLine, LyricsMode } from '../../shared/types';
import { resolveFileInsideApprovedRoot } from '../security/pathGuard';
import { normalizeWordTimings, parseLrc, parseUnsyncedLyrics } from './lrcParser';

const MAX_LRC_BYTES = 512 * 1024; // 512 KiB safety cap
const ENHANCED_WORD_TAG_REGEX = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g;

// Strict native tag ID allowlist (intentionally excludes LYRICIST / writer credits)
const NATIVE_SYNCED_IDS = new Set(['sylt', 'syncedlyrics', 'synced_lyrics', 'synced lyrics']);
const NATIVE_TEXT_IDS = new Set([
  'lyrics',
  'unsyncedlyrics',
  'unsynced_lyrics',
  'unsynced lyrics',
  'uslt',
  '©lyr',
  '----:com.apple.itunes:lyrics',
]);

interface SyncTextEntryLike {
  timestamp?: unknown;
  text?: unknown;
}

interface LyricsObjectLike {
  syncText?: unknown;
  text?: unknown;
  timeStampFormat?: unknown;
}

function emptyMeta(): LrcDocument['metadata'] {
  return {
    title: null,
    artist: null,
    album: null,
    offsetMs: 0,
  };
}

function cleanLyricLine(text: string): string {
  return text.replace(ENHANCED_WORD_TAG_REGEX, '').replace(/\s+/g, ' ').trim();
}

function extractLinesFromSyncText(
  syncText: unknown,
  timeStampFormat?: unknown,
): LrcLine[] | null {
  if (!Array.isArray(syncText) || syncText.length === 0) return null;
  // ID3v2 SYLT timeStampFormat === 1 means MPEG frames rather than milliseconds
  if (timeStampFormat === 1) return null;

  const lines: LrcLine[] = [];
  for (const item of syncText as SyncTextEntryLike[]) {
    if (!item || typeof item !== 'object') continue;
    const ts = item.timestamp;
    const txt = item.text;
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) continue;
    if (typeof txt !== 'string') continue;
    const cleaned = cleanLyricLine(txt);
    if (!cleaned) continue;
    lines.push({ timeMs: Math.round(ts), text: cleaned });
  }

  if (lines.length === 0) return null;
  lines.sort((a, b) => a.timeMs - b.timeMs);
  return lines;
}

function considerTextCandidate(
  raw: string,
  syncedCandidates: LrcDocument[],
  unsyncedCandidates: LrcDocument[],
): void {
  const trimmed = raw.trim();
  if (!trimmed) return;

  const lrcDoc = parseLrc(trimmed);
  if (lrcDoc.lines.length > 0) {
    syncedCandidates.push({
      ...lrcDoc,
      synced: true,
      wordSynced: Boolean(lrcDoc.wordSynced),
      source: 'embedded',
    });
    return;
  }

  const plainDoc = parseUnsyncedLyrics(trimmed);
  if (plainDoc && plainDoc.lines.length > 0) {
    unsyncedCandidates.push({
      ...plainDoc,
      synced: false,
      source: 'embedded',
    });
  }
}

function considerLyricsValue(
  value: unknown,
  syncedCandidates: LrcDocument[],
  unsyncedCandidates: LrcDocument[],
): void {
  if (typeof value === 'string') {
    considerTextCandidate(value, syncedCandidates, unsyncedCandidates);
    return;
  }

  if (value && typeof value === 'object') {
    const obj = value as LyricsObjectLike;
    const syltLines = extractLinesFromSyncText(obj.syncText, obj.timeStampFormat);
    if (syltLines && syltLines.length > 0) {
      syncedCandidates.push({
        metadata: emptyMeta(),
        lines: syltLines,
        synced: true,
        source: 'embedded',
      });
    }
    if (typeof obj.text === 'string') {
      considerTextCandidate(obj.text, syncedCandidates, unsyncedCandidates);
    }
  }
}

/**
 * Defensively normalizes word-level timestamps across every line of a synced LRC document
 * so adjacent words never overlap/invert and final words clamp cleanly to the next line start.
 */
export function normalizeLrcDocument(doc: LrcDocument): LrcDocument {
  if (doc.synced === false || doc.lines.length === 0) {
    return doc;
  }
  let anyWordSynced = false;
  const lines: LrcLine[] = doc.lines.map((line, idx) => {
    if (!line.words || line.words.length === 0) {
      return line;
    }
    anyWordSynced = true;
    const nextLineStartMs = idx + 1 < doc.lines.length ? doc.lines[idx + 1].timeMs : null;
    return {
      ...line,
      words: normalizeWordTimings(line.words, line.timeMs, nextLineStartMs),
    };
  });
  return {
    ...doc,
    lines,
    wordSynced: anyWordSynced,
  };
}

/**
 * Extracts embedded lyrics from parsed `music-metadata` tags.
 * Supports:
 *  - `metadata.common.lyrics` (structured `syncText` + LRC/plain `text`)
 *  - Raw native Vorbis `SYNCEDLYRICS`, `LYRICS`, `UNSYNCEDLYRICS`
 *  - Raw native ID3v2 `SYLT` and `USLT`
 *  - Raw native MP4/iTunes `©lyr`
 *
 * Always prefers synced lyrics over unsynced lyrics.
 */
export function extractEmbeddedLyricsFromMetadata(
  metadata: Pick<IAudioMetadata, 'common' | 'native'>,
): LrcDocument | null {
  const syncedCandidates: LrcDocument[] = [];
  const unsyncedCandidates: LrcDocument[] = [];

  // 1. Structured common.lyrics mapped by music-metadata
  if (Array.isArray(metadata.common?.lyrics)) {
    for (const entry of metadata.common.lyrics) {
      considerLyricsValue(entry, syncedCandidates, unsyncedCandidates);
    }
  }

  // 2. Raw native tags (catches Vorbis SYNCEDLYRICS, raw SYLT/USLT, iTunes ©lyr, etc.)
  if (metadata.native && typeof metadata.native === 'object') {
    for (const tags of Object.values(metadata.native)) {
      if (!Array.isArray(tags)) continue;
      for (const tag of tags) {
        if (!tag || typeof tag.id !== 'string') continue;
        const normId = tag.id.trim().toLowerCase();
        if (NATIVE_SYNCED_IDS.has(normId) || NATIVE_TEXT_IDS.has(normId)) {
          considerLyricsValue(tag.value, syncedCandidates, unsyncedCandidates);
        }
      }
    }
  }

  if (syncedCandidates.length > 0) {
    // Prefer word-synced Enhanced LRC over line-synced, then richest line count
    syncedCandidates.sort(
      (a, b) =>
        (b.wordSynced ? 1 : 0) - (a.wordSynced ? 1 : 0) ||
        b.lines.length - a.lines.length,
    );
    return normalizeLrcDocument(syncedCandidates[0]);
  }

  if (unsyncedCandidates.length > 0) {
    unsyncedCandidates.sort((a, b) => b.lines.length - a.lines.length);
    return unsyncedCandidates[0];
  }

  return null;
}

/**
 * Determines `lyrics_mode` for scanner persistence from parsed metadata + external `.lrc` presence.
 */
export function detectLyricsModeFromMetadata(
  metadata: Pick<IAudioMetadata, 'common' | 'native'>,
  hasExternalLrc: boolean,
): LyricsMode {
  if (hasExternalLrc) {
    return 'synced';
  }
  const embedded = extractEmbeddedLyricsFromMetadata(metadata);
  if (!embedded || embedded.lines.length === 0) {
    return 'none';
  }
  return embedded.synced === false ? 'unsynced' : 'synced';
}

const SNIPPET_SKIP_LINE_REGEX =
  /^(\[.*\]|intro|outro|chorus|verse|bridge|hook|instrumental|music|lyricist|composer|by\s)/i;

/**
 * Extracts a sanitized 2-line lyric snippet (<= 140 chars) from embedded metadata or sibling `.lrc`
 * so the local LLM understands a track's emotional theme and language without bloating prompts.
 */
export function extractLyricSnippetFromMetadata(
  metadata: Pick<IAudioMetadata, 'common' | 'native'>,
  canonicalRoot?: string,
  lyricsRelativePath?: string | null,
): string | null {
  let doc: LrcDocument | null = null;

  if (canonicalRoot && lyricsRelativePath) {
    try {
      const safeLrc = resolveFileInsideApprovedRoot(canonicalRoot, lyricsRelativePath);
      const st = fs.statSync(safeLrc);
      if (st.size <= MAX_LRC_BYTES) {
        const raw = fs.readFileSync(safeLrc, 'utf8');
        const parsed = parseLrc(raw);
        doc = parsed.lines.length > 0 ? parsed : parseUnsyncedLyrics(raw);
      }
    } catch {
      // fall through to embedded
    }
  }

  if (!doc || doc.lines.length === 0) {
    doc = extractEmbeddedLyricsFromMetadata(metadata);
  }
  if (!doc || doc.lines.length === 0) {
    return null;
  }

  const picked: string[] = [];
  for (const line of doc.lines) {
    const clean = line.text
      .replace(/["\\|{}\[\]\r\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (clean.length < 4 || SNIPPET_SKIP_LINE_REGEX.test(clean)) continue;
    picked.push(clean);
    if (picked.length >= 2) break;
  }

  if (picked.length === 0) return null;
  return picked.join(' / ').slice(0, 140).trim() || null;
}

/**
 * Resolves lyrics for a track strictly inside an approved canonical root:
 *  1. External sibling `.lrc` (if synced -> wins immediately so manual overrides work)
 *  2. Embedded lyrics read on demand from the audio file (synced preferred over unsynced)
 *  3. Fallback to unsynced external `.lrc` text if no synced lyrics exist anywhere
 */
export async function resolveTrackLyrics(
  canonicalRoot: string,
  trackRelativePath: string,
  lyricsRelativePath: string | null,
): Promise<LrcDocument | null> {
  let externalUnsyncedFallback: LrcDocument | null = null;

  if (lyricsRelativePath) {
    try {
      const safeLrcPath = resolveFileInsideApprovedRoot(canonicalRoot, lyricsRelativePath);
      const stat = fs.statSync(safeLrcPath);
      if (stat.size <= MAX_LRC_BYTES) {
        const raw = fs.readFileSync(safeLrcPath, 'utf8');
        const parsedLrc = parseLrc(raw);
        if (parsedLrc.lines.length > 0) {
          return normalizeLrcDocument({
            ...parsedLrc,
            synced: true,
            wordSynced: Boolean(parsedLrc.wordSynced),
            source: 'external_lrc',
          });
        }
        const plainExternal = parseUnsyncedLyrics(raw);
        if (plainExternal && plainExternal.lines.length > 0) {
          externalUnsyncedFallback = {
            ...plainExternal,
            synced: false,
            source: 'external_lrc',
          };
        }
      }
    } catch {
      // Fall through to embedded lyrics if external .lrc is unreadable/missing
    }
  }

  try {
    const safeAudioPath = resolveFileInsideApprovedRoot(canonicalRoot, trackRelativePath);
    const meta = await parseFile(safeAudioPath, {
      duration: false,
      skipCovers: true,
    });
    const embedded = extractEmbeddedLyricsFromMetadata(meta);
    if (embedded && embedded.synced !== false) {
      return embedded;
    }
    if (externalUnsyncedFallback) {
      return externalUnsyncedFallback;
    }
    if (embedded) {
      return embedded;
    }
  } catch {
    // If audio file cannot be parsed, still return external unsynced fallback if present
  }

  return externalUnsyncedFallback;
}
