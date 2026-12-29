const TEST_FILENAME_RE = /(?:^|[._-])(?:test|spec)\.[cm]?[jt]sx?$/i;
const TEST_DIRECTORIES = new Set(["__tests__", "test", "tests"]);

/** Heuristic: does this path look like a test file (by filename or test directory)? */
export function isTestFilePath(filePath: string): boolean {
  const segments = filePath.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (TEST_FILENAME_RE.test(base)) return true;
  for (let i = 0; i < segments.length - 1; i++) {
    if (TEST_DIRECTORIES.has(segments[i] as string)) return true;
  }
  return false;
}
