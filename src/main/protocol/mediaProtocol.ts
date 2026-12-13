import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { LibraryDatabase } from '../db/database';
import { resolveFileInsideApprovedRoot } from '../security/pathGuard';
import type { VoiceAvatarCache } from '../tts/voiceAvatarCache';

export const MEDIA_SCHEME = 'sfm-media';

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg; codecs=opus',
};

const ART_MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

const ANIMATED_ART_MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const ART_HASH_REGEX = /^[a-f0-9]{16,64}$/;
const ANIMATED_ART_KEY_REGEX = /^[a-f0-9]{16,64}$/;

export interface ParsedByteRange {
  start: number;
  end: number;
}

export function parseByteRangeHeader(rangeHeader: string, totalSize: number): ParsedByteRange | 'invalid' | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return 'invalid';

  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return 'invalid';

  let start: number;
  let end: number;

  if (startStr === '') {
    // Suffix byte range: bytes=-500
    const suffixLen = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return 'invalid';
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr ? Math.min(Number.parseInt(endStr, 10), totalSize - 1) : totalSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return 'invalid';
  }

  return { start, end };
}

function streamFileResponse(
  filePath: string,
  contentType: string,
  rangeHeader: string | null,
  cacheControl = 'no-store',
): Response {
  const stat = fs.statSync(filePath);
  const totalSize = stat.size;

  if (rangeHeader) {
    const parsed = parseByteRangeHeader(rangeHeader, totalSize);
    if (parsed === 'invalid') {
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': `bytes */${totalSize}`,
          'Accept-Ranges': 'bytes',
        },
      });
    }
    if (parsed) {
      const length = parsed.end - parsed.start + 1;
      const nodeStream = fs.createReadStream(filePath, {
        start: parsed.start,
        end: parsed.end,
      });
      const webStream = Readable.toWeb(nodeStream) as ReadableStream;
      return new Response(webStream, {
        status: 206,
        headers: {
          'Content-Type': contentType,
          'Content-Range': `bytes ${parsed.start}-${parsed.end}/${totalSize}`,
          'Content-Length': String(length),
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
          'Cache-Control': cacheControl,
        },
      });
    }
  }

  const nodeStream = fs.createReadStream(filePath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream;
  return new Response(webStream, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(totalSize),
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
      'Cache-Control': cacheControl,
    },
  });
}

function tryBuildThumbnailFile(sourcePath: string, destThumbPath: string, maxDim = 320): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronMod = require('electron') as {
      nativeImage?: {
        createFromBuffer: (buf: Buffer) => {
          isEmpty: () => boolean;
          getSize: () => { width: number; height: number };
          resize: (opts: { width?: number; height?: number; quality?: string }) => {
            toJPEG: (q: number) => Buffer;
          };
          toJPEG: (q: number) => Buffer;
        };
      };
    };
    const nativeImage = electronMod?.nativeImage;
    if (!nativeImage) return false;
    const raw = fs.readFileSync(sourcePath);
    const img = nativeImage.createFromBuffer(raw);
    if (img.isEmpty()) return false;
    const { width, height } = img.getSize();
    const resized =
      width > maxDim || height > maxDim
        ? width >= height
          ? img.resize({ width: maxDim, quality: 'good' })
          : img.resize({ height: maxDim, quality: 'good' })
        : img;
    const jpg = resized.toJPEG(82);
    if (!jpg || jpg.byteLength === 0) return false;
    const tmp = `${destThumbPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, jpg);
    fs.renameSync(tmp, destThumbPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure request handler for `sfm-media://track/<id>`, `sfm-media://art/<hash>`,
 * and `sfm-media://voice-avatar/<safeVoiceId>`.
 * Revalidates canonical approved-root containment on EVERY file open (ADR-011).
 */
export function handleMediaProtocolRequest(
  request: Request,
  db: LibraryDatabase,
  voiceAvatarCache?: VoiceAvatarCache | null,
  animatedArtworkDir?: string | null,
): Response {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return new Response('Bad request', { status: 400 });
  }

  if (url.protocol !== `${MEDIA_SCHEME}:`) {
    return new Response('Forbidden protocol', { status: 403 });
  }

  const segment = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  if (!segment || segment.includes('/') || segment.includes('\\') || segment.includes('..')) {
    return new Response('Forbidden', { status: 403 });
  }

  if (url.hostname === 'track') {
    if (!/^\d+$/.test(segment)) {
      return new Response('Invalid track ID', { status: 400 });
    }
    const trackId = Number.parseInt(segment, 10);
    const info = db.getTrackWithRoot(trackId);
    if (!info) {
      return new Response('Track not found', { status: 404 });
    }
    if (info.root.status !== 'active') {
      return new Response('Root unavailable', { status: 404 });
    }

    let safeFilePath: string;
    try {
      safeFilePath = resolveFileInsideApprovedRoot(info.root.canonicalPath, info.track.relativePath);
    } catch {
      db.markTrackUnavailable(trackId);
      return new Response('Forbidden or missing track', { status: 403 });
    }

    const ext = path.extname(safeFilePath).toLowerCase();
    const contentType = AUDIO_MIME_BY_EXT[ext] ?? 'application/octet-stream';
    return streamFileResponse(safeFilePath, contentType, request.headers.get('range'));
  }

  if (url.hostname === 'art' || url.hostname === 'art-thumb') {
    if (!ART_HASH_REGEX.test(segment)) {
      return new Response('Invalid artwork hash', { status: 400 });
    }
    const artDir = db.getArtCacheDir();
    if (url.hostname === 'art-thumb') {
      const thumbName = `${segment}_thumb.jpg`;
      try {
        const existingThumb = resolveFileInsideApprovedRoot(artDir, thumbName);
        return streamFileResponse(existingThumb, 'image/jpeg', null, 'public, max-age=86400');
      } catch {
        // Lazily build 320px JPEG thumbnail from cached original artwork once
      }
      for (const ext of ['.jpg', '.png', '.webp']) {
        try {
          const safeArt = resolveFileInsideApprovedRoot(artDir, `${segment}${ext}`);
          const thumbPath = path.join(artDir, thumbName);
          if (tryBuildThumbnailFile(safeArt, thumbPath, 320)) {
            const builtThumb = resolveFileInsideApprovedRoot(artDir, thumbName);
            return streamFileResponse(builtThumb, 'image/jpeg', null, 'public, max-age=86400');
          }
          return streamFileResponse(safeArt, ART_MIME_BY_EXT[ext], null, 'public, max-age=86400');
        } catch {
          // try next extension
        }
      }
      return new Response('Artwork not found', { status: 404 });
    }

    for (const ext of ['.jpg', '.png', '.webp']) {
      const candidateName = `${segment}${ext}`;
      try {
        const safeArt = resolveFileInsideApprovedRoot(artDir, candidateName);
        return streamFileResponse(safeArt, ART_MIME_BY_EXT[ext], null, 'public, max-age=86400');
      } catch {
        // try next extension
      }
    }
    return new Response('Artwork not found', { status: 404 });
  }

  if (url.hostname === 'voice-avatar' || url.hostname === 'profile-avatar') {
    if (!voiceAvatarCache) {
      return new Response('Profile avatar cache unavailable', { status: 404 });
    }
    const safeAvatarPath = voiceAvatarCache.resolveAvatarFilePath(segment);
    if (!safeAvatarPath) {
      return new Response('Forbidden profile avatar ID', { status: 403 });
    }
    return streamFileResponse(safeAvatarPath, 'image/png', null);
  }

  if (url.hostname === 'animated-art') {
    if (!animatedArtworkDir) {
      return new Response('Animated artwork cache unavailable', { status: 404 });
    }
    if (!ANIMATED_ART_KEY_REGEX.test(segment)) {
      return new Response('Forbidden animated artwork key', { status: 403 });
    }
    for (const ext of ['.mp4', '.webm', '.mov', '.webp', '.gif']) {
      try {
        const safePath = resolveFileInsideApprovedRoot(animatedArtworkDir, `${segment}${ext}`);
        return streamFileResponse(
          safePath,
          ANIMATED_ART_MIME_BY_EXT[ext],
          request.headers.get('range'),
          'public, max-age=3600',
        );
      } catch {
        // try next extension
      }
    }
    return new Response('Animated artwork not found', { status: 404 });
  }

  return new Response('Not found', { status: 404 });
}
