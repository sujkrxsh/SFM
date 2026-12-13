import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DirectorModelManager } from '../src/main/director/modelManager';
import { extractMeaningfulWorkerError } from '../src/main/director/directorManager';
import { buildTwoBeatFmTransition } from '../src/main/director/fmTransitions';
import {
  classifyDirectorRuntimeError,
  classifyFilesystemImportError,
  classifyTtsRuntimeError,
  ManagedImportError,
} from '../src/main/errors/initErrors';
import { isValidAvatarPng, VoiceAvatarCache } from '../src/main/tts/voiceAvatarCache';
import {
  KOKORO_ONNX_FILENAME,
  KOKORO_VOICES_FILENAME,
  VoicePresetStore,
} from '../src/main/tts/voiceModelManager';
import { IPC_CHANNELS } from '../src/shared/ipc';
import type { ModelCopyProgress, TrackRecord } from '../src/shared/types';
import { filterVoiceProfiles } from '../src/shared/voices';
// @ts-expect-error Pure Node ESM build cleaner script
import { cleanBuildArtifacts, findForbiddenModelFiles } from '../scripts/clean-build-artifacts.mjs';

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

describe('BYO LLM Managed Copy & Validation (DirectorModelManager)', () => {
  it('copies a dropped GGUF into SFM managed directory with progress, SHA-256, prism glass profile, and wrapper auto-detection', async () => {
    const tmp = makeTempDir('sfm-byo-llm-');
    const downloadsDir = path.join(tmp, 'downloads');
    const managedDir = path.join(tmp, 'managed-models');
    fs.mkdirSync(downloadsDir, { recursive: true });

    const srcGguf = path.join(downloadsDir, 'Llama-3.2-3B-Instruct-Q4_K_M.gguf');
    fs.writeFileSync(srcGguf, Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(4096, 5)]));

    const mgr = new DirectorModelManager(managedDir, { minBytes: 64 });
    const progressEvents: ModelCopyProgress[] = [];

    const installed = await mgr.importLocalModel(srcGguf, (p) => progressEvents.push(p));
    expect(installed.wrapper).toBe('auto');
    expect(installed.displayName).toBe('Llama 3.2 3B Instruct Q4 K M');
    expect(installed.sha256).toHaveLength(64);
    expect(installed.orbPalette).toHaveLength(3);
    expect(installed.avatarUrl).toMatch(/^sfm-media:\/\/profile-avatar\/[a-z0-9_-]+$/);
    expect(progressEvents.some((p) => p.phase === 'validating')).toBe(true);
    expect(progressEvents.some((p) => p.phase === 'copying')).toBe(true);
    expect(progressEvents.some((p) => p.phase === 'verifying')).toBe(true);

    // Eager frosted-glass profile PNG is created on drop for the LLM model
    const profileCache = new VoiceAvatarCache(path.join(tmp, 'voices'));
    const profilePngPath = profileCache.ensureGlassProfile(installed.id, installed.orbPalette, 'prism');
    expect(fs.existsSync(profilePngPath)).toBe(true);
    expect(isValidAvatarPng(fs.readFileSync(profilePngPath))).toBe(true);

    // Deleting original source file does NOT affect SFM's managed copy
    fs.unlinkSync(srcGguf);
    const activePath = mgr.getActiveModelPath();
    expect(activePath).not.toBeNull();
    expect(activePath!.startsWith(path.resolve(managedDir))).toBe(true);
    expect(fs.existsSync(activePath!)).toBe(true);

    // Removal cleans up managed file and clears activeModelId
    const rem = mgr.removeModel(installed.id);
    expect(rem.removed).toBe(true);
    expect(rem.activeModelId).toBeNull();
    expect(fs.existsSync(activePath!)).toBe(false);
  });

  it('rejects directories, wrong extensions, missing files, and corrupt GGUF headers with structured errors', async () => {
    const tmp = makeTempDir('sfm-byo-llm-err-');
    const mgr = new DirectorModelManager(path.join(tmp, 'models'), { minBytes: 64 });

    const subDir = path.join(tmp, 'folder');
    fs.mkdirSync(subDir);
    await expect(mgr.importLocalModel(subDir)).rejects.toMatchObject({ code: 'IS_DIRECTORY' });

    const wrongExt = path.join(tmp, 'weights.safetensors');
    fs.writeFileSync(wrongExt, Buffer.alloc(128, 1));
    await expect(mgr.importLocalModel(wrongExt)).rejects.toMatchObject({ code: 'INVALID_EXTENSION' });

    await expect(mgr.importLocalModel(path.join(tmp, 'ghost.gguf'))).rejects.toMatchObject({
      code: 'FILE_NOT_FOUND',
    });

    const badHeader = path.join(tmp, 'broken.gguf');
    fs.writeFileSync(badHeader, Buffer.from('<html>404 Not Found</html>' + 'x'.repeat(100)));
    await expect(mgr.importLocalModel(badHeader)).rejects.toMatchObject({
      code: 'INVALID_GGUF_HEADER',
    });
  });
});

describe('Curated 22-Voice Preset Store & Removal of Voice Import/ZIP IPC', () => {
  it('tracks Pocket and Kokoro offline preset provisioning cleanly inside voicesDir', () => {
    const tmp = makeTempDir('sfm-voice-store-');
    const store = new VoicePresetStore(tmp);

    // Fresh voicesDir has zero provisioned presets
    expect(store.listProvisionedVoiceIds()).toEqual([]);
    expect(store.isKokoroProvisioned()).toBe(false);

    // Provisioning a Pocket female & male preset unlocks only those two
    fs.writeFileSync(store.getPocketPresetPath('azelma'), Buffer.alloc(128, 1));
    fs.writeFileSync(store.getPocketPresetPath('marius'), Buffer.alloc(128, 2));
    expect(store.isVoiceProvisioned('pocket:azelma')).toBe(true);
    expect(store.isVoiceProvisioned('pocket:marius')).toBe(true);
    expect(store.isVoiceProvisioned('pocket:javert')).toBe(false);
    expect(store.listProvisionedVoiceIds()).toEqual(['pocket:azelma', 'pocket:marius']);

    // Provisioning Kokoro ONNX + voices bin unlocks all 14 Kokoro female + male voices immediately
    const { onnxPath, voicesBinPath } = store.getKokoroAssetPaths();
    fs.mkdirSync(path.dirname(onnxPath), { recursive: true });
    fs.writeFileSync(onnxPath, Buffer.alloc(2048, 3));
    fs.writeFileSync(voicesBinPath, Buffer.alloc(2048, 4));
    expect(path.basename(onnxPath)).toBe(KOKORO_ONNX_FILENAME);
    expect(path.basename(voicesBinPath)).toBe(KOKORO_VOICES_FILENAME);
    expect(store.isKokoroProvisioned()).toBe(true);
    expect(store.isVoiceProvisioned('kokoro:velvet_blend')).toBe(true);
    expect(store.isVoiceProvisioned('kokoro:midnight_blend')).toBe(true);
    expect(store.listProvisionedVoiceIds().length).toBe(16); // 2 Pocket + 14 Kokoro
  });

  it('exposes curated tts:provision/select-voice alongside restored custom voice import IPC channels', () => {
    expect(IPC_CHANNELS.TTS_PROVISION).toBe('tts:provision');
    expect(IPC_CHANNELS.TTS_SELECT_VOICE).toBe('tts:select-voice');
    expect(IPC_CHANNELS.TTS_PREVIEW_VOICE).toBe('tts:preview-voice');
    expect(IPC_CHANNELS.TTS_BROWSE_VOICE_FILES).toBe('tts:browse-voice-files');
    expect(IPC_CHANNELS.TTS_IMPORT_VOICE_PATHS).toBe('tts:import-voice-paths');
    expect(IPC_CHANNELS.TTS_REMOVE_CUSTOM_VOICE).toBe('tts:remove-custom-voice');
    expect(IPC_CHANNELS.TTS_CLEAR_CACHE).toBe('tts:clear-cache');
    // BYO LLM dropzone IPC stays completely intact
    expect(IPC_CHANNELS.DIRECTOR_IMPORT_DIALOG).toBe('director:import-dialog');
    expect(IPC_CHANNELS.DIRECTOR_IMPORT_PATH).toBe('director:import-path');
  });

  it('filters voices cleanly per TTS provider for 2-step onboarding (Kokoro=14, Pocket=8)', () => {
    const kokoro = filterVoiceProfiles('all', 'kokoro');
    const pocket = filterVoiceProfiles('all', 'pocket');
    expect(kokoro.length).toBe(14);
    expect(kokoro.filter((v) => v.gender === 'female').length).toBe(7);
    expect(kokoro.filter((v) => v.gender === 'male').length).toBe(7);
    expect(pocket.length).toBe(8);
    expect(pocket.filter((v) => v.gender === 'female').length).toBe(5);
    expect(pocket.filter((v) => v.gender === 'male').length).toBe(3);
  });

  it('wipes all staged model/voice weights before every build and excludes models in electron-builder.yml', () => {
    const fakeRepo = makeTempDir('sfm-clean-release-');
    fs.mkdirSync(path.join(fakeRepo, 'models'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'voices', 'kokoro'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'sidecar', 'voices'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'release', 'win-unpacked', 'resources', 'sidecar'), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, 'models', 'gemma.gguf'), Buffer.alloc(64));
    fs.writeFileSync(path.join(fakeRepo, 'voices', 'kokoro', 'kokoro-v1.0.onnx'), Buffer.alloc(64));
    fs.writeFileSync(path.join(fakeRepo, 'sidecar', 'voices', 'azelma.safetensors'), Buffer.alloc(64));
    fs.writeFileSync(
      path.join(fakeRepo, 'release', 'win-unpacked', 'resources', 'sidecar', 'voices-v1.0.bin'),
      Buffer.alloc(64),
    );
    fs.writeFileSync(
      path.join(fakeRepo, 'release', 'win-unpacked', 'v8_context_snapshot.bin'),
      Buffer.alloc(64),
    );
    fs.writeFileSync(
      path.join(fakeRepo, 'release', 'win-unpacked', 'snapshot_blob.bin'),
      Buffer.alloc(64),
    );
    fs.writeFileSync(path.join(fakeRepo, 'sidecar', 'tts_server.py'), '# keep source script\n');
    fs.mkdirSync(path.join(fakeRepo, 'sidecar', '.venv', 'Lib', 'site-packages', 'torch'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(fakeRepo, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, '.git', 'objects'), { recursive: true });
    const venvPt = path.join(fakeRepo, 'sidecar', '.venv', 'Lib', 'site-packages', 'torch', 'weights.pt');
    const venvBin = path.join(fakeRepo, 'sidecar', '.venv', 'Lib', 'site-packages', 'torch', 'data.bin');
    const nodeModulesBin = path.join(fakeRepo, 'node_modules', 'pkg', 'addon.bin');
    const gitBin = path.join(fakeRepo, '.git', 'objects', 'pack.bin');
    fs.writeFileSync(venvPt, Buffer.alloc(32));
    fs.writeFileSync(venvBin, Buffer.alloc(32));
    fs.writeFileSync(nodeModulesBin, Buffer.alloc(32));
    fs.writeFileSync(gitBin, Buffer.alloc(32));

    expect(findForbiddenModelFiles(fakeRepo).length).toBe(4);
    cleanBuildArtifacts(fakeRepo, { wipeReleaseDir: true });
    expect(findForbiddenModelFiles(fakeRepo)).toEqual([]);
    expect(fs.existsSync(path.join(fakeRepo, 'sidecar', 'tts_server.py'))).toBe(true);
    expect(fs.existsSync(venvPt)).toBe(true);
    expect(fs.existsSync(venvBin)).toBe(true);
    expect(fs.existsSync(nodeModulesBin)).toBe(true);
    expect(fs.existsSync(gitBin)).toBe(true);

    // Verify electron-builder.yml explicitly blocks all model weight extensions
    const builderYml = fs.readFileSync(path.resolve(__dirname, '..', 'electron-builder.yml'), 'utf8');
    expect(builderYml).toContain('!**/*.gguf');
    expect(builderYml).toContain('!**/*.safetensors');
    expect(builderYml).toContain('!**/*.onnx');
    expect(builderYml).toContain('!**/*.bin');
    expect(builderYml).toContain('!models/**');
    expect(builderYml).toContain('!voices/**');
    expect(builderYml).toContain('node_modules/node-llama-cpp/**');
    expect(builderYml).toContain('node_modules/@node-llama-cpp/**');
    expect(builderYml).not.toContain('!node_modules/node-llama-cpp/llama/**');
  });
});

describe('Initiation Error Classification & SFM Station Branding', () => {
  it('classifies filesystem, LLM OOM, and Python dependency errors into actionable reports', () => {
    const enospc = Object.assign(new Error('no space'), { code: 'ENOSPC' });
    const mappedSpace = classifyFilesystemImportError(enospc, 'test.gguf');
    expect(mappedSpace).toBeInstanceOf(ManagedImportError);
    expect(mappedSpace.code).toBe('INSUFFICIENT_SPACE');
    expect(mappedSpace.recoveryHint).toContain('disk space');

    const oom = classifyDirectorRuntimeError('CUDA out of memory while allocating KV cache');
    expect(oom.code).toBe('LLM_OUT_OF_MEMORY');
    expect(oom.subsystem).toBe('llm');

    const pyMissing = classifyTtsRuntimeError('spawn python ENOENT: python not found');
    expect(pyMissing.code).toBe('PYTHON_RUNTIME_MISSING');
    expect(pyMissing.subsystem).toBe('tts');

    const depMissing = classifyTtsRuntimeError("ModuleNotFoundError: No module named 'fastapi'");
    expect(depMissing.code).toBe('PYTHON_DEPS_MISSING');
    expect(depMissing.message).toContain('fastapi');
  });

  it('extracts meaningful worker headline errors instead of trailing path/stack dumps', () => {
    const enoentDump = [
      'node:internal/modules/run_main:123',
      '    triggerUncaughtException(',
      '    ^',
      '',
      "[Error: ENOENT: no such file or directory, open 'C:\\Users\\demo\\SFM\\resources\\app.asar.unpacked\\node_modules\\node-llama-cpp\\llama\\binariesGithubRelease.json'] {",
      '  errno: -4058,',
      "  code: 'ENOENT',",
      "  syscall: 'open',",
      "  path: 'C:\\\\Users\\\\demo\\\\SFM\\\\resources\\\\app.asar.unpacked\\\\node_modules\\\\node-llama-cpp\\\\llama\\\\binariesGithubRelease.json'",
      '}',
      '',
      'Node.js v22.16.0',
    ].join('\n');
    const extractedEnoent = extractMeaningfulWorkerError(enoentDump);
    expect(extractedEnoent).toContain('Error: ENOENT: no such file or directory');
    expect(extractedEnoent).toContain('binariesGithubRelease.json');
    expect(extractedEnoent).not.toContain('Node.js v22');
    expect(extractedEnoent.startsWith('path:')).toBe(false);

    const typeErrDump = [
      "TypeError: Cannot read properties of undefined (reading 'loadModel')",
      '    at runPlan (file:///C:/SFM/dist-electron/directorWorker.mjs:337:19)',
      '    at MessagePort.<anonymous> (file:///C:/SFM/dist-electron/directorWorker.mjs:640:25)',
      'Node.js v22.16.0',
    ].join('\n');
    expect(extractMeaningfulWorkerError(typeErrDump)).toBe(
      "TypeError: Cannot read properties of undefined (reading 'loadModel')",
    );

    const modNotFoundDump = [
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'lifecycle-utils' imported from C:\\SFM\\node_modules\\node-llama-cpp\\dist\\index.js",
      '    at packageResolve (node:internal/modules/esm/resolve:858:9)',
    ].join('\n');
    expect(extractMeaningfulWorkerError(modNotFoundDump)).toContain(
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'lifecycle-utils'",
    );

    expect(extractMeaningfulWorkerError('')).toBe('');
  });

  it('uses SFM station branding with gender-neutral transitions', () => {
    const incoming: TrackRecord = {
      id: 2,
      rootId: 1,
      relativePath: 'Electronic/Horizon.flac',
      fileSize: 1000,
      mtimeMs: 1,
      durationMs: 180000,
      embeddedTitle: 'Horizon',
      embeddedArtist: 'Signal',
      embeddedAlbum: 'Night Drive',
      embeddedGenre: 'Electronic',
      embeddedYear: 2024,
      displayTitle: 'Horizon',
      displayArtist: 'Signal',
      displayAlbum: 'Night Drive',
      titleIsFallback: false,
      artworkHash: null,
      lyricsRelativePath: null,
      availabilityStatus: 'available',
      lastIndexedAt: '2026-01-01T00:00:00Z',
      audioUrl: 'sfm-media://track/2',
      artworkUrl: null,
    };

    const lines = buildTwoBeatFmTransition(null, incoming, { forceStationId: true });
    const joined = lines.join(' ');
    expect(joined).toContain('SFM');
    expect(joined).not.toMatch(/sunni\s*fm/i);
  });

  it('positions init-error-banner in a bottom-center no-drag floating stack above the dock and clear of the top titlebar', () => {
    const css = fs.readFileSync(
      path.join(process.cwd(), 'src', 'renderer', 'styles.css'),
      'utf8',
    );
    const appTsx = fs.readFileSync(
      path.join(process.cwd(), 'src', 'renderer', 'App.tsx'),
      'utf8',
    );

    // Outer notification stack is fixed at bottom-center with pointer-events: none and dock offset
    expect(css).toMatch(
      /\.floating-notification-stack\s*\{[^}]*position:\s*fixed[^}]*left:\s*50%[^}]*bottom:\s*var\(--dock-safe-bottom,\s*24px\)[^}]*z-index:\s*36[^}]*pointer-events:\s*none[^}]*-webkit-app-region:\s*no-drag/,
    );
    expect(css).toMatch(
      /\.floating-notification-stack\.dock-offset\s*\{[^}]*--dock-safe-bottom:\s*104px/,
    );

    // Interactive error banner & card enforce pointer-events: auto and -webkit-app-region: no-drag (never top: 0)
    const bannerBlock = css.match(/\.init-error-banner\s*\{[^}]*\}/)?.[0] ?? '';
    expect(bannerBlock).toContain('pointer-events: auto');
    expect(bannerBlock).toContain('-webkit-app-region: no-drag');
    expect(bannerBlock).not.toMatch(/\btop:\s*0\b/);

    const cardBlock = css.match(/\.init-error-card\s*\{[^}]*\}/)?.[0] ?? '';
    expect(cardBlock).toContain('-webkit-app-region: no-drag');

    // App.tsx renders init-error-banner inside floating-notification-stack, not at top next to TitleBar
    expect(appTsx).toContain('className={`floating-notification-stack');
    expect(appTsx).toContain('data-init-error-banner="true"');
  });
});
