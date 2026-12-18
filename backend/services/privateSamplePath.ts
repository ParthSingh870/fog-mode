import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const TRAIN_NUMBER_RE = /^\d{3,10}$/;
const START_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isContainedRelativePath(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

/**
 * Validates numeric train identifiers and YYYY-MM-DD start dates, checks lexical
 * path containment, verifies file existence, and enforces canonical `realpathSync`
 * containment so symlinks or junctions inside `baseDir` cannot escape it.
 * Never logs or throws path/file contents.
 */
export function resolveContainedPrivateSamplePath(
  baseDir: string,
  trainNumber: string,
  startDate: string
): string | null {
  if (
    typeof baseDir !== 'string' ||
    baseDir.trim().length === 0 ||
    typeof trainNumber !== 'string' ||
    typeof startDate !== 'string'
  ) {
    return null;
  }

  if (!TRAIN_NUMBER_RE.test(trainNumber) || !START_DATE_RE.test(startDate)) {
    return null;
  }

  const base = path.resolve(baseDir);
  const candidate = path.resolve(base, `${trainNumber}_${startDate}.json`);
  if (!isContainedRelativePath(base, candidate)) {
    return null;
  }

  if (!existsSync(base) || !existsSync(candidate)) {
    return null;
  }

  let realBase: string;
  let realCandidate: string;
  try {
    realBase = realpathSync(base);
    realCandidate = realpathSync(candidate);
  } catch {
    return null;
  }

  if (!isContainedRelativePath(realBase, realCandidate)) {
    return null;
  }

  try {
    if (!statSync(realCandidate).isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  return realCandidate;
}
