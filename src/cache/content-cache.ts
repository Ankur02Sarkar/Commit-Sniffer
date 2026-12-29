import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { runGit } from "../git/exec.js";
import type { RunReport } from "../types.js";

/** Bump when the cache file layout or fingerprint semantics change. */
export const CACHE_FORMAT_VERSION = 1;
export const CACHE_DIR_NAME = "commit-sniffer-cache";
export const CACHE_DIR_ENV = "COMMIT_SNIFFER_CACHE_DIR";
export const CACHE_MAX_ENTRIES = 200;

export interface CacheEntry {
  format: number;
  version: string;
  key: string;
  createdAt: string;
  report: RunReport;
}

/** SHA-256 hex digest of a string or byte buffer. */
export function hashContent(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Deterministic JSON serialization with sorted object keys (arrays keep order).
 * Uses JSON semantics for values (undefined object properties omitted, undefined
 * array items become null).
 */
export function stableSerialize(value: unknown): string {
  return serialize(normalize(value));
}

function normalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (value instanceof Date) return value.toISOString();
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    if (item === undefined) continue;
    out[key] = normalize(item);
  }
  return out;
}

function serialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => serialize(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .map((key) => `${JSON.stringify(key)}:${serialize(record[key])}`)
    .join(",")}}`;
}

/**
 * Resolve the persistent cache directory.
 * Precedence: explicit option > COMMIT_SNIFFER_CACHE_DIR > <git-dir>/commit-sniffer-cache.
 * Relative paths are resolved against the repository root.
 */
export async function resolveCacheDir(
  root: string,
  options: { cacheDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const explicit = options.cacheDir?.trim();
  if (explicit !== undefined && explicit !== "") {
    return isAbsolute(explicit) ? explicit : resolve(root, explicit);
  }
  const env = options.env ?? process.env;
  const fromEnv = env[CACHE_DIR_ENV]?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return isAbsolute(fromEnv) ? fromEnv : resolve(root, fromEnv);
  }

  const gitDir = await runGit(["rev-parse", "--git-dir"], root);
  if (gitDir.exitCode === 0) {
    const dir = gitDir.stdout.toString("utf8").trim();
    if (dir !== "") {
      return join(isAbsolute(dir) ? dir : resolve(root, dir), CACHE_DIR_NAME);
    }
  }
  return join(root, `.${CACHE_DIR_NAME}`);
}

/** Path of the cache entry for a fingerprint key. */
export function cacheEntryPath(cacheDir: string, key: string): string {
  return join(cacheDir, `v${CACHE_FORMAT_VERSION}`, `${key}.json`);
}

/** Read a cached report; returns undefined on miss, corruption or incompatible format. */
export async function readCacheEntry(
  cacheDir: string,
  key: string,
): Promise<RunReport | undefined> {
  const file = cacheEntryPath(cacheDir, key);
  try {
    const text = await fs.readFile(file, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (!isCacheEntry(parsed)) return undefined;
    if (parsed.format !== CACHE_FORMAT_VERSION) return undefined;
    if (parsed.key !== key) return undefined;
    if (!isRunReport(parsed.report)) return undefined;
    return parsed.report;
  } catch {
    return undefined;
  }
}

/** Atomically write a cache entry and prune old entries; cache errors are swallowed. */
export async function writeCacheEntry(
  cacheDir: string,
  key: string,
  report: RunReport,
  options: { now?: number } = {},
): Promise<void> {
  const dir = join(cacheDir, `v${CACHE_FORMAT_VERSION}`);
  const file = cacheEntryPath(cacheDir, key);
  const tmp = join(dir, `.${key}.${process.pid}.${Date.now()}.tmp`);
  try {
    await fs.mkdir(dir, { recursive: true });
    const entry: CacheEntry = {
      format: CACHE_FORMAT_VERSION,
      version: report.version,
      key,
      createdAt: new Date(options.now ?? Date.now()).toISOString(),
      report,
    };
    await fs.writeFile(tmp, JSON.stringify(entry), "utf8");
    await fs.rename(tmp, file);
    await pruneCacheEntries(dir);
  } catch {
    // Cache failures must never fail a run; best-effort cleanup of the temp file.
    try {
      await fs.unlink(tmp);
    } catch {
      // ignore
    }
  }
}

async function pruneCacheEntries(dir: string): Promise<void> {
  const names = await fs.readdir(dir);
  const entries = names.filter((name) => name.endsWith(".json") && !name.startsWith("."));
  if (entries.length <= CACHE_MAX_ENTRIES) return;
  const withTimes = await Promise.all(
    entries.map(async (name) => {
      try {
        const stat = await fs.stat(join(dir, name));
        return { name, mtimeMs: stat.mtimeMs };
      } catch {
        return { name, mtimeMs: 0 };
      }
    }),
  );
  withTimes.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const excess = withTimes.length - CACHE_MAX_ENTRIES;
  await Promise.all(
    withTimes.slice(0, excess).map(async ({ name }) => {
      try {
        await fs.unlink(join(dir, name));
      } catch {
        // ignore
      }
    }),
  );
}

function isCacheEntry(value: unknown): value is CacheEntry {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.format === "number" &&
    typeof entry.version === "string" &&
    typeof entry.key === "string" &&
    typeof entry.createdAt === "string" &&
    entry.report !== undefined
  );
}

function isRunReport(value: unknown): value is RunReport {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const report = value as Record<string, unknown>;
  if (typeof report.version !== "string") return false;
  if (typeof report.mode !== "string") return false;
  if (typeof report.strict !== "boolean") return false;
  if (typeof report.ok !== "boolean") return false;
  if (report.exitCode !== 0 && report.exitCode !== 1) return false;
  if (!Array.isArray(report.files)) return false;
  if (!Array.isArray(report.findings)) return false;
  const summary = report.summary;
  if (summary === null || typeof summary !== "object" || Array.isArray(summary)) return false;
  const record = summary as Record<string, unknown>;
  return (
    typeof record.files === "number" &&
    typeof record.errors === "number" &&
    typeof record.warnings === "number" &&
    typeof record.durationMs === "number"
  );
}
