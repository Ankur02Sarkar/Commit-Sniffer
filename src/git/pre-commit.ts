import { promises as fs } from "node:fs";
import { join } from "node:path";
import picomatch from "picomatch";
import { GitError } from "../errors.js";
import type { FileStatus, LineRange, PreCommitFile, TargetSpec } from "../types.js";
import { runGit, runGitChecked } from "./exec.js";

export interface CollectOptions {
  cwd: string;
  target: TargetSpec;
  ignore?: string[];
  fileGlobs?: string[];
}

/** The tree the pre-commit diff is computed against (used to read the "before" version of files). */
export type BaseContentSource =
  | { kind: "none" }
  | { kind: "index" }
  | { kind: "rev"; rev: string };

export interface PreCommitCollection {
  /** Absolute path to the repository root. */
  root: string;
  /** Touched files sorted by repository-relative POSIX path. */
  files: PreCommitFile[];
  /** UTF-8 contents for analyzable files (non-binary, non-deleted), keyed by path. */
  contents: Map<string, string>;
  /** Where the pre-commit baseline ("before") content lives. */
  baseSource: BaseContentSource;
  /** Sorted repository-relative paths of tracked and non-ignored untracked files. */
  repoFiles?: string[];
  /** Git blob hashes (`blob:<sha>`) of baseline versions of touched files, when tracked in the baseline. */
  baseBlobs?: Map<string, string>;
}

type ContentSource = "worktree" | "index" | { rev: string };

interface ResolvedTarget {
  diffArgs: string[];
  contentSource: ContentSource;
  baseSource: BaseContentSource;
  listUntracked: boolean;
}

interface ParsedSection {
  path: string | null;
  status: FileStatus;
  binary: boolean;
  addedRanges: LineRange[];
  addedLines: number;
  deletedLines: number;
  sawHunk: boolean;
  /** Baseline blob SHA parsed from the diff `index old..new` header (null for new/zero old). */
  baseBlob: string | null;
}

const DIFF_COMMON = [
  "--unified=0",
  "--no-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=all",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Collect every file touched by the selected pre-commit target and its exact added line ranges. */
export async function collectPreCommit(options: CollectOptions): Promise<PreCommitCollection> {
  const cwd = options.cwd;
  const rootRes = await runGit(["rev-parse", "--show-toplevel"], cwd);
  const root = rootRes.stdout.toString("utf8").trim();
  if (rootRes.exitCode !== 0 || root === "") {
    const detail = rootRes.stderr.toString("utf8").trim();
    throw new GitError(detail ? `Not a git repository: ${cwd} (${detail})` : `Not a git repository: ${cwd}`);
  }

  const [resolved, repoState] = await Promise.all([
    resolveTarget(root, options.target),
    listRepoState(root),
  ]);
  const diffOutput = await runGitChecked(["-c", "core.quotePath=false", ...resolved.diffArgs], root);
  const sections = parseDiff(diffOutput.toString("utf8"));

  const isIgnored = compileMatchers(options.ignore ?? []);
  const globs = options.fileGlobs ?? [];
  const isAllowed = globs.length > 0 ? compileMatchers(globs) : null;
  const keep = (p: string): boolean => !isIgnored(p) && (isAllowed === null || isAllowed(p));

  return buildCollection(
    root,
    resolved,
    sections.filter((s) => s.path !== null && keep(s.path)),
    keep,
    repoState,
  );
}

interface RepoState {
  /** All tracked + non-ignored untracked paths, sorted. */
  repoFiles: string[];
  /** Non-ignored untracked paths, sorted. */
  untracked: string[];
}

/** List tracked and non-ignored untracked paths in one `git ls-files -t -z` call. */
async function listRepoState(root: string): Promise<RepoState> {
  const result = await runGit(
    ["ls-files", "-t", "-z", "--cached", "--others", "--exclude-standard"],
    root,
  );
  const repoFiles = new Set<string>();
  const untracked = new Set<string>();
  if (result.exitCode === 0) {
    for (const entry of result.stdout.toString("utf8").split("\0")) {
      if (entry === "") continue;
      let tag: string;
      let path: string;
      if (entry.length >= 2 && entry[1] === " ") {
        tag = entry[0] as string;
        path = entry.slice(2);
      } else {
        tag = entry[0] as string;
        path = entry.slice(1);
      }
      if (path === "") continue;
      repoFiles.add(path);
      if (tag === "?") untracked.add(path);
    }
  }
  return {
    repoFiles: [...repoFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    untracked: [...untracked].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

async function resolveTarget(root: string, target: TargetSpec): Promise<ResolvedTarget> {
  switch (target.mode) {
    case "pre-commit": {
      const head = await revParse(root, "HEAD^{commit}");
      return {
        // Unborn HEAD (fresh repo): compare the index against the empty tree.
        diffArgs: head ? ["diff", "HEAD", ...DIFF_COMMON] : ["diff", "--cached", ...DIFF_COMMON],
        contentSource: "worktree",
        baseSource: head ? { kind: "rev", rev: head } : { kind: "none" },
        listUntracked: true,
      };
    }
    case "working":
      return {
        diffArgs: ["diff", ...DIFF_COMMON],
        contentSource: "worktree",
        baseSource: { kind: "index" },
        listUntracked: false,
      };
    case "staged": {
      const head = await revParse(root, "HEAD^{commit}");
      return {
        diffArgs: ["diff", "--cached", ...DIFF_COMMON],
        contentSource: "index",
        baseSource: head ? { kind: "rev", rev: head } : { kind: "none" },
        listUntracked: false,
      };
    }
    case "base": {
      const base = target.base;
      if (!base) throw new GitError("Missing base ref for --base mode");
      if ((await revParse(root, `${base}^{commit}`)) === null) {
        throw new GitError(`Invalid base ref: ${base}`);
      }
      if ((await revParse(root, "HEAD^{commit}")) === null) {
        throw new GitError("Cannot compare against a base ref because HEAD does not exist");
      }
      const mergeBaseRes = await runGit(["merge-base", base, "HEAD"], root);
      const mergeBase = mergeBaseRes.stdout.toString("utf8").trim();
      if (mergeBaseRes.exitCode !== 0 || mergeBase === "") {
        throw new GitError(`Cannot find a merge-base between ${base} and HEAD`);
      }
      return {
        diffArgs: ["diff", mergeBase, "HEAD", ...DIFF_COMMON],
        contentSource: { rev: "HEAD" },
        baseSource: { kind: "rev", rev: mergeBase },
        listUntracked: false,
      };
    }
    case "commit": {
      const commit = target.commit;
      if (!commit) throw new GitError("Missing commit ref for --commit mode");
      const sha = await revParse(root, `${commit}^{commit}`);
      if (sha === null) throw new GitError(`Invalid commit: ${commit}`);
      const parent = await revParse(root, `${sha}^`);
      const diffArgs = parent
        ? ["diff", parent, sha, ...DIFF_COMMON]
        : ["diff-tree", "--root", "--no-commit-id", "-p", "-r", ...DIFF_COMMON, sha];
      return {
        diffArgs,
        contentSource: { rev: sha },
        baseSource: parent ? { kind: "rev", rev: parent } : { kind: "none" },
        listUntracked: false,
      };
    }
  }
}

/** Read a file's content from the pre-commit baseline tree (undefined when it did not exist). */
export async function readBaseFile(
  root: string,
  base: BaseContentSource,
  filePath: string,
): Promise<string | undefined> {
  if (base.kind === "none") return undefined;
  const spec = base.kind === "index" ? `:${filePath}` : `${base.rev}:${filePath}`;
  const res = await runGit(["show", spec], root);
  if (res.exitCode !== 0) return undefined;
  return res.stdout.toString("utf8");
}

async function revParse(root: string, rev: string): Promise<string | null> {
  const res = await runGit(["rev-parse", "--verify", "--quiet", rev], root);
  if (res.exitCode !== 0) return null;
  const out = res.stdout.toString("utf8").trim();
  return out === "" ? null : out;
}

async function buildCollection(
  root: string,
  resolved: ResolvedTarget,
  sections: ParsedSection[],
  keep: (p: string) => boolean,
  repoState: RepoState,
): Promise<PreCommitCollection> {
  const files: PreCommitFile[] = [];
  const contents = new Map<string, string>();
  const baseBlobs = new Map<string, string>();

  for (const section of sections) {
    const filePath = section.path;
    if (filePath === null) continue;
    files.push({
      path: filePath,
      status: section.status,
      untracked: false,
      addedRanges: section.addedRanges,
      addedLines: section.addedLines,
      deletedLines: section.deletedLines,
      binary: section.binary,
    });
    if (resolved.baseSource.kind !== "none" && section.baseBlob !== null) {
      baseBlobs.set(filePath, `blob:${section.baseBlob}`);
    }
  }

  await mapLimit(files, 8, async (file) => {
    if (file.binary || file.status === "deleted") return;
    const loaded = await readContent(root, file.path, resolved.contentSource);
    if (loaded === undefined) return;
    if (loaded.binary) {
      file.binary = true;
      return;
    }
    contents.set(file.path, loaded.text);
  });

  if (resolved.listUntracked) {
    const paths = repoState.untracked.filter((p) => p !== "" && keep(p));

    const entries = await mapLimit(paths, 8, async (p) => {
      const loaded = await readWorktreeText(root, p);
      if (loaded === null) return null;
      const file: PreCommitFile = {
        path: p,
        status: "added",
        untracked: true,
        addedRanges: [],
        addedLines: 0,
        deletedLines: 0,
        binary: loaded.binary,
      };
      if (loaded.binary) return { file, text: undefined as string | undefined };
      const count = countLines(loaded.text);
      file.addedLines = count;
      if (count > 0) file.addedRanges = [{ start: 1, end: count }];
      return { file, text: loaded.text };
    });

    for (const entry of entries) {
      if (!entry) continue;
      files.push(entry.file);
      if (entry.text !== undefined) contents.set(entry.file.path, entry.text);
    }
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    root,
    files,
    contents,
    baseSource: resolved.baseSource,
    repoFiles: repoState.repoFiles,
    baseBlobs,
  };
}

async function readContent(
  root: string,
  relPath: string,
  source: ContentSource,
): Promise<{ binary: false; text: string } | { binary: true } | undefined> {
  if (source === "worktree") {
    const loaded = await readWorktreeText(root, relPath);
    return loaded ?? undefined;
  }
  const spec = source === "index" ? `:${relPath}` : `${source.rev}:${relPath}`;
  const res = await runGit(["show", spec], root);
  if (res.exitCode !== 0) return undefined;
  if (isBinaryBuffer(res.stdout)) return { binary: true };
  return { binary: false, text: res.stdout.toString("utf8") };
}

async function readWorktreeText(
  root: string,
  relPath: string,
): Promise<{ binary: false; text: string } | { binary: true } | null> {
  const abs = join(root, relPath);
  try {
    const stat = await fs.lstat(abs);
    if (stat.isDirectory()) return null;
  } catch {
    return null;
  }
  let buf: Buffer;
  try {
    buf = await fs.readFile(abs);
  } catch {
    return null;
  }
  if (isBinaryBuffer(buf)) return { binary: true };
  return { binary: false, text: buf.toString("utf8") };
}

function parseDiff(text: string): ParsedSection[] {
  const sections: ParsedSection[] = [];
  let current: ParsedSection | null = null;

  const finish = (): void => {
    if (current !== null && current.path !== null) sections.push(current);
    current = null;
  };

  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      finish();
      current = {
        path: parseSamePathHeader(line),
        status: "modified",
        binary: false,
        addedRanges: [],
        addedLines: 0,
        deletedLines: 0,
        sawHunk: false,
        baseBlob: null,
      };
      continue;
    }

    if (current === null) continue;

    if (line.startsWith("index ")) {
      const match = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line);
      const oldBlob = match?.[1];
      if (oldBlob !== undefined && !/^0+$/.test(oldBlob)) current.baseBlob = oldBlob;
      continue;
    }
    if (line.startsWith("new file mode ")) {
      current.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      current.status = "deleted";
      continue;
    }
    if (line.startsWith("+++ ")) {
      if (current.path === null) {
        const raw = line.slice(4);
        if (raw.startsWith("b/")) current.path = raw.slice(2);
      }
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      current.binary = true;
      continue;
    }
    if (line.startsWith("@@ ")) {
      const m = HUNK_RE.exec(line);
      if (m === null) continue;
      const oldStart = Number(m[1]);
      const oldCount = m[2] === undefined ? 1 : Number(m[2]);
      const newStart = Number(m[3]);
      const newCount = m[4] === undefined ? 1 : Number(m[4]);

      if (!current.sawHunk) {
        current.sawHunk = true;
        if (oldStart === 0 && oldCount === 0 && current.status !== "deleted") {
          current.status = "added";
        }
      }

      current.deletedLines += oldCount;
      if (newCount > 0) {
        current.addedLines += newCount;
        const start = newStart;
        const end = newStart + newCount - 1;
        const last = current.addedRanges[current.addedRanges.length - 1];
        if (last !== undefined && start <= last.end + 1) {
          last.end = Math.max(last.end, end);
        } else {
          current.addedRanges.push({ start, end });
        }
      }
    }
  }

  finish();
  return sections;
}

/**
 * Parse the new path from `diff --git a/<path> b/<path>` when both sides are identical.
 * Rename detection is disabled, so every section has the same old and new path.
 */
function parseSamePathHeader(line: string): string | null {
  const rest = line.slice("diff --git ".length);
  if (!rest.startsWith("a/")) return null;
  const n = (rest.length - 5) / 2;
  if (!Number.isInteger(n) || n <= 0) return null;
  if (rest[2 + n] !== " ") return null;
  if (rest.slice(3 + n, 5 + n) !== "b/") return null;
  const p = rest.slice(2, 2 + n);
  if (rest.slice(5 + n) !== p) return null;
  return p;
}

function compileMatchers(patterns: string[]): (p: string) => boolean {
  const matchers = patterns.map((pattern) => picomatch(pattern, { dot: true }));
  return (p: string) => matchers.some((match) => match(p));
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8000);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  if (!text.endsWith("\n")) lines++;
  return lines;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.min(Math.max(limit, 1), items.length);
  const workers: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push(
      (async () => {
        while (true) {
          const index = next++;
          if (index >= items.length) return;
          results[index] = await fn(items[index] as T);
        }
      })(),
    );
  }
  await Promise.all(workers);
  return results;
}
