import { collectManifestDiffs } from "../context/manifests.js";
import type { RuleFinding } from "../types.js";
import { findingForDependencyChange } from "./deps-common.js";
import type { RuleDefinition } from "./types.js";

const DOCS = `Flags dependencies added or version-bumped in the pre-commit that use
wildcard/unpinned specifiers, git URLs, or are missing from an allowlist.

Detects:
  • wildcard versions: *, latest, x, 1.x, 1.2.*
  • git URLs: git+https://..., git://..., git@..., github:user/repo,
    gitlab:..., bitbucket:..., https://github.com/...
  • when deps.allowlist is non-empty: any dependency not in the allowlist
    (allowlisted packages are accepted without warning)

Configuration:
  deps.allowlist      optional package allowlist; when non-empty, only listed
                      packages are allowed
  deps.blockUnpinned  set to false to allow wildcard specifiers (git URLs and
                      allowlist checks still apply)

Semver ranges such as ^1.2.3 and ~1.2.3 are not flagged.

Remediation:
  Pin the dependency to a published version, or add the package to
  deps.allowlist if it is explicitly approved.`;

export const depsUnpinnedSuspiciousRule: RuleDefinition = {
  id: "deps/unpinned-or-suspicious",
  category: "Supply Chain",
  defaultSeverity: "warn",
  summary: "Wildcard, git URL, or non-allowlisted dependencies added in the pre-commit",
  docs: DOCS,
  async check(ctx) {
    const diffs = await collectManifestDiffs(ctx);
    const changes = diffs.flatMap((diff) => diff.changes);
    const findings: RuleFinding[] = [];

    const allowlist = ctx.config.deps.allowlist;
    const restricted = allowlist.length > 0;
    const allowed = new Set(allowlist);

    for (const change of changes) {
      if (restricted) {
        if (allowed.has(change.name)) continue;
        findings.push(
          findingForDependencyChange(
            change,
            `Dependency \`${change.name}\` is not in the dependency allowlist`,
            `Add "${change.name}" to \`deps.allowlist\` if this dependency is approved.`,
          ),
        );
        continue;
      }

      const spec = change.spec.trim();
      if (isGitSpec(spec)) {
        findings.push(
          findingForDependencyChange(
            change,
            `Dependency \`${change.name}\` points to a git URL (\`${change.spec}\`)`,
            "Use a published npm version instead of a git dependency.",
          ),
        );
      } else if (ctx.config.deps.blockUnpinned && isWildcardSpec(spec)) {
        findings.push(
          findingForDependencyChange(
            change,
            `Dependency \`${change.name}\` uses an unpinned version specifier \`${change.spec}\``,
            `Pin \`${change.name}\` to an exact version (for example \`1.2.3\`) instead of \`${change.spec}\`.`,
          ),
        );
      }
    }

    return findings;
  },
};

/** Wildcard/unbounded specifiers: *, latest, x, 1.x, 1.2.*, etc. */
export function isWildcardSpec(spec: string): boolean {
  const value = spec.trim().toLowerCase();
  if (value === "" || value === "*" || value === "latest") return true;
  if (!/^(?:\d+|x|\*)(?:\.(?:\d+|x|\*)){0,2}$/.test(value)) return false;
  return value.includes("x") || value.includes("*");
}

/** Git-hosted dependency specifiers (protocol prefixes, git hosts, .git URLs). */
export function isGitSpec(spec: string): boolean {
  const value = spec.trim().toLowerCase();
  if (/^(?:git\+|git:\/\/|ssh:\/\/|git@|github:|gitlab:|bitbucket:)/.test(value)) return true;
  if (/^https?:\/\/(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org)\//.test(value)) return true;
  return /^https?:\/\/.+\.git(?:#.*)?$/.test(value);
}
