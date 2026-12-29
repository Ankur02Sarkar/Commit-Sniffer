import { describe, expect, test } from "bun:test";
import { runPreCommit } from "../src/engine.js";
import { createRepo, runCli, type FixtureRepo } from "./helpers/git-repo.js";

function pretty(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Repo with src/math.ts paired with src/math.test.ts committed. */
function mathRepo(config?: Record<string, unknown>): FixtureRepo {
  const repo = createRepo();
  if (config !== undefined) {
    repo.write(".commit-snifferrc.json", JSON.stringify(config));
  }
  repo.write("src/math.ts", "export function add(a: number, b: number) {\n  return a + b;\n}\n");
  repo.write("src/math.test.ts", 'import { add } from "./math";\ntest("add", () => expect(add(1, 2)).toBe(3));\n');
  repo.commit("base");
  return repo;
}

describe("tests/missing-test-update", () => {
  test("flags logic changed in a module with an existing paired test", async () => {
    const repo = mathRepo();
    try {
      const content = "export function add(a: number, b: number) {\n  return Math.round(a + b);\n}\n";
      repo.write("src/math.ts", content);

      const report = await runPreCommit({ cwd: repo.dir, only: ["tests/missing-test-update"] });
      expect(report.findings).toHaveLength(1);
      const finding = report.findings[0]!;
      expect(finding.ruleId).toBe("tests/missing-test-update");
      expect(finding.severity).toBe("warn");
      expect(finding.file).toBe("src/math.ts");
      expect(finding.line).toBe(1);
      expect(finding.column).toBe(1);
      expect(finding.endLine).toBe(content.split("\n").length);
      expect(finding.excerpt).toBe("return Math.round(a + b);");
      expect(finding.message).toBe(
        "Logic modified in critical module `src/math.ts` without a corresponding test update",
      );
      expect(finding.suggestion).toContain("src/math.test.ts");
      expect(report.exitCode).toBe(0);

      const strict = await runPreCommit({
        cwd: repo.dir,
        only: ["tests/missing-test-update"],
        strict: true,
      });
      expect(strict.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("passes when the paired test is also updated", async () => {
    const repo = mathRepo();
    try {
      repo.write("src/math.ts", "export function add(a: number, b: number) {\n  return Math.round(a + b);\n}\n");
      repo.write(
        "src/math.test.ts",
        'import { add } from "./math";\ntest("add", () => expect(add(1.2, 2.3)).toBe(3));\n',
      );

      const report = await runPreCommit({ cwd: repo.dir, only: ["tests/missing-test-update"] });
      expect(report.findings).toEqual([]);
      expect(report.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("does not flag new or untested modules that have no paired test", async () => {
    const repo = mathRepo();
    try {
      repo.write("src/untested.ts", "export const fresh = 1;\n");
      repo.write("src/new-dir/other.ts", "export const other = 2;\n");

      const report = await runPreCommit({ cwd: repo.dir, only: ["tests/missing-test-update"] });
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("detects existing paired tests in __tests__, tests/ directories and declaration files", async () => {
    const repo = createRepo();
    try {
      repo.write("src/util.ts", "export const util = 1;\n");
      repo.write("src/__tests__/util.test.ts", 'test("util", () => expect(1).toBe(1));\n');
      repo.write("src/helper.ts", "export const helper = 1;\n");
      repo.write("tests/helper.spec.ts", 'test("helper", () => expect(1).toBe(1));\n');
      repo.write("src/types.d.ts", "export interface Foo {\n  a: string;\n}\n");
      repo.write("src/types.test.ts", 'test("types", () => expect(1).toBe(1));\n');
      repo.commit("base");

      repo.write("src/util.ts", "export const util = 2;\n");
      repo.write("src/helper.ts", "export const helper = 2;\n");
      repo.write("src/types.d.ts", "export interface Foo {\n  a: string;\n  b: number;\n}\n");

      const report = await runPreCommit({ cwd: repo.dir, only: ["tests/missing-test-update"] });
      expect(report.findings.map((f) => f.file)).toEqual([
        "src/helper.ts",
        "src/types.d.ts",
        "src/util.ts",
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("treats sensitive zones with requireTests as critical even without an existing test", async () => {
    const repo = mathRepo({
      scope: {
        sensitiveZones: [
          { name: "Authentication", pattern: "src/auth/**", requireTests: true },
          { name: "Runner", pattern: "migrations/**", requireTests: false },
        ],
      },
    });
    try {
      repo.write("src/auth/session.ts", "export const session = 1;\n");
      repo.write("migrations/runner.ts", "export const runner = 1;\n");

      const withoutTests = await runPreCommit({
        cwd: repo.dir,
        only: ["tests/missing-test-update"],
      });
      expect(withoutTests.findings).toHaveLength(1);
      expect(withoutTests.findings[0]!.file).toBe("src/auth/session.ts");
      expect(withoutTests.findings[0]!.message).toContain("src/auth/session.ts");

      repo.write("src/auth/session.test.ts", 'test("session", () => expect(1).toBe(1));\n');
      const withTests = await runPreCommit({
        cwd: repo.dir,
        only: ["tests/missing-test-update"],
      });
      expect(withTests.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("scope.testPatterns matches count as test updates", async () => {
    const repo = mathRepo({ scope: { testPatterns: ["e2e/**"] } });
    try {
      repo.write("src/math.ts", "export function add(a: number, b: number) {\n  return a + b + 0;\n}\n");
      const before = await runPreCommit({ cwd: repo.dir, only: ["tests/missing-test-update"] });
      expect(before.findings).toHaveLength(1);

      repo.write("e2e/math.ts", "export const flow = 1;\n");
      const after = await runPreCommit({ cwd: repo.dir, only: ["tests/missing-test-update"] });
      expect(after.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("skips test files, configured testPatterns files and non-JS files", async () => {
    const repo = mathRepo({
      scope: {
        testPatterns: ["e2e/**", "fixtures/**"],
        sensitiveZones: [{ name: "All", pattern: "**", requireTests: true }],
      },
    });
    try {
      repo.write(
        "src/math.test.ts",
        'import { add } from "./math";\ntest("add", () => expect(add(1, 2)).toBe(4));\n',
      );
      repo.write("e2e/login.ts", "export const flow = 1;\n");
      repo.write("fixtures/data.json", '{"a": 1}\n');
      repo.write("docs/readme.md", "# docs\n");

      const report = await runPreCommit({ cwd: repo.dir, only: ["tests/missing-test-update"] });
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("can warn when a paired test is deleted without updating the source test suite", async () => {
    const repo = mathRepo();
    try {
      repo.write("src/math.ts", "export function add(a: number, b: number) {\n  return a + b + 1;\n}\n");
      repo.remove("src/math.test.ts");

      const report = await runPreCommit({ cwd: repo.dir, only: ["tests/missing-test-update"] });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.file).toBe("src/math.ts");
    } finally {
      repo.cleanup();
    }
  });

  test("respects severity overrides and works through the CLI", () => {
    const repo = mathRepo({
      rules: { "tests/missing-test-update": "error" },
      scope: { sensitiveZones: [{ name: "Billing", pattern: "src/billing/**", requireTests: true }] },
    });
    try {
      repo.write("src/billing/invoice.ts", "export const invoice = 1;\n");

      const pretty = runCli(repo.dir, ["--only", "tests/missing-test-update", "--no-color"]);
      expect(pretty.status).toBe(1);
      expect(pretty.stdout).toContain("src/billing/invoice.ts");
      expect(pretty.stdout).toContain("tests/missing-test-update");
      expect(pretty.stdout).toContain(
        "Logic modified in critical module `src/billing/invoice.ts` without a corresponding test update",
      );
      expect(pretty.stdout).toContain("✖ 1 error, 0 warnings  (exit 1)");

      const explain = runCli(repo.dir, ["explain", "tests/missing-test-update", "--no-color"]);
      expect(explain.status).toBe(0);
      expect(explain.stdout).toContain("tests/missing-test-update — Quality");
      expect(explain.stdout).toContain("Critical modules are:");
      expect(explain.stdout).toContain("scope.testPatterns");
    } finally {
      repo.cleanup();
    }
  });
});
