export { defineConfig } from "./config/define.js";
export { runPreCommit, type RunPreCommitOptions } from "./engine.js";
export { VERSION } from "./version.js";
export { RULE_DEFAULTS, RULE_IDS } from "./config/schema.js";

export type {
  UserConfig,
  ResolvedConfig,
  RuleId,
  SensitiveZone,
  EnvConfig,
  DepsConfig,
  ScopeConfig,
} from "./config/schema.js";
export type { RuleContext, RuleDefinition } from "./rules/types.js";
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
  RunReport,
} from "./types.js";
