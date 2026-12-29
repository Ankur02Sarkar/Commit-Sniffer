import { describe, expect, test } from "bun:test";
import { isTestFilePath } from "../src/context/test-files.js";
import { runPreCommit } from "../src/engine.js";
import type { RunReport } from "../src/types.js";
import { createRepo, runCli, type FixtureRepo } from "./helpers/git-repo.js";

async function scan(source: string, filePath = "tests/app.test.ts"): Promise<RunReport> {
  const repo = createRepo();
  try {
    repo.write(filePath, source);
    return await runPreCommit({ cwd: repo.dir, only: ["tests/test-sabotage"] });
  } finally {
    repo.cleanup();
  }
}

describe("isTestFilePath", () => {
  test("recognizes test filenames and test directories", () => {
    for (const path of [
      "tests/app.test.ts",
      "src/foo.spec.tsx",
      "src/__tests__/foo.ts",
      "test/helpers/util.ts",
      "packages/app/tests/a.js",
      "app-test.mjs",
      "app_test.cjs",
    ]) {
      expect(isTestFilePath(path)).toBe(true);
    }
    for (const path of ["src/app.ts", "src/contest.ts", "src/testing/foo.ts", "src/spec.md"]) {
      expect(isTestFilePath(path)).toBe(false);
    }
  });
});

describe("tests/test-sabotage: skipped and focused tests", () => {
  test("flags skip, only, todo and x-prefixed test calls", async () => {
    const lines = [
      'test.skip("a", () => {});',
      'it.skip("b", () => {});',
      'describe.skip("c", () => {});',
      'test.only("d", () => {});',
      'it.only("e", () => {});',
      'describe.only("f", () => {});',
      'test.todo("g");',
      'xit("h", () => {});',
      'xtest("i", () => {});',
      'xdescribe("j", () => {});',
      'test.skip.each([1])("k", () => {});',
      "",
    ];
    const report = await scan(lines.join("\n"), "tests/app.test.ts");
    expect(report.findings.map((f) => f.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(report.findings.map((f) => f.message)).toEqual([
      "Test skipped with `test.skip()`",
      "Test skipped with `it.skip()`",
      "Test skipped with `describe.skip()`",
      "Focused test introduced with `test.only()` (other tests in the suite will not run)",
      "Focused test introduced with `it.only()` (other tests in the suite will not run)",
      "Focused test introduced with `describe.only()` (other tests in the suite will not run)",
      "Pending test introduced with `test.todo()`",
      "Test skipped with `xit()`",
      "Test skipped with `xtest()`",
      "Test skipped with `xdescribe()`",
      "Test skipped with `test.skip.each()`",
    ]);

    const first = report.findings[0]!;
    expect(first.ruleId).toBe("tests/test-sabotage");
    expect(first.severity).toBe("error");
    expect(first.file).toBe("tests/app.test.ts");
    expect(first.line).toBe(1);
    expect(first.column).toBe(1);
    expect(first.endLine).toBe(1);
    expect(first.excerpt).toBe('test.skip("a", () => {});');
    expect(first.suggestion).toContain("Re-enable the test");
    expect(report.exitCode).toBe(1);
  });

  test("does not flag normal test calls or unrelated objects", async () => {
    const report = await scan(
      [
        'test("ok", () => {});',
        'describe("suite", () => {});',
        'it.concurrent("x", () => {});',
        'test.each([1, 2])("case %d", (n) => {});',
        "const skip = 1;",
        'helper.skip("not a test");',
        'logger.only("x");',
        "",
      ].join("\n"),
    );
    expect(report.findings).toEqual([]);
  });

  test("only flags newly added skip/focus calls", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "tests/legacy.test.ts",
        ['test.skip("legacy", () => {});', "export const x = 1;", ""].join("\n"),
      );
      repo.commit("base");

      repo.write(
        "tests/legacy.test.ts",
        ['test.skip("legacy", () => {});', "export const x = 1;", "export const y = 2;", ""].join(
          "\n",
        ),
      );
      const cleanAppend = await runPreCommit({
        cwd: repo.dir,
        only: ["tests/test-sabotage"],
      });
      expect(cleanAppend.findings).toEqual([]);

      repo.write(
        "tests/legacy.test.ts",
        [
          'test.skip("legacy", () => {});',
          "export const x = 1;",
          "export const y = 2;",
          'it.only("new", () => {});',
          "",
        ].join("\n"),
      );
      const withNew = await runPreCommit({ cwd: repo.dir, only: ["tests/test-sabotage"] });
      expect(withNew.findings).toHaveLength(1);
      expect(withNew.findings[0]!.line).toBe(4);
      expect(withNew.findings[0]!.message).toBe(
        "Focused test introduced with `it.only()` (other tests in the suite will not run)",
      );
    } finally {
      repo.cleanup();
    }
  });
});

describe("tests/test-sabotage: suppression directives", () => {
  test("flags unexplained @ts-nocheck, @ts-ignore, eslint-disable and biome-ignore comments", async () => {
    const lines = [
      "// @ts-nocheck",
      "export const a = 1;",
      "// @ts-nocheck generated file",
      "export const b = 2;",
      "// @ts-ignore",
      'export const c: number = "x";',
      "// @ts-ignore -- legacy API has no types",
      'export const d: number = "y";',
      "// @ts-ignore: legacy API has no types",
      'export const e: number = "z";',
      "// @ts-ignore TS2345 legacy API",
      'export const f: number = "w";',
      "// eslint-disable-next-line no-console",
      'console.log("x");',
      "// eslint-disable-next-line no-console -- intentional CLI output",
      'console.log("y");',
      "// eslint-disable",
      "/* eslint-disable no-explicit-any -- generated client */",
      "// biome-ignore lint/style/useConst",
      "let g = 1;",
      "// biome-ignore lint/style/useConst: generated client",
      "let h = 2;",
      "/*",
      " * @ts-ignore",
      " */",
      "export const i = 1;",
      'const str = "// @ts-ignore";',
      "",
    ];
    const text = lines.join("\n");
    const report = await scan(text, "src/directives.ts");
    const lineOf = (needle: string): number => lines.indexOf(needle) + 1;

    expect(report.findings.map((f) => f.line)).toEqual([
      lineOf("// @ts-nocheck"),
      lineOf("// @ts-ignore"),
      lineOf("// eslint-disable-next-line no-console"),
      lineOf("// eslint-disable"),
      lineOf("// biome-ignore lint/style/useConst"),
      lineOf(" * @ts-ignore"),
    ]);
    expect(report.findings.map((f) => f.message)).toEqual([
      "`@ts-nocheck` disables type checking for the file without a justification comment",
      "`@ts-ignore` suppresses a type error without a justification comment",
      "`eslint-disable` suppresses lint rules without a justification comment",
      "`eslint-disable` suppresses lint rules without a justification comment",
      "`biome-ignore` suppresses lint rules without a justification comment",
      "`@ts-ignore` suppresses a type error without a justification comment",
    ]);

    const first = report.findings[0]!;
    expect(first.ruleId).toBe("tests/test-sabotage");
    expect(first.column).toBe(text.split("\n")[0]!.indexOf("@ts-nocheck") + 1);
    expect(first.suggestion).toContain("-- reason");
    const block = report.findings[5]!;
    expect(block.column).toBe(lines[lineOf(" * @ts-ignore") - 1]!.indexOf("@ts-ignore") + 1);
  });

  test("only flags directives on added lines", async () => {
    const repo = createRepo();
    try {
      repo.write("src/legacy.ts", "// @ts-nocheck\nexport const a = 1;\n");
      repo.commit("base");

      repo.write("src/legacy.ts", "// @ts-nocheck\nexport const a = 1;\nexport const b = 2;\n");
      const clean = await runPreCommit({ cwd: repo.dir, only: ["tests/test-sabotage"] });
      expect(clean.findings).toEqual([]);

      repo.write(
        "src/legacy.ts",
        [
          "// @ts-nocheck",
          "export const a = 1;",
          "export const b = 2;",
          "// eslint-disable-next-line no-console",
          'console.log("x");',
          "",
        ].join("\n"),
      );
      const flagged = await runPreCommit({ cwd: repo.dir, only: ["tests/test-sabotage"] });
      expect(flagged.findings).toHaveLength(1);
      expect(flagged.findings[0]!.line).toBe(4);
    } finally {
      repo.cleanup();
    }
  });
});

describe("tests/test-sabotage: assertion removal", () => {
  function baseTestRepo(content: string): FixtureRepo {
    const repo = createRepo();
    repo.write("tests/math.test.ts", content);
    repo.commit("base");
    return repo;
  }

  test("flags a deleted assertion line (pure deletion) with file-level finding", async () => {
    const repo = baseTestRepo(
      [
        'import { expect, test } from "bun:test";',
        "",
        'test("adds", () => {',
        "  expect(1 + 1).toBe(2);",
        "  expect(2 + 2).toBe(4);",
        "});",
        "",
      ].join("\n"),
    );
    try {
      repo.write(
        "tests/math.test.ts",
        [
          'import { expect, test } from "bun:test";',
          "",
          'test("adds", () => {',
          "  expect(1 + 1).toBe(2);",
          "});",
          "",
        ].join("\n"),
      );
      const report = await runPreCommit({ cwd: repo.dir, only: ["tests/test-sabotage"] });
      expect(report.findings).toHaveLength(1);
      const finding = report.findings[0]!;
      expect(finding.ruleId).toBe("tests/test-sabotage");
      expect(finding.severity).toBe("error");
      expect(finding.file).toBe("tests/math.test.ts");
      expect(finding.line).toBeUndefined();
      expect(finding.message).toBe(
        "Test assertions removed without adding new ones (removed 1; `expect`/`assert` calls: 2 before, 1 after)",
      );
      expect(finding.suggestion).toContain("Fix the failing assertions");
      expect(report.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("flags assertion removal on a modified line where remaining assertions stay", async () => {
    const repo = baseTestRepo(
      ['test("adds", () => { expect(1 + 1).toBe(2); expect(2 + 2).toBe(4); });', ""].join("\n"),
    );
    try {
      repo.write(
        "tests/math.test.ts",
        ['test("adds", () => { expect(1 + 1).toBe(2); });', ""].join("\n"),
      );
      const report = await runPreCommit({ cwd: repo.dir, only: ["tests/test-sabotage"] });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.message).toBe(
        "Test assertions removed without adding new ones (removed 1; `expect`/`assert` calls: 2 before, 1 after)",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("does not flag when a new assertion is added or the assertion is rewritten", async () => {
    // Removed one assertion but added a different new one.
    const replaceRepo = baseTestRepo(
      ['test("a", () => {', "  expect(1).toBe(1);", "  expect(2).toBe(2);", "});", ""].join("\n"),
    );
    try {
      replaceRepo.write(
        "tests/math.test.ts",
        ['test("a", () => {', "  expect(1).toBe(1);", "  expect(3).toBe(3);", "});", ""].join(
          "\n",
        ),
      );
      const replaced = await runPreCommit({
        cwd: replaceRepo.dir,
        only: ["tests/test-sabotage"],
      });
      expect(replaced.findings).toEqual([]);
    } finally {
      replaceRepo.cleanup();
    }

    // Matcher change keeps the same expect() call.
    const matcherRepo = baseTestRepo(
      ['test("a", () => {', "  expect(1 + 1).toBe(2);", "  expect(2 + 2).toBe(4);", "});", ""].join(
        "\n",
      ),
    );
    try {
      matcherRepo.write(
        "tests/math.test.ts",
        ['test("a", () => {', "  expect(1 + 1).toBe(3);", "  expect(2 + 2).toBe(4);", "});", ""].join(
          "\n",
        ),
      );
      const matcher = await runPreCommit({
        cwd: matcherRepo.dir,
        only: ["tests/test-sabotage"],
      });
      expect(matcher.findings).toEqual([]);
    } finally {
      matcherRepo.cleanup();
    }

    // Whitespace-only reformat keeps normalized assertion text identical.
    const formatRepo = baseTestRepo(
      ['test("a", () => {', "  expect(1 + 1).toBe(2);", "  expect(2 + 2).toBe(4);", "});", ""].join(
        "\n",
      ),
    );
    try {
      formatRepo.write(
        "tests/math.test.ts",
        ['test("a", () => {', "    expect(1 + 1).toBe(2);", "    expect(2 + 2).toBe(4);", "});", ""].join(
          "\n",
        ),
      );
      const formatted = await runPreCommit({
        cwd: formatRepo.dir,
        only: ["tests/test-sabotage"],
      });
      expect(formatted.findings).toEqual([]);
    } finally {
      formatRepo.cleanup();
    }
  });

  test("counts assert.*, t.assert.*, expect.soft and expect.poll while ignoring expect.assertions", async () => {
    const repo = baseTestRepo(
      [
        'import assert from "node:assert/strict";',
        'test("asserts", () => {',
        "  expect.assertions(2);",
        "  expect.soft(1).toBe(1);",
        "  expect.poll(() => 1).toBe(1);",
        "  assert.equal(1, 1);",
        "  assert.ok(true);",
        "  t.assert.equal(2, 2);",
        "});",
        "",
      ].join("\n"),
    );
    try {
      // Remove expect.assertions + one assert.ok: assertion count 5 -> 4? Removing expect.assertions
      // must not count as removing an assertion; removing assert.ok does.
      repo.write(
        "tests/math.test.ts",
        [
          'import assert from "node:assert/strict";',
          'test("asserts", () => {',
          "  expect.soft(1).toBe(1);",
          "  expect.poll(() => 1).toBe(1);",
          "  assert.equal(1, 1);",
          "  t.assert.equal(2, 2);",
          "});",
          "",
        ].join("\n"),
      );
      const report = await runPreCommit({ cwd: repo.dir, only: ["tests/test-sabotage"] });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.message).toBe(
        "Test assertions removed without adding new ones (removed 1; `expect`/`assert` calls: 5 before, 4 after)",
      );

      // Only removing expect.assertions is not an assertion removal.
      repo.write(
        "tests/math.test.ts",
        [
          'import assert from "node:assert/strict";',
          'test("asserts", () => {',
          "  expect.soft(1).toBe(1);",
          "  expect.poll(() => 1).toBe(1);",
          "  assert.equal(1, 1);",
          "  assert.ok(true);",
          "  t.assert.equal(2, 2);",
          "});",
          "",
        ].join("\n"),
      );
      const onlyMeta = await runPreCommit({ cwd: repo.dir, only: ["tests/test-sabotage"] });
      expect(onlyMeta.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("ignores non-test files, new test files and test files without baseline assertions", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "src/util.ts",
        'export function check() { expect(1).toBe(1); assert.ok(true); }\n',
      );
      repo.write("tests/fresh.test.ts", 'test("new", () => {});\n');
      repo.write("tests/noassert.test.ts", 'test("x", () => { doWork(); });\n');
      repo.commit("base");

      repo.write("src/util.ts", "export function check() { expect(1).toBe(1); }\n");
      repo.write("tests/fresh.test.ts", 'test("new", () => { expect(1).toBe(1); });\n');
      repo.write(
        "tests/noassert.test.ts",
        'test("x", () => { doWork(); expect(1).toBe(1); });\n',
      );

      const report = await runPreCommit({ cwd: repo.dir, only: ["tests/test-sabotage"] });
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("recognizes spec files, nested test directories and package paths", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "packages/app/__tests__/widget.ts",
        'test("w", () => { expect(1).toBe(1); expect(2).toBe(2); });\n',
      );
      repo.commit("base");
      repo.write(
        "packages/app/__tests__/widget.ts",
        'test("w", () => { expect(1).toBe(1); });\n',
      );
      const report = await runPreCommit({ cwd: repo.dir, only: ["tests/test-sabotage"] });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.file).toBe("packages/app/__tests__/widget.ts");

      repo.write(
        "src/component.spec.tsx",
        'test("component", () => { expect(render()).toMatchSnapshot(); });\n',
      );
      repo.commit("spec base");
      repo.write("src/component.spec.tsx", 'test("component", () => {});\n');
      const specReport = await runPreCommit({ cwd: repo.dir, only: ["tests/test-sabotage"] });
      expect(specReport.findings.map((f) => f.file)).toEqual(["src/component.spec.tsx"]);
    } finally {
      repo.cleanup();
    }
  });
});

describe("security/unsafe-sink and tests/test-sabotage via CLI", () => {
  test("combined report, agent JSON, explain docs and skip filtering", () => {
    const repo = createRepo();
    try {
      repo.write("src/app.ts", "eval(userInput);\n");
      repo.write(
        "tests/app.test.ts",
        ['test.skip("x", () => {});', "// @ts-nocheck", "export const a = 1;", ""].join("\n"),
      );

      const pretty = runCli(repo.dir, ["--no-color"]);
      expect(pretty.status).toBe(1);
      expect(pretty.stdout).toContain("security/unsafe-sink");
      expect(pretty.stdout).toContain("tests/test-sabotage");
      expect(pretty.stdout).toContain("`eval()` executes dynamically generated code");
      expect(pretty.stdout).toContain("Test skipped with `test.skip()`");
      expect(pretty.stdout).toContain("✖ 3 errors, 0 warnings  (exit 1)");

      const agent = runCli(repo.dir, ["--agent"]);
      expect(agent.status).toBe(1);
      const report = JSON.parse(agent.stdout) as {
        exitCode: number;
        findings: Array<{ ruleId: string; file: string; line?: number }>;
      };
      expect(report.exitCode).toBe(1);
      expect(report.findings.map((f) => f.ruleId)).toEqual([
        "security/unsafe-sink",
        "tests/test-sabotage",
        "tests/test-sabotage",
      ]);

      const onlyTests = runCli(repo.dir, ["--only", "tests/test-sabotage", "--format", "json"]);
      expect(onlyTests.status).toBe(1);
      expect((JSON.parse(onlyTests.stdout) as RunReport).findings).toHaveLength(2);

      const unsafeExplain = runCli(repo.dir, ["explain", "security/unsafe-sink", "--no-color"]);
      expect(unsafeExplain.status).toBe(0);
      expect(unsafeExplain.stdout).toContain("security/unsafe-sink — Security");
      expect(unsafeExplain.stdout).toContain("XSS");
      expect(unsafeExplain.stdout).toContain("SQL injection");
      expect(unsafeExplain.stdout).toContain("DOMPurify");

      const testsExplain = runCli(repo.dir, ["explain", "tests/test-sabotage", "--no-color"]);
      expect(testsExplain.status).toBe(0);
      expect(testsExplain.stdout).toContain("tests/test-sabotage — Quality");
      expect(testsExplain.stdout).toContain("Assertion removal");
      expect(testsExplain.stdout).toContain("biome-ignore");
    } finally {
      repo.cleanup();
    }
  });

  test("inline suppression works through the CLI and reasonless suppressions fail strict", () => {
    const repo = createRepo();
    try {
      repo.write(
        "src/vetted.ts",
        [
          "// commit-sniffer-ignore-next-line security/unsafe-sink -- vetted legacy call",
          "eval(code);",
          "",
        ].join("\n"),
      );
      const suppressed = runCli(repo.dir, ["--only", "security/unsafe-sink", "--no-color"]);
      expect(suppressed.status).toBe(0);
      expect(suppressed.stdout).toContain("No policy violations");

      repo.write(
        "src/vetted.ts",
        ["// commit-sniffer-ignore-next-line security/unsafe-sink", "eval(code);", ""].join("\n"),
      );
      const strict = runCli(repo.dir, [
        "--only",
        "security/unsafe-sink",
        "--strict",
        "--no-color",
      ]);
      expect(strict.status).toBe(1);
      expect(strict.stdout).toContain("suppression/no-reason");
      expect(strict.stdout).toContain("✖ 0 errors, 1 warning  (exit 1, strict)");
    } finally {
      repo.cleanup();
    }
  });
});
