import { LineIndex } from "../ast/line-index.js";
import type { PreCommitFile } from "../types.js";

export const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

export type DependencySection = (typeof DEPENDENCY_SECTIONS)[number];

export interface ManifestDiffContext {
  files: PreCommitFile[];
  readFile(path: string): string | undefined;
  readBaseFile(path: string): Promise<string | undefined>;
}

export interface DependencyChange {
  manifestPath: string;
  section: DependencySection;
  name: string;
  /** Version specifier in the pre-commit manifest. */
  spec: string;
  /** Version specifier in the baseline manifest, or null when newly added. */
  previousSpec: string | null;
  kind: "added" | "bumped";
  line?: number;
  column?: number;
  excerpt?: string;
}

export interface RemovedDependency {
  manifestPath: string;
  section: DependencySection;
  name: string;
  previousSpec: string;
}

export interface ManifestDiff {
  path: string;
  /** True when the manifest did not exist in the baseline tree (untracked/new file). */
  isNewFile: boolean;
  /** Packages added or version-bumped in the pre-commit. */
  changes: DependencyChange[];
  /** Packages removed in the pre-commit. */
  removed: RemovedDependency[];
  /** True when any dependency section differs from the baseline. */
  hasChanges: boolean;
}

/**
 * Compare every touched package.json (root or workspace) against its baseline version
 * and isolate dependency entries added, bumped or removed by the pre-commit.
 */
export async function collectManifestDiffs(
  ctx: ManifestDiffContext,
): Promise<ManifestDiff[]> {
  const diffs: ManifestDiff[] = [];

  for (const file of ctx.files) {
    if (file.status === "deleted" || file.binary) continue;
    if (posixBasename(file.path) !== "package.json") continue;
    const currentText = ctx.readFile(file.path);
    if (currentText === undefined) continue;
    const current = parseManifestObject(currentText);
    if (current === null) continue;

    const baseText = await ctx.readBaseFile(file.path);
    const isNewFile = baseText === undefined;
    const base = baseText === undefined ? {} : (parseManifestObject(baseText) ?? {});

    const lineIndex = new LineIndex(currentText);
    const changes: DependencyChange[] = [];
    const removed: RemovedDependency[] = [];

    for (const section of DEPENDENCY_SECTIONS) {
      const before = readDependencyMap(base, section);
      const after = readDependencyMap(current, section);
      const names = [...new Set([...before.keys(), ...after.keys()])].sort(compareStrings);

      for (const name of names) {
        const previousSpec = before.get(name);
        const spec = after.get(name);
        if (spec === undefined) {
          if (previousSpec !== undefined) {
            removed.push({ manifestPath: file.path, section, name, previousSpec });
          }
          continue;
        }
        if (previousSpec === spec) continue;

        const change: DependencyChange = {
          manifestPath: file.path,
          section,
          name,
          spec,
          previousSpec: previousSpec ?? null,
          kind: previousSpec === undefined ? "added" : "bumped",
        };
        const position = findDependencyEntryPosition(currentText, section, name, lineIndex);
        if (position !== null) {
          change.line = position.line;
          change.column = position.column;
          change.excerpt = lineIndex.lineText(position.line).trim();
        }
        changes.push(change);
      }
    }

    diffs.push({
      path: file.path,
      isNewFile,
      changes,
      removed,
      hasChanges: changes.length > 0 || removed.length > 0,
    });
  }

  return diffs;
}

function readDependencyMap(
  manifest: Record<string, unknown>,
  section: DependencySection,
): Map<string, string> {
  const out = new Map<string, string>();
  const raw = manifest[section];
  if (!isRecord(raw)) return out;
  for (const [name, value] of Object.entries(raw)) {
    out.set(name, typeof value === "string" ? value : String(value));
  }
  return out;
}

function parseManifestObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Locate the line/column of a dependency entry's key inside a formatted package.json. */
export function findDependencyEntryPosition(
  text: string,
  section: string,
  name: string,
  lineIndex: LineIndex = new LineIndex(text),
): { line: number; column: number } | null {
  const sectionPattern = new RegExp(`"${escapeRegExp(section)}"\\s*:\\s*\\{`);
  const sectionMatch = sectionPattern.exec(text);
  if (sectionMatch === null) return null;
  const openBrace = sectionMatch.index + sectionMatch[0].length - 1;
  const closeBrace = findMatchingBrace(text, openBrace);
  if (closeBrace === -1) return null;

  const regionStart = openBrace + 1;
  const region = text.slice(regionStart, closeBrace);
  const propertyPattern = new RegExp(`"${escapeRegExp(name)}"\\s*:`);
  const propertyMatch = propertyPattern.exec(region);
  if (propertyMatch === null) return null;

  return lineIndex.positionOf(regionStart + propertyMatch.index);
}

function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 0;
  let inString = false;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function posixBasename(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  return slash === -1 ? filePath : filePath.slice(slash + 1);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
