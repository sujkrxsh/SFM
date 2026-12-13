import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FORBIDDEN_MODEL_EXTENSIONS = new Set([
  '.gguf',
  '.safetensors',
  '.onnx',
  '.bin',
  '.pt',
  '.pth',
  '.ckpt',
]);

const MODEL_STAGING_DIRS = [
  'models',
  'voices',
  path.join('sidecar', 'voices'),
  path.join('sidecar', 'models'),
  path.join('sidecar', 'kokoro'),
  path.join('build', 'models'),
  path.join('build', 'voices'),
  path.join('public', 'models'),
  path.join('public', 'voices'),
];

const RELEASE_OUTPUT_SUBDIRS = [
  'dist',
  'dist-electron',
  path.join('release', 'win-unpacked'),
  path.join('release', 'smoke-screenshots'),
];

const SKIP_WALK_DIRS = new Set(['node_modules', '.git', '.venv', '__pycache__']);
const SKIP_WALK_REL_PATHS = new Set([path.normalize(path.join('sidecar', '.venv')).toLowerCase()]);
const ALLOWED_ELECTRON_RUNTIME_BINARIES = new Set([
  'snapshot_blob.bin',
  'v8_context_snapshot.bin',
]);

/**
 * Recursively scans a directory (explicitly excluding `node_modules`, `.git`,
 * `sidecar/.venv`, `.venv`, and `__pycache__`) for any forbidden model or voice
 * weight files that must never ship inside a release.
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
export function findForbiddenModelFiles(rootDir) {
  /** @type {string[]} */
  const found = [];
  if (!fs.existsSync(rootDir)) return found;

  const resolvedRoot = path.resolve(rootDir);

  /** @param {string} dir */
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_WALK_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.normalize(path.relative(resolvedRoot, full)).toLowerCase();
      if (SKIP_WALK_REL_PATHS.has(rel)) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const lowerName = entry.name.toLowerCase();
        if (ALLOWED_ELECTRON_RUNTIME_BINARIES.has(lowerName)) continue;
        const ext = path.extname(lowerName);
        if (FORBIDDEN_MODEL_EXTENSIONS.has(ext)) {
          found.push(full);
        }
      }
    }
  };

  walk(resolvedRoot);
  return found;
}

/**
 * Wipes all staged model/voice files and previous build/unpacked release directories
 * before starting the next build so zero models are ever bundled into any release.
 *
 * @param {string} rootDir
 * @param {{ wipeReleaseDir?: boolean }} [options]
 * @returns {{ removedPaths: string[] }}
 */
export function cleanBuildArtifacts(rootDir, options = {}) {
  /** @type {string[]} */
  const removedPaths = [];
  const protectedDirs = [
    path.resolve(rootDir, 'node_modules'),
    path.resolve(rootDir, '.git'),
    path.resolve(rootDir, 'sidecar', '.venv'),
  ].map((dir) => `${dir.toLowerCase()}${path.sep}`);

  /** @param {string} targetPath */
  const isInsideProtectedDir = (targetPath) => {
    const resolved = path.resolve(targetPath).toLowerCase();
    return protectedDirs.some((prefix) => resolved.startsWith(prefix));
  };

  // 1. Wipe any model/voice directories in the workspace staging tree
  for (const rel of MODEL_STAGING_DIRS) {
    const full = path.join(rootDir, rel);
    if (fs.existsSync(full)) {
      fs.rmSync(full, { recursive: true, force: true });
      removedPaths.push(full);
    }
  }

  // 2. Wipe previous dist / dist-electron / unpacked release directories
  const targets = options.wipeReleaseDir
    ? [...RELEASE_OUTPUT_SUBDIRS, 'release']
    : RELEASE_OUTPUT_SUBDIRS;
  for (const rel of targets) {
    const full = path.join(rootDir, rel);
    if (fs.existsSync(full)) {
      fs.rmSync(full, { recursive: true, force: true });
      removedPaths.push(full);
    }
  }

  // 3. Remove any stray model weight files left in root, public/, build/, sidecar/, or release/
  const scanRoots = [
    path.join(rootDir, 'public'),
    path.join(rootDir, 'build'),
    path.join(rootDir, 'sidecar'),
    path.join(rootDir, 'release'),
  ];
  for (const dir of scanRoots) {
    for (const filePath of findForbiddenModelFiles(dir)) {
      if (isInsideProtectedDir(filePath)) continue;
      fs.rmSync(filePath, { force: true });
      removedPaths.push(filePath);
    }
  }

  // Also check top-level root directory for stray dropped model files
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (FORBIDDEN_MODEL_EXTENSIONS.has(ext)) {
        const full = path.join(rootDir, entry.name);
        fs.rmSync(full, { force: true });
        removedPaths.push(full);
      }
    }
  } catch {
    // ignore
  }

  return { removedPaths };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const wipeReleaseDir = process.argv.includes('--wipe-release');
  const { removedPaths } = cleanBuildArtifacts(rootDir, { wipeReleaseDir });
  console.log(
    `[clean-build-artifacts] Wiped ${removedPaths.length} staged model/build artifact(s) before build.`,
  );
}
