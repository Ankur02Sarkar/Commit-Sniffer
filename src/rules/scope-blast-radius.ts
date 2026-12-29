import { posix } from "node:path";
import type { RuleFinding } from "../types.js";
import type { RuleDefinition } from "./types.js";

const DOCS = `Flags pre-commits that exceed the configured change-size thresholds, the
classic signature of a runaway agent edit.

Detects:
  • more than \`scope.maxFiles\` touched files (default 25)
  • more than \`scope.maxLinesAdded\` added lines (default 800)

Remediation:
  Split the change into smaller, focused commits. If the size is intentional,
  raise the thresholds in commit-sniffer.config.ts or pass --max-files <n>.

Example:
  commit-sniffer --max-files 50`;

export const blastRadiusRule: RuleDefinition = {
  id: "scope/blast-radius",
  category: "Governance",
  defaultSeverity: "warn",
  summary: "Pre-commit exceeds configured file spread or added-line thresholds",
  docs: DOCS,
  check(ctx) {
    const findings: RuleFinding[] = [];
    const maxFiles = ctx.config.scope.maxFiles;
    const maxLines = ctx.config.scope.maxLinesAdded;
    const fileCount = ctx.files.length;
    const addedLines = ctx.files.reduce((total, file) => total + file.addedLines, 0);

    if (fileCount > maxFiles) {
      const directories = new Set(ctx.files.map((file) => posix.dirname(file.path))).size;
      findings.push({
        message: `Pre-commit touches ${fileCount} files across ${directories} ${
          directories === 1 ? "directory" : "directories"
        } (limit: ${maxFiles})`,
        suggestion: `Split the change into smaller commits or raise \`scope.maxFiles\` (currently ${maxFiles}).`,
      });
    }

    if (addedLines > maxLines) {
      findings.push({
        message: `Pre-commit adds ${addedLines} lines (limit: ${maxLines})`,
        suggestion: `Split the change into smaller commits or raise \`scope.maxLinesAdded\` (currently ${maxLines}).`,
      });
    }

    return findings;
  },
};
