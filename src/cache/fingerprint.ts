import { promises as fs } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ResolvedConfig } from "../config/schema.js";
import { LOCKFILE_NAMES } from "../context/lockfiles.js";
import { isSafePackageName } from "../context/install-scripts.js";
import type { BaseContentSource, PreCommitCollection } from "../git/pre-commit.js";
import { runGit } from "../git/exec.js";
import { listRepoFiles } from "../git/repo-files.js";
import { BUILTIN_PLUGIN_IDS, getBuiltinPlugin } from "../plugins/registry.js";
import type { ResolvedCustomRule } from "../rules/types.js";
import type { TargetSpec } from "../types.js";
import { VERSION } from "../version.js";
import { CACHE_FORMAT_VERSION, hashContent, stableSerialize } from "./content-cache.js";

const WRANGLER_FILES = ["wrangler.toml", "wrangler.json", "wrangler.jsonc"];
const MANIFEST_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

export interface CacheFingerprintInput {
  root: string;
  target: TargetSpec;
  strict: boolean;
  fileGlobs?: string[];
  config: ResolvedConfig;
  collection: PreCommitCollection;
  selectedRules: ReadonlyArray<{ id: string; severity: "error" | "warn" }>;
  readFile(path: string): string | undefined;
  cacheDir?: string;
}

export interface CacheFingerprint {
  key: string;
  /** SHA-256 of every input hash, used for debugging/pruning tests. */
  components: Record<string, string>;
}

/**
 * Build a deterministic content fingerprint for all inputs that can influence
 * built-in rule results, suppressions, policy evaluation and report metadata.
 */
export async function computeCacheFingerprint(
  input: CacheFingerprintInput,
): Promise<CacheFingerprint> {
  const { config, collection, root } = input;

  const baselineHashes =
    collection.baseBlobs ??
    (await baselineBlobHashes(
      root,
      collection.baseSource,
      collection.files.map((file) => file.path),
    ));
  const touched = collection.files.map((file) => {
    const current = file.binary ? undefined : input.readFile(file.path);
    return {
      path: file.path,
      status: file.status,
      untracked: file.untracked,
      binary: file.binary,
      addedRanges: file.addedRanges.map((range) => [range.start, range.end]),
      addedLines: file.addedLines,
      deletedLines: file.deletedLines,
      currentHash: current === undefined ? null : hashContent(current),
      baseHash: baselineHashes.get(file.path) ?? null,
    };
  });

  const repoFiles = collection.repoFiles ?? (await listRepoFiles(root));
  const filteredRepoFiles = filterCacheDir(repoFiles, root, input.cacheDir);
  const repoFilesHash = hashContent(filteredRepoFiles.join("\0"));

  const envSources = await Promise.all(
    config.env.sources.map(async (source) => {
      const abs = isAbsolute(source) ? source : resolve(root, source);
      return { source, hash: await hashDiskFile(abs) };
    }),
  );

  const lockfiles = await Promise.all(
    LOCKFILE_NAMES.map(async (name) => {
      const analyzed = input.readFile(name);
      return {
        name,
        analyzedHash: analyzed === undefined ? null : hashContent(analyzed),
        diskHash: await hashDiskFile(join(root, name)),
      };
    }),
  );

  const wranglerConfigs = await Promise.all(
    WRANGLER_FILES.map(async (name) => ({ name, hash: await hashDiskFile(join(root, name)) })),
  );

  const nodeModules = await hashNodeModulesEvidence(input, baselineHashes);


  const configSnapshot = {
    ignore: config.ignore,
    rules: config.rules,
    env: config.env,
    deps: config.deps,
    scope: config.scope,
    plugins: config.plugins,
    customRules: config.customRules.map((rule) => ({
      id: rule.id,
      severity: rule.severity,
      description: rule.description,
      docs: rule.docs,
      category: rule.category,
      matchFiles: rule.matchFiles,
      pluginId: rule.pluginId ?? null,
    })),
  };

  const payload = {
    cacheFormat: CACHE_FORMAT_VERSION,
    version: VERSION,
    root,
    target: {
      mode: input.target.mode,
      base: input.target.base ?? null,
      commit: input.target.commit ?? null,
    },
    strict: input.strict,
    fileGlobs: input.fileGlobs ?? [],
    config: configSnapshot,
    selectedRules: input.selectedRules.map((rule) => [rule.id, rule.severity]),
    touched,
    repoFilesHash,
    envSources,
    lockfiles,
    wranglerConfigs,
    nodeModules,
  };

  const serialized = stableSerialize(payload);
  const components = {
    touched: hashContent(stableSerialize(touched)),
    config: hashContent(stableSerialize(configSnapshot)),
    selectedRules: hashContent(stableSerialize(payload.selectedRules)),
    repoFiles: repoFilesHash,
    envSources: hashContent(stableSerialize(envSources)),
    lockfiles: hashContent(stableSerialize(lockfiles)),
    wranglerConfigs: hashContent(stableSerialize(wranglerConfigs)),
    nodeModules: hashContent(stableSerialize(nodeModules)),
  };

  return { key: hashContent(serialized), components };
}

async function hashNodeModulesEvidence(
  input: CacheFingerprintInput,
  baselineHashes: ReadonlyMap<string, string>,
): Promise<Array<{ path: string; hash: string | null }>> {
  const { root, collection } = input;
  const evidencePaths = new Set<string>();
  const collectDeps = (text: string | undefined): Set<string> => {
    const names = new Set<string>();
    if (text === undefined) return names;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return names;
      for (const section of MANIFEST_SECTIONS) {
        const deps = (parsed as Record<string, unknown>)[section];
        if (deps === null || typeof deps !== "object" || Array.isArray(deps)) continue;
        for (const name of Object.keys(deps as Record<string, unknown>)) {
          if (isSafePackageName(name)) names.add(name);
        }
      }
    } catch {
      // Invalid manifest text cannot contribute node_modules evidence.
    }
    return names;
  };

  const baselineManifests = await readBaselineContents(
    root,
    collection.baseSource,
    collection.files
      .filter(
        (file) =>
          file.path.toLowerCase().endsWith("package.json") && baselineHashes.has(file.path),
      )
      .map((file) => file.path),
  );
  for (const file of collection.files) {
    if (!file.path.toLowerCase().endsWith("package.json")) continue;
    const slash = file.path.lastIndexOf("/");
    const dir = slash === -1 ? "" : file.path.slice(0, slash);
    const deps = new Set<string>([
      ...collectDeps(input.readFile(file.path)),
      ...collectDeps(baselineManifests.get(file.path)),
    ]);
    for (const name of deps) {
      evidencePaths.add(`${dir ? `${dir}/` : ""}node_modules/${name}/package.json`);
      if (dir !== "") evidencePaths.add(`node_modules/${name}/package.json`);
    }
  }

  // Also include local node_modules evidence for any explicitly configured env
  // sources/json manifests that could be read by plugins in the future.
  const sorted = [...evidencePaths].sort();
  const records: Array<{ path: string; hash: string | null }> = [];
  for (const relPath of sorted) {
    records.push({ path: relPath, hash: await hashDiskFile(resolve(root, relPath)) });
  }

  return records;
}

const GIT_PATH_CHUNK = 200;

/** Blob hashes for baseline versions of touched files (one/few git invocations, no per-file show). */
async function baselineBlobHashes(
  root: string,
  base: BaseContentSource,
  paths: string[],
): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  if (base.kind === "none" || paths.length === 0) return hashes;
  const unique = [...new Set(paths)];

  for (let start = 0; start < unique.length; start += GIT_PATH_CHUNK) {
    const chunk = unique.slice(start, start + GIT_PATH_CHUNK);
    if (base.kind === "index") {
      const result = await runGit(["ls-files", "-z", "-s", "--", ...chunk], root);
      if (result.exitCode !== 0) continue;
      for (const entry of result.stdout.toString("utf8").split("\0")) {
        if (entry === "") continue;
        const tab = entry.indexOf("\t");
        if (tab === -1) continue;
        const meta = entry.slice(0, tab).split(" ");
        const path = entry.slice(tab + 1);
        const blob = meta[1];
        if (path !== "" && blob !== undefined) hashes.set(path, `blob:${blob}`);
      }
    } else {
      const result = await runGit(["ls-tree", "-r", "-z", base.rev, "--", ...chunk], root);
      if (result.exitCode !== 0) continue;
      for (const entry of result.stdout.toString("utf8").split("\0")) {
        if (entry === "") continue;
        const tab = entry.indexOf("\t");
        if (tab === -1) continue;
        const meta = entry.slice(0, tab).split(" ");
        const path = entry.slice(tab + 1);
        const type = meta[1];
        const object = meta[2];
        if (path !== "" && type !== undefined && object !== undefined) {
          hashes.set(path, `${type}:${object}`);
        }
      }
    }
  }
  return hashes;
}

/** Full baseline contents for a small set of files (package.json manifests). */
async function readBaselineContents(
  root: string,
  base: BaseContentSource,
  paths: string[],
): Promise<Map<string, string>> {
  const contents = new Map<string, string>();
  if (base.kind === "none" || paths.length === 0) return contents;
  for (const path of [...new Set(paths)]) {
    const spec = base.kind === "index" ? `:${path}` : `${base.rev}:${path}`;
    const result = await runGit(["show", spec], root);
    if (result.exitCode === 0) contents.set(path, result.stdout.toString("utf8"));
  }
  return contents;
}

async function hashDiskFile(absPath: string): Promise<string | null> {
  try {
    const buffer = await fs.readFile(absPath);
    return hashContent(buffer);
  } catch {
    return null;
  }
}

/** Remove entries located under the cache directory when it lives inside the repo. */
function filterCacheDir(repoFiles: string[], root: string, cacheDir?: string): string[] {
  if (cacheDir === undefined) return repoFiles;
  try {
    const rel = relative(root, cacheDir);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return repoFiles;
    const prefix = rel.split("\\").join("/").replace(/\/+$/, "");
    if (prefix === "" || prefix === ".") return repoFiles;
    return repoFiles.filter((file) => file !== prefix && !file.startsWith(`${prefix}/`));
  } catch {
    return repoFiles;
  }
}

/**
 * Whether a resolved configuration contains only built-in rules and built-in
 * framework packs (or no extensions), making run-result caching safe.
 */
export function canCacheConfig(config: ResolvedConfig): boolean {
  return (
    config.customRules.every((rule) => rule.pluginId !== undefined) &&
    config.plugins.every((plugin) =>
      (BUILTIN_PLUGIN_IDS as readonly string[]).includes(plugin.id),
    ) &&
    config.customRules.every((rule) => isBuiltinRuleFunction(rule))
  );
}

const builtinFunctionCache = new Map<string, unknown>();
function isBuiltinRuleFunction(rule: ResolvedCustomRule): boolean {
  const builtinId = rule.pluginId;
  if (builtinId === undefined) return false;
  if (!(BUILTIN_PLUGIN_IDS as readonly string[]).includes(builtinId)) return false;
  let fn = builtinFunctionCache.get(rule.id);
  if (fn === undefined) {
    fn = getBuiltinPlugin(builtinId)?.rules.find((candidate) => candidate.id === rule.id)?.check;
    if (fn !== undefined) builtinFunctionCache.set(rule.id, fn);
  }
  return fn === rule.check;
}
