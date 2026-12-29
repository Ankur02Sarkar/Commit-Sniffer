import {
  LIFECYCLE_SCRIPTS,
  findInstallScriptEvidence,
  type LifecycleScript,
} from "../context/install-scripts.js";
import { loadLockfileInstallFlags } from "../context/lockfiles.js";
import { collectManifestDiffs } from "../context/manifests.js";
import {
  DAY_MS,
  NEW_PACKAGE_MAX_AGE_DAYS,
  NEW_PACKAGE_MAX_AGE_MS,
  getDeprecationText,
  getVersionPublishTimeMs,
  hasProvenance,
  isRegistryVersionSpec,
  selectNpmVersion,
  type NpmPackument,
  type NpmVersionMetadata,
} from "../context/npm-registry.js";
import type { RuleFinding } from "../types.js";
import { findingForDependencyChange } from "./deps-common.js";
import type { RuleDefinition } from "./types.js";

const DOCS = `Flags newly added or version-bumped packages that declare lifecycle install
scripts or carry risky registry metadata when --network is enabled.

Offline checks (always on):
  • package.json changes across dependencies, devDependencies,
    optionalDependencies and peerDependencies
  • installed package metadata in node_modules/<pkg>/package.json (and the
    package-local node_modules for monorepo manifests)
  • lockfile metadata: bun.lock hasInstallScript, package-lock.json
    hasInstallScript, pnpm-lock.yaml requiresBuild

Online metadata mode (--network, opt-in):
  Queries the npm registry packument for each added or bumped package version
  (cached per run; failed, timed-out or 404 lookups are skipped gracefully) and
  additionally flags:
  • lifecycle install scripts declared in the registry version metadata
  • deprecated versions, including the deprecation message
  • versions published less than ${NEW_PACKAGE_MAX_AGE_DAYS} days ago
  • versions without a provenance attestation

  Registry URL precedence: COMMIT_SNIFFER_NPM_REGISTRY,
  npm_config_registry / NPM_CONFIG_REGISTRY, deps.registryUrl, then
  ${"https://registry.npmjs.org"}.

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
  summary:
    "Newly added or bumped packages with install scripts or risky registry metadata (--network)",
  docs: DOCS,
  async check(ctx) {
    const diffs = await collectManifestDiffs(ctx);
    const changes = diffs.flatMap((diff) => diff.changes);
    if (changes.length === 0) return [];

    const allowedPackages = new Set(ctx.config.deps.allowInstallScripts);
    const lockfileFlags = await loadLockfileInstallFlags(ctx);
    const evidenceCache = new Map<string, Awaited<ReturnType<typeof findInstallScriptEvidence>>>();
    const findings: RuleFinding[] = [];

    // Prefetch registry metadata once per package (in parallel) when opted in.
    const metadataByName = new Map<string, NpmPackument>();
    if (ctx.network) {
      const names = [
        ...new Set(
          changes
            .filter(
              (change) =>
                !allowedPackages.has(change.name) && isRegistryVersionSpec(change.spec),
            )
            .map((change) => change.name),
        ),
      ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      await Promise.all(
        names.map(async (name) => {
          const metadata = await ctx.fetchPackageMetadata(name);
          if (metadata !== undefined) metadataByName.set(name, metadata);
        }),
      );
    }
    const now = Date.now();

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

      const lead = change.kind === "added" ? "Newly added package" : "Updated package";
      let reportedInstallScript = false;
      if (evidence.scripts.length > 0 || evidence.lockfiles.length > 0) {
        reportedInstallScript = true;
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

      if (!ctx.network || !isRegistryVersionSpec(change.spec)) continue;
      const packument = metadataByName.get(change.name);
      if (packument === undefined) continue;
      const selected = selectNpmVersion(packument, change.spec);
      if (selected === undefined) continue;
      const { version, metadata: versionMeta } = selected;
      const label = `${change.name}@${version}`;

      if (!reportedInstallScript) {
        const scripts = onlineLifecycleScripts(versionMeta);
        if (scripts.length > 0) {
          findings.push(
            findingForDependencyChange(
              change,
              `${lead} \`${label}\` defines ${formatScriptList(scripts)}`,
              `Review the package's lifecycle scripts or add \`${change.name}\` to \`deps.allowInstallScripts\` if it is trusted.`,
            ),
          );
        }
      }

      const deprecation = getDeprecationText(versionMeta, packument);
      if (deprecation !== null) {
        const suffix = deprecation === "" ? "" : `: ${deprecation}`;
        findings.push(
          findingForDependencyChange(
            change,
            `Package \`${label}\` is deprecated${suffix}`,
            "Replace this deprecated package with its recommended alternative or remove the dependency.",
          ),
        );
      }

      const publishTime = getVersionPublishTimeMs(packument, version);
      if (publishTime !== undefined) {
        const ageMs = Math.max(0, now - publishTime);
        if (ageMs < NEW_PACKAGE_MAX_AGE_MS) {
          findings.push(
            findingForDependencyChange(
              change,
              `Package \`${label}\` is less than ${NEW_PACKAGE_MAX_AGE_DAYS} days old (published ${formatAge(ageMs)} ago)`,
              `Review the package carefully or wait until it has been public for at least ${NEW_PACKAGE_MAX_AGE_DAYS} days before adding it.`,
            ),
          );
        }
      }

      // Real registry version metadata always has `dist`; skip provenance checks for
      // sparse mock/metadata records that omit it entirely.
      if (versionMeta.dist !== undefined && !hasProvenance(versionMeta)) {
        findings.push(
          findingForDependencyChange(
            change,
            `Package \`${label}\` has no provenance attestation`,
            "Prefer packages published with npm provenance attestations, or review the package source and maintainers before installing.",
          ),
        );
      }
    }

    return findings;
  },
};

function onlineLifecycleScripts(metadata: NpmVersionMetadata): LifecycleScript[] {
  const scripts = metadata.scripts;
  if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts)) return [];
  const record = scripts as Record<string, unknown>;
  return LIFECYCLE_SCRIPTS.filter((name) => {
    const value = record[name];
    return typeof value === "string" && value.trim() !== "";
  });
}

function formatScriptList(scripts: LifecycleScript[]): string {
  if (scripts.length === 1) {
    const name = scripts[0] as string;
    const article = name === "install" ? "an" : "a";
    return `${article} \`${name}\` script`;
  }
  return `${scripts.map((script) => `\`${script}\``).join(", ")} scripts`;
}

function formatAge(ageMs: number): string {
  if (ageMs < 60 * 60 * 1000) return "less than an hour";
  if (ageMs < DAY_MS) {
    const hours = Math.floor(ageMs / (60 * 60 * 1000));
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  const days = Math.floor(ageMs / DAY_MS);
  return `${days} ${days === 1 ? "day" : "days"}`;
}
