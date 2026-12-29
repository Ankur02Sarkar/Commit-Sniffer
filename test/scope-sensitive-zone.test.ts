import { describe, expect, test } from "bun:test";
import { runPreCommit } from "../src/engine.js";
import { createRepo, runCli, type FixtureRepo } from "./helpers/git-repo.js";

interface Zone {
  name: string;
  pattern: string;
  requireTests?: boolean;
}

function zoneRepo(zones: Zone[], extraScope: Record<string, unknown> = {}): FixtureRepo {
  const repo = createRepo();
  repo.write(
    ".commit-snifferrc.json",
    JSON.stringify({ scope: { sensitiveZones: zones, ...extraScope } }),
  );
  repo.commit("config");
  return repo;
}

describe("scope/sensitive-zone", () => {
  test("flags a requireTests zone edited without a matching test update", async () => {
    const repo = zoneRepo([{ name: "Authentication", pattern: "src/auth/**", requireTests: true }]);
    try {
      const content = "export const a = 1;\nexport const b = 2;\n";
      repo.write("src/auth/session.ts", content);

      const report = await runPreCommit({ cwd: repo.dir, only: ["scope/sensitive-zone"] });
      expect(report.findings).toHaveLength(1);
      const finding = report.findings[0]!;
      expect(finding.ruleId).toBe("scope/sensitive-zone");
      expect(finding.severity).toBe("warn");
      expect(finding.file).toBe("src/auth/session.ts");
      expect(finding.line).toBe(1);
      expect(finding.column).toBe(1);
      expect(finding.endLine).toBe(content.split("\n").length);
      expect(finding.excerpt).toBe("export const a = 1;");
      expect(finding.message).toBe(
        "Modified sensitive zone [Authentication] without a matching test update",
      );
      expect(finding.suggestion).toContain("src/auth/session.test.ts");
      expect(report.exitCode).toBe(0);

      const strict = await runPreCommit({
        cwd: repo.dir,
        only: ["scope/sensitive-zone"],
        strict: true,
      });
      expect(strict.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("passes when paired test files are added or updated in the same pre-commit", async () => {
    const repo = zoneRepo([{ name: "Authentication", pattern: "src/auth/**", requireTests: true }]);
    try {
      repo.write("src/auth/a.ts", "export const a = 1;\n");
      repo.write("src/auth/a.spec.ts", 'test("a", () => expect(1).toBe(1));\n');
      repo.write("src/auth/b.ts", "export const b = 1;\n");
      repo.write("src/auth/__tests__/b.test.ts", 'test("b", () => expect(1).toBe(1));\n');
      repo.write("src/auth/c.ts", "export const c = 1;\n");
      repo.write("tests/auth/c.test.ts", 'test("c", () => expect(1).toBe(1));\n');

      const report = await runPreCommit({ cwd: repo.dir, only: ["scope/sensitive-zone"] });
      expect(report.findings).toEqual([]);
      expect(report.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("scope.testPatterns files count as matching test updates", async () => {
    const repo = zoneRepo(
      [{ name: "Authentication", pattern: "src/auth/**", requireTests: true }],
      { testPatterns: ["e2e/**"] },
    );
    try {
      repo.write("src/auth/session.ts", "export const session = 1;\n");
      const withoutPatternFile = await runPreCommit({
        cwd: repo.dir,
        only: ["scope/sensitive-zone"],
      });
      expect(withoutPatternFile.findings).toHaveLength(1);

      repo.write("e2e/auth-flow.ts", "export const flow = 1;\n");
      const withPatternFile = await runPreCommit({
        cwd: repo.dir,
        only: ["scope/sensitive-zone"],
      });
      expect(withPatternFile.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("skips test files inside sensitive zones", async () => {
    const repo = zoneRepo([{ name: "Authentication", pattern: "src/auth/**", requireTests: true }]);
    try {
      repo.write("src/auth/session.test.ts", 'test("session", () => expect(1).toBe(1));\n');
      const report = await runPreCommit({ cwd: repo.dir, only: ["scope/sensitive-zone"] });
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("requireTests: false zones always require explicit acknowledgement", async () => {
    const repo = zoneRepo([{ name: "DB Migrations", pattern: "drizzle/**", requireTests: false }]);
    try {
      repo.write("drizzle/0001_init.sql", "-- migration\nCREATE TABLE t (id int);\n");
      repo.write("drizzle/0001.test.ts", 'test("migration", () => expect(1).toBe(1));\n');

      const report = await runPreCommit({ cwd: repo.dir, only: ["scope/sensitive-zone"] });
      expect(report.findings).toHaveLength(1);
      const finding = report.findings[0]!;
      expect(finding.file).toBe("drizzle/0001_init.sql");
      expect(finding.message).toBe(
        "Modified sensitive zone [DB Migrations] without an explicit acknowledgement",
      );
      expect(finding.suggestion).toContain("commit-sniffer-ignore-next-line scope/sensitive-zone");
      expect(report.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("requireTests defaults to true when omitted", async () => {
    const repo = zoneRepo([{ name: "Billing", pattern: "src/billing/**" }]);
    try {
      repo.write("src/billing/charge.ts", "export const charge = 1;\n");
      const report = await runPreCommit({ cwd: repo.dir, only: ["scope/sensitive-zone"] });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.message).toBe(
        "Modified sensitive zone [Billing] without a matching test update",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("reports each matched zone for overlapping patterns", async () => {
    const repo = zoneRepo([
      { name: "Authentication", pattern: "src/auth/**", requireTests: true },
      { name: "Critical Path", pattern: "src/**", requireTests: false },
    ]);
    try {
      repo.write("src/auth/session.ts", "export const session = 1;\n");
      const report = await runPreCommit({ cwd: repo.dir, only: ["scope/sensitive-zone"] });
      expect(report.findings.map((f) => f.message)).toEqual([
        "Modified sensitive zone [Authentication] without a matching test update",
        "Modified sensitive zone [Critical Path] without an explicit acknowledgement",
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("flags deleted files in a zone as file-level findings", async () => {
    const repo = zoneRepo([{ name: "Authentication", pattern: "src/auth/**", requireTests: true }]);
    try {
      repo.write("src/auth/session.ts", "export const session = 1;\n");
      repo.commit("session");
      repo.remove("src/auth/session.ts");

      const report = await runPreCommit({ cwd: repo.dir, only: ["scope/sensitive-zone"] });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]).toMatchObject({
        file: "src/auth/session.ts",
        line: 1,
        column: 1,
      });
      expect(report.findings[0]!.endLine).toBeUndefined();
      expect(report.findings[0]!.excerpt).toBeUndefined();
    } finally {
      repo.cleanup();
    }
  });

  test("inline suppressions anywhere in the file acknowledge the edit", async () => {
    const repo = zoneRepo([{ name: "Authentication", pattern: "src/auth/**", requireTests: true }]);
    try {
      repo.write(
        "src/auth/session.ts",
        [
          "// commit-sniffer-ignore-next-line scope/sensitive-zone -- reviewed by security",
          "export const session = 1;",
          "export const other = 2;",
          "",
        ].join("\n"),
      );
      const suppressed = await runPreCommit({ cwd: repo.dir, only: ["scope/sensitive-zone"] });
      expect(suppressed.findings).toEqual([]);
      expect(suppressed.exitCode).toBe(0);

      const strictWithReason = await runPreCommit({
        cwd: repo.dir,
        only: ["scope/sensitive-zone"],
        strict: true,
      });
      expect(strictWithReason.findings).toEqual([]);
      expect(strictWithReason.exitCode).toBe(0);

      repo.write(
        "src/auth/session.ts",
        [
          "// commit-sniffer-ignore-next-line scope/sensitive-zone",
          "export const session = 1;",
          "",
        ].join("\n"),
      );
      const nonStrict = await runPreCommit({ cwd: repo.dir, only: ["scope/sensitive-zone"] });
      expect(nonStrict.findings).toEqual([]);

      const strict = await runPreCommit({
        cwd: repo.dir,
        only: ["scope/sensitive-zone"],
        strict: true,
      });
      expect(strict.findings.map((f) => f.ruleId)).toEqual(["suppression/no-reason"]);
      expect(strict.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("uses default zones when no config is present", async () => {
    const repo = createRepo();
    try {
      repo.write("src/auth/session.ts", "export const session = 1;\n");
      repo.write("drizzle/0001_init.sql", "-- migration\n");

      const report = await runPreCommit({ cwd: repo.dir, only: ["scope/sensitive-zone"] });
      expect(report.findings.map((f) => [f.file, f.message])).toEqual([
        ["drizzle/0001_init.sql", "Modified sensitive zone [DB Migrations] without an explicit acknowledgement"],
        ["src/auth/session.ts", "Modified sensitive zone [Authentication] without a matching test update"],
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("respects severity overrides and CLI output", () => {
    const repo = createRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({
          rules: { "scope/sensitive-zone": "error" },
          scope: { sensitiveZones: [{ name: "Authentication", pattern: "src/auth/**", requireTests: true }] },
        }),
      );
      repo.commit("config");
      repo.write("src/auth/session.ts", "export const session = 1;\n");

      const pretty = runCli(repo.dir, ["--only", "scope/sensitive-zone", "--no-color"]);
      expect(pretty.status).toBe(1);
      expect(pretty.stdout).toContain("src/auth/session.ts");
      expect(pretty.stdout).toMatch(/1:1\s+error\s+scope\/sensitive-zone/);
      expect(pretty.stdout).toContain("Modified sensitive zone [Authentication] without a matching test update");
      expect(pretty.stdout).toContain("✖ 1 error, 0 warnings  (exit 1)");

      const explain = runCli(repo.dir, ["explain", "scope/sensitive-zone", "--no-color"]);
      expect(explain.status).toBe(0);
      expect(explain.stdout).toContain("scope/sensitive-zone — Governance");
      expect(explain.stdout).toContain("requireTests");
      expect(explain.stdout).toContain("scope.testPatterns");
    } finally {
      repo.cleanup();
    }
  });

  test("can be turned off via config", async () => {
    const repo = createRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({
          rules: { "scope/sensitive-zone": "off" },
          scope: { sensitiveZones: [{ name: "Authentication", pattern: "src/auth/**", requireTests: true }] },
        }),
      );
      repo.commit("config");
      repo.write("src/auth/session.ts", "export const session = 1;\n");
      const report = await runPreCommit({ cwd: repo.dir, only: ["scope/sensitive-zone"] });
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });
});
