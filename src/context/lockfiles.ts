import { promises as fs } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

export const LOCKFILE_NAMES = ["bun.lock", "package-lock.json", "pnpm-lock.yaml"] as const;
export type LockfileName = (typeof LOCKFILE_NAMES)[number];

export const LOCKFILE_LIST = LOCKFILE_NAMES.join(", ");

export interface RepoTextContext {
  /** Absolute path to the repository root. */
  cwd: string;
  /** Content of a file in the analyzed pre-commit, if present. */
  readFile(path: string): string | undefined;
}

/** True when a repository-relative path is one of the supported lockfiles. */
export function isLockfilePath(filePath: string): boolean {
  const slash = filePath.lastIndexOf("/");
  const base = slash === -1 ? filePath : filePath.slice(slash + 1);
  return (LOCKFILE_NAMES as readonly string[]).includes(base);
}

/**
 * Parse JSON with the JSONC extensions used by bun.lock (trailing commas and comments).
 * Strict JSON is attempted first so valid files skip the scanner.
 */
export function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Fall through to the lenient scanner.
  }
  const withoutComments = stripComments(text);
  const withoutTrailingCommas = stripTrailingCommas(withoutComments);
  return JSON.parse(withoutTrailingCommas);
}

/** Normalize a lockfile package key (`name`, `name@1.2.3`, `/@scope/name@1.2.3(peer@1)`) to its package name. */
export function normalizeLockPackageName(rawKey: string): string {
  let key = rawKey.trim();
  if (key.startsWith("/")) key = key.slice(1);
  const paren = key.indexOf("(");
  if (paren !== -1) key = key.slice(0, paren);
  const at = key.lastIndexOf("@");
  if (at > 0) key = key.slice(0, at);
  return key;
}

/** Extract package names that the lockfile marks as having install/build scripts. */
export function parseLockfileInstallScripts(lockfileName: string, text: string): string[] {
  switch (lockfileName) {
    case "bun.lock":
      return parseBunLock(text);
    case "package-lock.json":
      return parseNpmLock(text);
    case "pnpm-lock.yaml":
      return parsePnpmLock(text);
    default:
      return [];
  }
}

/**
 * Read all supported lockfiles at the repository root and return a map of
 * package name -> lockfile paths that flag it as having install scripts.
 */
export async function loadLockfileInstallFlags(
  ctx: RepoTextContext,
): Promise<Map<string, string[]>> {
  const flags = new Map<string, string[]>();

  for (const lockfile of LOCKFILE_NAMES) {
    let text = ctx.readFile(lockfile);
    if (text === undefined) {
      try {
        text = await fs.readFile(join(ctx.cwd, lockfile), "utf8");
      } catch {
        continue;
      }
    }

    let names: string[];
    try {
      names = parseLockfileInstallScripts(lockfile, text);
    } catch {
      continue;
    }

    for (const name of names) {
      if (name === "") continue;
      const existing = flags.get(name);
      if (existing === undefined) {
        flags.set(name, [lockfile]);
      } else if (!existing.includes(lockfile)) {
        existing.push(lockfile);
      }
    }
  }

  return flags;
}

function parseBunLock(text: string): string[] {
  const doc = parseJsonc(text);
  if (!isRecord(doc) || !isRecord(doc.packages)) return [];
  const names: string[] = [];

  for (const [key, value] of Object.entries(doc.packages)) {
    let flagged = false;
    if (Array.isArray(value)) {
      const meta: unknown = value[2];
      if (isRecord(meta) && meta.hasInstallScript === true) flagged = true;
    } else if (isRecord(value) && value.hasInstallScript === true) {
      flagged = true;
    }
    if (flagged) names.push(normalizeLockPackageName(key));
  }

  return names;
}

function parseNpmLock(text: string): string[] {
  const doc: unknown = JSON.parse(text);
  if (!isRecord(doc) || !isRecord(doc.packages)) return [];
  const names: string[] = [];

  for (const [pathKey, meta] of Object.entries(doc.packages)) {
    if (!isRecord(meta) || meta.hasInstallScript !== true) continue;
    const marker = "node_modules/";
    const index = pathKey.lastIndexOf(marker);
    if (index === -1) continue;
    const name = pathKey.slice(index + marker.length);
    if (name !== "") names.push(name);
  }

  return names;
}

function parsePnpmLock(text: string): string[] {
  const doc: unknown = parseYaml(text);
  if (!isRecord(doc)) return [];
  const names: string[] = [];

  const visit = (section: unknown): void => {
    if (!isRecord(section)) return;
    for (const [key, meta] of Object.entries(section)) {
      if (!isRecord(meta)) continue;
      if (meta.requiresBuild === true || meta.hasInstallScript === true) {
        names.push(normalizeLockPackageName(key));
      }
    }
  };

  visit(doc.packages);
  visit(doc.snapshots);
  return names;
}

function stripComments(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;

  while (i < text.length) {
    const ch = text[i] as string;
    if (inString) {
      out += ch;
      if (ch === "\\") {
        const next = text[i + 1];
        if (next !== undefined) {
          out += next;
          i += 2;
          continue;
        }
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

function stripTrailingCommas(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;

  while (i < text.length) {
    const ch = text[i] as string;
    if (inString) {
      out += ch;
      if (ch === "\\") {
        const next = text[i + 1];
        if (next !== undefined) {
          out += next;
          i += 2;
          continue;
        }
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] as string)) j++;
      const next = text[j];
      if (next === "}" || next === "]") {
        i++;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
