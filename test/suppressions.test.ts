import { describe, expect, test } from "bun:test";
import { parseSource } from "../src/ast/parser.js";
import {
  extractSuppressions,
  suppressionMatches,
  type SuppressionDirective,
} from "../src/ast/suppressions.js";

function directivesIn(code: string): SuppressionDirective[] {
  return extractSuppressions(parseSource("a.ts", code));
}

describe("extractSuppressions", () => {
  test("parses line comment directive with rule id and reason", () => {
    const directives = directivesIn(
      [
        "// commit-sniffer-ignore-next-line security/unsafe-sink -- sanitized via DOMPurify above",
        "const x = 1;",
      ].join("\n"),
    );
    expect(directives).toEqual([
      {
        line: 1,
        targetLine: 2,
        rules: ["security/unsafe-sink"],
        reason: "sanitized via DOMPurify above",
      },
    ]);
  });

  test("supports bare directives, multiple rules and wildcards", () => {
    const directives = directivesIn(
      [
        "// commit-sniffer-ignore-next-line",
        "x;",
        "// commit-sniffer-ignore-next-line env/undeclared-var, scope/blast-radius -- both",
        "x;",
        "// commit-sniffer-ignore-next-line env/* scope/* -- categories",
        "x;",
        "// commit-sniffer-ignore-next-line * -- everything",
        "x;",
      ].join("\n"),
    );
    expect(directives).toEqual([
      { line: 1, targetLine: 2, rules: [], reason: null },
      {
        line: 3,
        targetLine: 4,
        rules: ["env/undeclared-var", "scope/blast-radius"],
        reason: "both",
      },
      { line: 5, targetLine: 6, rules: ["env/*", "scope/*"], reason: "categories" },
      { line: 7, targetLine: 8, rules: ["*"], reason: "everything" },
    ]);
  });

  test("supports single-line and multi-line block comments", () => {
    const directives = directivesIn(
      [
        "/* commit-sniffer-ignore-next-line security/unsafe-sink -- ok */",
        "x;",
        "/*",
        " * commit-sniffer-ignore-next-line env/undeclared-var -- block reason",
        " */",
        "y;",
      ].join("\n"),
    );
    expect(directives).toEqual([
      { line: 1, targetLine: 2, rules: ["security/unsafe-sink"], reason: "ok" },
      { line: 4, targetLine: 6, rules: ["env/undeclared-var"], reason: "block reason" },
    ]);
  });

  test("treats an empty reason after -- as missing and ignores malformed directives", () => {
    const directives = directivesIn(
      [
        "// commit-sniffer-ignore-next-line-extra security/unsafe-sink",
        "x;",
        "// commit-sniffer-ignore-next-line env/undeclared-var --",
        "y;",
        "// just a comment about commit-sniffer-ignore-next-line",
        "z;",
        "// commit-sniffer-ignore-next-line env/undeclared-var -- reason -- with dashes",
        "w;",
      ].join("\n"),
    );
    expect(directives).toEqual([
      { line: 3, targetLine: 4, rules: ["env/undeclared-var"], reason: null },
      {
        line: 7,
        targetLine: 8,
        rules: ["env/undeclared-var"],
        reason: "reason -- with dashes",
      },
    ]);
  });

  test("supports a trailing directive comment whose next line is the target", () => {
    const directives = directivesIn(
      ["const a = 1; // commit-sniffer-ignore-next-line env/undeclared-var -- next", "const b = process.env.X;"].join(
        "\n",
      ),
    );
    expect(directives).toEqual([
      { line: 1, targetLine: 2, rules: ["env/undeclared-var"], reason: "next" },
    ]);
  });
});

describe("suppressionMatches", () => {
  const make = (rules: string[]): SuppressionDirective => ({
    line: 1,
    targetLine: 2,
    rules,
    reason: "r",
  });

  test("matches by exact id, bare wildcard and category wildcard", () => {
    expect(suppressionMatches(make([]), "anything/rule")).toBe(true);
    expect(suppressionMatches(make(["*"]), "security/unsafe-sink")).toBe(true);
    expect(suppressionMatches(make(["security/unsafe-sink"]), "security/unsafe-sink")).toBe(true);
    expect(suppressionMatches(make(["security/unsafe-sink"]), "env/undeclared-var")).toBe(false);
    expect(suppressionMatches(make(["security/*"]), "security/unsafe-sink")).toBe(true);
    expect(suppressionMatches(make(["security/*"]), "security/hardcoded-secret")).toBe(true);
    expect(suppressionMatches(make(["security/*"]), "env/undeclared-var")).toBe(false);
    expect(suppressionMatches(make(["security/*"]), "security")).toBe(false);
  });
});
