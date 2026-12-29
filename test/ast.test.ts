import { describe, expect, test } from "bun:test";
import { LineIndex } from "../src/ast/line-index.js";
import {
  createFileParser,
  isJsLikePath,
  lineInRanges,
  nodeIntersectsRanges,
  nodeLineSpan,
  parseSource,
  walkAst,
  type AstNode,
} from "../src/ast/parser.js";
import { collectEnvReferences } from "../src/ast/queries.js";

describe("LineIndex", () => {
  test("maps byte offsets to 1-based lines and UTF-16 columns", () => {
    const source = "const a = 1;\nconst b = 2;\n";
    const index = new LineIndex(source);
    expect(index.lineOf(0)).toBe(1);
    expect(index.positionOf(source.indexOf("a"))).toEqual({ line: 1, column: 7 });

    const bIndex = source.indexOf("b = 2");
    expect(bIndex).toBe(19);
    expect(index.positionOf(bIndex)).toEqual({ line: 2, column: 7 });
    expect(index.lineOf(source.length + 100)).toBe(3); // offsets clamp to EOF (after trailing newline)
    expect(index.lineOf(-5)).toBe(1);
  });

  test("treats offsets as UTF-16 code unit indices across multi-byte characters", () => {
    // oxc-parser emits UTF-16 offsets (JS string indices), so an emoji counts as 2 units.
    const source = 'const emoji = "😀"; const k = process.env.X;\n';
    const charOffset = source.indexOf("k = process.env");
    const index = new LineIndex(source);
    expect(index.positionOf(charOffset)).toEqual({ line: 1, column: charOffset + 1 });
    expect(index.lineOf(charOffset)).toBe(1);

    // Second line after a multi-byte first line.
    const twoLines = 'const s = "😀";\nconst y = 2;\n';
    const yChar = twoLines.indexOf("y = 2");
    expect(new LineIndex(twoLines).positionOf(yChar)).toEqual({
      line: 2,
      column: yChar - twoLines.indexOf("const y") + 1,
    });
  });

  test("handles CRLF line endings and lineText trimming", () => {
    const source = "a\r\nb\r\n";
    const index = new LineIndex(source);
    expect(index.lineOf(0)).toBe(1);
    expect(index.lineOf(3)).toBe(2);
    expect(index.positionOf(3)).toEqual({ line: 2, column: 1 });
    expect(index.lineText(1)).toBe("a");
    expect(index.lineText(2)).toBe("b");
    expect(index.lineText(3)).toBe("");
  });
});

describe("parseSource and AST helpers", () => {
  test("parses TypeScript/JSX, exposes comments and walks in source order with parents", () => {
    const source = "// first\nconst x = 1;\n/* block */\nexport const y = x + 1;\n";
    const parsed = parseSource("a.ts", source);
    expect(parsed.errorCount).toBe(0);
    expect(parsed.comments).toHaveLength(2);
    expect(parsed.comments[0]).toMatchObject({ type: "Line", value: " first" });
    expect(parsed.comments[1]).toMatchObject({ type: "Block", value: " block " });

    const seen: Array<{ type: string; name?: string; parentType: string | null }> = [];
    walkAst(parsed.program, (node, parent) => {
      if (node.type === "Identifier") {
        seen.push({
          type: node.type,
          name: node.name as string,
          parentType: parent?.type ?? null,
        });
      }
    });
    // `x` appears twice: declaration id and its use in the initializer of `y`.
    const xs = seen.filter((s) => s.name === "x");
    expect(xs).toHaveLength(2);
    expect(xs[0]!.parentType).toBe("VariableDeclarator");
    expect(xs[1]!.parentType).toBe("BinaryExpression");
    expect(seen.find((s) => s.name === "y")!.parentType).toBe("VariableDeclarator");
    expect(seen.findIndex((s) => s.name === "x")).toBeLessThan(
      seen.findIndex((s) => s.name === "y"),
    );
  });

  test("parses TSX and reports syntax errors without throwing", () => {
    const tsx = "export const C = () => <div>{process.env.TSX_VAR}</div>;\n";
    const parsed = parseSource("comp.tsx", tsx);
    expect(parsed.errorCount).toBe(0);
    const refs = collectEnvReferences(parsed.program);
    expect(refs.map((r) => r.name)).toEqual(["TSX_VAR"]);

    const broken = parseSource("broken.ts", "const = ;\nexport const ok = 1;\n");
    expect(broken.errorCount).toBeGreaterThan(0);
    expect(broken.program.type).toBe("Program");
  });

  test("identifies JS-like paths", () => {
    for (const p of ["a.ts", "a.tsx", "a.mts", "a.cts", "a.js", "a.jsx", "a.mjs", "a.cjs", "A.TS"]) {
      expect(isJsLikePath(p)).toBe(true);
    }
    for (const p of ["a.json", "a.md", ".env.example", "a.css", "a.py"]) {
      expect(isJsLikePath(p)).toBe(false);
    }
  });

  test("createFileParser caches parses and skips non-JS or missing files", () => {
    const contents = new Map<string, string>([
      ["a.ts", "const x = 1;\n"],
      ["b.md", "const x = 1;\n"],
    ]);
    const parseFile = createFileParser(contents);
    const first = parseFile("a.ts");
    expect(first?.program.type).toBe("Program");
    expect(parseFile("a.ts")).toBe(first);
    expect(parseFile("b.md")).toBeUndefined();
    expect(parseFile("missing.ts")).toBeUndefined();
  });

  test("node line spans and added-range intersection", () => {
    const source = "const x = {\n  a: 1,\n  b: 2,\n};\nconst y = 2;\n";
    const parsed = parseSource("a.ts", source);
    const declarators: AstNode[] = [];
    walkAst(parsed.program, (node) => {
      if (node.type === "VariableDeclarator") declarators.push(node);
    });
    expect(declarators).toHaveLength(2);

    const objectDecl = declarators[0]!;
    expect(nodeLineSpan(parsed, objectDecl)).toEqual({ startLine: 1, endLine: 4 });
    expect(nodeIntersectsRanges(parsed, objectDecl, [{ start: 3, end: 3 }])).toBe(true);
    expect(nodeIntersectsRanges(parsed, objectDecl, [{ start: 5, end: 5 }])).toBe(false);

    const yDecl = declarators[1]!;
    expect(nodeLineSpan(parsed, yDecl)).toEqual({ startLine: 5, endLine: 5 });
    expect(nodeIntersectsRanges(parsed, yDecl, [{ start: 4, end: 5 }])).toBe(true);

    expect(lineInRanges(1, [])).toBe(false);
    expect(lineInRanges(2, [{ start: 1, end: 1 }, { start: 3, end: 4 }])).toBe(false);
    expect(lineInRanges(3, [{ start: 1, end: 1 }, { start: 3, end: 4 }])).toBe(true);
  });
});

describe("collectEnvReferences", () => {
  const source = [
    "const a = process.env.FOO;",
    'const b = process.env["BAR"];',
    "const c = process.env[`BAZ`];",
    'const { QUX, REN: renamed, ["STR"]: s, ...rest } = process.env;',
    "const { one } = Bun.env;",
    "const two = Bun.env.TWO;",
    "const three = import.meta.env.VITE_THREE;",
    'const four = import.meta.env["VITE_FOUR"];',
    "const five = process?.env?.FIVE;",
    "const six = (process.env as any).SIX;",
    "const dyn = process.env[`PREFIX_${x}`];",
    "const nope = something.env.NOPE;",
    "let seven; ({ seven } = process.env);",
    'function f({ param = "x" } = process.env) {}',
    "// process.env.COMMENTED",
    'const str = "process.env.STRING";',
    "const eight = process.env?.EIGHT;",
    "",
  ].join("\n");

  test("collects member, computed, template, destructuring and optional-chain references", () => {
    const parsed = parseSource("a.ts", source);
    expect(parsed.errorCount).toBe(0);
    const refs = collectEnvReferences(parsed.program);
    expect(refs.map((r) => r.name)).toEqual([
      "FOO",
      "BAR",
      "BAZ",
      "QUX",
      "REN",
      "STR",
      "one",
      "TWO",
      "VITE_THREE",
      "VITE_FOUR",
      "FIVE",
      "SIX",
      "seven",
      "param",
      "EIGHT",
    ]);

    const byName = new Map(refs.map((r) => [r.name, r]));
    expect(byName.get("FOO")).toMatchObject({ kind: "member", object: "process.env" });
    expect(byName.get("BAR")).toMatchObject({ kind: "computed", object: "process.env" });
    expect(byName.get("BAZ")).toMatchObject({ kind: "computed", object: "process.env" });
    expect(byName.get("QUX")).toMatchObject({ kind: "destructuring", object: "process.env" });
    expect(byName.get("REN")).toMatchObject({ kind: "destructuring" });
    expect(byName.get("STR")).toMatchObject({ kind: "destructuring" });
    expect(byName.get("one")).toMatchObject({ kind: "destructuring", object: "Bun.env" });
    expect(byName.get("TWO")).toMatchObject({ kind: "member", object: "Bun.env" });
    expect(byName.get("VITE_THREE")).toMatchObject({ kind: "member", object: "import.meta.env" });
    expect(byName.get("VITE_FOUR")).toMatchObject({ kind: "computed", object: "import.meta.env" });
    expect(byName.get("FIVE")).toMatchObject({ kind: "member", object: "process.env" });
    expect(byName.get("SIX")).toMatchObject({ kind: "member", object: "process.env" });
    expect(byName.get("EIGHT")).toMatchObject({ kind: "member", object: "process.env" });
  });

  test("reports offsets at the property name token and ignores dynamic/unrelated access", () => {
    const parsed = parseSource("a.ts", source);
    const refs = collectEnvReferences(parsed.program);
    const names = new Set(refs.map((r) => r.name));
    for (const ignored of ["PREFIX_", "NOPE", "COMMENTED", "STRING", "dyn", "str"]) {
      expect(names.has(ignored)).toBe(false);
    }

    const lines = source.split("\n");
    const foo = refs.find((r) => r.name === "FOO")!;
    expect(parsed.lineIndex.positionOf(foo.start)).toEqual({
      line: 1,
      column: lines[0]!.indexOf("FOO") + 1,
    });
    const bar = refs.find((r) => r.name === "BAR")!;
    expect(parsed.lineIndex.positionOf(bar.start)).toEqual({
      line: 2,
      column: lines[1]!.indexOf('"BAR"') + 1,
    });
  });
});
