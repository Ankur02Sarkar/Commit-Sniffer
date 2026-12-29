import { parseSync, visitorKeys } from "oxc-parser";
import type { LineRange } from "../types.js";
import { LineIndex } from "./line-index.js";

/** Loosely typed AST node so queries can inspect ESTree / TS-ESTree shapes generically. */
export interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

export interface AstComment {
  type: "Line" | "Block";
  value: string;
  start: number;
  end: number;
}

export interface ParsedFile {
  path: string;
  source: string;
  program: AstNode;
  comments: AstComment[];
  lineIndex: LineIndex;
  /** Number of syntax errors reported by the parser (the partial AST is still usable). */
  errorCount: number;
}

export type ParseFile = (path: string) => ParsedFile | undefined;

const JS_LIKE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export function isJsLikePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return JS_LIKE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Parse JS/TS/JSX/TSX source with oxc-parser. UTF-16 offsets stay raw; use LineIndex for positions. */
export function parseSource(filePath: string, source: string): ParsedFile {
  const result = parseSync(filePath, source, { preserveParens: false });
  return {
    path: filePath,
    source,
    program: result.program as unknown as AstNode,
    comments: result.comments.map((comment) => ({
      type: comment.type,
      value: comment.value,
      start: comment.start,
      end: comment.end,
    })),
    lineIndex: new LineIndex(source),
    errorCount: result.errors.length,
  };
}

/** Returns a cached parse function over a map of file contents (keyed by path). */
export function createFileParser(contents: ReadonlyMap<string, string>): ParseFile {
  const cache = new Map<string, ParsedFile | null>();

  return (filePath: string): ParsedFile | undefined => {
    const cached = cache.get(filePath);
    if (cached !== undefined) return cached ?? undefined;
    const source = contents.get(filePath);
    if (source === undefined || !isJsLikePath(filePath)) {
      cache.set(filePath, null);
      return undefined;
    }
    const parsed = parseSource(filePath, source);
    cache.set(filePath, parsed);
    return parsed;
  };
}

/** Narrow an unknown value to an AST node (type/start/end present). */
export function asAstNode(value: unknown): AstNode | null {
  if (value === null || typeof value !== "object") return null;
  const candidate = value as { type?: unknown; start?: unknown; end?: unknown };
  if (typeof candidate.type !== "string") return null;
  if (typeof candidate.start !== "number" || typeof candidate.end !== "number") return null;
  return value as AstNode;
}

const asNode = asAstNode;

/** Direct AST children of a node, in source order. */
export function childNodes(node: AstNode): AstNode[] {
  const keys = visitorKeys[node.type];
  const children: AstNode[] = [];

  if (keys !== undefined) {
    for (const key of keys) {
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          const child = asNode(item);
          if (child !== null) children.push(child);
        }
      } else {
        const child = asNode(value);
        if (child !== null) children.push(child);
      }
    }
    return children;
  }

  // Fallback for node types missing from visitorKeys: reflect over AST-valued fields.
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "range" || key === "loc") {
      continue;
    }
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        const child = asNode(item);
        if (child !== null) children.push(child);
      }
    } else {
      const child = asNode(value);
      if (child !== null) children.push(child);
    }
  }
  return children;
}

export type AstVisitor = (node: AstNode, parent: AstNode | null) => void;

/** Depth-first, source-order traversal with parent tracking. */
export function walkAst(root: AstNode, visit: AstVisitor): void {
  const stack: Array<{ node: AstNode; parent: AstNode | null }> = [{ node: root, parent: null }];
  while (stack.length > 0) {
    const current = stack.pop() as { node: AstNode; parent: AstNode | null };
    visit(current.node, current.parent);
    const children = childNodes(current.node);
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ node: children[i] as AstNode, parent: current.node });
    }
  }
}

/** True when a 1-based line falls inside any of the added ranges. */
export function lineInRanges(line: number, ranges: readonly LineRange[]): boolean {
  for (const range of ranges) {
    if (line >= range.start && line <= range.end) return true;
  }
  return false;
}

/** 1-based inclusive line span touched by an AST node. */
export function nodeLineSpan(
  file: ParsedFile,
  node: { start: number; end: number },
): { startLine: number; endLine: number } {
  const startLine = file.lineIndex.lineOf(node.start);
  const endLine = file.lineIndex.lineOf(Math.max(node.start, node.end - 1));
  return { startLine, endLine };
}

/** True when any line of the node intersects the file's added ranges. */
export function nodeIntersectsRanges(
  file: ParsedFile,
  node: { start: number; end: number },
  ranges: readonly LineRange[],
): boolean {
  const { startLine, endLine } = nodeLineSpan(file, node);
  return ranges.some((range) => range.start <= endLine && range.end >= startLine);
}
