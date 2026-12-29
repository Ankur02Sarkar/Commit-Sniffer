import { findInstallScriptEvidence, type LifecycleScript } from "../context/install-scripts.js";
import { loadLockfileInstallFlags } from "../context/lockfiles.js";
import { collectManifestDiffs } from "../context/manifests.js";
import type { RuleFinding } from "../types.js";
import { findingForDependencyChange } from "./deps-common.js";
import type { RuleDefinition } from "./types.js";

const DOCS = `Flags newly added or version-bumped packages that declare lifecycle install
scripts. Runs fully offline.

Checks:
  • package.json changes across dependencies, devDependencies,
    optionalDependencies and peerDependencies
  • installed package metadata in node_modules/<pkg>/package.json (and the
    package-local node_modules for monorepo manifests)
  • lockfile metadata: bun.lock hasInstallScript, package-lock.json
    hasInstallScript, pnpm-lock.yaml requiresBuild

Lifecycle scripts detected: preinstall, install, postinstall, prepare.

Ignores:
  • packages listed in deps.allowInstallScripts

Remediation:
  Review the package before committing. If it is trusted, add its name to
  deps.allowInstallScripts in commit-sniffer.config.ts.`;

export const depsInstallScriptRule: RuleDefinition = {
  id: "deps/install-script",
  category: "Supply Chain",
  defaultSeverity: "error",
  summary: "Newly added or bumped packages that declare lifecycle install scripts",
  docs: DOCS,
  async check(ctx) {
    const diffs = await collectManifestDiffs(ctx);
    const changes = diffs.flatMap((diff) => diff.changes);
    if (changes.length === 0) return [];

    const allowedPackages = new Set(ctx.config.deps.allowInstallScripts);
    const lockfileFlags = await loadLockfileInstallFlags(ctx);
    const evidenceCache = new Map<string, Awaited<ReturnType<typeof findInstallScriptEvidence>>>();
    const findings: RuleFinding[] = [];

    for (const change of changes) {
      if (allowedPackages.has(change.name)) continue;

      const cacheKey = `${change.manifestPath}\0${change.name}`;
      let evidence = evidenceCache.get(cacheKey);
      if (evidence === undefined) {
        evidence = await findInstallScriptEvidence({
          root: ctx.cwd,
          packageName: change.name,
          manifestPath: change.manifestPath,
          lockfileFlags,
        });
        evidenceCache.set(cacheKey, evidence);
      }
      if (evidence.scripts.length === 0 && evidence.lockfiles.length === 0) continue;

      const lead = change.kind === "added" ? "Newly added package" : "Updated package";
      const label = `${change.name}@${change.spec}`;
      const message =
        evidence.scripts.length > 0
          ? `${lead} \`${label}\` defines ${formatScriptList(evidence.scripts)}`
          : `${lead} \`${label}\` has a lifecycle install script flagged in ${evidence.lockfiles.join(", ")}`;

      findings.push(
        findingForDependencyChange(
          change,
          message,
          `Review the package's lifecycle scripts or add \`${change.name}\` to \`deps.allowInstallScripts\` if it is trusted.`,
        ),
      );
    }

    return findings;
  },
};

function formatScriptList(scripts: LifecycleScript[]): string {
  if (scripts.length === 1) {
    const name = scripts[0] as string;
    const article = name === "install" ? "an" : "a";
    return `${article} \`${name}\` script`;
  }
  return `${scripts.map((script) => `\`${script}\``).join(", ")} scripts`;
}
