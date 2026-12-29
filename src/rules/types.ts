import type { ParsedFile } from "../ast/parser.js";
import type { ResolvedConfig } from "../config/schema.js";
import type { NpmPackument } from "../context/npm-registry.js";
import type { EffectiveSeverity, PreCommitFile, RuleFinding, Severity } from "../types.js";

/** A call (or constructor call) matched by `ctx.findAddedCalls` on an added line. */
export interface AddedCallHit {
  /** Repository-relative file path. */
  file: string;
  /** 1-based line of the call expression start. */
  line: number;
  /** 1-based column of the call expression start. */
  column: number;
  /** Last line of the call expression span. */
  endLine: number;
  /** Dotted callee chain, e.g. `console.log` or `cp.execSync`. */
  callee: string;
  /** Trimmed text of the line where the call starts. */
  excerpt: string;
}

export interface RuleContext {
  /** Absolute path to the repository root. */
  cwd: string;
  /** Files touched by the pre-commit, restricted by ignore patterns and --files globs. */
  files: PreCommitFile[];
  config: ResolvedConfig;
  /** UTF-8 content of an analyzable pre-commit file, or undefined (deleted, binary, missing). */
  readFile(path: string): string | undefined;
  /**
   * Content of a file in the pre-commit baseline (the "before" side of the diff):
   * HEAD for default/staged modes, the index for --working, the merge-base for --base,
   * the first parent for --commit. Returns undefined when the file did not exist there.
   */
  readBaseFile(path: string): Promise<string | undefined>;
  /**
   * Lazily parse a JS/TS/JSX/TSX pre-commit file (cached across rules).
   * Returns undefined for non-JS files, binaries, deleted files and missing contents.
   */
  parseFile(path: string): ParsedFile | undefined;
  /**
   * Find calls in JS-like pre-commit files whose dotted callee chain matches one of
   * the given patterns and whose call expression intersects an added line.
   * Patterns are exact callee chains (`console.log`) or glob-like with `*`
   * (`console.*`, `*.execSync`).
   */
  findAddedCalls(pattern: string | readonly string[]): AddedCallHit[];
  /** True when the CLI/run was given `--network` (opt-in npm registry metadata lookups). */
  network: boolean;
  /**
   * Fetch npm registry packument metadata for a package (cached per run; resolves
   * undefined when network mode is disabled, the package is missing, or the lookup fails).
   */
  fetchPackageMetadata(packageName: string): Promise<NpmPackument | undefined>;
}

export interface RuleDefinition {
  /** Unique rule identifier, e.g. `scope/blast-radius`. */
  id: string;
  category: string;
  defaultSeverity: EffectiveSeverity;
  /** One-line description used by `commit-sniffer rules`. */
  summary: string;
  /** Markdown documentation used by `commit-sniffer explain <rule-id>`. */
  docs: string;
  check(ctx: RuleContext): RuleFinding[] | Promise<RuleFinding[]>;
}

/** A user-defined rule registered through `customRules` in the config file. */
export type CustomRuleCheck = (ctx: RuleContext) => RuleFinding[] | Promise<RuleFinding[]>;

export interface CustomRuleConfig {
  /** Unique rule identifier, e.g. `custom/no-console-in-api`. */
  id: string;
  /** Default severity; defaults to `"warn"`. Overridable via `rules[id]`. */
  severity?: Severity;
  /** One-line description shown by `commit-sniffer rules`. */
  description?: string;
  /** Longer documentation shown by `commit-sniffer explain <id>`. */
  docs?: string;
  /** Category label shown in reports; defaults to `"Custom"`. */
  category?: string;
  /** Optional globs restricting `ctx.files` to matching files. Empty/omitted runs on all files. */
  matchFiles?: string[];
  check: CustomRuleCheck;
}

/** Normalized custom rule as resolved from user configuration. */
export interface ResolvedCustomRule {
  id: string;
  severity: Severity;
  description: string;
  docs: string;
  category: string;
  matchFiles: string[];
  check: CustomRuleCheck;
  /** Set when the rule was contributed by an enabled plugin/pack. */
  pluginId?: string;
}

/**
 * A plugin (framework pack) bundles related rules plus additive ignore globs.
 * Built-in packs: `nextjs`, `drizzle`, `cloudflare-workers` (also accepted by
 * those aliases as strings in `plugins`).
 */
export interface PluginDefinition {
  /** Unique plugin identifier, e.g. `nextjs`. */
  id: string;
  description?: string;
  version?: string;
  /** Extra ignore globs appended to the resolved config ignore list. */
  ignore?: string[];
  /** Rules contributed by the plugin (same shape as customRules entries). */
  rules: CustomRuleConfig[];
}

/** Normalized plugin metadata as resolved from user configuration. */
export interface ResolvedPlugin {
  id: string;
  description: string;
  version?: string;
  ignore: string[];
  /** IDs of the rules contributed by this plugin (in declaration order). */
  ruleIds: string[];
}
