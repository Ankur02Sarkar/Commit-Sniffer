import { describe, expect, test } from "bun:test";
import { runPreCommit } from "../src/engine.js";
import { createRepo, type FixtureRepo } from "./helpers/git-repo.js";

function repoWithConfig(scope: Record<string, number>): FixtureRepo {
  const repo = createRepo();
  repo.write(".commit-snifferrc.json", JSON.stringify({ scope }));
  repo.commit("config");
  return repo;
}

describe("scope/blast-radius", () => {
  test("passes when file count and added lines are within thresholds", async () => {
    const repo = repoWithConfig({ maxFiles: 2, maxLinesAdded: 5 });
    try {
      repo.write("a.ts", "a\n");
      repo.write("b.ts", "b\n");
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings).toHaveLength(0);
      expect(report.exitCode).toBe(0);
      expect(report.summary.files).toBe(2);
    } finally {
      repo.cleanup();
    }
  });

  test("boundary values equal to the threshold pass", async () => {
    const repo = repoWithConfig({ maxFiles: 2, maxLinesAdded: 3 });
    try {
      repo.write("a.ts", "1\n2\n");
      repo.write("b.ts", "3\n");
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings).toHaveLength(0);
    } finally {
      repo.cleanup();
    }
  });

  test("flags too many files and reports directory spread", async () => {
    const repo = repoWithConfig({ maxFiles: 1 });
    try {
      repo.write("src/a.ts", "a\n");
      repo.write("lib/b.ts", "b\n");
      const report = await runPreCommit({ cwd: repo.dir });

      expect(report.findings).toHaveLength(1);
      const finding = report.findings[0]!;
      expect(finding.ruleId).toBe("scope/blast-radius");
      expect(finding.severity).toBe("warn");
      expect(finding.file).toBeUndefined();
      expect(finding.message).toBe(
        "Pre-commit touches 2 files across 2 directories (limit: 1)",
      );
      expect(finding.suggestion).toContain("scope.maxFiles");
      expect(finding.suggestion).toContain("(currently 1)");
      expect(report.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("uses singular directory wording for root-level files", async () => {
    const repo = repoWithConfig({ maxFiles: 1 });
    try {
      repo.write("a.ts", "a\n");
      repo.write("b.ts", "b\n");
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings[0]!.message).toBe(
        "Pre-commit touches 2 files across 1 directory (limit: 1)",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("flags too many added lines", async () => {
    const repo = repoWithConfig({ maxLinesAdded: 3 });
    try {
      repo.write("a.ts", "1\n2\n3\n4\n");
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings).toHaveLength(1);
      const finding = report.findings[0]!;
      expect(finding.message).toBe("Pre-commit adds 4 lines (limit: 3)");
      expect(finding.suggestion).toContain("scope.maxLinesAdded");
    } finally {
      repo.cleanup();
    }
  });

  test("reports both violations in deterministic order", async () => {
    const repo = repoWithConfig({ maxFiles: 1, maxLinesAdded: 2 });
    try {
      repo.write("a.ts", "1\n2\n3\n");
      repo.write("b.ts", "4\n");
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings.map((f) => f.message)).toEqual([
        "Pre-commit adds 4 lines (limit: 2)",
        "Pre-commit touches 2 files across 1 directory (limit: 1)",
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("excludes ignored files and default-ignored directories from the counts", async () => {
    const repo = createRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({
          ignore: ["**/*.md"],
          scope: { maxFiles: 1, maxLinesAdded: 2 },
        }),
      );
      repo.commit("config");

      repo.write("a.ts", "1\n2\n");
      repo.write("dist/bundle.js", "1\n2\n3\n4\n5\n6\n7\n8\n");
      repo.write("docs/guide.md", "1\n2\n3\n4\n");

      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.files).toEqual(["a.ts"]);
      expect(report.findings).toHaveLength(0);
    } finally {
      repo.cleanup();
    }
  });

  test("counts deleted files as touched files", async () => {
    const repo = repoWithConfig({ maxFiles: 1 });
    try {
      repo.write("a.ts", "a\n");
      repo.write("b.ts", "b\n");
      repo.commit("files");

      repo.write("a.ts", "a\nmore\n");
      repo.remove("b.ts");

      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.files).toEqual(["a.ts", "b.ts"]);
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.message).toBe(
        "Pre-commit touches 2 files across 1 directory (limit: 1)",
      );
    } finally {
      repo.cleanup();
    }
  });
});
