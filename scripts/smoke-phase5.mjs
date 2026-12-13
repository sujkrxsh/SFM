import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { findForbiddenModelFiles } from './clean-build-artifacts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const packagedDir = path.join(rootDir, 'release', 'win-unpacked');
const packagedExe = path.join(packagedDir, 'SFM.exe');

if (!fs.existsSync(packagedExe)) {
  console.error('Packaged executable missing. Run `npm run dist:dir` first:', packagedExe);
  process.exit(1);
}

function writePcmWav(filePath, durationSec, freqHz = 220) {
  const sampleRate = 22050;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 2800);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

function seedMusicLibrary(musicDir) {
  const tracks = [
    ['Synthwave', 'Midnight_Drive.wav', 12, 220],
    ['Synthwave', 'Neon_Pulse.wav', 10, 261.6],
    ['Ambient', 'Rainy_Window.wav', 10, 293.7],
    ['Chillwave', 'Horizon_Glow.wav', 10, 329.6],
    ['Downtempo', 'Velvet_Echo.wav', 10, 349.2],
    ['Electronic', 'After_Hours.wav', 10, 392.0],
    ['Ambient', 'Quiet_Dawn.wav', 10, 440.0],
  ];
  for (const [sub, name, sec, hz] of tracks) {
    const dir = path.join(musicDir, sub);
    fs.mkdirSync(dir, { recursive: true });
    writePcmWav(path.join(dir, name), sec, hz);
  }
}

function seedUserData(userDataDir, musicDir, onboardingCompleted) {
  fs.mkdirSync(path.join(userDataDir, 'db'), { recursive: true });
  fs.mkdirSync(path.join(userDataDir, 'voices'), { recursive: true });
  fs.mkdirSync(path.join(userDataDir, 'models'), { recursive: true });

  const db = new Database(path.join(userDataDir, 'db', 'sfm.sqlite'));
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS library_roots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      canonical_path TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      last_scanned_at TEXT,
      scan_status TEXT NOT NULL DEFAULT 'idle',
      scan_cursor TEXT
    );
  `);
  const now = new Date().toISOString();
  if (musicDir) {
    db.prepare(
      `INSERT INTO library_roots (canonical_path, display_name, status, created_at, scan_status) VALUES (?, ?, 'active', ?, 'idle')`,
    ).run(fs.realpathSync(musicDir), 'My Music', now);
  }
  db.prepare(
    `INSERT OR REPLACE INTO app_state (key, value, updated_at) VALUES ('user_preferences', ?, ?)`,
  ).run(
    JSON.stringify({
      lyricsVisible: true,
      volume: 0.85,
      muted: false,
      activeModelId: null,
      selectedVoiceId: null,
      onboardingCompleted,
    }),
    now,
  );
  db.close();
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfm-smoke-'));

try {
  const packagedSidecarPy = path.join(packagedDir, 'resources', 'sidecar', 'tts_server.py');
  const unpackedWorker = path.join(
    packagedDir,
    'resources',
    'app.asar.unpacked',
    'dist-electron',
    'directorWorker.mjs',
  );
  const unpackedLlamaReleaseJson = path.join(
    packagedDir,
    'resources',
    'app.asar.unpacked',
    'node_modules',
    'node-llama-cpp',
    'llama',
    'binariesGithubRelease.json',
  );
  const unpackedLifecycleUtilsPkg = path.join(
    packagedDir,
    'resources',
    'app.asar.unpacked',
    'node_modules',
    'lifecycle-utils',
    'package.json',
  );
  const forbiddenReleaseModels = findForbiddenModelFiles(packagedDir);
  const packagingChecks = {
    packagedExeExists: fs.existsSync(packagedExe),
    packagedSidecarExists: fs.existsSync(packagedSidecarPy),
    unpackedWorkerExists: fs.existsSync(unpackedWorker),
    unpackedLlamaReleaseJsonExists: fs.existsSync(unpackedLlamaReleaseJson),
    unpackedLifecycleUtilsExists: fs.existsSync(unpackedLifecycleUtilsPkg),
    zeroModelsBundled: forbiddenReleaseModels.length === 0,
    forbiddenReleaseModels,
  };

  const screenshotDir =
    process.env.SFM_SMOKE_SCREENSHOT_DIR || path.join(rootDir, 'release', 'smoke-screenshots');

  // 1. Fresh onboarding + Help modal smoke test
  const udOnboard = path.join(workDir, 'ud-onboard');
  seedUserData(udOnboard, null, false);
  const onboardOut = path.join(workDir, 'smoke-onboarding.json');
  const onboardRun = spawnSync(packagedExe, [], {
    env: {
      ...process.env,
      SFM_USER_DATA_DIR: udOnboard,
      SFM_SKIP_TTS_STARTUP: '1',
      SFM_SMOKE_MODE: 'phase5-onboarding',
      SFM_SMOKE_OUTPUT: onboardOut,
      SFM_SMOKE_SCREENSHOT_DIR: screenshotDir,
    },
    timeout: 60_000,
    encoding: 'utf8',
  });
  if (onboardRun.status !== 0 || !fs.existsSync(onboardOut)) {
    throw new Error(`SFM onboarding smoke failed (status=${onboardRun.status}): ${onboardRun.stderr}`);
  }
  const onboardReport = JSON.parse(fs.readFileSync(onboardOut, 'utf8'));

  // 2. Splash -> full stage + Range 206 + traversal 403 + Help modal + zero external requests
  const musicDir = path.join(workDir, 'Music');
  seedMusicLibrary(musicDir);
  const udStage = path.join(workDir, 'ud-stage');
  seedUserData(udStage, musicDir, true);
  const stageOut = path.join(workDir, 'smoke-stage.json');

  const stageRun = spawnSync(packagedExe, [], {
    env: {
      ...process.env,
      SFM_USER_DATA_DIR: udStage,
      SFM_SKIP_STARTUP_SCAN: '1',
      SFM_SKIP_TTS_STARTUP: '1',
      SFM_SMOKE_MODE: 'phase5-packaged',
      SFM_SMOKE_OUTPUT: stageOut,
      SFM_SMOKE_SCREENSHOT_DIR: screenshotDir,
    },
    timeout: 90_000,
    encoding: 'utf8',
  });
  if (stageRun.status !== 0 || !fs.existsSync(stageOut)) {
    throw new Error(`SFM stage smoke failed (status=${stageRun.status}): ${stageRun.stderr}`);
  }
  const stageReport = JSON.parse(fs.readFileSync(stageOut, 'utf8'));

  console.log(JSON.stringify({ packagingChecks, onboardReport, stageReport }, null, 2));

  const sr = stageReport.stageReport;
  const ok =
    packagingChecks.packagedExeExists &&
    packagingChecks.packagedSidecarExists &&
    packagingChecks.unpackedWorkerExists &&
    packagingChecks.unpackedLlamaReleaseJsonExists &&
    packagingChecks.unpackedLifecycleUtilsExists &&
    packagingChecks.zeroModelsBundled &&
    onboardReport.isPackaged === true &&
    onboardReport.externalRequests.length === 0 &&
    onboardReport.report?.hasSfmApi === true &&
    onboardReport.report?.hasOnboarding === true &&
    onboardReport.report?.helpModalOpen === true &&
    onboardReport.report?.titleText === 'SFM' &&
    stageReport.isPackaged === true &&
    stageReport.externalRequests.length === 0 &&
    stageReport.splashObserved === true &&
    stageReport.splashInitialBounds?.width === 420 &&
    stageReport.splashInitialBounds?.height === 460 &&
    (stageReport.morphedFullBounds?.width ?? 0) >= 1000 &&
    sr?.title === 'SFM' &&
    sr?.sandboxChecks?.hasSfmApi === true &&
    sr?.sandboxChecks?.hasNodeRequire === false &&
    sr?.sandboxChecks?.hasNodeProcess === false &&
    sr?.sandboxChecks?.hasRawIpcRenderer === false &&
    sr?.diagnostics?.dbJournalMode === 'wal' &&
    sr?.trackCount === 7 &&
    sr?.rangeStatus === 206 &&
    sr?.traversalStatus === 403 &&
    sr?.helpModalOpen === true &&
    sr?.directorStatus?.installedModels?.length === 0 &&
    sr?.ttsStatus?.provisionedVoices?.length === 0 &&
    stageReport.directorProbe?.ok === true &&
    typeof stageReport.directorProbe?.gpuDetected === 'string' &&
    stageReport.directorProbe.gpuDetected.length > 0 &&
    stageReport.hasActiveWorker === false &&
    stageReport.sidecarPid === null;

  if (!ok) {
    console.error('SFM packaged smoke assertions failed.');
    process.exit(1);
  }

  console.log('SFM PACKAGED WINDOWS SMOKE PASSED');
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
