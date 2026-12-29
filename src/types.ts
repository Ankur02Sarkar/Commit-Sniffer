/** A severity level as configured for a rule. */
export type Severity = "error" | "warn" | "off";

/** A severity level that can appear on a reported finding. */
export type EffectiveSeverity = "error" | "warn";

/** 1-based inclusive line range in the post-change version of a file. */
export interface LineRange {
  start: number;
  end: number;
}

export type FileStatus = "added" | "modified" | "deleted";

/** A single file touched by the pre-commit, with the exact lines added to it. */
export interface PreCommitFile {
  /** Repository-relative POSIX path. */
  path: string;
  status: FileStatus;
  /** True when the file is untracked (not known to git yet). */
  untracked: boolean;
  /** 1-based inclusive ranges of lines added in this pre-commit, sorted and merged. */
  addedRanges: LineRange[];
  addedLines: number;
  deletedLines: number;
  binary: boolean;
}

export type TargetMode = "pre-commit" | "staged" | "working" | "base" | "commit";

export interface TargetSpec {
  mode: TargetMode;
  base?: string;
  commit?: string;
}

/** A finding as produced by a rule, before policy resolution. */
export interface RuleFinding {
  file?: string;
  line?: number;
  column?: number;
  /** Last line of a multi-line node span (used to match inline suppressions). */
  endLine?: number;
  message: string;
  suggestion?: string;
  excerpt?: string;
  severity?: EffectiveSeverity;
}

/** A finding after rule severity and sorting resolution. */
export interface Finding {
  ruleId: string;
  severity: EffectiveSeverity;
  file?: string;
  line?: number;
  column?: number;
  endLine?: number;
  message: string;
  suggestion?: string;
  excerpt?: string;
}

export interface ReportSummary {
  files: number;
  errors: number;
  warnings: number;
  durationMs: number;
}

export interface CacheInfo {
  /** False when caching was bypassed (--no-cache, --network, custom rules/plugins, or error). */
  enabled: boolean;
  /** True when the report was served from the persistent content-hash cache. */
  hit: boolean;
  /** Cache fingerprint key, or null when caching is disabled/unavailable. */
  key: string | null;
}

export interface RunReport {
  version: string;
  mode: TargetMode;
  base?: string;
  commit?: string;
  strict: boolean;
  ok: boolean;
  exitCode: 0 | 1;
  files: string[];
  findings: Finding[];
  summary: ReportSummary;
  /** Present on reports produced by `runPreCommit`. */
  cache?: CacheInfo;
}
