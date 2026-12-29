import { loadConfig } from "./config/loader.js";
import { RULE_IDS, type ResolvedConfig, type RuleId } from "./config/schema.js";
import { CommitSnifferError, UsageError } from "./errors.js";
import { collectPreCommit } from "./git/pre-commit.js";
import { BUILTIN_RULES } from "./rules/registry.js";
import type { RuleContext, RuleDefinition } from "./rules/types.js";
import type {
  EffectiveSeverity,
  Finding,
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
  /** Disable content-hash caching (no-op until caching ships). */
  noCache?: boolean;
}

interface SelectedRule {
  rule: RuleDefinition;
  severity: EffectiveSeverity;
}

/** Execute the pre-commit analysis pipeline and return a deterministic report. */
export async function runPreCommit(options: RunPreCommitOptions = {}): Promise<RunReport> {
  const startedAt = performance.now();
  const cwd = options.cwd ?? process.cwd();
  const target: TargetSpec = options.target ?? { mode: "pre-commit" };
  const strict = options.strict === true;

  const { config } = await loadConfig({ cwd, configPath: options.configPath });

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

  const ctx: RuleContext = {
    cwd: collection.root,
    files: collection.files,
    config,
    readFile: (path) => collection.contents.get(path),
  };

  const resultSets = await Promise.all(
    selected.map(async ({ rule, severity }) => {
      let raw: RuleFinding[];
      try {
        raw = await rule.check(ctx);
      } catch (err) {
        if (err instanceof CommitSnifferError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw new CommitSnifferError(`Rule ${rule.id} failed: ${message}`);
      }
      if (!Array.isArray(raw)) {
        throw new CommitSnifferError(`Rule ${rule.id} returned an invalid result (expected an array)`);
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
      if (item.suggestion !== undefined) finding.suggestion = item.suggestion;
      if (item.excerpt !== undefined) finding.excerpt = item.excerpt;
      findings.push(finding);
    }
  }
  findings.sort(compareFindings);

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;
  const exitCode: 0 | 1 = errors > 0 || (strict && warnings > 0) ? 1 : 0;
  const durationMs = Math.round(performance.now() - startedAt);

  return {
    version: VERSION,
    mode: target.mode,
    ...(target.base !== undefined ? { base: target.base } : {}),
    ...(target.commit !== undefined ? { commit: target.commit } : {}),
    strict,
    ok: exitCode === 0,
    exitCode,
    files: collection.files.map((file) => file.path),
    findings,
    summary: {
      files: collection.files.length,
      errors,
      warnings,
      durationMs,
    },
  };
}

function selectRules(
  config: ResolvedConfig,
  options: { only?: string[]; skip?: string[] },
): SelectedRule[] {
  const onlyList = options.only ?? [];
  const skipList = options.skip ?? [];

  for (const id of [...onlyList, ...skipList]) {
    if (!RULE_IDS.includes(id as RuleId)) {
      throw new UsageError(`Unknown rule id: ${id}`);
    }
  }

  const only = onlyList.length > 0 ? new Set(onlyList) : null;
  const skip = new Set(skipList);
  const configured = config.rules as Record<string, Severity | undefined>;

  const selected: SelectedRule[] = [];
  for (const rule of BUILTIN_RULES) {
    if (only !== null && !only.has(rule.id)) continue;
    if (skip.has(rule.id)) continue;
    const severity = configured[rule.id] ?? rule.defaultSeverity;
    if (severity === "off") continue;
    selected.push({ rule, severity });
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
