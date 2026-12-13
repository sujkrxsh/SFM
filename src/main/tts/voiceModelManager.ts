import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelCopyProgress } from '../../shared/types';
import {
  buildVoiceAvatarUrl,
  getPocketPresetUpstreamUrl,
  getSafeVoiceAvatarId,
  getVoiceProfileById,
  isAllowedVoiceProfileId,
  isCustomVoiceId,
  KOKORO_UPSTREAM_ASSETS,
  pickOrbPaletteForSeed,
  VOICE_PROFILES,
  type AnyVoiceId,
  type CustomVoiceId,
  type CustomVoiceProfile,
  type VoiceDownloadProgress,
  type VoiceProfileDefinition,
  type VoiceProfileId,
} from '../../shared/voices';
import { classifyFilesystemImportError, ManagedImportError } from '../errors/initErrors';
import { resolveFileInsideApprovedRoot } from '../security/pathGuard';
import { extractVoiceZipArchive } from './zipVoiceExtractor';

const MIN_POCKET_VOICE_BYTES = 32;
const MIN_KOKORO_ASSET_BYTES = 1024;
const MAX_CUSTOM_VOICE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
export const KOKORO_ONNX_FILENAME = KOKORO_UPSTREAM_ASSETS.onnx.filename;
export const KOKORO_VOICES_FILENAME = KOKORO_UPSTREAM_ASSETS.voices.filename;

const ALLOWED_CUSTOM_SINGLE_EXTS = new Set(['.wav', '.safetensors', '.onnx', '.bin', '.zip']);

interface CustomVoiceRegistryFile {
  version: 1;
  voices: CustomVoiceProfile[];
}

function prettifyVoiceDisplayName(filePath: string): string {
  const base = path.basename(filePath, path.extname(filePath));
  const cleaned = base
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Custom Voice';
  return cleaned
    .split(' ')
    .map((word) => (word.length > 0 ? word[0].toUpperCase() + word.slice(1) : ''))
    .join(' ')
    .slice(0, 48);
}

function makeUniqueCustomVoiceId(baseName: string, existingIds: Set<string>): CustomVoiceId {
  const slug = getSafeVoiceAvatarId(baseName).slice(0, 44) || 'voice';
  let candidate: CustomVoiceId = `custom:${slug}`;
  let idx = 2;
  while (existingIds.has(candidate)) {
    candidate = `custom:${slug}_${idx}`;
    idx += 1;
  }
  return candidate;
}

function validateVoiceFileHeader(filePath: string, ext: string): void {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(64);
    const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
    if (bytesRead < 12) {
      throw new ManagedImportError(
        'INVALID_VOICE_HEADER',
        `${path.basename(filePath)} is too small or empty to be a valid voice file.`,
        'Select a complete .wav, .safetensors, .onnx, .bin, or .zip voice file.',
      );
    }

    const headLower = head.subarray(0, bytesRead).toString('utf8').trimStart().toLowerCase();
    if (headLower.startsWith('<!doctype') || headLower.startsWith('<html')) {
      throw new ManagedImportError(
        'INVALID_VOICE_HEADER',
        `${path.basename(filePath)} appears to be an HTML page instead of voice weights.`,
        'Download the raw binary voice file directly and try again.',
      );
    }

    if (ext === '.wav') {
      const riff = head.subarray(0, 4).toString('ascii');
      const wave = head.subarray(8, 12).toString('ascii');
      if (riff !== 'RIFF' || wave !== 'WAVE') {
        throw new ManagedImportError(
          'INVALID_WAV_HEADER',
          `${path.basename(filePath)} does not have a valid RIFF WAVE header.`,
          'Export the reference audio as standard PCM .wav (mono or stereo) and try again.',
        );
      }
      return;
    }

    if (ext === '.safetensors') {
      if (bytesRead < 10) {
        throw new ManagedImportError(
          'INVALID_SAFETENSORS_HEADER',
          `${path.basename(filePath)} is not a valid .safetensors file.`,
          'Verify the file finished downloading completely.',
        );
      }
      const headerLen = head.readBigUInt64LE(0);
      if (headerLen < 2n || headerLen > 64n * 1024n * 1024n || head[8] !== 0x7b) {
        throw new ManagedImportError(
          'INVALID_SAFETENSORS_HEADER',
          `${path.basename(filePath)} has a malformed .safetensors metadata header.`,
          'Use a valid Pocket TTS .safetensors voice state file.',
        );
      }
      return;
    }

    if (ext === '.onnx' || ext === '.bin') {
      const stat = fs.statSync(filePath);
      if (stat.size < MIN_KOKORO_ASSET_BYTES) {
        throw new ManagedImportError(
          'INVALID_KOKORO_ASSET',
          `${path.basename(filePath)} is too small to be a valid Kokoro voice pack asset.`,
          'Select both a Kokoro .onnx model and its companion voices .bin file.',
        );
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function copyFileAtomicWithHash(
  sourcePath: string,
  destPath: string,
  onProgress?: (receivedBytes: number, totalBytes: number) => void,
): Promise<{ sha256: string; bytes: number }> {
  const stat = fs.statSync(sourcePath);
  const totalBytes = stat.size;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;

  const hash = crypto.createHash('sha256');
  let receivedBytes = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      const rs = fs.createReadStream(sourcePath, { highWaterMark: 1024 * 1024 });
      const ws = fs.createWriteStream(tmpPath);
      rs.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buf);
        receivedBytes += buf.byteLength;
        onProgress?.(receivedBytes, totalBytes);
      });
      rs.on('error', reject);
      ws.on('error', reject);
      ws.on('finish', () => resolve());
      rs.pipe(ws);
    });
    fs.renameSync(tmpPath, destPath);
    return { sha256: hash.digest('hex'), bytes: receivedBytes };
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
 * Streams an official upstream voice asset directly into `%APPDATA%/SFM/voices/`
 * with live byte progress, HTML-page rejection, SHA-256 verification, and atomic rename.
 */
export async function downloadVerifiedUpstreamFile(options: {
  url: string;
  destPath: string;
  minBytes: number;
  voiceId: VoiceProfileId;
  expectedSha256?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (progress: VoiceDownloadProgress) => void;
}): Promise<{ path: string; sha256: string; bytes: number }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const filename = path.basename(options.destPath);
  fs.mkdirSync(path.dirname(options.destPath), { recursive: true });
  const tmpPath = `${options.destPath}.${process.pid}.${Date.now()}.tmp`;

  const res = await fetchFn(options.url, {
    headers: { 'User-Agent': 'SFM-Desktop-Radio/1.0' },
    redirect: 'follow',
    signal: options.signal,
  });
  if (!res.ok) {
    throw new Error(`Upstream download failed for ${filename} (HTTP ${res.status}).`);
  }
  if (!res.body) {
    throw new Error(`Upstream download returned an empty response body for ${filename}.`);
  }

  const contentLength = Number.parseInt(res.headers.get('content-length') || '0', 10);
  const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0;
  const hash = crypto.createHash('sha256');
  let receivedBytes = 0;
  let checkedHeader = false;
  let lastEmitAt = 0;

  const reader = res.body.getReader();
  const ws = fs.createWriteStream(tmpPath);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (!checkedHeader) {
        checkedHeader = true;
        const head = buf.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
        if (head.startsWith('<!doctype') || head.startsWith('<html')) {
          throw new Error(`Upstream URL for ${filename} returned HTML instead of binary weights.`);
        }
      }

      hash.update(buf);
      receivedBytes += buf.byteLength;
      if (!ws.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          ws.once('drain', resolve);
          ws.once('error', reject);
        });
      }

      const now = Date.now();
      if (now - lastEmitAt >= 100 || (totalBytes > 0 && receivedBytes >= totalBytes)) {
        lastEmitAt = now;
        const percent = totalBytes > 0 ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100)) : 0;
        options.onProgress?.({
          voiceId: options.voiceId,
          filename,
          receivedBytes,
          totalBytes,
          percent,
          phase: 'downloading',
        });
      }
    }

    await new Promise<void>((resolve, reject) => {
      ws.end(() => resolve());
      ws.once('error', reject);
    });

    if (receivedBytes < options.minBytes) {
      throw new Error(`Downloaded ${filename} appears truncated (${receivedBytes} bytes).`);
    }

    options.onProgress?.({
      voiceId: options.voiceId,
      filename,
      receivedBytes,
      totalBytes: totalBytes || receivedBytes,
      percent: 100,
      phase: 'verifying',
    });

    const sha256 = hash.digest('hex');
    if (options.expectedSha256 && sha256.toLowerCase() !== options.expectedSha256.toLowerCase()) {
      throw new Error(`SHA-256 verification failed for ${filename}.`);
    }

    fs.renameSync(tmpPath, options.destPath);
    return { path: options.destPath, sha256, bytes: receivedBytes };
  } catch (err) {
    try {
      ws.destroy();
    } catch {
      // ignore
    }
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Tracks offline provisioning state for SFM's 22 predetermined local host voices
 * AND user-imported custom voices inside `%APPDATA%/SFM/voices/`:
 * - Pocket TTS curated presets: `<voicesDir>/pocket/<presetKey>.safetensors` (with legacy `<voicesDir>/<presetKey>.safetensors` fallback)
 * - Kokoro-82M ONNX presets: `<voicesDir>/kokoro/kokoro-v1.0.onnx` + `voices-v1.0.bin`
 * - Custom user-imported voices: `<voicesDir>/custom/<safeId>/` + `<voicesDir>/custom/registry.json`
 */
export class VoicePresetStore {
  private readonly voicesDir: string;
  private readonly kokoroDir: string;
  private readonly pocketDir: string;
  private readonly customDir: string;
  private readonly registryPath: string;

  constructor(voicesDir: string) {
    this.voicesDir = voicesDir;
    this.kokoroDir = path.join(voicesDir, 'kokoro');
    this.pocketDir = path.join(voicesDir, 'pocket');
    this.customDir = path.join(voicesDir, 'custom');
    this.registryPath = path.join(this.customDir, 'registry.json');
    fs.mkdirSync(voicesDir, { recursive: true });
    fs.mkdirSync(this.pocketDir, { recursive: true });
    fs.mkdirSync(this.customDir, { recursive: true });
  }

  getVoicesDir(): string {
    return this.voicesDir;
  }

  getCustomDir(): string {
    return this.customDir;
  }

  getKokoroAssetPaths(): { onnxPath: string; voicesBinPath: string } {
    return {
      onnxPath: path.join(this.kokoroDir, KOKORO_ONNX_FILENAME),
      voicesBinPath: path.join(this.kokoroDir, KOKORO_VOICES_FILENAME),
    };
  }

  getPocketPresetPath(presetKey: string): string {
    return path.join(this.pocketDir, `${presetKey}.safetensors`);
  }

  getLegacyPocketPresetPath(presetKey: string): string {
    return path.join(this.voicesDir, `${presetKey}.safetensors`);
  }

  resolveExistingPocketPresetPath(presetKey: string): string | null {
    for (const cand of [this.getPocketPresetPath(presetKey), this.getLegacyPocketPresetPath(presetKey)]) {
      try {
        const stat = fs.statSync(cand);
        if (stat.isFile() && stat.size >= MIN_POCKET_VOICE_BYTES) return cand;
      } catch {
        // try next
      }
    }
    return null;
  }

  isKokoroProvisioned(): boolean {
    const { onnxPath, voicesBinPath } = this.getKokoroAssetPaths();
    try {
      const onnxStat = fs.statSync(onnxPath);
      const binStat = fs.statSync(voicesBinPath);
      return (
        onnxStat.isFile() &&
        onnxStat.size > MIN_KOKORO_ASSET_BYTES &&
        binStat.isFile() &&
        binStat.size > MIN_KOKORO_ASSET_BYTES
      );
    } catch {
      return false;
    }
  }

  isVoiceProvisioned(voiceProfileId: AnyVoiceId): boolean {
    if (isCustomVoiceId(voiceProfileId)) {
      return this.getCustomVoiceById(voiceProfileId) !== null;
    }
    if (!isAllowedVoiceProfileId(voiceProfileId)) return false;
    const profile = getVoiceProfileById(voiceProfileId);
    if (!profile) return false;
    if (profile.engine === 'kokoro') {
      return this.isKokoroProvisioned();
    }
    return this.resolveExistingPocketPresetPath(profile.presetKey) !== null;
  }

  listProvisionedVoiceIds(): VoiceProfileId[] {
    const kokoroReady = this.isKokoroProvisioned();
    const out: VoiceProfileId[] = [];
    for (const profile of VOICE_PROFILES) {
      if (profile.engine === 'kokoro') {
        if (kokoroReady) out.push(profile.id);
      } else if (this.isVoiceProvisioned(profile.id)) {
        out.push(profile.id);
      }
    }
    return out;
  }

  getFirstProvisionedVoice(): VoiceProfileDefinition | null {
    const ids = this.listProvisionedVoiceIds();
    return ids.length > 0 ? getVoiceProfileById(ids[0]) : null;
  }

  private readCustomRegistry(): CustomVoiceProfile[] {
    if (!fs.existsSync(this.registryPath)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.registryPath, 'utf8')) as Partial<CustomVoiceRegistryFile>;
      if (!Array.isArray(raw.voices)) return [];
      const valid: CustomVoiceProfile[] = [];
      for (const item of raw.voices) {
        if (
          !item ||
          typeof item !== 'object' ||
          !isCustomVoiceId(item.id) ||
          typeof item.relativePrimaryPath !== 'string' ||
          !item.relativePrimaryPath
        ) {
          continue;
        }
        try {
          resolveFileInsideApprovedRoot(this.voicesDir, item.relativePrimaryPath);
          if (item.relativeSecondaryPath) {
            resolveFileInsideApprovedRoot(this.voicesDir, item.relativeSecondaryPath);
          }
          valid.push(item);
        } catch {
          // Prune entries whose files were removed or escape voicesDir
        }
      }
      return valid;
    } catch {
      return [];
    }
  }

  private writeCustomRegistry(voices: readonly CustomVoiceProfile[]): void {
    fs.mkdirSync(this.customDir, { recursive: true });
    const payload: CustomVoiceRegistryFile = {
      version: 1,
      voices: [...voices],
    };
    const tmpPath = `${this.registryPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.registryPath);
  }

  listCustomVoices(): CustomVoiceProfile[] {
    return this.readCustomRegistry();
  }

  getCustomVoiceById(voiceId: string | null | undefined): CustomVoiceProfile | null {
    if (!voiceId || !isCustomVoiceId(voiceId)) return null;
    return this.readCustomRegistry().find((v) => v.id === voiceId) ?? null;
  }

  /**
   * Direct-from-source upstream downloader for Kokoro-82M ONNX & Pocket TTS presets.
   * Only called on explicit user click; never triggered automatically at startup.
   */
  async downloadCuratedVoiceAssets(
    voiceProfileId: VoiceProfileId,
    options?: {
      fetchImpl?: typeof fetch;
      signal?: AbortSignal;
      onProgress?: (progress: VoiceDownloadProgress) => void;
    },
  ): Promise<{ files: Array<{ path: string; sha256: string; bytes: number }> }> {
    const profile = getVoiceProfileById(voiceProfileId);
    if (!profile) {
      throw new ManagedImportError(
        'INVALID_VOICE_ID',
        'That voice ID is not in SFM’s curated 22-voice host roster.',
        'Pick one of the built-in female or male voices.',
      );
    }

    if (profile.engine === 'kokoro') {
      const { onnxPath, voicesBinPath } = this.getKokoroAssetPaths();
      const files: Array<{ path: string; sha256: string; bytes: number }> = [];
      if (!fs.existsSync(onnxPath) || fs.statSync(onnxPath).size <= MIN_KOKORO_ASSET_BYTES) {
        files.push(
          await downloadVerifiedUpstreamFile({
            url: KOKORO_UPSTREAM_ASSETS.onnx.url,
            destPath: onnxPath,
            minBytes: KOKORO_UPSTREAM_ASSETS.onnx.minBytes,
            voiceId: profile.id,
            fetchImpl: options?.fetchImpl,
            signal: options?.signal,
            onProgress: options?.onProgress,
          }),
        );
      }
      if (!fs.existsSync(voicesBinPath) || fs.statSync(voicesBinPath).size <= MIN_KOKORO_ASSET_BYTES) {
        files.push(
          await downloadVerifiedUpstreamFile({
            url: KOKORO_UPSTREAM_ASSETS.voices.url,
            destPath: voicesBinPath,
            minBytes: KOKORO_UPSTREAM_ASSETS.voices.minBytes,
            voiceId: profile.id,
            fetchImpl: options?.fetchImpl,
            signal: options?.signal,
            onProgress: options?.onProgress,
          }),
        );
      }
      return { files };
    }

    const existing = this.resolveExistingPocketPresetPath(profile.presetKey);
    if (existing) {
      return { files: [] };
    }

    const upstreamUrl = getPocketPresetUpstreamUrl(profile.presetKey);
    if (!upstreamUrl) {
      throw new ManagedImportError(
        'UPSTREAM_URL_MISSING',
        `No upstream URL configured for Pocket preset ${profile.presetKey}.`,
        'Choose another voice or import a custom .wav / .safetensors file.',
      );
    }

    const destPath = this.getPocketPresetPath(profile.presetKey);
    const downloaded = await downloadVerifiedUpstreamFile({
      url: upstreamUrl,
      destPath,
      minBytes: MIN_POCKET_VOICE_BYTES,
      voiceId: profile.id,
      fetchImpl: options?.fetchImpl,
      signal: options?.signal,
      onProgress: options?.onProgress,
    });
    return { files: [downloaded] };
  }

  /**
   * Imports one or more local user voice files (`.wav`, `.safetensors`, `.onnx` + `.bin`, or `.zip`)
   * atomically into `%APPDATA%/SFM/voices/custom/<safeId>/` and registers them in `registry.json`.
   */
  async importCustomVoiceFiles(
    sourcePaths: readonly string[],
    onProgress?: (progress: ModelCopyProgress) => void,
  ): Promise<CustomVoiceProfile[]> {
    if (!sourcePaths || sourcePaths.length === 0) {
      throw new ManagedImportError(
        'NO_FILES_SELECTED',
        'No voice files were provided to import.',
        'Select or drop a .wav, .safetensors, .zip, or Kokoro .onnx + .bin voice file.',
      );
    }

    const stagingDirs: string[] = [];
    const candidateFiles: Array<{ filePath: string; ext: string; displayBase: string }> = [];

    try {
      for (const rawPath of sourcePaths) {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(rawPath);
        } catch (err) {
          throw classifyFilesystemImportError(err, path.basename(rawPath) || 'voice file');
        }
        if (stat.isDirectory()) {
          throw new ManagedImportError(
            'IS_DIRECTORY',
            'Folders cannot be dropped directly as a voice file.',
            'Drop individual .wav, .safetensors, .onnx + .bin files, or a .zip voice archive.',
          );
        }
        if (stat.size > MAX_CUSTOM_VOICE_BYTES) {
          throw new ManagedImportError(
            'FILE_TOO_LARGE',
            `${path.basename(rawPath)} exceeds the 2 GB voice file safety limit.`,
            'Use a compact .wav clip, .safetensors voice state, or Kokoro ONNX pack.',
          );
        }

        const ext = path.extname(rawPath).toLowerCase();
        if (!ALLOWED_CUSTOM_SINGLE_EXTS.has(ext)) {
          throw new ManagedImportError(
            'INVALID_EXTENSION',
            `Unsupported voice file format "${ext || '(none)'}".`,
            'Supported custom voice formats: .wav, .safetensors, .onnx + .bin, or .zip archives.',
          );
        }

        if (ext === '.zip') {
          const tempStage = fs.mkdtempSync(path.join(os.tmpdir(), 'sfm-voice-zip-'));
          stagingDirs.push(tempStage);
          const extracted = extractVoiceZipArchive(rawPath, tempStage);
          if (extracted.length === 0) {
            throw new ManagedImportError(
              'EMPTY_VOICE_ZIP',
              `No supported voice files (.wav, .safetensors, .onnx, .bin) were found inside ${path.basename(rawPath)}.`,
              'Check the ZIP contents and try again.',
            );
          }
          const zipBase = path.basename(rawPath, '.zip');
          for (const item of extracted) {
            const itemExt = path.extname(item.filePath).toLowerCase();
            candidateFiles.push({
              filePath: item.filePath,
              ext: itemExt,
              displayBase:
                extracted.length === 1 || itemExt === '.onnx' ? zipBase : path.basename(item.filePath),
            });
          }
        } else {
          candidateFiles.push({
            filePath: rawPath,
            ext,
            displayBase: path.basename(rawPath),
          });
        }
      }

      const existing = this.readCustomRegistry();
      const existingIds = new Set<string>(existing.map((v) => v.id));
      const added: CustomVoiceProfile[] = [];

      // Group any .onnx + .bin pair into a custom Kokoro pack
      const onnxFiles = candidateFiles.filter((c) => c.ext === '.onnx');
      const binFiles = candidateFiles.filter((c) => c.ext === '.bin');
      const pocketFiles = candidateFiles.filter((c) => c.ext === '.wav' || c.ext === '.safetensors');

      if ((onnxFiles.length > 0 && binFiles.length === 0) || (binFiles.length > 0 && onnxFiles.length === 0)) {
        throw new ManagedImportError(
          'INCOMPLETE_KOKORO_PACK',
          'Custom Kokoro packs require both an .onnx model file and a .bin voices file.',
          'Drop or select both the .onnx and .bin files together (or import them in a single .zip).',
        );
      }

      if (onnxFiles.length > 0 && binFiles.length > 0) {
        const onnxSrc = onnxFiles[0];
        const binSrc = binFiles[0];
        onProgress?.({
          target: 'voice',
          filename: path.basename(onnxSrc.filePath),
          receivedBytes: 0,
          totalBytes: fs.statSync(onnxSrc.filePath).size,
          percent: 0,
          phase: 'validating',
        });
        validateVoiceFileHeader(onnxSrc.filePath, '.onnx');
        validateVoiceFileHeader(binSrc.filePath, '.bin');

        const displayName = prettifyVoiceDisplayName(onnxSrc.displayBase);
        const voiceId = makeUniqueCustomVoiceId(displayName, existingIds);
        existingIds.add(voiceId);
        const safeFolder = getSafeVoiceAvatarId(voiceId);
        const destFolder = path.join(this.customDir, safeFolder);
        const destOnnx = path.join(destFolder, 'model.onnx');
        const destBin = path.join(destFolder, 'voices.bin');

        const onnxCopy = await copyFileAtomicWithHash(onnxSrc.filePath, destOnnx, (rec, tot) => {
          onProgress?.({
            target: 'voice',
            filename: path.basename(onnxSrc.filePath),
            receivedBytes: rec,
            totalBytes: tot,
            percent: tot > 0 ? Math.min(95, Math.round((rec / tot) * 100)) : 50,
            phase: 'copying',
          });
        });
        const binCopy = await copyFileAtomicWithHash(binSrc.filePath, destBin);

        onProgress?.({
          target: 'voice',
          filename: path.basename(onnxSrc.filePath),
          receivedBytes: onnxCopy.bytes + binCopy.bytes,
          totalBytes: onnxCopy.bytes + binCopy.bytes,
          percent: 100,
          phase: 'verifying',
        });

        const profile: CustomVoiceProfile = {
          id: voiceId,
          displayName,
          engine: 'kokoro',
          format: 'kokoro_pack',
          relativePrimaryPath: path.relative(this.voicesDir, destOnnx).replace(/\\/g, '/'),
          relativeSecondaryPath: path.relative(this.voicesDir, destBin).replace(/\\/g, '/'),
          kokoroSpeakerKey: 'af_heart',
          sha256: onnxCopy.sha256,
          bytes: onnxCopy.bytes + binCopy.bytes,
          orbPalette: pickOrbPaletteForSeed(voiceId),
          avatarUrl: buildVoiceAvatarUrl(voiceId),
          createdAt: new Date().toISOString(),
        };
        added.push(profile);
      }

      for (const item of pocketFiles) {
        const fileName = path.basename(item.filePath);
        const fileSize = fs.statSync(item.filePath).size;
        onProgress?.({
          target: 'voice',
          filename: fileName,
          receivedBytes: 0,
          totalBytes: fileSize,
          percent: 0,
          phase: 'validating',
        });
        validateVoiceFileHeader(item.filePath, item.ext);

        const displayName = prettifyVoiceDisplayName(item.displayBase);
        const voiceId = makeUniqueCustomVoiceId(displayName, existingIds);
        existingIds.add(voiceId);
        const safeFolder = getSafeVoiceAvatarId(voiceId);
        const destFile = path.join(this.customDir, safeFolder, `voice${item.ext}`);

        const copied = await copyFileAtomicWithHash(item.filePath, destFile, (rec, tot) => {
          onProgress?.({
            target: 'voice',
            filename: fileName,
            receivedBytes: rec,
            totalBytes: tot,
            percent: tot > 0 ? Math.min(99, Math.round((rec / tot) * 100)) : 50,
            phase: 'copying',
          });
        });

        onProgress?.({
          target: 'voice',
          filename: fileName,
          receivedBytes: copied.bytes,
          totalBytes: copied.bytes,
          percent: 100,
          phase: 'verifying',
        });

        const profile: CustomVoiceProfile = {
          id: voiceId,
          displayName,
          engine: 'pocket',
          format: item.ext === '.wav' ? 'wav' : 'safetensors',
          relativePrimaryPath: path.relative(this.voicesDir, destFile).replace(/\\/g, '/'),
          relativeSecondaryPath: null,
          kokoroSpeakerKey: null,
          sha256: copied.sha256,
          bytes: copied.bytes,
          orbPalette: pickOrbPaletteForSeed(voiceId),
          avatarUrl: buildVoiceAvatarUrl(voiceId),
          createdAt: new Date().toISOString(),
        };
        added.push(profile);
      }

      if (added.length === 0) {
        throw new ManagedImportError(
          'NO_VALID_VOICES',
          'No importable voice files were found.',
          'Select a .wav, .safetensors, .onnx + .bin pair, or .zip archive.',
        );
      }

      this.writeCustomRegistry([...existing, ...added]);
      return added;
    } finally {
      for (const dir of stagingDirs) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  removeCustomVoice(voiceId: CustomVoiceId): { removed: boolean } {
    if (!isCustomVoiceId(voiceId)) {
      return { removed: false };
    }
    const existing = this.readCustomRegistry();
    const match = existing.find((v) => v.id === voiceId);
    if (!match) {
      return { removed: false };
    }

    const safeFolder = getSafeVoiceAvatarId(voiceId);
    const folderPath = path.resolve(this.customDir, safeFolder);
    const canonicalCustomDir = fs.realpathSync(this.customDir);
    const rel = path.relative(canonicalCustomDir, folderPath);
    if (!rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(folderPath)) {
      fs.rmSync(folderPath, { recursive: true, force: true });
    }

    this.writeCustomRegistry(existing.filter((v) => v.id !== voiceId));
    return { removed: true };
  }

  /**
   * Clears downloaded curated Kokoro & Pocket voice cache files (and precompiled bumpers)
   * inside `%APPDATA%/SFM/voices/` to reclaim disk space while keeping user-imported custom voices.
   */
  clearDownloadedVoiceCache(): { removedBytes: number; removedFiles: number } {
    let removedBytes = 0;
    let removedFiles = 0;

    const removeTreeStats = (targetPath: string) => {
      if (!fs.existsSync(targetPath)) return;
      const walk = (p: string) => {
        const st = fs.statSync(p);
        if (st.isDirectory()) {
          for (const entry of fs.readdirSync(p)) {
            walk(path.join(p, entry));
          }
        } else if (st.isFile()) {
          removedBytes += st.size;
          removedFiles += 1;
        }
      };
      walk(targetPath);
      fs.rmSync(targetPath, { recursive: true, force: true });
    };

    removeTreeStats(this.kokoroDir);
    removeTreeStats(this.pocketDir);
    removeTreeStats(path.join(this.voicesDir, 'bumpers'));
    fs.mkdirSync(this.pocketDir, { recursive: true });

    // Also remove any legacy root-level curated <preset>.safetensors files
    try {
      for (const entry of fs.readdirSync(this.voicesDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.safetensors')) {
          const full = path.join(this.voicesDir, entry.name);
          removedBytes += fs.statSync(full).size;
          removedFiles += 1;
          fs.rmSync(full, { force: true });
        }
      }
    } catch {
      // ignore
    }

    return { removedBytes, removedFiles };
  }
}

export { VoicePresetStore as VoiceModelManager };
