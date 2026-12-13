import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AnimatedArtworkManager,
  cleanMetadataSearchTerm,
  computeHlsVariantSizeBytes,
  extractEditorialVideoUrlsFromHtml,
  parseHlsMasterPlaylist,
  parseHlsMediaPlaylist,
  stitchFmp4BuffersToFileAtomic,
} from '../src/main/artwork/appleAnimatedArtwork';
import { buildAnimatedArtworkSafeKey, LibraryDatabase } from '../src/main/db/database';
import { handleMediaProtocolRequest } from '../src/main/protocol/mediaProtocol';
import { VoicePresetStore } from '../src/main/tts/voiceModelManager';
import { extractVoiceZipArchive } from '../src/main/tts/zipVoiceExtractor';
import {
  buildInitialArtworkSearchQuery,
  formatVariantSizeLabel,
} from '../src/renderer/components/AnimatedArtworkModal';
import { computeTrackAlbumKey } from '../src/shared/types';
import {
  getPocketPresetUpstreamUrl,
  isAnyValidVoiceId,
  isCustomVoiceId,
  KOKORO_UPSTREAM_ASSETS,
  VOICE_PROFILES,
} from '../src/shared/voices';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function buildTinyZip(entries: Array<{ name: string; data: Buffer; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const compressed = entry.deflate ? zlib.deflateRawSync(entry.data) : entry.data;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeFakeWavBuffer(size = 128): Buffer {
  const buf = Buffer.alloc(Math.max(44, size));
  buf.write('RIFF', 0);
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WAVE', 8);
  return buf;
}

function makeFakeSafetensorsBuffer(): Buffer {
  const headerJson = Buffer.from('{"voice":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(headerJson.length), 0);
  return Buffer.concat([len, headerJson, Buffer.alloc(32, 7)]);
}

describe('Part 1: Upstream Voice Registry, Custom Import, ZIP Security & Cache Clear', () => {
  it('maps official upstream URLs for Kokoro-82M and all 8 Pocket TTS presets cleanly', () => {
    expect(KOKORO_UPSTREAM_ASSETS.onnx.url).toContain(
      'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx',
    );
    expect(KOKORO_UPSTREAM_ASSETS.voices.url).toContain(
      'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin',
    );

    const pocketProfiles = VOICE_PROFILES.filter((v) => v.engine === 'pocket');
    expect(pocketProfiles).toHaveLength(8);
    for (const p of pocketProfiles) {
      const url = getPocketPresetUpstreamUrl(p.presetKey);
      expect(url).toMatch(/^https:\/\/huggingface\.co\/kyutai\//);
      expect(url).toContain(`${p.presetKey}.safetensors`);
    }
    expect(getPocketPresetUpstreamUrl('../evil')).toBeNull();
  });

  it('imports custom .wav, .safetensors, and .zip voices while rejecting Zip Slip and preserving curated voices', async () => {
    const tmp = makeTempDir('sfm-custom-voices-');
    const voicesDir = path.join(tmp, 'voices');
    const staging = path.join(tmp, 'drop');
    fs.mkdirSync(staging, { recursive: true });

    const store = new VoicePresetStore(voicesDir);

    // Seed a downloaded curated Pocket preset to verify coexistence & cache clear
    fs.writeFileSync(store.getPocketPresetPath('azelma'), makeFakeSafetensorsBuffer());
    expect(store.isVoiceProvisioned('pocket:azelma')).toBe(true);

    // 1. Import .wav custom voice
    const wavPath = path.join(staging, 'Midnight_Host.wav');
    fs.writeFileSync(wavPath, makeFakeWavBuffer(256));
    const wavImported = await store.importCustomVoiceFiles([wavPath]);
    expect(wavImported).toHaveLength(1);
    expect(isCustomVoiceId(wavImported[0].id)).toBe(true);
    expect(isAnyValidVoiceId(wavImported[0].id)).toBe(true);
    expect(wavImported[0].displayName).toBe('Midnight Host');
    expect(wavImported[0].format).toBe('wav');
    expect(store.isVoiceProvisioned(wavImported[0].id)).toBe(true);

    // 2. Import .safetensors custom voice
    const stPath = path.join(staging, 'Velvet_Clone.safetensors');
    fs.writeFileSync(stPath, makeFakeSafetensorsBuffer());
    const stImported = await store.importCustomVoiceFiles([stPath]);
    expect(stImported).toHaveLength(1);
    expect(stImported[0].format).toBe('safetensors');

    // 3. Import clean .zip archive with __MACOSX noise filtered out
    const cleanZip = path.join(staging, 'Studio_Pack.zip');
    fs.writeFileSync(
      cleanZip,
      buildTinyZip([
        { name: '__MACOSX/._ghost.wav', data: Buffer.from('garbage') },
        { name: 'voice_clip.wav', data: makeFakeWavBuffer(192), deflate: true },
      ]),
    );
    const zipImported = await store.importCustomVoiceFiles([cleanZip]);
    expect(zipImported).toHaveLength(1);
    expect(zipImported[0].displayName).toBe('Studio Pack');
    expect(store.listCustomVoices()).toHaveLength(3);

    // 4. Reject Zip Slip path traversal
    const evilZip = path.join(staging, 'evil.zip');
    fs.writeFileSync(
      evilZip,
      buildTinyZip([{ name: '../../escape.wav', data: makeFakeWavBuffer(64) }]),
    );
    expect(() => extractVoiceZipArchive(evilZip, path.join(tmp, 'out'))).toThrow(/unsafe|traversal/i);

    // 5. Clear downloaded curated voice cache without deleting custom imported voices
    const cleared = store.clearDownloadedVoiceCache();
    expect(cleared.removedFiles).toBeGreaterThanOrEqual(1);
    expect(store.isVoiceProvisioned('pocket:azelma')).toBe(false);
    expect(store.listCustomVoices()).toHaveLength(3);

    // 6. Remove a custom voice cleanly
    const rem = store.removeCustomVoice(wavImported[0].id);
    expect(rem.removed).toBe(true);
    expect(store.listCustomVoices()).toHaveLength(2);
  });
});

describe('Part 2: Apple Music HLS Parser, Pure-Node fMP4 Stitching, Migration v9 & Media Protocol', () => {
  it('parses HLS master & media playlists, prioritizes H.264, and computes exact & fallback byte sizes', async () => {
    const masterUrl = 'https://mvod.itunes.apple.com/itunes-assets/HLSMaster.m3u8';
    const masterM3u8 = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-STREAM-INF:BANDWIDTH=6200000,AVERAGE-BANDWIDTH=5800000,RESOLUTION=2160x2160,CODECS="hvc1.2.4.L150.B0"',
      'hevc_2160.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3800000,AVERAGE-BANDWIDTH=3600000,RESOLUTION=1080x1080,CODECS="avc1.640028"',
      'avc_1080.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=720x720,CODECS="avc1.64001f"',
      'avc_720.m3u8',
    ].join('\n');

    const streams = parseHlsMasterPlaylist(masterM3u8, masterUrl, 'square');
    expect(streams).toHaveLength(3);
    // H.264 sorted first, highest resolution first
    expect(streams[0].codecFamily).toBe('h264');
    expect(streams[0].width).toBe(1080);
    expect(streams[0].height).toBe(1080);
    expect(streams[1].codecFamily).toBe('h264');
    expect(streams[1].width).toBe(720);
    expect(streams[2].codecFamily).toBe('hevc');
    expect(streams[2].width).toBe(2160);

    const mediaM3u8 = [
      '#EXTM3U',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:4.000,',
      'seg1.m4s',
      '#EXTINF:4.000,',
      'seg2.m4s',
    ].join('\n');
    const media = parseHlsMediaPlaylist(mediaM3u8, streams[0].playlistUrl);
    expect(media.initUrl).toBe('https://mvod.itunes.apple.com/itunes-assets/init.mp4');
    expect(media.segmentUrls).toHaveLength(2);
    expect(media.totalDurationSec).toBe(8);

    // Exact HEAD Content-Length sum
    const exactFetch = (async () =>
      new Response(null, { status: 200, headers: { 'content-length': '100000' } })) as unknown as typeof fetch;
    const exactSize = await computeHlsVariantSizeBytes(media, 3_600_000, exactFetch);
    expect(exactSize).toEqual({ estimatedBytes: 300_000, exactBytes: true });
    expect(formatVariantSizeLabel(3_800_000, true)).toBe('3.62 MB');

    // Bandwidth fallback when HEAD lacks Content-Length
    const noLenFetch = (async () => new Response(null, { status: 405 })) as unknown as typeof fetch;
    const estSize = await computeHlsVariantSizeBytes(media, 3_600_000, noLenFetch);
    expect(estSize).toEqual({ estimatedBytes: 3_600_000, exactBytes: false });
    expect(formatVariantSizeLabel(3_600_000, false)).toBe('~3.43 MB');
  });

  it('extracts Apple editorialVideo square & tall master URLs from album HTML', () => {
    const html = `
      <script>
        {"editorialVideo":{"motionDetailSquare":{"video":"https:\\/\\/mvod.itunes.apple.com\\/a\\/square.m3u8"},"motionDetailTall":{"video":"https:\\/\\/mvod.itunes.apple.com\\/a\\/tall.m3u8"}}}
      </script>
    `;
    const urls = extractEditorialVideoUrlsFromHtml(html);
    expect(urls).toEqual([
      { variant: 'square', masterUrl: 'https://mvod.itunes.apple.com/a/square.m3u8' },
      { variant: 'tall', masterUrl: 'https://mvod.itunes.apple.com/a/tall.m3u8' },
    ]);
  });

  it('stitches fMP4 buffers, persists Migration v9 animated_artwork CRUD, and serves Range 206 + rejects traversal 403', async () => {
    const tmp = makeTempDir('sfm-anim-art-');
    const db = new LibraryDatabase(path.join(tmp, 'sfm.sqlite'), path.join(tmp, 'art'));
    const animDir = path.join(tmp, 'animated-artwork');

    try {
      const albumKey = computeTrackAlbumKey({
        embeddedAlbum: 'Random Access Memories',
        relativePath: 'Daft Punk/01.flac',
      });
      expect(albumKey).toBe('album:random access memories');

      const safeKey = buildAnimatedArtworkSafeKey(albumKey);
      const outMp4 = path.join(animDir, `${safeKey}.mp4`);
      const initSeg = Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypisom'), Buffer.alloc(64, 1)]);
      const mediaSeg = Buffer.concat([Buffer.from('\x00\x00\x00\x20moof'), Buffer.alloc(256, 2)]);
      const stitched = stitchFmp4BuffersToFileAtomic([initSeg, mediaSeg], outMp4);
      expect(stitched.fileSizeBytes).toBe(initSeg.length + mediaSeg.length);

      const saved = db.setAnimatedArtwork({
        albumKey,
        filePath: `${safeKey}.mp4`,
        mimeType: 'video/mp4',
        width: 1080,
        height: 1080,
        fileSizeBytes: stitched.fileSizeBytes,
        variant: 'square',
        source: 'apple_music',
        sourceLabel: 'Random Access Memories — Daft Punk',
      });
      expect(saved.mediaUrl).toContain(`sfm-media://animated-art/${safeKey}`);
      expect(db.getAnimatedArtwork(albumKey)?.width).toBe(1080);
      expect(Object.keys(db.listAnimatedArtworkMap())).toContain(albumKey);

      // Verify sfm-media://animated-art/<safeKey> HTTP 206 Partial Content Range streaming
      const rangeResp = handleMediaProtocolRequest(
        new Request(`sfm-media://animated-art/${safeKey}`, {
          headers: { Range: 'bytes=0-63' },
        }),
        db,
        null,
        animDir,
      );
      expect(rangeResp.status).toBe(206);
      expect(rangeResp.headers.get('content-type')).toBe('video/mp4');
      expect(rangeResp.headers.get('content-range')).toBe(`bytes 0-63/${stitched.fileSizeBytes}`);

      // Verify path traversal rejection (403)
      const traversalResp = handleMediaProtocolRequest(
        new Request('sfm-media://animated-art/..%2Fsecret'),
        db,
        null,
        animDir,
      );
      expect(traversalResp.status).toBe(403);

      // Verify local GIF file import + dimension parsing
      const gifPath = path.join(tmp, 'loop.gif');
      const gifBuf = Buffer.alloc(64);
      gifBuf.write('GIF89a', 0, 'ascii');
      gifBuf.writeUInt16LE(640, 6);
      gifBuf.writeUInt16LE(640, 8);
      fs.writeFileSync(gifPath, gifBuf);

      const manager = new AnimatedArtworkManager({ db, cacheDir: animDir });
      const localRec = manager.importLocalFile(albumKey, gifPath);
      expect(localRec.source).toBe('local');
      expect(localRec.mimeType).toBe('image/gif');
      expect(localRec.width).toBe(640);
      expect(localRec.height).toBe(640);
      expect(fs.existsSync(outMp4)).toBe(false); // replaced old mp4 cleanly

      const removed = manager.removeForAlbum(albumKey);
      expect(removed.removed).toBe(true);
      expect(db.getAnimatedArtwork(albumKey)).toBeNull();
    } finally {
      db.close();
    }
  });

  it('prefills AnimatedArtworkModal search from track metadata and cleans noisy suffixes', () => {
    expect(
      buildInitialArtworkSearchQuery({
        albumKey: 'album:interstellar (original motion picture soundtrack)',
        albumTitle: 'Interstellar (Original Motion Picture Soundtrack)',
        artistName: 'Hans Zimmer',
      }),
    ).toEqual({
      album: 'Interstellar (Original Motion Picture Soundtrack)',
      artist: 'Hans Zimmer',
    });

    expect(
      buildInitialArtworkSearchQuery({
        albumKey: 'singles:unsorted',
        albumTitle: 'Unknown Album',
        artistName: 'Unknown Artist',
      }),
    ).toEqual({ album: '', artist: '' });

    expect(
      cleanMetadataSearchTerm('Interstellar (Original Motion Picture Soundtrack) [FLAC]'),
    ).toBe('Interstellar');
    expect(cleanMetadataSearchTerm('Random Access Memories (Deluxe Edition) [24-bit]')).toBe(
      'Random Access Memories',
    );
  });
});
