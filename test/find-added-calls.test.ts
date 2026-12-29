import { describe, expect, test } from "bun:test";
import { createFileParser } from "../src/ast/parser.js";
import { createCallMatcher, findAddedCallsInFiles } from "../src/rules/find-added-calls.js";
import type { PreCommitFile } from "../src/types.js";

function file(path: string, addedRanges = [{ start: 1, end: 999 }]): PreCommitFile {
  return {
    path,
    status: "modified",
    untracked: false,
    addedRanges,
    addedLines: 999,
    deletedLines: 0,
    binary: false,
  };
}

describe("createCallMatcher", () => {
  test("supports exact chains, multiple patterns and * wildcards", () => {
    expect(createCallMatcher("console.log")("console.log")).toBe(true);
    expect(createCallMatcher("console.log")("console.warn")).toBe(false);
    expect(createCallMatcher("console.*")("console.log")).toBe(true);
    expect(createCallMatcher("console.*")("console")).toBe(false);
    expect(createCallMatcher("*.execSync")("cp.execSync")).toBe(true);
    expect(createCallMatcher("*.execSync")("execSync")).toBe(false);
    expect(createCallMatcher(["eval", "Function"])("Function")).toBe(true);
    expect(createCallMatcher(["eval", "Function"])("eval")).toBe(true);
    expect(createCallMatcher(["eval"])("globalThis.eval")).toBe(false);
  });
});

describe("findAddedCallsInFiles", () => {
  test("finds calls and constructor calls on added lines with positions", () => {
    const source = [
      'console.log("a");',
      'console.error("b");',
      'other.log("c");',
      "eval(code);",
      'new Function("x");',
      'const nested = console.log("outer", console.log("inner"));',
      "",
    ].join("\n");
    const contents = new Map([["src/app.ts", source]]);
    const parseFile = createFileParser(contents);

    const consoleHits = findAddedCallsInFiles([file("src/app.ts")], parseFile, "console.*");
    expect(consoleHits.map((hit) => [hit.line, hit.column, hit.callee])).toEqual([
      [1, 1, "console.log"],
      [2, 1, "console.error"],
      [6, 16, "console.log"],
      [6, 37, "console.log"],
    ]);
    expect(consoleHits[0]).toEqual({
      file: "src/app.ts",
      line: 1,
      column: 1,
      endLine: 1,
      callee: "console.log",
      excerpt: 'console.log("a");',
    });

    const evalHits = findAddedCallsInFiles([file("src/app.ts")], parseFile, ["eval", "Function"]);
    expect(evalHits.map((hit) => [hit.line, hit.callee])).toEqual([
      [4, "eval"],
      [5, "Function"],
    ]);
  });

  test("respects added line ranges, skips non-JS/deleted/binary files and ignores comments/strings", () => {
    const source = [
      'console.log("first");',
      '// console.log("comment");',
      'const text = "console.log(1)";',
      'console.log("second");',
      "",
    ].join("\n");
    const contents = new Map([
      ["src/app.ts", source],
      ["src/plain.md", 'console.log("markdown");\n'],
    ]);
    const parseFile = createFileParser(contents);

    const onlySecond = findAddedCallsInFiles(
      [file("src/app.ts", [{ start: 4, end: 4 }])],
      parseFile,
      "console.log",
    );
    expect(onlySecond.map((hit) => [hit.line, hit.excerpt])).toEqual([
      [4, 'console.log("second");'],
    ]);

    expect(
      findAddedCallsInFiles(
        [
          file("src/plain.md"),
          { ...file("src/deleted.ts"), status: "deleted" },
          { ...file("src/binary.ts"), binary: true },
        ],
        parseFile,
        "console.log",
      ),
    ).toEqual([]);

    expect(
      findAddedCallsInFiles([file("src/app.ts")], parseFile, "console.log").map((hit) => hit.line),
    ).toEqual([1, 4]);
  });

  test("handles optional chaining, TS assertions, async calls and multiple patterns without duplicates", () => {
    const source = [
      'console?.warn?.("x");',
      '(console.log as any)("y");',
      "await send();",
      "",
    ].join("\n");
    const parseFile = createFileParser(new Map([["src/app.ts", source]]));

    expect(
      findAddedCallsInFiles([file("src/app.ts")], parseFile, "console.*").map((hit) => [
        hit.line,
        hit.callee,
      ]),
    ).toEqual([
      [1, "console.warn"],
      [2, "console.log"],
    ]);
    expect(
      findAddedCallsInFiles([file("src/app.ts")], parseFile, ["send", "send"]).map((hit) => [
        hit.line,
        hit.callee,
      ]),
    ).toEqual([[3, "send"]]);
  });
});
