import { LineIndex } from "../../ast/line-index.js";
import type { RuleFinding } from "../../types.js";
import { fileLevelFinding } from "../../rules/file-finding.js";
import type { CustomRuleConfig, PluginDefinition } from "../../rules/types.js";

const IMMUTABLE_MIGRATION_DOCS = `Flags modifications or deletions of existing Drizzle SQL migration files.

Committed migrations may already have been applied to databases; editing
them causes drift between environments and teammates. Create a new migration
file instead.

Detects:
  • touched \`drizzle/**/*.sql\` files (including nested drizzle directories)
    that already existed in the baseline tree (HEAD/index/merge-base/parent
    depending on mode)
  • new migration files are allowed

Remediation:
  Revert the edit and generate a new migration with drizzle-kit. If an
  exception is intentional, suppress with a reason:
  // commit-sniffer-ignore-next-line drizzle/immutable-migration -- reason`;

const DESTRUCTIVE_MIGRATION_DOCS = `Flags destructive SQL statements added in Drizzle SQL migration files.

Detects (on added lines of drizzle/**/*.sql):
  • DROP TABLE / DROP COLUMN / DROP DATABASE / DROP SCHEMA
  • TRUNCATE [TABLE]
  • DELETE FROM

SQL \`--\` line comments and single-line block comments are ignored.
Only lines added by the pre-commit are inspected.

Remediation:
  Review destructive migrations carefully and back up affected data before
  applying. Suppress with a reason if the operation is intentional:
  // commit-sniffer-ignore-next-line drizzle/destructive-migration -- approved cleanup`;

const IMMUTABLE_MIGRATION_RULE: CustomRuleConfig = {
  id: "drizzle/immutable-migration",
  severity: "error",
  category: "Drizzle",
  description: "Existing Drizzle SQL migration modified or deleted",
  docs: IMMUTABLE_MIGRATION_DOCS,
  matchFiles: ["drizzle/**/*.sql", "**/drizzle/**/*.sql"],
  async check(ctx) {
    const findings: RuleFinding[] = [];
    for (const file of ctx.files) {
      if (file.binary) continue;
      if (!isDrizzleSqlMigration(file.path)) continue;
      const baseline = await ctx.readBaseFile(file.path);
      if (baseline === undefined) continue; // New migration file: allowed.
      const deleted = file.status === "deleted";
      const message = deleted
        ? `Existing Drizzle migration \`${file.path}\` was deleted`
        : `Existing Drizzle migration \`${file.path}\` was modified`;
      findings.push(
        fileLevelFinding(
          ctx.readFile,
          file,
          message,
          "Migrations should be immutable once committed; revert this change and add a new migration file instead.",
        ),
      );
    }
    return findings;
  },
};

const DESTRUCTIVE_MIGRATION_RULE: CustomRuleConfig = {
  id: "drizzle/destructive-migration",
  severity: "error",
  category: "Drizzle",
  description: "Destructive SQL statement in a Drizzle migration",
  docs: DESTRUCTIVE_MIGRATION_DOCS,
  matchFiles: ["drizzle/**/*.sql", "**/drizzle/**/*.sql"],
  check(ctx) {
    const findings: RuleFinding[] = [];
    for (const file of ctx.files) {
      if (file.binary || file.status === "deleted" || file.addedRanges.length === 0) continue;
      if (!isDrizzleSqlMigration(file.path)) continue;
      const text = ctx.readFile(file.path);
      if (text === undefined) continue;
      const lineIndex = new LineIndex(text);

      for (const range of file.addedRanges) {
        for (let line = range.start; line <= range.end; line++) {
          const lineText = lineIndex.lineText(line);
          if (lineText === "") continue;
          const code = stripSqlCommentsAndStrings(lineText);
          const match = findDestructiveStatement(code);
          if (match === null) continue;

          const finding: RuleFinding = {
            file: file.path,
            line,
            column: match.index + 1,
            endLine: line,
            message: `Destructive SQL statement \`${match.label}\` in Drizzle migration`,
            suggestion:
              "Review destructive migrations carefully and back up affected data before applying; suppress with a reason if intentional.",
            excerpt: lineText.trim(),
          };
          findings.push(finding);
        }
      }
    }
    return findings;
  },
};

/** Drizzle migration safety pack. */
export function drizzlePlugin(): PluginDefinition {
  return {
    id: "drizzle",
    description: "Drizzle ORM migration safety checks: immutable migrations and destructive SQL review.",
    ignore: ["**/drizzle/meta/**"],
    rules: [IMMUTABLE_MIGRATION_RULE, DESTRUCTIVE_MIGRATION_RULE],
  };
}

function isDrizzleSqlMigration(filePath: string): boolean {
  if (!filePath.toLowerCase().endsWith(".sql")) return false;
  return filePath.split("/").includes("drizzle");
}

function stripSqlCommentsAndStrings(line: string): string {
  const chars = line.split("");
  let inSingleQuote = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === "'") {
      chars[i] = " ";
      if (inSingleQuote && chars[i + 1] === "'") {
        chars[i + 1] = " ";
        i++;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (inSingleQuote) chars[i] = " ";
  }

  const masked = chars.join("");
  let cut = masked.length;
  for (let i = 0; i < masked.length - 1; i++) {
    if (masked[i] === "-" && masked[i + 1] === "-") {
      cut = i;
      break;
    }
  }
  return masked
    .slice(0, cut)
    .replace(/\/\*.*?\*\//g, (comment) => " ".repeat(comment.length));
}

const DESTRUCTIVE_PATTERNS: Array<{ pattern: RegExp; label: (match: RegExpExecArray) => string }> = [
  {
    pattern: /\bDROP\s+(?:TABLE|COLUMN|DATABASE|SCHEMA)\b/i,
    label: (match) => match[0].replace(/\s+/g, " ").toUpperCase(),
  },
  {
    pattern: /\bTRUNCATE(?:\s+TABLE)?\b/i,
    label: () => "TRUNCATE",
  },
  {
    pattern: /\bDELETE\s+FROM\b/i,
    label: () => "DELETE FROM",
  },
];

function findDestructiveStatement(
  code: string,
): { index: number; label: string } | null {
  let best: { index: number; label: string } | null = null;
  for (const { pattern, label } of DESTRUCTIVE_PATTERNS) {
    const match = pattern.exec(code);
    if (match === null) continue;
    if (best === null || match.index < best.index) {
      best = { index: match.index, label: label(match) };
    }
  }
  return best;
}
