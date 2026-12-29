import type { ParsedFile } from "./parser.js";

export interface SuppressionDirective {
  /** 1-based line of the directive comment. */
  line: number;
  /** 1-based line the directive suppresses (the line after the comment). */
  targetLine: number;
  /** Target rule IDs; empty means every rule. Supports `*` and `category/*`. */
  rules: string[];
  /** Text after `--`, or null when no reason was provided. */
  reason: string | null;
}

export const SUPPRESSION_DIRECTIVE = "commit-sniffer-ignore-next-line";

/**
 * Extract `commit-sniffer-ignore-next-line [rule-ids...] [-- reason]` directives
 * from line or block comments in a parsed file.
 */
export function extractSuppressions(parsed: ParsedFile): SuppressionDirective[] {
  const directives: SuppressionDirective[] = [];

  for (const comment of parsed.comments) {
    const lines = comment.value.split("\n");
    const startLine = parsed.lineIndex.lineOf(comment.start);
    const endLine = parsed.lineIndex.lineOf(Math.max(comment.start, comment.end - 1));

    for (let i = 0; i < lines.length; i++) {
      const cleaned = (lines[i] as string).replace(/^\s*\*?\s?/, "").trimStart();
      if (!cleaned.startsWith(SUPPRESSION_DIRECTIVE)) continue;
      const rest = cleaned.slice(SUPPRESSION_DIRECTIVE.length);
      // The directive token must end here or be followed by whitespace or `--`.
      if (rest !== "" && !/^\s/.test(rest) && !rest.startsWith("--")) continue;

      let rulePart = rest;
      let reason: string | null = null;
      const dashIndex = rest.indexOf("--");
      if (dashIndex !== -1) {
        rulePart = rest.slice(0, dashIndex);
        const reasonText = rest.slice(dashIndex + 2).trim();
        reason = reasonText === "" ? null : reasonText;
      }

      const rules = rulePart
        .split(/[\s,]+/)
        .map((token) => token.trim())
        .filter((token) => token !== "");

      directives.push({
        line: startLine + i,
        targetLine: endLine + 1,
        rules,
        reason,
      });
      break;
    }
  }

  return directives;
}

/** True when a directive applies to the given rule ID. */
export function suppressionMatches(directive: SuppressionDirective, ruleId: string): boolean {
  if (directive.rules.length === 0) return true;
  return directive.rules.some((pattern) => {
    if (pattern === "*") return true;
    if (pattern.endsWith("/*")) return ruleId.startsWith(pattern.slice(0, -1));
    return pattern === ruleId;
  });
}
