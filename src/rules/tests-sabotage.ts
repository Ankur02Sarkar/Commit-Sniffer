import {
  isJsLikePath,
  lineInRanges,
  nodeIntersectsRanges,
  nodeLineSpan,
  parseSource,
  walkAst,
  type ParsedFile,
} from "../ast/parser.js";
import { memberChain, unwrapExpression } from "../ast/queries.js";
import { isTestFilePath } from "../context/test-files.js";
import type { LineRange, PreCommitFile, RuleFinding } from "../types.js";
import type { RuleContext, RuleDefinition } from "./types.js";

const TEST_API_ROOTS = new Set(["test", "it", "describe", "suite", "context", "specify"]);
const X_PREFIX_CALLS = new Set(["xit", "xtest", "xdescribe", "xcontext", "xspecify"]);
const SKIP_SUGGESTION =
  "Re-enable the test and fix the underlying failure instead of skipping or disabling it.";

const DOCS = `Detects shortcuts that disable or weaken tests, type checks and lint rules on
lines added by the pre-commit.

Detects:
  • Skipped or focused tests: test.skip, it.skip, describe.skip, .only,
    test.todo, xit, xtest, xdescribe (and xcontext/xspecify)
  • Assertion removal: a test file whose expect(...) / assert.* call count
    decreased relative to its baseline while no new assertions were added on
    added lines
  • Suppression directives without justification: @ts-nocheck, @ts-ignore,
    eslint-disable, biome-ignore (add a reason with \`-- reason\` or \`: reason\`;
    @ts-ignore / @ts-nocheck also accept trailing text)

Only lines added by the pre-commit are inspected.

Remediation:
  Fix the failing test or type error instead of skipping it, or add an inline
  suppression with a justification when the exception is deliberate.`;

interface TestCallMatch {
  kind: "skip" | "only" | "todo";
  label: string;
}

interface ToolingDirective {
  pattern: RegExp;
  kind: "ts" | "lint";
  message: string;
}

const TOOLING_DIRECTIVES: ToolingDirective[] = [
  {
    pattern: /@ts-nocheck\b/,
    kind: "ts",
    message: "`@ts-nocheck` disables type checking for the file without a justification comment",
  },
  {
    pattern: /@ts-ignore\b/,
    kind: "ts",
    message: "`@ts-ignore` suppresses a type error without a justification comment",
  },
  {
    pattern: /\beslint-disable\b/,
    kind: "lint",
    message: "`eslint-disable` suppresses lint rules without a justification comment",
  },
  {
    pattern: /\bbiome-ignore\b/,
    kind: "lint",
    message: "`biome-ignore` suppresses lint rules without a justification comment",
  },
];

export const testsSabotageRule: RuleDefinition = {
  id: "tests/test-sabotage",
  category: "Quality",
  defaultSeverity: "error",
  summary: "Skipped/focused tests, removed assertions and unexplained suppression directives",
  docs: DOCS,
  async check(ctx) {
    const findings: RuleFinding[] = [];

    for (const file of ctx.files) {
      if (file.binary || file.status === "deleted") continue;
      if (!isJsLikePath(file.path)) continue;
      // Deletion-only changes still matter for test files (assertion removal).
      if (file.addedRanges.length === 0 && !isTestFilePath(file.path)) continue;
      const parsed = ctx.parseFile(file.path);
      if (parsed === undefined) continue;

      if (file.addedRanges.length > 0) {
        walkAst(parsed.program, (node) => {
          if (node.type !== "CallExpression") return;
          const callee = unwrapExpression(node.callee);
          const chain = callee === null ? null : memberChain(callee);
          if (chain === null) return;
          const match = classifyTestCall(chain);
          if (match === null) return;
          if (!nodeIntersectsRanges(parsed, node, file.addedRanges)) return;

          const position = parsed.lineIndex.positionOf(node.start);
          const label = `${match.label}()`;
          const message =
            match.kind === "skip"
              ? `Test skipped with \`${label}\``
              : match.kind === "only"
                ? `Focused test introduced with \`${label}\` (other tests in the suite will not run)`
                : `Pending test introduced with \`${label}\``;

          const finding: RuleFinding = {
            file: file.path,
            line: position.line,
            column: position.column,
            endLine: nodeLineSpan(parsed, node).endLine,
            message,
            suggestion: SKIP_SUGGESTION,
          };
          const excerpt = parsed.lineIndex.lineText(position.line).trim();
          if (excerpt !== "") finding.excerpt = excerpt;
          findings.push(finding);
        });

        findings.push(...scanToolingDirectives(parsed, file.path, file.addedRanges));
      }

      const assertionFinding = await collectAssertionRemoval(ctx, file, parsed);
      if (assertionFinding !== null) findings.push(assertionFinding);
    }

    return findings;
  },
};

function classifyTestCall(chain: string): TestCallMatch | null {
  if (X_PREFIX_CALLS.has(chain)) return { kind: "skip", label: chain };
  const segments = chain.split(".");
  if (segments.length < 2) return null;
  const root = segments[0] ?? "";
  if (!TEST_API_ROOTS.has(root)) return null;
  if (segments.includes("skip")) return { kind: "skip", label: chain };
  if (segments.includes("only")) return { kind: "only", label: chain };
  if (segments.includes("todo")) return { kind: "todo", label: chain };
  return null;
}

function scanToolingDirectives(
  parsed: ParsedFile,
  filePath: string,
  ranges: readonly LineRange[],
): RuleFinding[] {
  const findings: RuleFinding[] = [];
  const startLine = (comment: { start: number }) => parsed.lineIndex.lineOf(comment.start);

  for (const comment of parsed.comments) {
    const valueLines = comment.value.split("\n");
    const commentStartLine = startLine(comment);
    let valueOffset = 0;

    for (let i = 0; i < valueLines.length; i++) {
      const lineText = valueLines[i] as string;
      const currentOffset = valueOffset;
      valueOffset += lineText.length + 1;
      const lineNumber = commentStartLine + i;
      if (!lineInRanges(lineNumber, ranges)) continue;

      for (const directive of TOOLING_DIRECTIVES) {
        const match = directive.pattern.exec(lineText);
        if (match === null) continue;
        const after = lineText.slice(match.index + match[0].length);
        if (hasJustification(directive.kind, after)) continue;

        const position = parsed.lineIndex.positionOf(
          comment.start + 2 + currentOffset + match.index,
        );
        findings.push({
          file: filePath,
          line: position.line,
          column: position.column,
          message: directive.message,
          suggestion:
            "Explain why the suppression is necessary (e.g. `-- reason`) or fix the underlying error instead.",
        });
      }
    }
  }

  return findings;
}

function hasJustification(kind: "ts" | "lint", after: string): boolean {
  const rest = after.trim();
  if (rest === "") return false;
  if (kind === "ts") {
    const explanation = rest.replace(/^(?:--|:|—|-)\s*/, "").trim();
    return explanation !== "";
  }
  return /(?:--|:|—)\s*\S/.test(rest);
}

function isAssertionChain(chain: string): boolean {
  if (chain === "expect" || chain === "expect.soft" || chain === "expect.poll") return true;
  return chain.split(".").includes("assert");
}

/** Collect normalized source text of every assertion call (`expect(...)`, `assert.*`). */
function collectAssertionTexts(parsed: ParsedFile): string[] {
  const texts: string[] = [];
  walkAst(parsed.program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee);
    const chain = callee === null ? null : memberChain(callee);
    if (chain === null || !isAssertionChain(chain)) return;
    texts.push(parsed.source.slice(node.start, node.end).replace(/\s+/g, " ").trim());
  });
  return texts;
}

function multiset(values: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

async function collectAssertionRemoval(
  ctx: RuleContext,
  file: PreCommitFile,
  parsed: ParsedFile,
): Promise<RuleFinding | null> {
  if (!isTestFilePath(file.path)) return null;
  const baseText = await ctx.readBaseFile(file.path);
  if (baseText === undefined) return null;

  const baseTexts = collectAssertionTexts(parseSource(file.path, baseText));
  if (baseTexts.length === 0) return null;
  const currentTexts = collectAssertionTexts(parsed);

  const baseCounts = multiset(baseTexts);
  const currentCounts = multiset(currentTexts);

  let removed = 0;
  let added = 0;
  for (const [text, count] of baseCounts) {
    removed += Math.max(0, count - (currentCounts.get(text) ?? 0));
  }
  for (const [text, count] of currentCounts) {
    added += Math.max(0, count - (baseCounts.get(text) ?? 0));
  }

  // Flag only when assertions were removed and no new assertions were added.
  if (removed === 0 || added > 0) return null;

  return {
    file: file.path,
    message: `Test assertions removed without adding new ones (removed ${removed}; \`expect\`/\`assert\` calls: ${baseTexts.length} before, ${currentTexts.length} after)`,
    suggestion:
      "Fix the failing assertions instead of deleting them; if a test is obsolete, remove the whole test deliberately.",
  };
}
