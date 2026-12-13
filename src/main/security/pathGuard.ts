import fs from 'node:fs';
import path from 'node:path';

export interface RootCandidateCheck {
  canonicalPath: string;
  displayName: string;
}

export interface RootDeduplicationResult<T extends { id: number; canonicalPath: string }> {
  toInsert: RootCandidateCheck[];
  deduplicatedPaths: string[];
  childRootIdsToMerge: number[];
  survivingExisting: T[];
}

/**
 * Normalize a canonical path for platform-aware containment comparisons.
 * On Windows, comparisons are case-insensitive and strip trailing path separators
 * (except drive roots like C:\).
 */
export function normalizeForComparison(p: string, platform: NodeJS.Platform = process.platform): string {
  let cleaned = p;
  if (platform === 'win32' && cleaned.startsWith('\\\\?\\')) {
    cleaned = cleaned.slice(4);
  }
  let resolved = path.resolve(cleaned);
  const parsedRoot = path.parse(resolved).root;
  while (resolved.length > parsedRoot.length && (resolved.endsWith(path.sep) || resolved.endsWith('/'))) {
    resolved = resolved.slice(0, -1);
  }
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Pure containment check: returns true iff candidatePath is equal to rootPath
 * or strictly inside rootPath (never a sibling with matching prefix like C:\Music2).
 */
export function isSubpathOrEqual(
  candidatePath: string,
  rootPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normCandidate = normalizeForComparison(candidatePath, platform);
  const normRoot = normalizeForComparison(rootPath, platform);

  if (normCandidate === normRoot) {
    return true;
  }

  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
  return normCandidate.startsWith(prefix);
}

/**
 * Rejects empty paths, null bytes, absolute paths, drive prefixes, and any `..` traversal
 * segments in root-relative paths.
 */
export function validateRelativePath(relativePath: string): string {
  if (!relativePath || relativePath.includes('\0')) {
    throw new Error('Invalid relative path');
  }
  if (path.isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath) || relativePath.startsWith('\\') || relativePath.startsWith('/')) {
    throw new Error('Absolute path is forbidden');
  }
  const normalized = relativePath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      throw new Error('Path traversal segment is forbidden');
    }
  }
  return segments.filter((s) => s.length > 0).join('/');
}

/**
 * Canonicalize a user-selected directory root. Rejects missing paths, non-directories,
 * and symbolic links / Windows junctions as direct root targets unless resolved cleanly.
 */
export function canonicalizeDirectoryRoot(rawPath: string): RootCandidateCheck {
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error('Invalid folder path');
  }
  const lstat = fs.lstatSync(rawPath);
  if (lstat.isSymbolicLink()) {
    throw new Error('Symbolic links and junctions cannot be selected as library roots');
  }
  if (!lstat.isDirectory()) {
    throw new Error('Selected path is not a directory');
  }
  const canonicalPath = fs.realpathSync(rawPath);
  const displayName = path.basename(canonicalPath) || canonicalPath;
  return { canonicalPath, displayName };
}

/**
 * Deduplicate newly selected folders against existing approved roots and each other.
 * - If a new folder is equal to or nested inside an existing root, it is deduplicated (skipped).
 * - If a new folder is a parent of one or more existing roots, those child roots are marked
 *   in `childRootIdsToMerge` so files are never double-indexed.
 * - Among newly selected folders, nested children are dropped in favour of their ancestor.
 */
export function deduplicateApprovedRoots<T extends { id: number; canonicalPath: string }>(
  existingRoots: T[],
  incomingCandidates: RootCandidateCheck[],
  platform: NodeJS.Platform = process.platform,
): RootDeduplicationResult<T> {
  const deduplicatedPaths: string[] = [];

  // Sort incoming shallowest-first so parents are processed before nested children
  const sortedIncoming = [...incomingCandidates].sort(
    (a, b) => normalizeForComparison(a.canonicalPath, platform).length - normalizeForComparison(b.canonicalPath, platform).length,
  );

  const uniqueIncoming: RootCandidateCheck[] = [];
  for (const cand of sortedIncoming) {
    const coveredByIncoming = uniqueIncoming.some((kept) =>
      isSubpathOrEqual(cand.canonicalPath, kept.canonicalPath, platform),
    );
    if (coveredByIncoming) {
      deduplicatedPaths.push(cand.canonicalPath);
      continue;
    }

    const coveredByExisting = existingRoots.some((ex) =>
      isSubpathOrEqual(cand.canonicalPath, ex.canonicalPath, platform),
    );
    if (coveredByExisting) {
      deduplicatedPaths.push(cand.canonicalPath);
      continue;
    }

    uniqueIncoming.push(cand);
  }

  const childRootIdsToMerge: number[] = [];
  const survivingExisting: T[] = [];
  for (const ex of existingRoots) {
    const subsumedByNewParent = uniqueIncoming.some((inc) =>
      isSubpathOrEqual(ex.canonicalPath, inc.canonicalPath, platform),
    );
    if (subsumedByNewParent) {
      childRootIdsToMerge.push(ex.id);
    } else {
      survivingExisting.push(ex);
    }
  }

  return {
    toInsert: uniqueIncoming,
    deduplicatedPaths,
    childRootIdsToMerge,
    survivingExisting,
  };
}

/**
 * Revalidates a candidate file path inside an approved root on EVERY file open:
 * - Validates relative path syntax (no absolute paths, no `..`)
 * - Checks lstat of every path component from root to target so symlinks/junctions are rejected
 * - Resolves realpathSync and verifies canonical containment inside canonicalRoot
 */
export function resolveFileInsideApprovedRoot(
  canonicalRoot: string,
  relativePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const safeRel = validateRelativePath(relativePath);
  const realRoot = fs.realpathSync(canonicalRoot);

  // Walk each component with lstat to reject any intermediate or leaf symlink/junction
  const segments = safeRel.split('/');
  let current = realRoot;
  for (const seg of segments) {
    current = path.join(current, seg);
    const st = fs.lstatSync(current);
    if (st.isSymbolicLink()) {
      throw new Error('Symlinks and junctions are forbidden inside approved roots');
    }
  }

  const realTarget = fs.realpathSync(current);
  if (!isSubpathOrEqual(realTarget, realRoot, platform)) {
    throw new Error('Resolved path escapes approved root');
  }
  const finalStat = fs.statSync(realTarget);
  if (!finalStat.isFile()) {
    throw new Error('Target is not a regular file');
  }

  return realTarget;
}

/**
 * Revalidates a candidate directory inside an approved root:
 * - Walks every segment with lstat to reject symlinks/junctions
 * - Resolves realpathSync and verifies containment inside canonicalRoot
 */
export function resolveDirectoryInsideApprovedRoot(
  canonicalRoot: string,
  relativeDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const realRoot = fs.realpathSync(canonicalRoot);
  const trimmed = relativeDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!trimmed) {
    return realRoot;
  }
  const safeRel = validateRelativePath(trimmed);
  let current = realRoot;
  for (const seg of safeRel.split('/')) {
    current = path.join(current, seg);
    const st = fs.lstatSync(current);
    if (st.isSymbolicLink()) {
      throw new Error('Symlinks and junctions are forbidden inside approved roots');
    }
  }
  const realDir = fs.realpathSync(current);
  if (!isSubpathOrEqual(realDir, realRoot, platform)) {
    throw new Error('Resolved directory escapes approved root');
  }
  const finalStat = fs.statSync(realDir);
  if (!finalStat.isDirectory()) {
    throw new Error('Target is not a directory');
  }
  return realDir;
}

/**
 * Converts a candidate absolute path to a normalized POSIX root-relative path
 * iff it is strictly inside canonicalRoot (without traversal or escape).
 * Returns null if outside or equal to root.
 */
export function toRelativePathInsideRoot(
  canonicalRoot: string,
  candidateAbsPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!candidateAbsPath || candidateAbsPath.includes('\0')) return null;
  if (!isSubpathOrEqual(candidateAbsPath, canonicalRoot, platform)) return null;
  const rel = path.relative(path.resolve(canonicalRoot), path.resolve(candidateAbsPath));
  if (!rel || rel === '.') return null;
  const posixRel = rel.replace(/\\/g, '/');
  try {
    return validateRelativePath(posixRel);
  } catch {
    return null;
  }
}

/**
 * Checks whether an arbitrary canonical path is contained within at least one active approved root.
 */
export function isPathInsideAnyApprovedRoot(
  candidatePath: string,
  approvedCanonicalRoots: string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  return approvedCanonicalRoots.some((root) => isSubpathOrEqual(candidatePath, root, platform));
}
