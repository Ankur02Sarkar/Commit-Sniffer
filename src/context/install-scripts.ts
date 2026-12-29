import { promises as fs } from "node:fs";
import { join } from "node:path";

export const LIFECYCLE_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"] as const;
export type LifecycleScript = (typeof LIFECYCLE_SCRIPTS)[number];

export interface InstallScriptEvidence {
  /** Lifecycle script names discovered in installed node_modules package.json files. */
  scripts: LifecycleScript[];
  /** Lockfiles that mark the package as having install/build scripts. */
  lockfiles: string[];
}

export interface InstallScriptLookup {
  /** Absolute path to the repository root. */
  root: string;
  packageName: string;
  /** Pre-commit manifest path that declares the dependency (for workspace node_modules lookup). */
  manifestPath: string;
  /** Package name -> lockfiles that flag it, from loadLockfileInstallFlags. */
  lockfileFlags: ReadonlyMap<string, readonly string[]>;
}

/**
 * Offline install-script evidence for one package: local node_modules package.json
 * lifecycle scripts plus lockfile hasInstallScript / requiresBuild flags.
 */
export async function findInstallScriptEvidence(
  lookup: InstallScriptLookup,
): Promise<InstallScriptEvidence> {
  const scripts = new Set<LifecycleScript>();

  if (isSafePackageName(lookup.packageName)) {
    for (const relPath of nodeModulesManifestCandidates(lookup.packageName, lookup.manifestPath)) {
      const pkg = await readJsonObject(join(lookup.root, relPath));
      if (pkg !== null) collectLifecycleScripts(pkg, scripts);
    }
  }

  const lockfiles = [...(lookup.lockfileFlags.get(lookup.packageName) ?? [])];
  return {
    scripts: LIFECYCLE_SCRIPTS.filter((name) => scripts.has(name)),
    lockfiles,
  };
}

/** Reject names that could escape node_modules when joined into a path. */
export function isSafePackageName(name: string): boolean {
  if (!/^(?:@[a-zA-Z0-9._~-]+\/)?[a-zA-Z0-9._~-]+$/.test(name)) return false;
  return name.split("/").every((part) => part !== "." && part !== "..");
}

function nodeModulesManifestCandidates(packageName: string, manifestPath: string): string[] {
  const candidates: string[] = [];
  const slash = manifestPath.lastIndexOf("/");
  const dir = slash === -1 ? "" : manifestPath.slice(0, slash);
  if (dir !== "") {
    candidates.push(`${dir}/node_modules/${packageName}/package.json`);
  }
  candidates.push(`node_modules/${packageName}/package.json`);
  return candidates;
}

async function readJsonObject(absPath: string): Promise<Record<string, unknown> | null> {
  try {
    const text = await fs.readFile(absPath, "utf8");
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function collectLifecycleScripts(
  pkg: Record<string, unknown>,
  out: Set<LifecycleScript>,
): void {
  const scripts = pkg.scripts;
  if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts)) return;
  const record = scripts as Record<string, unknown>;
  for (const name of LIFECYCLE_SCRIPTS) {
    const value = record[name];
    if (typeof value === "string" && value.trim() !== "") out.add(name);
  }
}
