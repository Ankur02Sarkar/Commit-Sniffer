import { isLockfilePath, LOCKFILE_LIST } from "../context/lockfiles.js";
import { collectManifestDiffs, type DependencyChange } from "../context/manifests.js";
import type { RuleFinding } from "../types.js";
import type { RuleDefinition } from "./types.js";

/** Anchor the manifest-level finding at the earliest located dependency change. */
function earliestChange(changes: DependencyChange[]): DependencyChange | undefined {
  let best: DependencyChange | undefined;
  for (const change of changes) {
    if (change.line === undefined) continue;
    if (
      best === undefined ||
      change.line < (best.line as number) ||
      (change.line === (best.line as number) &&
        (change.column ?? 0) < (best.column ?? 0))
    ) {
      best = change;
    }
  }
  return best ?? changes[0];
}

const DOCS = `Flags dependency changes in package.json that are not accompanied by a
lockfile update in the same pre-commit.

Checks:
  • any change in dependencies, devDependencies, optionalDependencies or
    peerDependencies (added, bumped or removed packages) in any touched
    package.json, including workspace manifests
  • whether at least one of bun.lock, package-lock.json or pnpm-lock.yaml was
    also updated (added, modified or renamed) in this pre-commit

Non-dependency edits (scripts, description, version, ...) do not require a
lockfile update.

Remediation:
  Run your package manager's install command (bun install, npm install or
  pnpm install) and include the updated lockfile in the pre-commit.`;

export const depsLockfileDriftRule: RuleDefinition = {
  id: "deps/lockfile-drift",
  category: "Supply Chain",
  defaultSeverity: "error",
  summary: "Dependencies changed without updating bun.lock, package-lock.json, or pnpm-lock.yaml",
  docs: DOCS,
  async check(ctx) {
    const diffs = await collectManifestDiffs(ctx);
    const changed = diffs.filter((diff) => diff.hasChanges);
    if (changed.length === 0) return [];

    const lockfileUpdated = ctx.files.some(
      (file) => file.status !== "deleted" && !file.binary && isLockfilePath(file.path),
    );
    if (lockfileUpdated) return [];

    const findings: RuleFinding[] = [];
    for (const diff of changed) {
      const first = earliestChange(diff.changes);
      const finding: RuleFinding = {
        file: diff.path,
        message: `Dependencies changed in ${diff.path} without updating a lockfile`,
        suggestion: `Run your package manager's install command (e.g. \`bun install\`, \`npm install\`, or \`pnpm install\`) and include the updated lockfile (${LOCKFILE_LIST}) in the pre-commit.`,
      };
      if (first !== undefined) {
        if (first.line !== undefined) finding.line = first.line;
        if (first.column !== undefined) finding.column = first.column;
        if (first.excerpt !== undefined) finding.excerpt = first.excerpt;
      }
      findings.push(finding);
    }
    return findings;
  },
};
