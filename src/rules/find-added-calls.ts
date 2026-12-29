import {
  nodeIntersectsRanges,
  nodeLineSpan,
  walkAst,
  type ParseFile,
} from "../ast/parser.js";
import { memberChain, unwrapExpression } from "../ast/queries.js";
import type { PreCommitFile } from "../types.js";
import type { AddedCallHit } from "./types.js";

/** Compile one or more callee patterns (exact chains or `*` globs) into a matcher. */
export function createCallMatcher(pattern: string | readonly string[]): (callee: string) => boolean {
  const patterns = typeof pattern === "string" ? [pattern] : pattern;
  const regexes = patterns.map(calleePatternToRegExp);
  return (callee) => regexes.some((regex) => regex.test(callee));
}

function calleePatternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/**
 * Find calls/constructor calls in JS-like pre-commit files whose callee chain matches
 * the requested pattern(s) and whose node intersects an added line range.
 */
export function findAddedCallsInFiles(
  files: readonly PreCommitFile[],
  parseFile: ParseFile,
  pattern: string | readonly string[],
): AddedCallHit[] {
  const matchesChain = createCallMatcher(pattern);
  const hits: AddedCallHit[] = [];
  const seen = new Set<string>();

  for (const file of files) {
    if (file.binary || file.status === "deleted" || file.addedRanges.length === 0) continue;
    const parsed = parseFile(file.path);
    if (parsed === undefined) continue;

    walkAst(parsed.program, (node) => {
      if (node.type !== "CallExpression" && node.type !== "NewExpression") return;
      const callee = unwrapExpression(node.callee);
      const chain = callee === null ? null : memberChain(callee);
      if (chain === null || !matchesChain(chain)) return;
      if (!nodeIntersectsRanges(parsed, node, file.addedRanges)) return;

      const key = `${file.path}\0${node.start}`;
      if (seen.has(key)) return;
      seen.add(key);

      const position = parsed.lineIndex.positionOf(node.start);
      const span = nodeLineSpan(parsed, node);
      hits.push({
        file: file.path,
        line: position.line,
        column: position.column,
        endLine: span.endLine,
        callee: chain,
        excerpt: parsed.lineIndex.lineText(position.line).trim(),
      });
    });
  }

  hits.sort(compareHits);
  return hits;
}

function compareHits(a: AddedCallHit, b: AddedCallHit): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.line !== b.line) return a.line - b.line;
  if (a.column !== b.column) return a.column - b.column;
  if (a.callee !== b.callee) return a.callee < b.callee ? -1 : 1;
  return 0;
}
