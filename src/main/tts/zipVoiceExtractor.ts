import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ManagedImportError } from '../errors/initErrors';

export const MAX_ZIP_ENTRIES = 512;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;

const ALLOWED_EXTRACTED_VOICE_EXTS = new Set(['.wav', '.safetensors', '.onnx', '.bin']);

export interface ExtractedZipVoiceFile {
  entryName: string;
  filePath: string;
  size: number;
}

function isSafeRelativeZipEntry(rawName: string): string | null {
  const normalized = rawName.replace(/\\/g, '/').trim();
  if (!normalized) return null;
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new ManagedImportError(
      'ZIP_SLIP_REJECTED',
      `Rejected unsafe absolute path inside ZIP archive: ${rawName}`,
      'Repack the voice archive with relative filenames only.',
    );
  }
  const parts = normalized.split('/').filter((p) => p.length > 0 && p !== '.');
  for (const part of parts) {
    if (part === '..' || part.includes('\0')) {
      throw new ManagedImportError(
        'ZIP_SLIP_REJECTED',
        `Rejected path traversal entry inside ZIP archive: ${rawName}`,
        'Only extract trusted voice archives containing relative paths.',
      );
    }
  }
  if (parts.length === 0) return null;
  // Filter macOS Finder metadata folders and AppleDouble resource forks
  if (parts[0] === '__MACOSX' || parts.some((p) => p === '__MACOSX')) return null;
  const leaf = parts[parts.length - 1];
  if (leaf.startsWith('._') || leaf === '.DS_Store') return null;
  return parts.join('/');
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Pure-Node (`fs` + `zlib`) ZIP extractor for custom voice packs with strict security guards:
 * - Rejects Zip Slip (`..`, absolute paths, drive letters)
 * - Ignores `__MACOSX` and AppleDouble `._*` entries
 * - Enforces entry count <= 512 and total uncompressed size <= 2 GB
 * - Extracts only `.wav`, `.safetensors`, `.onnx`, and `.bin` voice assets inside `destDir`
 */
export function extractVoiceZipArchive(
  zipPath: string,
  destDir: string,
  options?: { maxEntries?: number; maxTotalBytes?: number },
): ExtractedZipVoiceFile[] {
  const maxEntries = options?.maxEntries ?? MAX_ZIP_ENTRIES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_ZIP_UNCOMPRESSED_BYTES;

  const stat = fs.statSync(zipPath);
  if (stat.size < 22 || stat.size > maxTotalBytes) {
    throw new ManagedImportError(
      'INVALID_ZIP',
      'Voice ZIP archive is empty, corrupt, or exceeds the 2 GB safety limit.',
      'Select a valid .zip voice archive under 2 GB.',
    );
  }

  const buf = fs.readFileSync(zipPath);
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new ManagedImportError(
      'INVALID_ZIP',
      'File does not have a valid ZIP central directory header.',
      'Re-download or recreate the voice .zip archive and try again.',
    );
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > maxEntries) {
    throw new ManagedImportError(
      'ZIP_ENTRY_LIMIT',
      `ZIP archive contains ${totalEntries} entries (maximum allowed is ${maxEntries}).`,
      'Extract only the voice files (.wav, .safetensors, .onnx, .bin) or repack a smaller archive.',
    );
  }

  if (centralDirOffset + centralDirSize > buf.length) {
    throw new ManagedImportError(
      'INVALID_ZIP',
      'ZIP archive central directory is truncated or corrupt.',
      'Re-download the archive and try again.',
    );
  }

  fs.mkdirSync(destDir, { recursive: true });
  const canonicalDest = fs.realpathSync(destDir);

  const extracted: ExtractedZipVoiceFile[] = [];
  let totalUncompressed = 0;
  let offset = centralDirOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== CENTRAL_DIR_SIGNATURE) {
      throw new ManagedImportError(
        'INVALID_ZIP',
        'Malformed ZIP central directory entry.',
        'Re-download the voice archive and try again.',
      );
    }

    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);

    const rawName = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;

    // Skip directories after safety check
    if (rawName.endsWith('/') || rawName.endsWith('\\')) {
      isSafeRelativeZipEntry(rawName);
      continue;
    }

    const safeRel = isSafeRelativeZipEntry(rawName);
    if (!safeRel) continue;

    const ext = path.extname(safeRel).toLowerCase();
    if (!ALLOWED_EXTRACTED_VOICE_EXTS.has(ext)) continue;

    if (
      localHeaderOffset + 30 > buf.length ||
      buf.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_SIGNATURE
    ) {
      throw new ManagedImportError(
        'INVALID_ZIP',
        `Corrupt local file header for ${safeRel}.`,
        'Re-download the voice archive and try again.',
      );
    }

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new ManagedImportError(
        'INVALID_ZIP',
        `Compressed entry ${safeRel} extends past end of archive.`,
        'Verify the archive finished downloading completely.',
      );
    }

    const compressedData = buf.subarray(dataStart, dataEnd);
    let fileBytes: Buffer;
    if (compressionMethod === 0) {
      fileBytes = compressedData;
    } else if (compressionMethod === 8) {
      fileBytes = zlib.inflateRawSync(compressedData, {
        maxOutputLength: Math.min(maxTotalBytes - totalUncompressed + 1, maxTotalBytes),
      });
    } else {
      throw new ManagedImportError(
        'UNSUPPORTED_ZIP_COMPRESSION',
        `ZIP entry ${safeRel} uses unsupported compression method ${compressionMethod}.`,
        'Repack the archive with standard Store or Deflate ZIP compression.',
      );
    }

    totalUncompressed += fileBytes.byteLength;
    if (totalUncompressed > maxTotalBytes || uncompressedSize > maxTotalBytes) {
      throw new ManagedImportError(
        'ZIP_SIZE_LIMIT',
        'Voice ZIP archive exceeds the 2 GB uncompressed safety limit.',
        'Import individual .wav, .safetensors, or Kokoro .onnx + .bin files instead.',
      );
    }

    const targetPath = path.resolve(canonicalDest, safeRel);
    const relCheck = path.relative(canonicalDest, targetPath);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new ManagedImportError(
        'ZIP_SLIP_REJECTED',
        `Rejected path escape during extraction: ${rawName}`,
        'Only extract trusted voice archives.',
      );
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, fileBytes);
    extracted.push({
      entryName: safeRel,
      filePath: targetPath,
      size: fileBytes.byteLength,
    });
  }

  return extracted;
}
