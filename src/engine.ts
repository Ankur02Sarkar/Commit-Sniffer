import { createFileParser, type ParseFile } from "./ast/parser.js";
import {
  extractSuppressions,
  suppressionMatches,
  type SuppressionDirective,
} from "./ast/suppressions.js";
import {
  readCacheEntry,
  resolveCacheDir,
  writeCacheEntry,
} from "./cache/content-cache.js";
import { canCacheConfig, computeCacheFingerprint } from "./cache/fingerprint.js";
import { createNpmRegistryClient } from "./context/npm-registry.js";
import { matchesAnyPattern } from "./context/test-files.js";
import { loadConfig } from "./config/loader.js";
import {
  parseUserConfig,
  RULE_IDS,
  type ResolvedConfig,
  type UserConfig,
} from "./config/schema.js";
import { CommitSnifferError, UsageError } from "./errors.js";
import { collectPreCommit, readBaseFile as readGitBaseFile } from "./git/pre-commit.js";
import { findAddedCallsInFiles } from "./rules/find-added-calls.js";
import { BUILTIN_RULES } from "./rules/registry.js";
import type { ResolvedCustomRule, RuleContext, RuleDefinition } from "./rules/types.js";
import type {
  EffectiveSeverity,
  Finding,
  PreCommitFile,
  RuleFinding,
  RunReport,
  Severity,
  TargetSpec,
} from "./types.js";
import { VERSION } from "./version.js";

export interface RunPreCommitOptions {
  cwd?: string;
  target?: TargetSpec;
  /** Restrict analysis to files matching these globs. */
  files?: string[];
  /** Explicit path to a config file, overriding auto-discovery. */
  configPath?: string;
  /** Inline configuration object (use for programmatic runs); mutually exclusive with `configPath`. */
  config?: UserConfig;
  /** Treat warnings as policy violations (exit code 1). */
  strict?: boolean;
  /** Run only these rule IDs. */
  only?: string[];
  /** Skip these rule IDs. */
  skip?: string[];
  /** Override `scope.maxFiles`. */
  maxFiles?: number;
  /** Opt in to npm registry lookups (used by dependency rules). */
  network?: boolean;
  /** Disable persistent content-hash caching for this run. */
  noCache?: boolean;
  /** Override the persistent cache directory (defaults to <git-dir>/commit-sniffer-cache). */
  cacheDir?: string;
}

interface SelectedRule {
  rule: RuleDefinition;
  severity: EffectiveSeverity;
  custom?: ResolvedCustomRule;
}

/** Execute the pre-commit analysis pipeline and return a deterministic report. */
export async function runPreCommit(options: RunPreCommitOptions = {}): Promise<RunReport> {
  const startedAt = performance.now();
  const cwd = options.cwd ?? process.cwd();
  const target: TargetSpec = options.target ?? { mode: "pre-commit" };
  const strict = options.strict === true;

  let config: ResolvedConfig;
  if (options.config !== undefined) {
    if (options.configPath !== undefined) {
      throw new UsageError("Provide either `config` or `configPath`, not both");
    }
    config = parseUserConfig(options.config, "inline config");
  } else {
    config = (await loadConfig({ cwd, configPath: options.configPath })).config;
  }

  if (options.maxFiles !== undefined) {
    if (!Number.isInteger(options.maxFiles) || options.maxFiles <= 0) {
      throw new UsageError("--max-files must be a positive integer");
    }
    config.scope.maxFiles = options.maxFiles;
  }

  const selected = selectRules(config, { only: options.only, skip: options.skip });

  const collection = await collectPreCommit({
    cwd,
    target,
    ignore: config.ignore,
    fileGlobs: options.files,
  });

  const parseFile = createFileParser(collection.contents);
  const baseFileCache = new Map<string, string | null>();
  const readBaseFile = async (filePath: string): Promise<string | undefined> => {
    const cached = baseFileCache.get(filePath);
    if (cached !== undefined) return cached ?? undefined;
    const content = await readGitBaseFile(collection.root, collection.baseSource, filePath);
    baseFileCache.set(filePath, content ?? null);
    return content;
  };
  const network = options.network === true;
  const registryClient = network
    ? createNpmRegistryClient({ registryUrl: config.deps.registryUrl })
    : undefined;

  let cacheEnabled = options.noCache !== true && !network && canCacheConfig(config);
  let cacheDir: string | undefined;
  let cacheKey: string | null = null;
  if (cacheEnabled) {
    try {
      cacheDir = await resolveCacheDir(collection.root, { cacheDir: options.cacheDir });
      const fingerprint = await computeCacheFingerprint({
        root: collection.root,
        target,
        strict,
        fileGlobs: options.files,
        config,
        collection,
        selectedRules: selected.map(({ rule, severity }) => ({ id: rule.id, severity })),
        readFile: (path) => collection.contents.get(path),
        cacheDir,
      });
      cacheKey = fingerprint.key;
      const cached = await readCacheEntry(cacheDir, cacheKey);
      if (cached !== undefined) {
        const durationMs = Math.round(performance.now() - startedAt);
        return {
          ...cached,
          summary: { ...cached.summary, durationMs },
          cache: { enabled: true, hit: true, key: cacheKey },
        };
      }
    } catch {
      // Caching is best-effort: fall back to an uncached run.
      cacheEnabled = false;
      cacheDir = undefined;
      cacheKey = null;
    }
  }

  const createContext = (files: PreCommitFile[]): RuleContext => ({
    cwd: collection.root,
    files,
    config,
    readFile: (path) => collection.contents.get(path),
    readBaseFile,
    parseFile,
    findAddedCalls: (pattern) => findAddedCallsInFiles(files, parseFile, pattern),
    network,
    fetchPackageMetadata: (packageName) =>
      registryClient === undefined
        ? Promise.resolve(undefined)
        : registryClient.fetchPackage(packageName),
  });
  const ctx = createContext(collection.files);

  const resultSets = await Promise.all(
    selected.map(async ({ rule, severity, custom }) => {
      let raw: RuleFinding[];
      try {
        if (custom !== undefined) {
          if (custom.matchFiles.length === 0) {
            raw = await custom.check(ctx);
          } else {
            const scopedFiles = ctx.files.filter((file) =>
              matchesAnyPattern(file.path, custom.matchFiles),
            );
            raw = scopedFiles.length === 0 ? [] : await custom.check(createContext(scopedFiles));
          }
        } else {
          raw = await rule.check(ctx);
        }
      } catch (err) {
        if (err instanceof CommitSnifferError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw new CommitSnifferError(`Rule ${rule.id} failed: ${message}`);
      }
      if (!Array.isArray(raw)) {
        throw new CommitSnifferError(`Rule ${rule.id} returned an invalid result (expected an array)`);
      }
      for (const [index, item] of raw.entries()) {
        if (
          item === null ||
          typeof item !== "object" ||
          typeof (item as { message?: unknown }).message !== "string"
        ) {
          throw new CommitSnifferError(
            `Rule ${rule.id} returned an invalid finding at index ${index} (expected an object with a string message)`,
          );
        }
      }
      return { rule, severity, raw };
    }),
  );

  const findings: Finding[] = [];
  for (const { rule, severity, raw } of resultSets) {
    for (const item of raw) {
      const resolvedSeverity: EffectiveSeverity = item.severity ?? severity;
      const finding: Finding = {
        ruleId: rule.id,
        severity: resolvedSeverity,
        message: item.message,
      };
      if (item.file !== undefined) finding.file = item.file;
      if (item.line !== undefined) finding.line = item.line;
      if (item.column !== undefined) finding.column = item.column;
      if (item.endLine !== undefined) finding.endLine = item.endLine;
      if (item.suggestion !== undefined) finding.suggestion = item.suggestion;
      if (item.excerpt !== undefined) finding.excerpt = item.excerpt;
      findings.push(finding);
    }
  }
  const finalFindings = applySuppressions(findings, collection.files, parseFile, strict);
  finalFindings.sort(compareFindings);

  const errors = finalFindings.filter((f) => f.severity === "error").length;
  const warnings = finalFindings.filter((f) => f.severity === "warn").length;
  const exitCode: 0 | 1 = errors > 0 || (strict && warnings > 0) ? 1 : 0;
  const durationMs = Math.round(performance.now() - startedAt);

  const report: RunReport = {
    version: VERSION,
    mode: target.mode,
    ...(target.base !== undefined ? { base: target.base } : {}),
    ...(target.commit !== undefined ? { commit: target.commit } : {}),
    strict,
    ok: exitCode === 0,
    exitCode,
    files: collection.files.map((file) => file.path),
    findings: finalFindings,
    summary: {
      files: collection.files.length,
      errors,
      warnings,
      durationMs,
    },
    cache: {
      enabled: cacheEnabled,
      hit: false,
      key: cacheKey,
    },
  };

  if (cacheEnabled && cacheDir !== undefined && cacheKey !== null) {
    try {
      await writeCacheEntry(cacheDir, cacheKey, report);
    } catch {
      // Cache write failures must never fail a run.
    }
  }

  return report;
}

/**
 * Apply inline `commit-sniffer-ignore-next-line` directives and, in strict mode,
 * flag directives that omit a `-- reason`.
 */
function applySuppressions(
  findings: Finding[],
  files: PreCommitFile[],
  parseFile: ParseFile,
  strict: boolean,
): Finding[] {
  const candidateFiles = new Set<string>();
  if (strict) {
    for (const file of files) {
      if (!file.binary && file.status !== "deleted") candidateFiles.add(file.path);
    }
  } else {
    for (const finding of findings) {
      if (finding.file !== undefined && finding.line !== undefined) {
        candidateFiles.add(finding.file);
      }
    }
  }

  const directivesByFile = new Map<string, SuppressionDirective[]>();
  for (const filePath of candidateFiles) {
    const parsed = parseFile(filePath);
    if (parsed === undefined) continue;
    const directives = extractSuppressions(parsed);
    if (directives.length > 0) directivesByFile.set(filePath, directives);
  }

  const flagFindings: Finding[] = [];
  if (strict) {
    for (const [filePath, directives] of directivesByFile) {
      for (const directive of directives) {
        if (directive.reason !== null) continue;
        flagFindings.push({
          ruleId: "suppression/no-reason",
          severity: "warn",
          file: filePath,
          line: directive.line,
          column: 1,
          message: "Suppression directive is missing a `-- reason`",
          suggestion:
            "Add `-- <reason>` after the rule IDs, e.g. `// commit-sniffer-ignore-next-line <rule-id> -- why it is safe`.",
        });
      }
    }
  }

  const kept: Finding[] = [];
  for (const finding of findings) {
    const directives =
      finding.file !== undefined && finding.line !== undefined
        ? directivesByFile.get(finding.file)
        : undefined;
    const startLine = finding.line;
    const endLine = finding.endLine ?? finding.line;
    const suppressed =
      directives !== undefined &&
      startLine !== undefined &&
      endLine !== undefined &&
      directives.some(
        (directive) =>
          directive.targetLine >= startLine &&
          directive.targetLine <= endLine &&
          suppressionMatches(directive, finding.ruleId),
      );
    if (!suppressed) kept.push(finding);
  }

  return [...kept, ...flagFindings];
}

function selectRules(
  config: ResolvedConfig,
  options: { only?: string[]; skip?: string[] },
): SelectedRule[] {
  const onlyList = options.only ?? [];
  const skipList = options.skip ?? [];
  const customById = new Map(config.customRules.map((rule) => [rule.id, rule]));

  for (const id of [...onlyList, ...skipList]) {
    if (!(RULE_IDS as readonly string[]).includes(id) && !customById.has(id)) {
      throw new UsageError(`Unknown rule id: ${id}`);
    }
  }

  const only = onlyList.length > 0 ? new Set(onlyList) : null;
  const skip = new Set(skipList);
  const configured: Record<string, Severity | undefined> = config.rules;

  const selected: SelectedRule[] = [];
  for (const rule of BUILTIN_RULES) {
    if (only !== null && !only.has(rule.id)) continue;
    if (skip.has(rule.id)) continue;
    const severity = configured[rule.id] ?? rule.defaultSeverity;
    if (severity === "off") continue;
    selected.push({ rule, severity });
  }

  for (const custom of config.customRules) {
    if (only !== null && !only.has(custom.id)) continue;
    if (skip.has(custom.id)) continue;
    const severity = configured[custom.id] ?? custom.severity;
    if (severity === "off") continue;
    selected.push({
      rule: {
        id: custom.id,
        category: custom.category,
        defaultSeverity: custom.severity === "off" ? "warn" : custom.severity,
        summary: custom.description,
        docs: custom.docs,
        check: () => [],
      },
      severity,
      custom,
    });
  }
  return selected;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareFindings(a: Finding, b: Finding): number {
  const af = a.file ?? "";
  const bf = b.file ?? "";
  if (af !== bf) {
    // Repository-level findings (no file) come first.
    if (af === "") return -1;
    if (bf === "") return 1;
    return compareStrings(af, bf);
  }
  const lineDiff = (a.line ?? 0) - (b.line ?? 0);
  if (lineDiff !== 0) return lineDiff;
  const columnDiff = (a.column ?? 0) - (b.column ?? 0);
  if (columnDiff !== 0) return columnDiff;
  const ruleDiff = compareStrings(a.ruleId, b.ruleId);
  if (ruleDiff !== 0) return ruleDiff;
  return compareStrings(a.message, b.message);
}
