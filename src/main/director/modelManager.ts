import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  inferLlmMetadata,
  type InstalledLlmModel,
} from '../../shared/director';
import type { ModelCopyProgress } from '../../shared/types';
import {
  buildProfileAvatarUrl,
  pickOrbPaletteForSeed,
} from '../../shared/voices';
import {
  classifyFilesystemImportError,
  ManagedImportError,
} from '../errors/initErrors';

const GGUF_MAGIC = Buffer.from('GGUF', 'ascii');
const DEFAULT_MIN_GGUF_BYTES = 1024 * 1024; // 1 MB real-world minimum
const COPY_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB streaming chunks

interface ModelsManifestFile {
  version: 2;
  activeModelId: string | null;
  models: InstalledLlmModel[];
}

export function isValidGgufHeader(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(4);
      const read = fs.readSync(fd, header, 0, 4, 0);
      return read === 4 && header.equals(GGUF_MAGIC);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function sanitizeManagedFilename(rawName: string, fallbackExt: string): string {
  const base = path.basename(rawName).replace(/[^a-zA-Z0-9._-]+/g, '_');
  const cleaned = base.replace(/^_+/, '') || `model${fallbackExt}`;
  return cleaned.toLowerCase().endsWith(fallbackExt) ? cleaned : `${cleaned}${fallbackExt}`;
}

function buildModelId(filename: string, sha256: string): string {
  const slug = filename
    .replace(/\.gguf$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'gguf';
  return `${slug}-${sha256.slice(0, 8)}`;
}

/**
 * Manages Bring-Your-Own (BYO) local GGUF models strictly inside SFM's managed `models/` directory.
 * Zero hardcoded presets, zero external downloads: users drop or pick their own GGUF files,
 * and SFM validates, copies atomically with progress, computes SHA-256, and registers them.
 */
export class DirectorModelManager {
  private readonly modelsDir: string;
  private readonly manifestPath: string;
  private readonly minBytes: number;
  private activeCopyAbort: AbortController | null = null;

  constructor(modelsDir: string, options?: { minBytes?: number }) {
    this.modelsDir = modelsDir;
    this.manifestPath = path.join(modelsDir, 'models.manifest.json');
    this.minBytes = options?.minBytes ?? DEFAULT_MIN_GGUF_BYTES;
    fs.mkdirSync(modelsDir, { recursive: true });
  }

  getModelsDir(): string {
    return this.modelsDir;
  }

  private readManifest(): ModelsManifestFile {
    let manifest: ModelsManifestFile = {
      version: 2,
      activeModelId: null,
      models: [],
    };
    if (fs.existsSync(this.manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8')) as Partial<ModelsManifestFile>;
        if (parsed && Array.isArray(parsed.models)) {
          manifest = {
            version: 2,
            activeModelId: typeof parsed.activeModelId === 'string' ? parsed.activeModelId : null,
            models: parsed.models.filter(
              (m): m is InstalledLlmModel =>
                Boolean(m && typeof m.id === 'string' && typeof m.filename === 'string'),
            ),
          };
        }
      } catch {
        // Corrupt manifest: rebuild cleanly from files on disk below
      }
    }

    // Prune entries whose files no longer exist on disk & backfill glass profile metadata
    let mutated = false;
    const existingModels = manifest.models
      .filter((m) => {
        const fullPath = this.resolveManagedPath(m.filename);
        return fullPath !== null && fs.existsSync(fullPath);
      })
      .map((m) => {
        if (!Array.isArray(m.orbPalette) || m.orbPalette.length !== 3 || !m.avatarUrl) {
          mutated = true;
          return {
            ...m,
            orbPalette: pickOrbPaletteForSeed(m.id),
            avatarUrl: buildProfileAvatarUrl(m.id),
          };
        }
        return m;
      });

    // Discover any valid .gguf files already placed in modelsDir that aren't in manifest yet
    const knownFilenames = new Set(existingModels.map((m) => m.filename.toLowerCase()));
    mutated = mutated || existingModels.length !== manifest.models.length;

    try {
      const entries = fs.readdirSync(this.modelsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!entry.name.toLowerCase().endsWith('.gguf')) continue;
        if (entry.name.includes('.import.')) continue;
        if (knownFilenames.has(entry.name.toLowerCase())) continue;

        const fullPath = path.join(this.modelsDir, entry.name);
        try {
          const stat = fs.statSync(fullPath);
          if (stat.size >= this.minBytes && isValidGgufHeader(fullPath)) {
            const meta = inferLlmMetadata(entry.name, stat.size);
            const quickHash = crypto
              .createHash('sha256')
              .update(`${entry.name}:${stat.size}:${Math.trunc(stat.mtimeMs)}`)
              .digest('hex');
            const id = buildModelId(entry.name, quickHash);
            existingModels.push({
              id,
              displayName: meta.displayName,
              filename: entry.name,
              wrapper: meta.wrapper,
              tier: meta.tier,
              bytes: stat.size,
              sha256: quickHash,
              installedAt: new Date(stat.mtimeMs).toISOString(),
              orbPalette: pickOrbPaletteForSeed(id),
              avatarUrl: buildProfileAvatarUrl(id),
            });
            knownFilenames.add(entry.name.toLowerCase());
            mutated = true;
          }
        } catch {
          // Ignore unreadable entry
        }
      }
    } catch {
      // Directory read failure handled gracefully
    }

    let activeModelId = manifest.activeModelId;
    if (activeModelId && !existingModels.some((m) => m.id === activeModelId)) {
      activeModelId = null;
      mutated = true;
    }
    if (!activeModelId && existingModels.length > 0) {
      activeModelId = existingModels[0].id;
      mutated = true;
    }

    const reconciled: ModelsManifestFile = {
      version: 2,
      activeModelId,
      models: existingModels,
    };

    if (mutated) {
      try {
        this.writeManifest(reconciled);
      } catch {
        // Non-fatal
      }
    }
    return reconciled;
  }

  private writeManifest(manifest: ModelsManifestFile): void {
    fs.mkdirSync(this.modelsDir, { recursive: true });
    const tmp = `${this.manifestPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
    fs.renameSync(tmp, this.manifestPath);
  }

  private resolveManagedPath(filename: string): string | null {
    const safe = path.basename(filename);
    if (!safe || safe !== filename || safe.includes('..')) return null;
    const candidate = path.resolve(this.modelsDir, safe);
    const rootResolved = path.resolve(this.modelsDir);
    if (!candidate.toLowerCase().startsWith(rootResolved.toLowerCase() + path.sep)) {
      return null;
    }
    return candidate;
  }

  listInstalledModels(): InstalledLlmModel[] {
    return this.readManifest().models;
  }

  getActiveModelId(): string | null {
    return this.readManifest().activeModelId;
  }

  getActiveModel(): InstalledLlmModel | null {
    const m = this.readManifest();
    if (!m.activeModelId) return null;
    return m.models.find((item) => item.id === m.activeModelId) ?? null;
  }

  getActiveModelPath(): string | null {
    const active = this.getActiveModel();
    if (!active) return null;
    const p = this.resolveManagedPath(active.filename);
    return p && fs.existsSync(p) ? p : null;
  }

  selectModel(modelId: string): InstalledLlmModel {
    const manifest = this.readManifest();
    const target = manifest.models.find((m) => m.id === modelId);
    if (!target) {
      throw new ManagedImportError(
        'MODEL_NOT_FOUND',
        'The selected GGUF model is no longer installed in SFM.',
        'Drop or browse for a local .gguf model to import it.',
      );
    }
    manifest.activeModelId = target.id;
    this.writeManifest(manifest);
    return target;
  }

  removeModel(modelId: string): { removed: boolean; activeModelId: string | null } {
    const manifest = this.readManifest();
    const target = manifest.models.find((m) => m.id === modelId);
    if (!target) {
      return { removed: false, activeModelId: manifest.activeModelId };
    }
    const managedPath = this.resolveManagedPath(target.filename);
    if (managedPath && fs.existsSync(managedPath)) {
      try {
        fs.unlinkSync(managedPath);
      } catch {
        // Ignore if already deleted
      }
    }
    manifest.models = manifest.models.filter((m) => m.id !== modelId);
    if (manifest.activeModelId === modelId) {
      manifest.activeModelId = manifest.models[0]?.id ?? null;
    }
    this.writeManifest(manifest);
    return { removed: true, activeModelId: manifest.activeModelId };
  }

  cancelImport(): boolean {
    if (!this.activeCopyAbort) return false;
    this.activeCopyAbort.abort();
    this.activeCopyAbort = null;
    return true;
  }

  /**
   * Validates a user-supplied `.gguf` file and copies it atomically into SFM's own managed
   * `models/` directory while streaming SHA-256 and emitting copy progress.
   */
  async importLocalModel(
    sourcePath: string,
    onProgress?: (progress: ModelCopyProgress) => void,
  ): Promise<InstalledLlmModel> {
    const rawTrimmed = sourcePath.trim();
    if (!rawTrimmed) {
      throw new ManagedImportError(
        'EMPTY_PATH',
        'No model file was selected.',
        'Drop a .gguf file or click Browse to choose one.',
      );
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(rawTrimmed);
    } catch (err) {
      throw classifyFilesystemImportError(err, 'LLM model file');
    }

    if (stat.isDirectory()) {
      throw new ManagedImportError(
        'IS_DIRECTORY',
        'Folders cannot be imported directly as an LLM model.',
        'Open the folder and drop the .gguf model file inside it.',
      );
    }

    const baseName = path.basename(rawTrimmed);
    if (!baseName.toLowerCase().endsWith('.gguf')) {
      throw new ManagedImportError(
        'INVALID_EXTENSION',
        `"${baseName}" is not a .gguf model file.`,
        'SFM runs quantized local LLMs in GGUF format (.gguf). Open the Help menu for guidance on choosing a GGUF model.',
      );
    }

    if (stat.size < this.minBytes) {
      throw new ManagedImportError(
        'FILE_TOO_SMALL',
        `"${baseName}" is too small (${Math.round(stat.size / 1024)} KB) to be a valid GGUF model.`,
        'Check that your download finished completely and is not a pointer or HTML error page.',
      );
    }

    onProgress?.({
      target: 'llm',
      filename: baseName,
      receivedBytes: 0,
      totalBytes: stat.size,
      percent: 0,
      phase: 'validating',
    });

    if (!isValidGgufHeader(rawTrimmed)) {
      throw new ManagedImportError(
        'INVALID_GGUF_HEADER',
        `"${baseName}" does not have a valid GGUF file header.`,
        'The file may be corrupted or in an unsupported format (like PyTorch .bin/.safetensors). Select a valid .gguf file.',
      );
    }

    fs.mkdirSync(this.modelsDir, { recursive: true });
    const safeFilename = sanitizeManagedFilename(baseName, '.gguf');
    const destPath = path.join(this.modelsDir, safeFilename);
    const resolvedSrc = path.resolve(rawTrimmed);
    const resolvedDest = path.resolve(destPath);

    const abort = new AbortController();
    this.activeCopyAbort = abort;

    let sha256 = '';
    const tmpPath = `${destPath}.import.${process.pid}.${Date.now()}.tmp`;

    try {
      if (resolvedSrc.toLowerCase() === resolvedDest.toLowerCase()) {
        // Already inside SFM's managed models directory — verify hash without overwriting
        onProgress?.({
          target: 'llm',
          filename: safeFilename,
          receivedBytes: stat.size,
          totalBytes: stat.size,
          percent: 95,
          phase: 'verifying',
        });
        sha256 = await computeFileSha256(resolvedDest);
      } else {
        sha256 = await this.streamCopyWithHash(
          resolvedSrc,
          tmpPath,
          stat.size,
          safeFilename,
          abort.signal,
          onProgress,
        );
        onProgress?.({
          target: 'llm',
          filename: safeFilename,
          receivedBytes: stat.size,
          totalBytes: stat.size,
          percent: 100,
          phase: 'verifying',
        });
        if (!isValidGgufHeader(tmpPath)) {
          throw new ManagedImportError(
            'INVALID_GGUF_HEADER',
            'Copied GGUF file failed integrity verification.',
            'Try importing the model again or re-downloading the source file.',
          );
        }
        fs.renameSync(tmpPath, destPath);
      }

      const finalStat = fs.statSync(destPath);
      const inferred = inferLlmMetadata(safeFilename, finalStat.size);
      const id = buildModelId(safeFilename, sha256);
      const record: InstalledLlmModel = {
        id,
        displayName: inferred.displayName,
        filename: safeFilename,
        wrapper: inferred.wrapper,
        tier: inferred.tier,
        bytes: finalStat.size,
        sha256,
        installedAt: new Date().toISOString(),
        orbPalette: pickOrbPaletteForSeed(id),
        avatarUrl: buildProfileAvatarUrl(id),
      };

      const manifest = this.readManifest();
      manifest.models = manifest.models.filter(
        (m) => m.id !== record.id && m.filename.toLowerCase() !== safeFilename.toLowerCase(),
      );
      manifest.models.unshift(record);
      manifest.activeModelId = record.id;
      this.writeManifest(manifest);

      return record;
    } catch (err) {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      throw classifyFilesystemImportError(err, `"${baseName}"`);
    } finally {
      if (this.activeCopyAbort === abort) {
        this.activeCopyAbort = null;
      }
    }
  }

  private async streamCopyWithHash(
    srcPath: string,
    destTmpPath: string,
    totalBytes: number,
    displayFilename: string,
    signal: AbortSignal,
    onProgress?: (progress: ModelCopyProgress) => void,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const reader = fs.createReadStream(srcPath, { highWaterMark: COPY_CHUNK_BYTES });
      const writer = fs.createWriteStream(destTmpPath, { highWaterMark: COPY_CHUNK_BYTES });
      let received = 0;
      let lastEmit = 0;
      let settled = false;

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reader.destroy();
        writer.destroy();
        reject(err);
      };

      const onAbort = () => {
        const abortErr = new Error('Copy cancelled');
        abortErr.name = 'AbortError';
        fail(abortErr);
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      reader.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        hash.update(buf);
        received += buf.byteLength;
        const now = Date.now();
        if (now - lastEmit >= 120 || received >= totalBytes) {
          lastEmit = now;
          const percent = totalBytes > 0 ? Math.min(99, Math.round((received / totalBytes) * 100)) : 0;
          onProgress?.({
            target: 'llm',
            filename: displayFilename,
            receivedBytes: received,
            totalBytes,
            percent,
            phase: 'copying',
          });
        }
      });

      reader.on('error', fail);
      writer.on('error', fail);
      writer.on('finish', () => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        resolve(hash.digest('hex'));
      });

      reader.pipe(writer);
    });
  }
}
