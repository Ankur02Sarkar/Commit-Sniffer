import {
  asAstNode,
  isJsLikePath,
  lineInRanges,
  nodeIntersectsRanges,
  nodeLineSpan,
  walkAst,
  type AstNode,
  type ParsedFile,
} from "../ast/parser.js";
import type { LineRange, RuleFinding } from "../types.js";
import type { RuleDefinition } from "./types.js";

const TYPE_SUGGESTION =
  "Use a specific type, `unknown` with narrowing, or a justified suppression instead.";
const DIRECTIVE_SUGGESTION =
  "Add a reason after the directive (e.g. `-- reason`) or fix the type error instead.";

const DOCS = `Flags newly added type escapes and unexplained TypeScript suppressions.

Detects (on lines added by the pre-commit only):
  • \`as any\` type assertions
  • \`<any>value\` type assertions
  • explicit \`any\` type usages (: any, Array<any>, return types, interface
    fields, generics, ...)
  • \`@ts-ignore\` and \`@ts-expect-error\` comments without an explanatory reason
    (text after the directive, optionally after \`--\` or \`:\`)

Ignores:
  • other type assertions and annotations (unknown, specific types, generics)
  • comments and string literals for the type checks
  • directives with a reason, e.g. \`// @ts-expect-error -- upstream bug\`

Note: test-sabotage also flags reasonless @ts-ignore comments as errors; use
--only/--skip or severity overrides if you only want one of them.

Remediation:
  Replace \`any\` with a specific type or \`unknown\` plus narrowing. For a genuine
  exception, add a reason comment or an inline suppression with a reason.`;

const TS_DIRECTIVES = [
  { pattern: /@ts-ignore\b/, label: "@ts-ignore" },
  { pattern: /@ts-expect-error\b/, label: "@ts-expect-error" },
] as const;

export const typesTypeEscapeRule: RuleDefinition = {
  id: "types/type-escape",
  category: "Quality",
  defaultSeverity: "warn",
  summary: "`as any`, explicit `any` annotations and unexplained @ts-ignore/@ts-expect-error",
  docs: DOCS,
  check(ctx) {
    const findings: RuleFinding[] = [];

    for (const file of ctx.files) {
      if (file.binary || file.status === "deleted" || file.addedRanges.length === 0) continue;
      if (!isJsLikePath(file.path)) continue;
      const parsed = ctx.parseFile(file.path);
      if (parsed === undefined) continue;

      const report = (node: AstNode, message: string): void => {
        if (!nodeIntersectsRanges(parsed, node, file.addedRanges)) return;
        const position = parsed.lineIndex.positionOf(node.start);
        const finding: RuleFinding = {
          file: file.path,
          line: position.line,
          column: position.column,
          endLine: nodeLineSpan(parsed, node).endLine,
          message,
          suggestion: TYPE_SUGGESTION,
        };
        const excerpt = parsed.lineIndex.lineText(position.line).trim();
        if (excerpt !== "") finding.excerpt = excerpt;
        findings.push(finding);
      };

      walkAst(parsed.program, (node, parent) => {
        if (node.type === "TSAsExpression") {
          const annotation = asAstNode(node.typeAnnotation);
          if (annotation?.type === "TSAnyKeyword") {
            report(node, "`as any` bypasses type checking");
          }
          return;
        }
        if (node.type === "TSTypeAssertion") {
          const annotation = asAstNode(node.typeAnnotation);
          if (annotation?.type === "TSAnyKeyword") {
            report(node, "`<any>` type assertion bypasses type checking");
          }
          return;
        }
        if (node.type === "TSAnyKeyword") {
          const handledByAssertion =
            parent !== null &&
            (parent.type === "TSAsExpression" || parent.type === "TSTypeAssertion") &&
            parent.typeAnnotation === node;
          if (!handledByAssertion) {
            report(node, "Explicit `any` type bypasses type checking");
          }
        }
      });

      findings.push(...scanTypescriptDirectives(parsed, file.path, file.addedRanges));
    }

    return findings;
  },
};

function scanTypescriptDirectives(
  parsed: ParsedFile,
  filePath: string,
  ranges: readonly LineRange[],
): RuleFinding[] {
  const findings: RuleFinding[] = [];

  for (const comment of parsed.comments) {
    const valueLines = comment.value.split("\n");
    const commentStartLine = parsed.lineIndex.lineOf(comment.start);
    let valueOffset = 0;

    for (let i = 0; i < valueLines.length; i++) {
      const lineText = valueLines[i] as string;
      const currentOffset = valueOffset;
      valueOffset += lineText.length + 1;
      if (!lineInRanges(commentStartLine + i, ranges)) continue;

      for (const directive of TS_DIRECTIVES) {
        const match = directive.pattern.exec(lineText);
        if (match === null) continue;
        const after = lineText.slice(match.index + match[0].length);
        if (hasExplanation(after)) continue;

        const position = parsed.lineIndex.positionOf(
          comment.start + 2 + currentOffset + match.index,
        );
        findings.push({
          file: filePath,
          line: position.line,
          column: position.column,
          message: `\`${directive.label}\` used without an explanatory reason`,
          suggestion: DIRECTIVE_SUGGESTION,
        });
      }
    }
  }

  return findings;
}

function hasExplanation(after: string): boolean {
  const rest = after.trim();
  if (rest === "") return false;
  const explanation = rest.replace(/^(?:--|:|—|-)\s*/, "").trim();
  return explanation !== "";
}
