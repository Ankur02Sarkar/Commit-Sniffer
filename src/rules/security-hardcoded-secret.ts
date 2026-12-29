import { LineIndex } from "../ast/line-index.js";
import {
  asAstNode,
  isJsLikePath,
  nodeIntersectsRanges,
  nodeLineSpan,
  walkAst,
  type AstNode,
  type ParsedFile,
} from "../ast/parser.js";
import { propertyKeyName, staticStringValue, unwrapExpression } from "../ast/queries.js";
import {
  detectConfigFileKind,
  extractConfigValues,
  type ConfigFileKind,
} from "../context/config-values.js";
import {
  entropySecretEntropy,
  findProviderMatches,
  isFixturePath,
  isSensitiveIdentifier,
} from "../context/secrets.js";
import { isTestFilePath } from "../context/test-files.js";
import type { PreCommitFile, RuleFinding } from "../types.js";
import type { RuleContext, RuleDefinition } from "./types.js";

const PROVIDER_SUGGESTION =
  "Remove the secret from the repository, rotate the exposed credential, and load it from an environment variable or secret manager.";
const ENTROPY_SUGGESTION =
  "Move hardcoded secrets to environment variables or a secret manager; suppress with a reason if this is a vetted non-secret.";

const DOCS = `Detects secrets introduced by the pre-commit in string literals and config
values, using two stages:

Known provider signatures:
  • AWS access key IDs (AKIA..., ASIA..., ...)
  • GitHub tokens (ghp_..., github_pat_...)
  • Stripe live secret keys (sk_live_..., rk_live_...) and webhook secrets
    (whsec_...)
  • Anthropic (sk-ant-...) and OpenAI (sk-proj-..., sk-...) API keys
  • Slack tokens (xoxb-...) and webhook URLs (https://hooks.slack.com/...)
  • PEM private key headers (-----BEGIN ... PRIVATE KEY-----)

High-entropy secrets:
  Long random-looking string literals (at least 20 characters, token-shaped
  with letters and digits, Shannon entropy at least 3.5) assigned to sensitive
  identifiers or config keys containing secret, token, apiKey, password,
  privateKey (or passwd).
  Ignores UUIDs, placeholder values (example, dummy, xxx, your_key_here, ...),
  test files (entropy stage) and test fixture directories (all checks).

Supported inputs:
  • JS/TS string literals and static template literals used as variable
    declarations, assignments, object/class properties, default parameters and
    JSX attributes
  • Config values in .env* files, JSON, YAML, TOML, INI/properties/conf,
    shell scripts, Dockerfiles and PEM/key files

Findings redact the secret value in their excerpt.

Remediation:
  Remove the secret from the repository, rotate the exposed credential, and
  load it from an environment variable or secret manager.

Suppress a vetted non-secret with:
  // commit-sniffer-ignore-next-line security/hardcoded-secret -- vetted non-secret`;

export const securityHardcodedSecretRule: RuleDefinition = {
  id: "security/hardcoded-secret",
  category: "Security",
  defaultSeverity: "error",
  summary: "Hardcoded provider tokens, high-entropy secrets and private keys in added lines",
  docs: DOCS,
  check(ctx) {
    const findings: RuleFinding[] = [];

    for (const file of ctx.files) {
      if (file.binary || file.status === "deleted" || file.addedRanges.length === 0) continue;
      if (isFixturePath(file.path)) continue;

      if (isJsLikePath(file.path)) {
        const parsed = ctx.parseFile(file.path);
        if (parsed === undefined) continue;
        scanJsFile(ctx, file, parsed, findings);
        continue;
      }

      const kind = detectConfigFileKind(file.path);
      if (kind === null) continue;
      const text = ctx.readFile(file.path);
      if (text === undefined) continue;
      scanConfigFile(ctx, file, text, kind, findings);
    }

    return findings;
  },
};

interface CandidateValue {
  node: AstNode;
  value: string;
}

function staticStringLiteral(value: unknown): CandidateValue | null {
  let node = unwrapExpression(value);
  if (node !== null && node.type === "JSXExpressionContainer") {
    node = unwrapExpression(node.expression);
  }
  if (node === null) return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return { node, value: node.value };
  }
  if (node.type === "TemplateLiteral") {
    const staticValue = staticStringValue(node);
    if (staticValue !== null) return { node, value: staticValue };
  }
  return null;
}

function redactRange(lineText: string, start: number, end: number): string {
  const safeStart = Math.max(0, Math.min(start, lineText.length));
  const safeEnd = Math.max(safeStart, Math.min(end, lineText.length));
  return (lineText.slice(0, safeStart) + "[REDACTED]" + lineText.slice(safeEnd)).trim();
}

function redactedNodeExcerpt(parsed: ParsedFile, node: AstNode): string {
  const position = parsed.lineIndex.positionOf(node.start);
  const lineText = parsed.lineIndex.lineText(position.line);
  const lineStart = node.start - (position.column - 1);
  const relStart = Math.max(0, node.start - lineStart);
  const relEnd = Math.min(lineText.length, Math.max(relStart, node.end - lineStart));
  return redactRange(lineText, relStart, relEnd);
}

function identifierName(node: unknown): string | null {
  const target = asAstNode(node);
  if (target?.type === "Identifier" && typeof target.name === "string") return target.name;
  return null;
}

function assignmentTargetName(node: unknown): string | null {
  const target = unwrapExpression(node);
  if (target === null) return null;
  if (target.type === "Identifier" && typeof target.name === "string") return target.name;
  if (target.type === "MemberExpression") {
    return propertyKeyName(asAstNode(target.property), target.computed === true);
  }
  return null;
}

function jsxAttributeName(node: unknown): string | null {
  const name = asAstNode(node);
  if (name?.type === "JSXIdentifier" && typeof name.name === "string") return name.name;
  if (name?.type === "JSXNamespacedName") {
    const namespace = asAstNode(name.namespace);
    const local = asAstNode(name.name);
    if (
      namespace?.type === "JSXIdentifier" &&
      local?.type === "JSXIdentifier" &&
      typeof namespace.name === "string" &&
      typeof local.name === "string"
    ) {
      return `${namespace.name}:${local.name}`;
    }
  }
  return null;
}

function isModuleSpecifier(node: AstNode, parent: AstNode | null): boolean {
  if (parent === null) return false;
  if (
    (parent.type === "ImportDeclaration" ||
      parent.type === "ExportNamedDeclaration" ||
      parent.type === "ExportAllDeclaration" ||
      parent.type === "ImportExpression") &&
    parent.source === node
  ) {
    return true;
  }
  return false;
}

function scanJsFile(
  ctx: RuleContext,
  file: PreCommitFile,
  parsed: ParsedFile,
  findings: RuleFinding[],
): void {
  const entropyAllowed = !isTestFilePath(file.path, ctx.config.scope.testPatterns);
  const covered = new Set<number>();
  const providerLines = new Set<number>();

  const reportProvider = (valueNode: AstNode, value: string): boolean => {
    const matches = findProviderMatches(value);
    if (matches.length === 0) return false;
    if (!nodeIntersectsRanges(parsed, valueNode, file.addedRanges)) return false;
    const position = parsed.lineIndex.positionOf(valueNode.start);
    const span = nodeLineSpan(parsed, valueNode);
    const excerpt = redactedNodeExcerpt(parsed, valueNode);
    providerLines.add(position.line);
    for (const { signature } of matches) {
      findings.push({
        file: file.path,
        line: position.line,
        column: position.column,
        endLine: span.endLine,
        message: `Hardcoded ${signature.label} detected`,
        suggestion: PROVIDER_SUGGESTION,
        excerpt,
      });
    }
    return true;
  };

  const checkValue = (
    valueNode: AstNode,
    value: string,
    identifier: string | null,
  ): void => {
    covered.add(valueNode.start);
    if (!nodeIntersectsRanges(parsed, valueNode, file.addedRanges)) return;
    if (reportProvider(valueNode, value)) return;
    if (identifier === null || !entropyAllowed) return;
    if (!isSensitiveIdentifier(identifier)) return;
    if (entropySecretEntropy(value) === null) return;

    const position = parsed.lineIndex.positionOf(valueNode.start);
    const span = nodeLineSpan(parsed, valueNode);
    findings.push({
      file: file.path,
      line: position.line,
      column: position.column,
      endLine: span.endLine,
      message: `High-entropy string literal assigned to \`${identifier}\``,
      suggestion: ENTROPY_SUGGESTION,
      excerpt: redactedNodeExcerpt(parsed, valueNode),
    });
  };

  walkAst(parsed.program, (node) => {
    switch (node.type) {
      case "VariableDeclarator": {
        const name = identifierName(node.id);
        if (name === null) break;
        const candidate = staticStringLiteral(node.init);
        if (candidate !== null) checkValue(candidate.node, candidate.value, name);
        break;
      }
      case "AssignmentExpression": {
        const name = assignmentTargetName(node.left);
        if (name === null) break;
        const candidate = staticStringLiteral(node.right);
        if (candidate !== null) checkValue(candidate.node, candidate.value, name);
        break;
      }
      case "Property": {
        const key = propertyKeyName(asAstNode(node.key), node.computed === true);
        if (key === null) break;
        const candidate = staticStringLiteral(node.value);
        if (candidate !== null) checkValue(candidate.node, candidate.value, key);
        break;
      }
      case "PropertyDefinition": {
        const key = propertyKeyName(asAstNode(node.key), node.computed === true);
        if (key === null) break;
        const candidate = staticStringLiteral(node.value);
        if (candidate !== null) checkValue(candidate.node, candidate.value, key);
        break;
      }
      case "AssignmentPattern": {
        const name = identifierName(node.left);
        if (name === null) break;
        const candidate = staticStringLiteral(node.right);
        if (candidate !== null) checkValue(candidate.node, candidate.value, name);
        break;
      }
      case "JSXAttribute": {
        const name = jsxAttributeName(node.name);
        if (name === null) break;
        const candidate = staticStringLiteral(node.value);
        if (candidate !== null) checkValue(candidate.node, candidate.value, name);
        break;
      }
    }
  });

  // Provider signatures anywhere else in added lines of JS/TS files (e.g. comments,
  // template expressions, or interpolated templates).
  walkAst(parsed.program, (node, parent) => {
    let candidate: CandidateValue | null = null;
    if (node.type === "Literal" && typeof node.value === "string") {
      candidate = { node, value: node.value };
    } else if (node.type === "TemplateLiteral") {
      const value = staticStringValue(node);
      if (value !== null) candidate = { node, value };
    }
    if (candidate === null) return;
    if (covered.has(candidate.node.start)) return;
    if (isModuleSpecifier(candidate.node, parent)) return;
    if (!nodeIntersectsRanges(parsed, candidate.node, file.addedRanges)) return;
    const matches = findProviderMatches(candidate.value);
    if (matches.length === 0) return;

    const position = parsed.lineIndex.positionOf(candidate.node.start);
    const span = nodeLineSpan(parsed, candidate.node);
    const excerpt = redactedNodeExcerpt(parsed, candidate.node);
    providerLines.add(position.line);
    for (const { signature } of matches) {
      findings.push({
        file: file.path,
        line: position.line,
        column: position.column,
        endLine: span.endLine,
        message: `Hardcoded ${signature.label} detected`,
        suggestion: PROVIDER_SUGGESTION,
        excerpt,
      });
    }
  });

  for (const range of file.addedRanges) {
    for (let line = range.start; line <= range.end; line++) {
      if (providerLines.has(line)) continue;
      const lineText = parsed.lineIndex.lineText(line);
      if (lineText === "") continue;
      const matches = findProviderMatches(lineText);
      if (matches.length === 0) continue;
      providerLines.add(line);
      for (const { signature, index, match } of matches) {
        findings.push({
          file: file.path,
          line,
          column: index + 1,
          endLine: line,
          message: `Hardcoded ${signature.label} detected`,
          suggestion: PROVIDER_SUGGESTION,
          excerpt: redactRange(lineText, index, index + match.length),
        });
      }
    }
  }
}

function scanConfigFile(
  ctx: RuleContext,
  file: PreCommitFile,
  text: string,
  kind: ConfigFileKind,
  findings: RuleFinding[],
): void {
  const lineIndex = new LineIndex(text);
  const entropyAllowed = !isTestFilePath(file.path, ctx.config.scope.testPatterns);

  for (const range of file.addedRanges) {
    for (let line = range.start; line <= range.end; line++) {
      const lineText = lineIndex.lineText(line);
      if (lineText === "") continue;
      const entries = extractConfigValues(kind, lineText);
      for (const entry of entries) {
        const matches = findProviderMatches(entry.value);
        if (matches.length > 0) {
          for (const { signature } of matches) {
            findings.push({
              file: file.path,
              line,
              column: entry.start + 1,
              endLine: line,
              message: `Hardcoded ${signature.label} detected`,
              suggestion: PROVIDER_SUGGESTION,
              excerpt: redactRange(lineText, entry.start, entry.end),
            });
          }
          continue;
        }
        if (!entropyAllowed || entry.key === null) continue;
        if (!isSensitiveIdentifier(entry.key)) continue;
        if (entropySecretEntropy(entry.value) === null) continue;

        findings.push({
          file: file.path,
          line,
          column: entry.start + 1,
          endLine: line,
          message: `High-entropy string literal assigned to \`${entry.key}\``,
          suggestion: ENTROPY_SUGGESTION,
          excerpt: redactRange(lineText, entry.start, entry.end),
        });
      }
    }
  }
}
