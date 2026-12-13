import fs from 'node:fs';
import path from 'node:path';
import type {
  AnimatedArtworkDownloadProgress,
  AnimatedArtworkRecord,
  AppleAnimatedArtworkCandidate,
  AppleAnimatedArtworkVariant,
} from '../../shared/types';
import { buildAnimatedArtworkSafeKey, type LibraryDatabase } from '../db/database';
import { classifyFilesystemImportError, ManagedImportError } from '../errors/initErrors';

export const MAX_ANIMATED_ARTWORK_BYTES = 150 * 1024 * 1024; // 150 MB
const APPLE_REQUEST_TIMEOUT_MS = 8_000;
const APPLE_CONCURRENCY_LIMIT = 3;
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export const SUPPORTED_LOCAL_ANIMATED_EXTS: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export interface ParsedHlsStreamVariant {
  variant: 'square' | 'tall';
  width: number;
  height: number;
  bandwidth: number;
  codecs: string;
  codecFamily: 'h264' | 'hevc' | 'other';
  playlistUrl: string;
}

export interface ParsedHlsMediaPlaylist {
  initUrl: string | null;
  segmentUrls: string[];
  totalDurationSec: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/**
 * Strips common noisy edition/format suffixes from album metadata for fallback Apple Music search
 * (e.g. `(Original Motion Picture Soundtrack)`, `(Deluxe Edition)`, `[FLAC]`, `[24-bit]`).
 */
export function cleanMetadataSearchTerm(raw: string): string {
  return raw
    .replace(
      /\s*[\(\[]\s*(?:original\s+motion\s+picture\s+soundtrack|deluxe(?:\s+edition|\s+version)?|super\s+deluxe|expanded(?:\s+edition)?|remaster(?:ed)?(?:\s+\d{4})?|bonus\s+track(?:s)?(?:\s+edition)?|anniversary\s+edition|flac|alac|mp3|wav|24-?bit|16-?bit|hi-?res|explicit|clean|explicit\s+version)\s*[\)\]]/gi,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function classifyCodecFamily(codecs: string): 'h264' | 'hevc' | 'other' {
  const lower = codecs.toLowerCase();
  if (lower.includes('avc1') || lower.includes('avc3')) return 'h264';
  if (lower.includes('hvc1') || lower.includes('hev1')) return 'hevc';
  return 'other';
}

function parseAttributeList(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    attrs[match[1]] = match[3] !== undefined ? match[3] : match[4];
  }
  return attrs;
}

/**
 * Parses an HLS master `.m3u8` playlist (`#EXT-X-STREAM-INF`) into deduplicated,
 * resolution-and-codec-labeled variants (sorting Chromium-universal H.264 `avc1` first).
 */
export function parseHlsMasterPlaylist(
  m3u8Text: string,
  baseUrl: string,
  variant: 'square' | 'tall',
): ParsedHlsStreamVariant[] {
  const lines = m3u8Text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const parsed: ParsedHlsStreamVariant[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
    let nextUri = '';
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j].startsWith('#')) {
        nextUri = lines[j];
        i = j;
        break;
      }
    }
    if (!nextUri) continue;

    let resolvedUrl: string;
    try {
      resolvedUrl = new URL(nextUri, baseUrl).toString();
    } catch {
      continue;
    }

    const resMatch = /^(\d+)x(\d+)$/i.exec(attrs.RESOLUTION || '');
    const width = resMatch ? Number.parseInt(resMatch[1], 10) : 0;
    const height = resMatch ? Number.parseInt(resMatch[2], 10) : 0;
    const bandwidth =
      Number.parseInt(attrs['AVERAGE-BANDWIDTH'] || attrs.BANDWIDTH || '0', 10) || 0;
    const codecs = attrs.CODECS || '';
    const codecFamily = classifyCodecFamily(codecs);

    if (width <= 0 || height <= 0) continue;
    parsed.push({
      variant,
      width,
      height,
      bandwidth,
      codecs,
      codecFamily,
      playlistUrl: resolvedUrl,
    });
  }

  // Deduplicate by (variant, width, height, codecFamily), keeping highest bandwidth for each bucket
  const bestByBucket = new Map<string, ParsedHlsStreamVariant>();
  for (const item of parsed) {
    const key = `${item.variant}:${item.width}x${item.height}:${item.codecFamily}`;
    const prev = bestByBucket.get(key);
    if (!prev || item.bandwidth > prev.bandwidth) {
      bestByBucket.set(key, item);
    }
  }

  const codecRank = (c: ParsedHlsStreamVariant['codecFamily']): number =>
    c === 'h264' ? 0 : c === 'hevc' ? 1 : 2;

  return Array.from(bestByBucket.values()).sort((a, b) => {
    const cr = codecRank(a.codecFamily) - codecRank(b.codecFamily);
    if (cr !== 0) return cr;
    if (b.width * b.height !== a.width * a.height) {
      return b.width * b.height - a.width * a.height;
    }
    return b.bandwidth - a.bandwidth;
  });
}

/**
 * Parses an HLS media `.m3u8` playlist to extract `#EXT-X-MAP` init segment URI,
 * ordered fMP4 media segment URIs, and total loop duration in seconds.
 */
export function parseHlsMediaPlaylist(
  m3u8Text: string,
  baseUrl: string,
): ParsedHlsMediaPlaylist {
  const lines = m3u8Text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let initUrl: string | null = null;
  const segmentUrls: string[] = [];
  let totalDurationSec = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        try {
          initUrl = new URL(attrs.URI, baseUrl).toString();
        } catch {
          // ignore
        }
      }
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const durStr = line.slice('#EXTINF:'.length).split(',')[0];
      const dur = Number.parseFloat(durStr);
      if (Number.isFinite(dur) && dur > 0) {
        totalDurationSec += dur;
      }
      continue;
    }
    if (!line.startsWith('#')) {
      try {
        segmentUrls.push(new URL(line, baseUrl).toString());
      } catch {
        // ignore
      }
    }
  }

  return {
    initUrl,
    segmentUrls,
    totalDurationSec: Number(totalDurationSec.toFixed(3)),
  };
}

/**
 * Computes exact byte size of an HLS fMP4 variant by summing `Content-Length` via `HEAD`
 * requests on `#EXT-X-MAP` + segment URLs, falling back to `(bandwidth * duration) / 8`.
 */
export async function computeHlsVariantSizeBytes(
  mediaPlaylist: ParsedHlsMediaPlaylist,
  bandwidth: number,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ estimatedBytes: number; exactBytes: boolean }> {
  const urls = [
    ...(mediaPlaylist.initUrl ? [mediaPlaylist.initUrl] : []),
    ...mediaPlaylist.segmentUrls,
  ];
  if (urls.length > 0 && urls.length <= 24) {
    let sum = 0;
    let allKnown = true;
    for (const u of urls) {
      try {
        const res = await fetchImpl(u, {
          method: 'HEAD',
          headers: { 'User-Agent': 'SFM-Desktop-Radio/1.0' },
          signal: signal ?? AbortSignal.timeout(4_000),
        });
        const cl = Number.parseInt(res.headers.get('content-length') || '', 10);
        if (res.ok && Number.isFinite(cl) && cl > 0) {
          sum += cl;
        } else {
          allKnown = false;
          break;
        }
      } catch {
        allKnown = false;
        break;
      }
    }
    if (allKnown && sum > 0) {
      return { estimatedBytes: sum, exactBytes: true };
    }
  }

  const dur = mediaPlaylist.totalDurationSec > 0 ? mediaPlaylist.totalDurationSec : 8;
  const fallback = bandwidth > 0 ? Math.round((bandwidth * dur) / 8) : 0;
  return { estimatedBytes: fallback, exactBytes: false };
}

/**
 * Extracts Apple Music `editorialVideo` HLS master `.m3u8` URLs (`square` and `tall`)
 * from a public `music.apple.com` album page HTML document.
 */
export function extractEditorialVideoUrlsFromHtml(
  html: string,
): Array<{ variant: 'square' | 'tall'; masterUrl: string }> {
  const unescaped = html
    .replace(/\\u002F/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');

  const found = new Map<string, { variant: 'square' | 'tall'; masterUrl: string }>();

  const squareRe =
    /"(?:motionDetailSquare|motionSquareVideo1x1|motionSquareVideo)"\s*:\s*\{[^{}]{0,600}?"video"\s*:\s*"(https:\/\/[^"]+\.m3u8[^"]*)"/gi;
  let m: RegExpExecArray | null;
  while ((m = squareRe.exec(unescaped)) !== null) {
    found.set(`square:${m[1]}`, { variant: 'square', masterUrl: m[1] });
  }

  const tallRe =
    /"(?:motionDetailTall|motionTallVideo3x4|motionTallVideo)"\s*:\s*\{[^{}]{0,600}?"video"\s*:\s*"(https:\/\/[^"]+\.m3u8[^"]*)"/gi;
  while ((m = tallRe.exec(unescaped)) !== null) {
    found.set(`tall:${m[1]}`, { variant: 'tall', masterUrl: m[1] });
  }

  // Fallback generic mvod.itunes.apple.com .m3u8 scan if JSON shape changed
  if (found.size === 0) {
    const genericRe = /https:\/\/mvod\.itunes\.apple\.com\/[^"'\\\s<>]+\.m3u8(?:\?[^"'\\\s<>]*)?/gi;
    while ((m = genericRe.exec(unescaped)) !== null) {
      const url = m[0];
      const variant: 'square' | 'tall' = /3x4|tall/i.test(url) ? 'tall' : 'square';
      found.set(`${variant}:${url}`, { variant, masterUrl: url });
    }
  }

  return Array.from(found.values());
}

/**
 * Pure-Node fMP4 segment stitcher: concatenates `#EXT-X-MAP` init segment + ordered fMP4
 * media segments atomically into a local `.mp4` file (zero `ffmpeg` dependency).
 */
export function stitchFmp4BuffersToFileAtomic(
  buffers: readonly Buffer[],
  destPath: string,
  maxBytes = MAX_ANIMATED_ARTWORK_BYTES,
): { fileSizeBytes: number } {
  let total = 0;
  for (const b of buffers) {
    total += b.byteLength;
    if (total > maxBytes) {
      throw new ManagedImportError(
        'ANIMATED_ART_TOO_LARGE',
        'Animated artwork exceeds the 150 MB size limit.',
        'Choose a lower resolution variant (e.g. 1080×1080) and try again.',
      );
    }
  }
  if (total < 64) {
    throw new ManagedImportError(
      'ANIMATED_ART_EMPTY',
      'Downloaded animated artwork stream was empty or truncated.',
      'Try selecting another resolution variant.',
    );
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    const fd = fs.openSync(tmpPath, 'w');
    try {
      for (const chunk of buffers) {
        fs.writeSync(fd, chunk);
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, destPath);
    return { fileSizeBytes: total };
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Lightweight header dimension parser for local GIF, WebP, and MP4/MOV (`tkhd`) files.
 */
export function parseLocalMediaDimensions(
  buf: Buffer,
  ext: string,
): { width: number | null; height: number | null } {
  try {
    if (ext === '.gif' && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (ext === '.webp' && buf.length >= 30 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
      const chunk = buf.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8X' && buf.length >= 30) {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { width: w, height: h };
      }
      if (chunk === 'VP8 ' && buf.length >= 30) {
        const w = buf.readUInt16LE(26) & 0x3fff;
        const h = buf.readUInt16LE(28) & 0x3fff;
        return { width: w, height: h };
      }
    }
    if ((ext === '.mp4' || ext === '.mov') && buf.length >= 96) {
      const tkhdIdx = buf.indexOf(Buffer.from('tkhd'));
      if (tkhdIdx > 0 && tkhdIdx + 88 <= buf.length) {
        const version = buf[tkhdIdx + 4];
        const widthOffset = version === 1 ? tkhdIdx + 88 : tkhdIdx + 76;
        if (widthOffset + 8 <= buf.length) {
          const w = Math.round(buf.readUInt32BE(widthOffset) / 65536);
          const h = Math.round(buf.readUInt32BE(widthOffset + 4) / 65536);
          if (w > 0 && h > 0 && w <= 8192 && h <= 8192) {
            return { width: w, height: h };
          }
        }
      }
    }
  } catch {
    // non-fatal
  }
  return { width: null, height: null };
}

function validateLocalAnimatedMagic(head: Buffer, ext: string, filename: string): void {
  if (head.length < 12) {
    throw new ManagedImportError(
      'INVALID_ANIMATED_ART',
      `${filename} is too small to be a valid video or animated image.`,
      'Select a valid .mp4, .webm, .mov, .webp, or .gif file.',
    );
  }
  if (ext === '.mp4' || ext === '.mov') {
    const ftyp = head.subarray(4, 8).toString('ascii');
    if (ftyp !== 'ftyp' && !head.subarray(0, 32).includes(Buffer.from('ftyp'))) {
      throw new ManagedImportError(
        'INVALID_ANIMATED_ART',
        `${filename} does not have a valid MP4/MOV ISO-BMFF header.`,
        'Select a standard H.264/HEVC .mp4 or .mov video loop.',
      );
    }
    return;
  }
  if (ext === '.webm') {
    if (head[0] !== 0x1a || head[1] !== 0x45 || head[2] !== 0xdf || head[3] !== 0xa3) {
      throw new ManagedImportError(
        'INVALID_ANIMATED_ART',
        `${filename} does not have a valid WebM EBML header.`,
        'Select a valid .webm video file.',
      );
    }
    return;
  }
  if (ext === '.webp') {
    if (
      head.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      head.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      throw new ManagedImportError(
        'INVALID_ANIMATED_ART',
        `${filename} does not have a valid RIFF WEBP header.`,
        'Select a valid animated .webp image.',
      );
    }
    return;
  }
  if (ext === '.gif') {
    const sig = head.subarray(0, 6).toString('ascii');
    if (sig !== 'GIF87a' && sig !== 'GIF89a') {
      throw new ManagedImportError(
        'INVALID_ANIMATED_ART',
        `${filename} does not have a valid GIF87a/GIF89a header.`,
        'Select a valid animated .gif image.',
      );
    }
  }
}

async function runBoundedConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  const runWorker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await worker(items[idx]);
    }
  };

  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

/**
 * Manages SFM's Apple Music-style Animated Artwork cache (`%APPDATA%/SFM/animated-artwork/`):
 * - Strictly user-triggered network searches (zero background or startup requests).
 * - Never writes into user music folders.
 * - Pure-Node HLS fMP4 download + local file import.
 */
export class AnimatedArtworkManager {
  private readonly db: LibraryDatabase;
  private readonly cacheDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly albumPageCache = new Map<string, CacheEntry<AppleAnimatedArtworkVariant[]>>();
  private activeDownloadAbort: AbortController | null = null;

  constructor(options: {
    db: LibraryDatabase;
    cacheDir: string;
    fetchImpl?: typeof fetch;
  }) {
    this.db = options.db;
    this.cacheDir = options.cacheDir;
    this.fetchImpl = options.fetchImpl ?? fetch;
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  getCacheDir(): string {
    return this.cacheDir;
  }

  cancelDownload(): boolean {
    if (!this.activeDownloadAbort) return false;
    this.activeDownloadAbort.abort();
    this.activeDownloadAbort = null;
    return true;
  }

  private removeExistingFilesForSafeKey(safeKey: string, keepFileName?: string): void {
    for (const ext of Object.keys(SUPPORTED_LOCAL_ANIMATED_EXTS)) {
      const name = `${safeKey}${ext}`;
      if (keepFileName && name === keepFileName) continue;
      const full = path.join(this.cacheDir, name);
      try {
        if (fs.existsSync(full)) fs.unlinkSync(full);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Option A: Imports a local `.mp4`, `.webm`, `.mov`, `.webp`, or `.gif` file atomically into
   * `%APPDATA%/SFM/animated-artwork/<safeKey><ext>` and activates it for `albumKey`.
   */
  importLocalFile(albumKey: string, sourcePath: string): AnimatedArtworkRecord {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(sourcePath);
    } catch (err) {
      throw classifyFilesystemImportError(err, path.basename(sourcePath) || 'animated artwork');
    }
    if (stat.isDirectory()) {
      throw new ManagedImportError(
        'IS_DIRECTORY',
        'Folders cannot be imported as animated artwork.',
        'Drop or browse for an .mp4, .webm, .mov, .webp, or .gif file.',
      );
    }
    if (stat.size <= 0 || stat.size > MAX_ANIMATED_ARTWORK_BYTES) {
      throw new ManagedImportError(
        'ANIMATED_ART_TOO_LARGE',
        `Animated artwork file must be between 1 byte and 150 MB.`,
        'Choose a smaller video loop or animated image.',
      );
    }

    const ext = path.extname(sourcePath).toLowerCase();
    const mimeType = SUPPORTED_LOCAL_ANIMATED_EXTS[ext];
    if (!mimeType) {
      throw new ManagedImportError(
        'INVALID_EXTENSION',
        `Unsupported animated artwork format "${ext || '(none)'}".`,
        'Supported formats: .mp4, .webm, .mov, .webp, and .gif.',
      );
    }

    const fd = fs.openSync(sourcePath, 'r');
    const prefix = Buffer.alloc(Math.min(stat.size, 65_536));
    try {
      fs.readSync(fd, prefix, 0, prefix.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    validateLocalAnimatedMagic(prefix, ext, path.basename(sourcePath));
    const dims = parseLocalMediaDimensions(prefix, ext);

    const safeKey = buildAnimatedArtworkSafeKey(albumKey);
    const destName = `${safeKey}${ext}`;
    const destPath = path.join(this.cacheDir, destName);
    const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;

    fs.mkdirSync(this.cacheDir, { recursive: true });
    try {
      fs.copyFileSync(sourcePath, tmpPath);
      fs.renameSync(tmpPath, destPath);
      this.removeExistingFilesForSafeKey(safeKey, destName);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw classifyFilesystemImportError(err, path.basename(sourcePath));
    }

    return this.db.setAnimatedArtwork({
      albumKey,
      filePath: destName,
      mimeType,
      width: dims.width,
      height: dims.height,
      fileSizeBytes: stat.size,
      variant: 'local',
      source: 'local',
      sourceLabel: path.basename(sourcePath),
    });
  }

  removeForAlbum(albumKey: string): { removed: boolean } {
    const removed = this.db.removeAnimatedArtwork(albumKey);
    const safeKey = buildAnimatedArtworkSafeKey(albumKey);
    this.removeExistingFilesForSafeKey(safeKey);
    return { removed: removed !== null };
  }

  private async fetchThumbnailDataUrl(url: string | undefined): Promise<string | null> {
    if (!url || !url.startsWith('https://')) return null;
    try {
      const res = await this.fetchImpl(url, {
        headers: { 'User-Agent': 'SFM-Desktop-Radio/1.0' },
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > 256 * 1024) return null;
      const ct = res.headers.get('content-type') || 'image/jpeg';
      return `data:${ct.split(';')[0]};base64,${buf.toString('base64')}`;
    } catch {
      return null;
    }
  }

  private async extractVariantsForAppleAlbumUrl(
    albumUrl: string,
  ): Promise<AppleAnimatedArtworkVariant[]> {
    const cached = this.albumPageCache.get(albumUrl);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    let html: string;
    try {
      const pageRes = await this.fetchImpl(albumUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: AbortSignal.timeout(APPLE_REQUEST_TIMEOUT_MS),
      });
      if (!pageRes.ok) {
        this.albumPageCache.set(albumUrl, {
          value: [],
          expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS,
        });
        return [];
      }
      html = await pageRes.text();
    } catch {
      this.albumPageCache.set(albumUrl, {
        value: [],
        expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS,
      });
      return [];
    }

    const masters = extractEditorialVideoUrlsFromHtml(html);
    if (masters.length === 0) {
      this.albumPageCache.set(albumUrl, {
        value: [],
        expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS,
      });
      return [];
    }

    const allParsed: ParsedHlsStreamVariant[] = [];
    for (const master of masters) {
      try {
        const mRes = await this.fetchImpl(master.masterUrl, {
          headers: { 'User-Agent': 'SFM-Desktop-Radio/1.0' },
          signal: AbortSignal.timeout(APPLE_REQUEST_TIMEOUT_MS),
        });
        if (!mRes.ok) continue;
        const text = await mRes.text();
        allParsed.push(...parseHlsMasterPlaylist(text, master.masterUrl, master.variant));
      } catch {
        // try next master
      }
    }

    // Keep top practical variants (up to 6: e.g. H.264 + HEVC across key square/tall resolutions)
    const selectedStreams = allParsed.slice(0, 6);
    const enriched: AppleAnimatedArtworkVariant[] = [];

    for (let idx = 0; idx < selectedStreams.length; idx += 1) {
      const stream = selectedStreams[idx];
      let durationSec = 0;
      let estimatedBytes = 0;
      let exactBytes = false;
      try {
        const pRes = await this.fetchImpl(stream.playlistUrl, {
          headers: { 'User-Agent': 'SFM-Desktop-Radio/1.0' },
          signal: AbortSignal.timeout(APPLE_REQUEST_TIMEOUT_MS),
        });
        if (pRes.ok) {
          const mediaText = await pRes.text();
          const media = parseHlsMediaPlaylist(mediaText, stream.playlistUrl);
          durationSec = media.totalDurationSec;
          const sizeInfo = await computeHlsVariantSizeBytes(media, stream.bandwidth, this.fetchImpl);
          estimatedBytes = sizeInfo.estimatedBytes;
          exactBytes = sizeInfo.exactBytes;
        }
      } catch {
        // keep bandwidth fallback if playlist failed
        if (stream.bandwidth > 0) {
          estimatedBytes = Math.round((stream.bandwidth * 8) / 8);
        }
      }

      enriched.push({
        id: `${stream.variant}-${stream.width}x${stream.height}-${stream.codecFamily}-${idx}`,
        variant: stream.variant,
        width: stream.width,
        height: stream.height,
        bandwidth: stream.bandwidth,
        codecs: stream.codecs,
        codecFamily: stream.codecFamily,
        playlistUrl: stream.playlistUrl,
        estimatedBytes,
        exactBytes,
        durationSec,
      });
    }

    this.albumPageCache.set(albumUrl, {
      value: enriched,
      expiresAt: Date.now() + (enriched.length > 0 ? CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS),
    });
    return enriched;
  }

  private async queryItunesAlbums(term: string): Promise<
    Array<{
      collectionId: number;
      collectionName: string;
      artistName: string;
      collectionViewUrl: string;
      artworkUrl100?: string;
      releaseDate?: string;
    }>
  > {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=album&limit=8`;
    const res = await this.fetchImpl(url, {
      headers: { 'User-Agent': 'SFM-Desktop-Radio/1.0' },
      signal: AbortSignal.timeout(APPLE_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Apple Music search returned HTTP ${res.status}.`);
    }
    const body = (await res.json()) as {
      results?: Array<{
        collectionId?: number;
        collectionName?: string;
        artistName?: string;
        collectionViewUrl?: string;
        artworkUrl100?: string;
        releaseDate?: string;
      }>;
    };
    return (body.results ?? []).filter(
      (r): r is {
        collectionId: number;
        collectionName: string;
        artistName: string;
        collectionViewUrl: string;
        artworkUrl100?: string;
        releaseDate?: string;
      } =>
        typeof r.collectionId === 'number' &&
        typeof r.collectionName === 'string' &&
        typeof r.artistName === 'string' &&
        typeof r.collectionViewUrl === 'string' &&
        r.collectionViewUrl.startsWith('https://music.apple.com/'),
    );
  }

  /**
   * Option B: Searches Apple Music's public catalogue for animated artwork matching
   * `(album, artist)` or a direct Apple Music album URL. Only called on explicit user action.
   */
  async searchAppleMusic(params: {
    album?: string;
    artist?: string;
    appleMusicUrl?: string;
  }): Promise<AppleAnimatedArtworkCandidate[]> {
    const directUrl = (params.appleMusicUrl ?? '').trim();
    if (directUrl) {
      if (!/^https:\/\/music\.apple\.com\//i.test(directUrl)) {
        throw new ManagedImportError(
          'INVALID_APPLE_URL',
          'Apple Music URL must start with https://music.apple.com/.',
          'Paste a valid Apple Music album link or search by Album & Artist.',
        );
      }
      const variants = await this.extractVariantsForAppleAlbumUrl(directUrl);
      if (variants.length === 0) return [];
      const idMatch = /\/(\d+)(?:\?|$)/.exec(directUrl);
      return [
        {
          collectionId: idMatch ? Number.parseInt(idMatch[1], 10) : Date.now(),
          albumName: params.album?.trim() || 'Apple Music Album',
          artistName: params.artist?.trim() || 'Apple Music',
          releaseYear: null,
          collectionViewUrl: directUrl,
          artworkDataUrl: null,
          variants,
        },
      ];
    }

    const rawAlbum = (params.album ?? '').trim();
    const rawArtist = (params.artist ?? '').trim();
    const primaryQuery = [rawAlbum, rawArtist].filter(Boolean).join(' ').trim();
    if (!primaryQuery) {
      return [];
    }

    let itunesRows = await this.queryItunesAlbums(primaryQuery);
    const cleanedAlbum = cleanMetadataSearchTerm(rawAlbum);
    const cleanedQuery = [cleanedAlbum, rawArtist].filter(Boolean).join(' ').trim();

    if (itunesRows.length === 0 && cleanedQuery && cleanedQuery !== primaryQuery) {
      itunesRows = await this.queryItunesAlbums(cleanedQuery);
    }

    const enrichRows = async (rows: typeof itunesRows): Promise<AppleAnimatedArtworkCandidate[]> => {
      const processed = await runBoundedConcurrency(
        rows,
        APPLE_CONCURRENCY_LIMIT,
        async (row) => {
          const variants = await this.extractVariantsForAppleAlbumUrl(row.collectionViewUrl);
          if (variants.length === 0) return null;
          const artworkDataUrl = await this.fetchThumbnailDataUrl(row.artworkUrl100);
          const releaseYear = row.releaseDate
            ? Number.parseInt(row.releaseDate.slice(0, 4), 10) || null
            : null;
          return {
            collectionId: row.collectionId,
            albumName: row.collectionName,
            artistName: row.artistName,
            releaseYear,
            collectionViewUrl: row.collectionViewUrl,
            artworkDataUrl,
            variants,
          } satisfies AppleAnimatedArtworkCandidate;
        },
      );
      return processed.filter((x): x is AppleAnimatedArtworkCandidate => x !== null);
    };

    let candidates = await enrichRows(itunesRows);

    // If exact query returned albums without animated art, retry with cleaned title suffix stripped
    if (candidates.length === 0 && cleanedQuery && cleanedQuery !== primaryQuery) {
      const fallbackRows = await this.queryItunesAlbums(cleanedQuery);
      const seenIds = new Set(itunesRows.map((r) => r.collectionId));
      const freshRows = fallbackRows.filter((r) => !seenIds.has(r.collectionId));
      if (freshRows.length > 0) {
        candidates = await enrichRows(freshRows);
      }
    }

    return candidates;
  }

  /**
   * Downloads an Apple Music HLS fMP4 variant (init `#EXT-X-MAP` + media segments) purely in Node
   * and saves it atomically as `<animated-artwork>/<safeKey>.mp4`.
   */
  async downloadAndApplyVariant(params: {
    albumKey: string;
    playlistUrl: string;
    variant: 'square' | 'tall';
    width: number;
    height: number;
    sourceLabel: string;
    onProgress?: (progress: AnimatedArtworkDownloadProgress) => void;
  }): Promise<AnimatedArtworkRecord> {
    if (!/^https:\/\/[^/\s]+\.apple\.com\//i.test(params.playlistUrl)) {
      throw new ManagedImportError(
        'INVALID_PLAYLIST_URL',
        'Animated artwork playlist URL must point to an official Apple media host.',
        'Choose a variant from the Apple Music search results.',
      );
    }

    this.cancelDownload();
    const controller = new AbortController();
    this.activeDownloadAbort = controller;

    try {
      params.onProgress?.({
        albumKey: params.albumKey,
        percent: 2,
        receivedBytes: 0,
        totalBytes: 0,
        phase: 'fetching',
      });

      const plRes = await this.fetchImpl(params.playlistUrl, {
        headers: { 'User-Agent': 'SFM-Desktop-Radio/1.0' },
        signal: controller.signal,
      });
      if (!plRes.ok) {
        throw new Error(`Failed to fetch HLS variant playlist (HTTP ${plRes.status}).`);
      }
      const plText = await plRes.text();
      const media = parseHlsMediaPlaylist(plText, params.playlistUrl);
      const segmentUrls = [
        ...(media.initUrl ? [media.initUrl] : []),
        ...media.segmentUrls,
      ];
      if (segmentUrls.length === 0) {
        throw new Error('HLS variant playlist contained no downloadable fMP4 segments.');
      }

      const buffers: Buffer[] = [];
      let receivedBytes = 0;

      for (let i = 0; i < segmentUrls.length; i += 1) {
        if (controller.signal.aborted) {
          throw new ManagedImportError(
            'DOWNLOAD_CANCELLED',
            'Animated artwork download was cancelled.',
            'Select any variant to download again.',
          );
        }

        const segRes = await this.fetchImpl(segmentUrls[i], {
          headers: { 'User-Agent': 'SFM-Desktop-Radio/1.0' },
          signal: controller.signal,
        });
        if (!segRes.ok) {
          throw new Error(`Failed to download segment ${i + 1}/${segmentUrls.length} (HTTP ${segRes.status}).`);
        }

        const segBuf = Buffer.from(await segRes.arrayBuffer());
        receivedBytes += segBuf.byteLength;
        if (receivedBytes > MAX_ANIMATED_ARTWORK_BYTES) {
          throw new ManagedImportError(
            'ANIMATED_ART_TOO_LARGE',
            'Animated artwork stream exceeded the 150 MB safety cap.',
            'Choose a smaller resolution variant and try again.',
          );
        }
        buffers.push(segBuf);

        const percent = Math.min(95, Math.round(((i + 1) / segmentUrls.length) * 95));
        params.onProgress?.({
          albumKey: params.albumKey,
          percent,
          receivedBytes,
          totalBytes: Math.round((receivedBytes / (i + 1)) * segmentUrls.length),
          phase: 'downloading',
        });
      }

      params.onProgress?.({
        albumKey: params.albumKey,
        percent: 98,
        receivedBytes,
        totalBytes: receivedBytes,
        phase: 'saving',
      });

      const safeKey = buildAnimatedArtworkSafeKey(params.albumKey);
      const destName = `${safeKey}.mp4`;
      const destPath = path.join(this.cacheDir, destName);
      const { fileSizeBytes } = stitchFmp4BuffersToFileAtomic(buffers, destPath);
      this.removeExistingFilesForSafeKey(safeKey, destName);

      const saved = this.db.setAnimatedArtwork({
        albumKey: params.albumKey,
        filePath: destName,
        mimeType: 'video/mp4',
        width: params.width > 0 ? params.width : null,
        height: params.height > 0 ? params.height : null,
        fileSizeBytes,
        variant: params.variant,
        source: 'apple_music',
        sourceLabel: params.sourceLabel,
      });

      params.onProgress?.({
        albumKey: params.albumKey,
        percent: 100,
        receivedBytes: fileSizeBytes,
        totalBytes: fileSizeBytes,
        phase: 'saving',
      });

      return saved;
    } finally {
      if (this.activeDownloadAbort === controller) {
        this.activeDownloadAbort = null;
      }
    }
  }
}
