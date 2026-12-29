import {
  asAstNode,
  isJsLikePath,
  lineInRanges,
  nodeIntersectsRanges,
  nodeLineSpan,
  walkAst,
  type AstNode,
  type ParsedFile,
} from "../../ast/parser.js";
import { collectEnvReferences, unwrapExpression } from "../../ast/queries.js";
import type { RuleFinding } from "../../types.js";
import type { CustomRuleConfig, PluginDefinition } from "../../rules/types.js";

const CLIENT_SECRET_DOCS = `Flags server-only environment variables read inside files that start
with the "use client" directive.

In Next.js, only variables prefixed with NEXT_PUBLIC_ are inlined into the
client bundle. Reading other process.env variables in Client Components
either yields undefined or risks leaking server configuration into the
browser.

Detects:
  • process.env.FOO, process.env["FOO"], and destructured process.env in
    files with a "use client" directive
  • ignores NEXT_PUBLIC_* variables and NODE_ENV
  • checks only lines added by the pre-commit

Remediation:
  Read server secrets in a Server Component or Route Handler and pass only
  the required data to Client Components, or rename the variable with a
  NEXT_PUBLIC_ prefix if it is genuinely safe to expose.`;

const ASYNC_CLIENT_DOCS = `Flags async functions/components exported from files that start with the
"use client" directive.

Next.js Client Components cannot be async functions. Data fetching must
happen in Server Components or client-side effects.

Detects:
  • export async function Name() {}
  • export const Name = async () => {}
  • export default async function () {}
  on lines added by the pre-commit in files with a "use client" directive.

Remediation:
  Remove async from the Client Component and fetch data in a Server
  Component (or use a client-side effect / data library).`;

const nextClientSecretEnvRule: CustomRuleConfig = {
  id: "next/client-secret-env",
  severity: "error",
  category: "Next.js",
  description: "Server-only environment variables referenced in a \"use client\" file",
  docs: CLIENT_SECRET_DOCS,
  check(ctx) {
    const findings: RuleFinding[] = [];
    for (const file of ctx.files) {
      if (file.binary || file.status === "deleted" || file.addedRanges.length === 0) continue;
      if (!isJsLikePath(file.path)) continue;
      const parsed = ctx.parseFile(file.path);
      if (parsed === undefined || !hasUseClientDirective(parsed.program)) continue;

      for (const reference of collectEnvReferences(parsed.program)) {
        if (reference.object !== "process.env") continue;
        if (reference.name.startsWith("NEXT_PUBLIC_")) continue;
        if (reference.name === "NODE_ENV") continue;
        const position = parsed.lineIndex.positionOf(reference.start);
        if (!lineInRanges(position.line, file.addedRanges)) continue;

        const finding: RuleFinding = {
          file: file.path,
          line: position.line,
          column: position.column,
          endLine: position.line,
          message: `Server-only environment variable \`${reference.name}\` is referenced in a \`"use client"\` file`,
          suggestion:
            "Only NEXT_PUBLIC_* variables are exposed to the browser; read this value in a Server Component or Route Handler, or rename it if it is safe to expose.",
        };
        const excerpt = excerptAt(parsed, position.line);
        if (excerpt !== undefined) finding.excerpt = excerpt;
        findings.push(finding);
      }
    }
    return findings;
  },
};

const nextAsyncClientComponentRule: CustomRuleConfig = {
  id: "next/async-client-component",
  severity: "error",
  category: "Next.js",
  description: "Async component exported from a \"use client\" file",
  docs: ASYNC_CLIENT_DOCS,
  check(ctx) {
    const findings: RuleFinding[] = [];
    for (const file of ctx.files) {
      if (file.binary || file.status === "deleted" || file.addedRanges.length === 0) continue;
      if (!isJsLikePath(file.path)) continue;
      const parsed = ctx.parseFile(file.path);
      if (parsed === undefined || !hasUseClientDirective(parsed.program)) continue;

      walkAst(parsed.program, (node) => {
        if (node.type !== "ExportNamedDeclaration" && node.type !== "ExportDefaultDeclaration") {
          return;
        }
        const exported = exportedAsyncFunctions(node);
        if (exported.length === 0) return;
        if (!nodeIntersectsRanges(parsed, node, file.addedRanges)) return;

        const position = parsed.lineIndex.positionOf(node.start);
        const span = nodeLineSpan(parsed, node);
        for (const { name } of exported) {
          const subject = name !== null ? `Async component \`${name}\`` : "Async component";
          const finding: RuleFinding = {
            file: file.path,
            line: position.line,
            column: position.column,
            endLine: span.endLine,
            message: `${subject} cannot be exported from a \`"use client"\` file`,
            suggestion:
              "Client Components cannot be async; remove `async` and fetch data in a Server Component or with a client-side effect.",
          };
          const excerpt = excerptAt(parsed, position.line);
          if (excerpt !== undefined) finding.excerpt = excerpt;
          findings.push(finding);
        }
      });
    }
    return findings;
  },
};

/** Next.js App Router framework pack. */
export function nextjsPlugin(): PluginDefinition {
  return {
    id: "nextjs",
    description:
      "Next.js App Router safety checks: client/server boundaries and public environment exposure.",
    ignore: ["**/.next/**"],
    rules: [nextClientSecretEnvRule, nextAsyncClientComponentRule],
  };
}

function hasUseClientDirective(program: AstNode): boolean {
  const body = program.body;
  if (!Array.isArray(body)) return false;
  for (const item of body) {
    const statement = asAstNode(item);
    if (statement === null || statement.type !== "ExpressionStatement") return false;
    if (typeof statement.directive === "string") {
      if (statement.directive === "use client") return true;
      continue;
    }
    const expression = asAstNode(statement.expression);
    if (expression?.type === "Literal" && expression.value === "use client") return true;
    return false;
  }
  return false;
}

function exportedAsyncFunctions(node: AstNode): Array<{ name: string | null }> {
  if (node.type === "ExportNamedDeclaration") {
    const declaration = asAstNode(node.declaration);
    if (declaration === null) return [];
    if (declaration.type === "FunctionDeclaration" && declaration.async === true) {
      return [{ name: identifierName(declaration.id) }];
    }
    if (declaration.type === "VariableDeclaration") {
      const out: Array<{ name: string | null }> = [];
      const declarations = Array.isArray(declaration.declarations)
        ? declaration.declarations
        : [];
      for (const item of declarations) {
        const declarator = asAstNode(item);
        if (declarator === null) continue;
        const init = unwrapExpression(declarator.init);
        if (
          init !== null &&
          (init.type === "FunctionExpression" || init.type === "ArrowFunctionExpression") &&
          init.async === true
        ) {
          out.push({ name: identifierName(declarator.id) });
        }
      }
      return out;
    }
    return [];
  }

  if (node.type === "ExportDefaultDeclaration") {
    const declaration = unwrapExpression(node.declaration);
    if (
      declaration !== null &&
      (declaration.type === "FunctionDeclaration" ||
        declaration.type === "FunctionExpression" ||
        declaration.type === "ArrowFunctionExpression") &&
      declaration.async === true
    ) {
      return [
        {
          name:
            declaration.type === "FunctionDeclaration"
              ? identifierName(declaration.id)
              : null,
        },
      ];
    }
  }
  return [];
}

function identifierName(node: unknown): string | null {
  const target = asAstNode(node);
  return target?.type === "Identifier" && typeof target.name === "string" ? target.name : null;
}

function excerptAt(parsed: ParsedFile, line: number): string | undefined {
  const text = parsed.lineIndex.lineText(line).trim();
  return text === "" ? undefined : text;
}
