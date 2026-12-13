import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  getSafeVoiceAvatarId,
  getVoiceProfileBySafeAvatarId,
  hexToRgbTuple,
  isValidSafeAvatarId,
  pickOrbPaletteForSeed,
  VOICE_PROFILES,
} from '../../shared/voices';
import { resolveFileInsideApprovedRoot } from '../security/pathGuard';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const MAX_AVATAR_PNG_BYTES = 512 * 1024;

export function isValidAvatarPng(buf: Buffer | Uint8Array): boolean {
  if (!buf || buf.byteLength < 24 || buf.byteLength > MAX_AVATAR_PNG_BYTES) {
    return false;
  }
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (buf[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export type GlassProfileStyle = 'orb' | 'prism';

/**
 * Generates a deterministic 128x128 frosted-glass emblem PNG in pure Node (zero network calls).
 * - `'orb'` (default, voice models): luminous diagonal glass gradient + equatorial ribbon wave + specular arc.
 * - `'prism'` (LLM models): faceted glass aurora rings + crisp refracted core + studio specular highlight.
 */
export function buildLocalGlassAvatarPng(
  orbPalette: readonly [string, string, string],
  size = 128,
  style: GlassProfileStyle = 'orb',
): Buffer {
  const c1 = hexToRgbTuple(orbPalette[0]);
  const c2 = hexToRgbTuple(orbPalette[1]);
  const c3 = hexToRgbTuple(orbPalette[2]);

  const stride = 1 + size * 4;
  const raw = Buffer.alloc(stride * size);

  for (let y = 0; y < size; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    const ny = (y / (size - 1)) * 2 - 1;

    for (let x = 0; x < size; x += 1) {
      const nx = (x / (size - 1)) * 2 - 1;
      const diag = Math.max(0, Math.min(1, (nx * 0.62 + ny * 0.78 + 1) * 0.5));
      const rad = Math.sqrt(nx * nx + ny * ny);

      let r =
        diag < 0.5
          ? c1[0] * (1 - diag * 2) + c2[0] * (diag * 2)
          : c2[0] * (2 - diag * 2) + c3[0] * (diag * 2 - 1);
      let g =
        diag < 0.5
          ? c1[1] * (1 - diag * 2) + c2[1] * (diag * 2)
          : c2[1] * (2 - diag * 2) + c3[1] * (diag * 2 - 1);
      let b =
        diag < 0.5
          ? c1[2] * (1 - diag * 2) + c2[2] * (diag * 2)
          : c2[2] * (2 - diag * 2) + c3[2] * (diag * 2 - 1);

      let highlight = 0;
      if (style === 'prism') {
        const ring = Math.exp(-Math.pow((rad - 0.52) / 0.14, 2)) * 0.42;
        const facet = Math.exp(-Math.pow((Math.abs(nx) + Math.abs(ny) - 0.62) / 0.18, 2)) * 0.24;
        highlight = ring + facet;
      } else {
        const waveY = Math.sin(nx * 2.4 + 0.4) * 0.22;
        const waveDist = Math.abs(ny - waveY);
        highlight = Math.exp(-(waveDist * waveDist) / 0.045) * 0.42;
      }

      const sx = nx + 0.38;
      const sy = ny + 0.42;
      const spec = Math.exp(-(sx * sx + sy * sy) / 0.24) * 0.34;

      const vignette = 1 - Math.min(0.32, rad * rad * 0.22);

      r = Math.min(255, Math.max(0, Math.round(r * vignette + (255 - r) * (highlight + spec))));
      g = Math.min(255, Math.max(0, Math.round(g * vignette + (255 - g) * (highlight + spec))));
      b = Math.min(255, Math.max(0, Math.round(b * vignette + (255 - b) * (highlight + spec))));

      const px = rowOff + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_MAGIC,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * 100% local, zero-network glass emblem PNG generator & cache for user-imported voice models.
 */
export class VoiceAvatarCache {
  private readonly avatarsDir: string;

  constructor(voicesDir: string) {
    this.avatarsDir = path.join(voicesDir, 'avatars');
    fs.mkdirSync(this.avatarsDir, { recursive: true });
  }

  getAvatarsDir(): string {
    return this.avatarsDir;
  }

  private writePngAtomic(safeId: string, bytes: Buffer): void {
    fs.mkdirSync(this.avatarsDir, { recursive: true });
    const target = path.join(this.avatarsDir, `${safeId}.png`);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, target);
  }

  ensureGlassProfile(
    profileId: string,
    orbPalette?: readonly [string, string, string],
    style: GlassProfileStyle = 'orb',
  ): string {
    const safeId = getSafeVoiceAvatarId(profileId);
    const target = path.join(this.avatarsDir, `${safeId}.png`);
    if (!fs.existsSync(target)) {
      this.writePngAtomic(
        safeId,
        buildLocalGlassAvatarPng(orbPalette ?? pickOrbPaletteForSeed(profileId), 128, style),
      );
    }
    return target;
  }

  ensureAvatarForVoice(voiceId: string, orbPalette?: readonly [string, string, string]): string {
    return this.ensureGlassProfile(voiceId, orbPalette, 'orb');
  }

  /**
   * Generates all 22 predetermined female & male voice frosted-glass emblems locally
   * offline (`0` network calls) so Onboarding and Settings render crisp emblems immediately.
   */
  ensureAllPresetAvatars(): string[] {
    return VOICE_PROFILES.map((profile) =>
      this.ensureGlassProfile(profile.id, profile.orbPalette, 'orb'),
    );
  }

  /**
   * Resolves a validated `sfm-media://voice-avatar/<safeId>` path strictly inside `avatarsDir`.
   */
  resolveAvatarFilePath(safeId: string): string | null {
    if (!isValidSafeAvatarId(safeId)) return null;
    const fileName = `${safeId}.png`;
    const directPath = path.join(this.avatarsDir, fileName);

    if (!fs.existsSync(directPath)) {
      const preset = getVoiceProfileBySafeAvatarId(safeId);
      this.writePngAtomic(
        safeId,
        buildLocalGlassAvatarPng(preset?.orbPalette ?? pickOrbPaletteForSeed(safeId)),
      );
    }

    try {
      return resolveFileInsideApprovedRoot(this.avatarsDir, fileName);
    } catch {
      return null;
    }
  }
}
