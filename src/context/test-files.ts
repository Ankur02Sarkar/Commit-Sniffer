import { posix } from "node:path";
import picomatch from "picomatch";
import { isJsLikePath } from "../ast/parser.js";
import type { FileStatus } from "../types.js";

const TEST_FILENAME_RE = /(?:^|[._-])(?:test|spec)\.[cm]?[jt]sx?$/i;
const TEST_DIRECTORIES = new Set(["__tests__", "test", "tests"]);
const TEST_SUFFIX_RE = /[._-](?:test|spec)$/i;

export interface TouchedFileLike {
  path: string;
  status: FileStatus;
}

/** True when the path matches any of the given glob patterns. */
export function matchesAnyPattern(filePath: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  return patterns.some((pattern) => picomatch(pattern, { dot: true })(filePath));
}

/**
 * Heuristic: does this path look like a test file (by filename marker or test directory)?
 * Extra glob patterns (scope.testPatterns) are also honored.
 */
export function isTestFilePath(
  filePath: string,
  extraPatterns: readonly string[] = [],
): boolean {
  if (matchesAnyPattern(filePath, extraPatterns)) return true;
  const segments = filePath.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (TEST_FILENAME_RE.test(base)) return true;
  for (let i = 0; i < segments.length - 1; i++) {
    if (TEST_DIRECTORIES.has(segments[i] as string)) return true;
  }
  return false;
}

function basename(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  return slash === -1 ? filePath : filePath.slice(slash + 1);
}

/** File name with the JS/TS extension (and `.d` declaration suffix) removed. */
function stripCodeExtension(base: string): string | null {
  if (!/\.[cm]?[jt]sx?$/i.test(base)) return null;
  let stem = base.replace(/\.[cm]?[jt]sx?$/i, "");
  if (stem.endsWith(".d")) stem = stem.slice(0, -2);
  return stem === "" ? null : stem;
}

/** Stem of a source file (`src/auth/session.ts` -> `session`). */
export function sourceStem(filePath: string): string | null {
  const stripped = stripCodeExtension(basename(filePath));
  return stripped !== null && stripped !== "" ? stripped : null;
}

/** Stem of a potential test file (`session.test.ts` -> `session`). */
function candidateSourceStem(filePath: string): string | null {
  const stem = sourceStem(filePath);
  if (stem === null) return null;
  const cleaned = stem.replace(TEST_SUFFIX_RE, "");
  return cleaned !== "" ? cleaned : null;
}

/**
 * Pairing heuristic: `foo.ts` pairs with test files sharing the `foo` stem
 * (`foo.test.ts`, `foo.spec.ts`, `__tests__/foo.test.ts`, `tests/foo.spec.ts`, ...).
 */
export function isPairedTestPath(sourcePath: string, candidatePath: string): boolean {
  if (sourcePath === candidatePath) return false;
  if (!isJsLikePath(sourcePath) || !isJsLikePath(candidatePath)) return false;
  const source = sourceStem(sourcePath);
  const candidate = candidateSourceStem(candidatePath);
  if (source === null || candidate === null || source !== candidate) return false;
  return isTestFilePath(candidatePath);
}

/**
 * True when the pre-commit touches a test update for `sourcePath`:
 * a paired test file (not deleted) or any file matching `scope.testPatterns`.
 */
export function hasTestUpdate(
  sourcePath: string,
  touchedFiles: readonly TouchedFileLike[],
  testPatterns: readonly string[] = [],
): boolean {
  for (const touched of touchedFiles) {
    if (touched.status === "deleted") continue;
    if (touched.path === sourcePath) continue;
    if (matchesAnyPattern(touched.path, testPatterns)) return true;
    if (isPairedTestPath(sourcePath, touched.path)) return true;
  }
  return false;
}

/** Conventional paired test path suggestion for a source file. */
export function suggestTestPath(sourcePath: string): string {
  const dir = posix.dirname(sourcePath);
  const base = basename(sourcePath);
  const extMatch = /(\.[cm]?[jt]sx?)$/i.exec(base);
  const ext = extMatch?.[1] ?? ".ts";
  const stem = sourceStem(sourcePath) ?? base;
  const file = `${stem}.test${ext}`;
  return dir === "." ? file : `${dir}/${file}`;
}
