import type { ParsedFile } from "../ast/parser.js";
import type { ResolvedConfig } from "../config/schema.js";
import type { EffectiveSeverity, PreCommitFile, RuleFinding } from "../types.js";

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
