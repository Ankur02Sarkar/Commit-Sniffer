import {
  asAstNode,
  isJsLikePath,
  nodeIntersectsRanges,
  nodeLineSpan,
  walkAst,
  type AstNode,
} from "../ast/parser.js";
import {
  memberChain,
  propertyKeyName,
  templateHasExpressions,
  unwrapExpression,
} from "../ast/queries.js";
import type { RuleFinding } from "../types.js";
import type { RuleDefinition } from "./types.js";

const CODE_SUGGESTION =
  "Avoid dynamic code execution; parse data with JSON.parse or use explicit logic.";
const COMMAND_SUGGESTION =
  "Pass command arguments as an array or use static arguments; do not interpolate input into shell commands.";
const SQL_SUGGESTION =
  "Use parameterized queries or a recognized safe SQL tag (e.g. Drizzle `sql` or Prisma `Prisma.sql`).";

const DOCS = `Detects dangerous code-execution, XSS, command-injection and SQL-injection
sinks on lines added by the pre-commit, using AST inspection instead of raw
text matching.

Detects:
  • XSS: JSX \`dangerouslySetInnerHTML\` attributes, assignments to .innerHTML /
    .outerHTML, and document.write(...) calls
  • Code execution: eval(...), Function(...) / new Function(...), and
    setTimeout/setInterval with a string or template argument
  • Command injection: exec / execSync / Bun.spawn / Bun.spawnSync / Bun.$ whose
    command argument interpolates values (template literal expressions, string
    concatenation, or arrays/objects containing them)
  • SQL injection: interpolated template literals (tagged or untagged) passed to
    .query(...), .execute(...) or .raw(...), unless wrapped in a recognized safe
    SQL tag: \`sql\`, \`*.sql\` (e.g. Prisma), or \`sqltag\`

Only nodes intersecting lines added by the pre-commit are inspected, and
comments/strings are never matched as code.

Remediation:
  Replace dynamic execution with explicit logic, sanitize HTML (e.g. DOMPurify),
  avoid interpolating values into shell commands, and use parameterized queries.

Suppress a vetted exception with:
  // commit-sniffer-ignore-next-line security/unsafe-sink -- sanitized via DOMPurify above`;

export const securityUnsafeSinkRule: RuleDefinition = {
  id: "security/unsafe-sink",
  category: "Security",
  defaultSeverity: "error",
  summary: "XSS, dynamic code execution, command injection and SQL injection sinks",
  docs: DOCS,
  check(ctx) {
    const findings: RuleFinding[] = [];

    for (const file of ctx.files) {
      if (file.binary || file.status === "deleted" || file.addedRanges.length === 0) continue;
      if (!isJsLikePath(file.path)) continue;
      const parsed = ctx.parseFile(file.path);
      if (parsed === undefined) continue;

      const report = (node: AstNode, message: string, suggestion: string): void => {
        if (!nodeIntersectsRanges(parsed, node, file.addedRanges)) return;
        const position = parsed.lineIndex.positionOf(node.start);
        const span = nodeLineSpan(parsed, node);
        const finding: RuleFinding = {
          file: file.path,
          line: position.line,
          column: position.column,
          endLine: span.endLine,
          message,
          suggestion,
        };
        const excerpt = parsed.lineIndex.lineText(position.line).trim();
        if (excerpt !== "") finding.excerpt = excerpt;
        findings.push(finding);
      };

      walkAst(parsed.program, (node) => {
        switch (node.type) {
          case "JSXAttribute": {
            const name = asAstNode(node.name);
            if (name?.type === "JSXIdentifier" && name.name === "dangerouslySetInnerHTML") {
              report(
                node,
                "Unsafe JSX attribute `dangerouslySetInnerHTML` can inject unsanitized HTML",
                "Sanitize the HTML (e.g. with DOMPurify) or build the UI from React nodes instead.",
              );
            }
            break;
          }

          case "AssignmentExpression": {
            const left = unwrapExpression(node.left);
            if (left?.type !== "MemberExpression") break;
            const property = propertyKeyName(asAstNode(left.property), left.computed === true);
            if (property === "innerHTML" || property === "outerHTML") {
              report(
                node,
                `Direct assignment to \`.${property}\` can inject unsanitized HTML`,
                "Assign via `textContent` or sanitize the HTML before inserting it.",
              );
            }
            break;
          }

          case "NewExpression": {
            const callee = unwrapExpression(node.callee);
            const chain = callee === null ? null : memberChain(callee);
            if (chain !== null && isFunctionConstructor(chain)) {
              report(
                node,
                "`new Function()` executes dynamically generated code",
                CODE_SUGGESTION,
              );
            }
            break;
          }

          case "CallExpression": {
            const callee = unwrapExpression(node.callee);
            const chain = callee === null ? null : memberChain(callee);
            if (chain === null) break;

            if (isEval(chain)) {
              report(
                node,
                `\`${chain}()\` executes dynamically generated code`,
                CODE_SUGGESTION,
              );
              break;
            }
            if (isFunctionConstructor(chain)) {
              report(
                node,
                `\`${chain}()\` executes dynamically generated code`,
                CODE_SUGGESTION,
              );
              break;
            }
            if (isTimer(chain) && isStringCodeArgument(argumentAt(node, 0))) {
              report(
                node,
                `\`${chain}()\` with a string argument executes code`,
                "Pass a function instead of a string to setTimeout/setInterval.",
              );
              break;
            }
            if (isDocumentWrite(chain)) {
              report(
                node,
                `\`${chain}()\` writes raw HTML into the document`,
                "Build DOM nodes or sanitize the HTML before writing to the document.",
              );
              break;
            }
            if (isCommandSink(chain) && containsDynamicCommand(argumentAt(node, 0))) {
              report(
                node,
                `Command built from interpolated template passed to \`${chain}()\``,
                COMMAND_SUGGESTION,
              );
              break;
            }
            if (isSqlSink(chain)) {
              const check = sqlTemplateCheck(argumentAt(node, 0));
              if (check !== null && !check.safe) {
                report(
                  node,
                  `Interpolated template passed to \`${chain}()\``,
                  SQL_SUGGESTION,
                );
              }
            }
            break;
          }

          case "TaggedTemplateExpression": {
            const chain = memberChain(node.tag);
            if (
              chain === "Bun.$" &&
              templateHasExpressions(unwrapExpression(node.quasi))
            ) {
              report(
                node,
                "Command built from interpolated template passed to `Bun.$`",
                COMMAND_SUGGESTION,
              );
            }
            break;
          }
        }
      });
    }

    return findings;
  },
};

function argumentAt(call: AstNode, index: number): AstNode | null {
  const args = call.arguments;
  if (!Array.isArray(args)) return null;
  return asAstNode(args[index]);
}

function lastSegment(chain: string): string {
  const segments = chain.split(".");
  return segments[segments.length - 1] ?? "";
}

function isEval(chain: string): boolean {
  return chain === "eval" || chain === "globalThis.eval" || chain === "window.eval";
}

function isFunctionConstructor(chain: string): boolean {
  return (
    chain === "Function" ||
    chain === "globalThis.Function" ||
    chain === "window.Function"
  );
}

function isTimer(chain: string): boolean {
  const last = lastSegment(chain);
  return last === "setTimeout" || last === "setInterval";
}

function isDocumentWrite(chain: string): boolean {
  return (
    chain === "document.write" ||
    chain === "window.document.write" ||
    chain === "globalThis.document.write" ||
    chain === "self.document.write"
  );
}

function isCommandSink(chain: string): boolean {
  const last = lastSegment(chain);
  if (last === "exec" || last === "execSync") return true;
  return chain === "Bun.spawn" || chain === "Bun.spawnSync" || chain === "Bun.$";
}

function isSqlSink(chain: string): boolean {
  const last = lastSegment(chain);
  return last === "query" || last === "execute" || last === "raw";
}

function isStringCodeArgument(value: AstNode | null): boolean {
  const node = unwrapExpression(value);
  if (node === null) return false;
  if (node.type === "Literal") return typeof node.value === "string";
  if (node.type === "TemplateLiteral") return true;
  if (node.type === "BinaryExpression" && node.operator === "+") return true;
  return false;
}

function isSafeSqlTag(chain: string): boolean {
  const last = lastSegment(chain).toLowerCase();
  return last === "sql" || last === "sqltag";
}

/** Result of inspecting the first argument of a `.query/.execute/.raw` call. */
function sqlTemplateCheck(value: AstNode | null): { safe: boolean } | null {
  const node = unwrapExpression(value);
  if (node === null) return null;

  if (node.type === "TemplateLiteral") {
    return templateHasExpressions(node) ? { safe: false } : null;
  }
  if (node.type === "TaggedTemplateExpression") {
    const quasi = unwrapExpression(node.quasi);
    if (quasi?.type !== "TemplateLiteral" || !templateHasExpressions(quasi)) return null;
    const tag = memberChain(node.tag);
    return { safe: tag !== null && isSafeSqlTag(tag) };
  }
  return null;
}

/** True when a command argument contains template interpolation or string concatenation. */
function containsDynamicCommand(value: unknown): boolean {
  const node = unwrapExpression(value);
  if (node === null) return false;

  switch (node.type) {
    case "TemplateLiteral":
      return templateHasExpressions(node);
    case "TaggedTemplateExpression":
      return containsDynamicCommand(node.quasi);
    case "BinaryExpression":
      if (node.operator !== "+") return false;
      return isDynamicOperand(node.left) || isDynamicOperand(node.right);
    case "ArrayExpression": {
      const elements = Array.isArray(node.elements) ? node.elements : [];
      return elements.some((element) => containsDynamicCommand(element));
    }
    case "ObjectExpression": {
      const properties = Array.isArray(node.properties) ? node.properties : [];
      return properties.some((item) => {
        const property = asAstNode(item);
        if (property?.type === "SpreadElement") return containsDynamicCommand(property.argument);
        if (property?.type === "Property") return containsDynamicCommand(property.value);
        return false;
      });
    }
    case "ConditionalExpression":
      return (
        containsDynamicCommand(node.consequent) || containsDynamicCommand(node.alternate)
      );
    case "LogicalExpression":
      return containsDynamicCommand(node.left) || containsDynamicCommand(node.right);
    default:
      return false;
  }
}

function isDynamicOperand(value: unknown): boolean {
  const node = unwrapExpression(value);
  if (node === null) return false;
  if (node.type === "Literal") return false;
  if (node.type === "TemplateLiteral") return templateHasExpressions(node);
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return containsDynamicCommand(node);
  }
  return true;
}
