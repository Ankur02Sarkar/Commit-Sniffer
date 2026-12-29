// Public programmatic API for commit-sniffer.
export { defineConfig, definePlugin, defineRule } from "./config/define.js";
export { runPreCommit, type RunPreCommitOptions } from "./engine.js";
export { VERSION } from "./version.js";

// Configuration loading and validation.
export { loadConfig, CONFIG_FILES, type LoadConfigOptions, type LoadedConfig } from "./config/loader.js";
export {
  DEFAULT_ENV_SOURCES,
  DEFAULT_IGNORE,
  DEFAULT_SENSITIVE_ZONES,
  RULE_DEFAULTS,
  RULE_IDS,
  parseUserConfig,
  resolveConfig,
} from "./config/schema.js";

// Rules registry and AST utilities (useful in custom rules and integrations).
export { BUILTIN_RULES, getRule, listRules } from "./rules/registry.js";
export { createCallMatcher, findAddedCallsInFiles } from "./rules/find-added-calls.js";

// Persistent content-hash cache utilities.
export {
  CACHE_DIR_ENV,
  CACHE_DIR_NAME,
  CACHE_FORMAT_VERSION,
  CACHE_MAX_ENTRIES,
  cacheEntryPath,
  hashContent,
  readCacheEntry,
  resolveCacheDir,
  stableSerialize,
  writeCacheEntry,
  type CacheEntry,
} from "./cache/content-cache.js";
export { canCacheConfig, computeCacheFingerprint } from "./cache/fingerprint.js";

// Built-in framework plugin packs.
export {
  BUILTIN_PLUGINS,
  BUILTIN_PLUGIN_IDS,
  canonicalPluginId,
  cloudflareWorkersPlugin,
  drizzlePlugin,
  getBuiltinPlugin,
  listBuiltinPlugins,
  nextjsPlugin,
  type BuiltinPluginId,
} from "./plugins/registry.js";
export { LineIndex } from "./ast/line-index.js";
export { createFileParser, parseSource } from "./ast/parser.js";

// Reporters.
export {
  OUTPUT_FORMATS,
  formatMarkdown,
  formatReport,
  formatSarif,
  isOutputFormat,
  type OutputFormat,
  type ReportOptions,
} from "./reporters/index.js";

// Repo initialization (`commit-sniffer init`).
export {
  detectRepoTooling,
  detectedToolLabels,
  initConfig,
  renderInitialConfig,
  type InitOptions,
  type InitResult,
  type RepoDetection,
} from "./init.js";

// Errors.
export { CommitSnifferError, ConfigError, GitError, UsageError } from "./errors.js";

export type {
  UserConfig,
  ResolvedConfig,
  RuleId,
  SensitiveZone,
  EnvConfig,
  DepsConfig,
  ScopeConfig,
} from "./config/schema.js";
export type {
  AddedCallHit,
  CustomRuleCheck,
  CustomRuleConfig,
  PluginDefinition,
  ResolvedCustomRule,
  ResolvedPlugin,
  RuleContext,
  RuleDefinition,
} from "./rules/types.js";
export type { AstComment, AstNode, ParsedFile, ParseFile } from "./ast/parser.js";
export type {
  Severity,
  EffectiveSeverity,
  LineRange,
  FileStatus,
  PreCommitFile,
  TargetMode,
  TargetSpec,
  RuleFinding,
  Finding,
  ReportSummary,
  CacheInfo,
  RunReport,
} from "./types.js";
