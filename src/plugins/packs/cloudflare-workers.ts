import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  asAstNode,
  isJsLikePath,
  nodeIntersectsRanges,
  nodeLineSpan,
  walkAst,
  type AstNode,
} from "../../ast/parser.js";
import type { RuleFinding } from "../../types.js";
import type { CustomRuleConfig, PluginDefinition } from "../../rules/types.js";

const WRANGLER_CONFIG_FILES = ["wrangler.toml", "wrangler.json", "wrangler.jsonc"];

/** Node.js built-ins that are not available in the Workers runtime. */
const UNSUPPORTED_NODE_BUILTINS = new Set([
  "fs",
  "fs/promises",
  "child_process",
  "cluster",
  "dgram",
  "net",
  "tls",
  "worker_threads",
  "inspector",
  "repl",
  "vm",
]);

const NO_NODE_BUILTINS_DOCS = `Flags imports of Node.js built-in modules that are unavailable in the
Cloudflare Workers runtime.

Detects (on added lines of JS/TS files):
  • static imports, re-exports, dynamic import() and require() of:
    fs, fs/promises, child_process, cluster, dgram, net, tls, worker_threads,
    inspector, repl, vm (with or without the node: prefix)

If any wrangler.toml / wrangler.json / wrangler.jsonc in the repository root
mentions the \`nodejs_compat\` compatibility flag, this rule is skipped so
projects intentionally using Workers Node compatibility are not blocked.

Remediation:
  Use Web-standard APIs (fetch, crypto.subtle, streams, etc.) or enable
  \`nodejs_compat\` only when the module has a Workers-compatible
  implementation.`;

const WRANGLER_COMPAT_DOCS = `Flags edits to Wrangler configuration files that do not define a
\`compatibility_date\`.

Cloudflare Workers require a compatibility date to pin runtime behaviour.
This rule runs when wrangler.toml, wrangler.json or wrangler.jsonc is added
or modified in the pre-commit.

Remediation:
  Set \`compatibility_date\` in the Wrangler config (for example
  \`compatibility_date = "2026-01-01"\`).`;

const NO_NODE_BUILTINS_RULE: CustomRuleConfig = {
  id: "cloudflare/no-node-builtins",
  severity: "error",
  category: "Cloudflare Workers",
  description: "Node.js built-in module imports unsupported in Cloudflare Workers",
  docs: NO_NODE_BUILTINS_DOCS,
  check(ctx) {
    if (wranglerHasNodejsCompat(ctx.cwd)) return [];
    const findings: RuleFinding[] = [];

    for (const file of ctx.files) {
      if (file.binary || file.status === "deleted" || file.addedRanges.length === 0) continue;
      if (!isJsLikePath(file.path)) continue;
      const parsed = ctx.parseFile(file.path);
      if (parsed === undefined) continue;

      walkAst(parsed.program, (node) => {
        const specifier = importSpecifier(node);
        if (specifier === null) return;
        const moduleName = specifier.source.startsWith("node:")
          ? specifier.source.slice(5)
          : specifier.source;
        if (!UNSUPPORTED_NODE_BUILTINS.has(moduleName)) return;
        if (!nodeIntersectsRanges(parsed, specifier.reportNode, file.addedRanges)) return;

        const position = parsed.lineIndex.positionOf(specifier.reportNode.start);
        const span = nodeLineSpan(parsed, specifier.reportNode);
        const finding: RuleFinding = {
          file: file.path,
          line: position.line,
          column: position.column,
          endLine: span.endLine,
          message: `Node.js built-in module \`${specifier.source}\` is not supported in Cloudflare Workers`,
          suggestion:
            "Use a Web-standard API, or enable the `nodejs_compat` compatibility flag if this module has a Workers-compatible implementation.",
        };
        const excerpt = parsed.lineIndex.lineText(position.line).trim();
        if (excerpt !== "") finding.excerpt = excerpt;
        findings.push(finding);
      });
    }
    return findings;
  },
};

const WRANGLER_COMPAT_RULE: CustomRuleConfig = {
  id: "cloudflare/wrangler-compatibility-date",
  severity: "warn",
  category: "Cloudflare Workers",
  description: "Wrangler config edited without a compatibility_date",
  docs: WRANGLER_COMPAT_DOCS,
  check(ctx) {
    const findings: RuleFinding[] = [];
    for (const file of ctx.files) {
      if (file.binary || file.status === "deleted" || file.addedRanges.length === 0) continue;
      const baseName = basename(file.path);
      if (!WRANGLER_CONFIG_FILES.includes(baseName)) continue;
      const text = ctx.readFile(file.path);
      if (text === undefined || hasCompatibilityDate(text)) continue;

      const firstLine = text.split("\n")[0]?.trim();
      const finding: RuleFinding = {
        file: file.path,
        line: 1,
        column: 1,
        endLine: 1,
        message: `\`${baseName}\` is missing \`compatibility_date\``,
        suggestion: `Pin the Workers runtime in ${baseName}, e.g. \`compatibility_date = "2026-01-01"\`.`,
      };
      if (firstLine !== undefined && firstLine !== "") finding.excerpt = firstLine;
      findings.push(finding);
    }
    return findings;
  },
};

/** Cloudflare Workers framework pack. */
export function cloudflareWorkersPlugin(): PluginDefinition {
  return {
    id: "cloudflare-workers",
    description:
      "Cloudflare Workers safety checks: incompatible Node.js built-in imports and Wrangler compatibility dates.",
    ignore: ["**/.wrangler/**"],
    rules: [NO_NODE_BUILTINS_RULE, WRANGLER_COMPAT_RULE],
  };
}

interface ImportSpecifier {
  reportNode: AstNode;
  source: string;
}

function importSpecifier(node: AstNode): ImportSpecifier | null {
  if (
    node.type === "ImportDeclaration" ||
    node.type === "ExportNamedDeclaration" ||
    node.type === "ExportAllDeclaration"
  ) {
    if (node.importKind === "type" || node.exportKind === "type") return null;
    const source = asAstNode(node.source);
    if (source?.type === "Literal" && typeof source.value === "string") {
      return { reportNode: node, source: source.value };
    }
    return null;
  }
  if (node.type === "ImportExpression") {
    const source = asAstNode(node.source);
    if (source?.type === "Literal" && typeof source.value === "string") {
      return { reportNode: node, source: source.value };
    }
    return null;
  }
  if (node.type === "CallExpression") {
    const callee = asAstNode(node.callee);
    if (callee?.type !== "Identifier" || callee.name !== "require") return null;
    const args = Array.isArray(node.arguments) ? node.arguments : [];
    const first = asAstNode(args[0]);
    if (first?.type === "Literal" && typeof first.value === "string") {
      return { reportNode: node, source: first.value };
    }
  }
  return null;
}

function wranglerHasNodejsCompat(cwd: string): boolean {
  for (const file of WRANGLER_CONFIG_FILES) {
    try {
      const text = readFileSync(join(cwd, file), "utf8");
      if (text.includes("nodejs_compat")) return true;
    } catch {
      // Missing or unreadable config: keep checking the remaining candidates.
    }
  }
  return false;
}

function hasCompatibilityDate(text: string): boolean {
  for (const rawLine of text.split("\n")) {
    const trimmed = rawLine.trimStart();
    if (trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    let line = rawLine;
    const commentIndex = line.indexOf("//");
    if (commentIndex !== -1) line = line.slice(0, commentIndex);
    const hashIndex = line.indexOf("#");
    if (hashIndex !== -1) line = line.slice(0, hashIndex);
    if (
      /(?:["']compatibility_date["']|\bcompatibility_date)\s*[:=]\s*["'][^"']+["']/.test(line)
    ) {
      return true;
    }
  }
  return false;
}

function basename(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  return slash === -1 ? filePath : filePath.slice(slash + 1);
}
