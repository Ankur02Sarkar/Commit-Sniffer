import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preprocessArgv } from "../src/cli.js";
import { getRule } from "../src/rules/registry.js";
import type { RunReport } from "../src/types.js";
import { createRepo, runCli } from "./helpers/git-repo.js";

function repoWithConfig(
  config: Record<string, unknown> = { rules: { "scope/blast-radius": "error" }, scope: { maxFiles: 1 } },
) {
  const repo = createRepo();
  repo.write(".commit-snifferrc.json", JSON.stringify(config));
  repo.commit("config");
  return repo;
}

describe("preprocessArgv", () => {
  test("inserts the implicit check command", () => {
    expect(preprocessArgv(["node", "cli"])).toEqual(["node", "cli", "check"]);
    expect(preprocessArgv(["node", "cli", "--staged"])).toEqual([
      "node",
      "cli",
      "check",
      "--staged",
    ]);
    expect(preprocessArgv(["node", "cli", "check", "--staged"])).toEqual([
      "node",
      "cli",
      "check",
      "--staged",
    ]);
    expect(preprocessArgv(["node", "cli", "rules", "--help"])).toEqual([
      "node",
      "cli",
      "rules",
      "--help",
    ]);
    expect(preprocessArgv(["node", "cli", "explain", "scope/blast-radius"])).toEqual([
      "node",
      "cli",
      "explain",
      "scope/blast-radius",
    ]);
  });

  test("expands space-separated --files values into repeated flags", () => {
    expect(
      preprocessArgv(["node", "cli", "--files", "src/**", "lib/**", "--staged"]),
    ).toEqual(["node", "cli", "check", "--files", "src/**", "--files", "lib/**", "--staged"]);
    expect(preprocessArgv(["node", "cli", "check", "--files"])).toEqual([
      "node",
      "cli",
      "check",
      "--files",
    ]);
  });

  test("routes version flags globally and shows top-level help when no command is given", () => {
    expect(preprocessArgv(["node", "cli", "check", "--version"])).toEqual([
      "node",
      "cli",
      "--version",
    ]);
    expect(preprocessArgv(["node", "cli", "-v"])).toEqual(["node", "cli", "--version"]);
    expect(preprocessArgv(["node", "cli", "--help"])).toEqual(["node", "cli", "--help"]);
    expect(preprocessArgv(["node", "cli", "--strict", "--help"])).toEqual([
      "node",
      "cli",
      "--help",
    ]);
  });
});

describe("CLI: default check command", () => {
  test("prints a clean pretty report and exits 0", () => {
    const repo = createRepo();
    try {
      repo.write("a.ts", "a\n");
      const res = runCli(repo.dir, []);
      expect(res.status).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stdout).toContain("commit-sniffer v0.1.0");
      expect(res.stdout).toMatch(/mode: pre-commit/);
      expect(res.stdout).toMatch(/1 pre-commit file \(\d+ms\)/);
      expect(res.stdout).toContain("✔ No policy violations  (exit 0)");
    } finally {
      repo.cleanup();
    }
  });

  test("reports an error finding with exit code 1", () => {
    const repo = repoWithConfig();
    try {
      repo.write("a.ts", "a\n");
      repo.write("b.ts", "b\n");
      const res = runCli(repo.dir, []);
      expect(res.status).toBe(1);
      expect(res.stderr).toBe("");
      expect(res.stdout).toContain("repository");
      expect(res.stdout).toContain("scope/blast-radius");
      expect(res.stdout).toContain("Pre-commit touches 2 files across 1 directory (limit: 1)");
      expect(res.stdout).toContain("↳");
      expect(res.stdout).toContain("✖ 1 error, 0 warnings  (exit 1)");
      expect(res.stdout).toContain("Run `commit-sniffer explain <rule-id>` for remediation details.");
    } finally {
      repo.cleanup();
    }
  });

  test("treats warnings as exit 0 by default and exit 1 with --strict", () => {
    const repo = repoWithConfig({ scope: { maxFiles: 1 } });
    try {
      repo.write("a.ts", "a\n");
      repo.write("b.ts", "b\n");

      const normal = runCli(repo.dir, []);
      expect(normal.status).toBe(0);
      expect(normal.stdout).toContain("✔ 0 errors, 1 warning  (exit 0)");

      const strict = runCli(repo.dir, ["--strict"]);
      expect(strict.status).toBe(1);
      expect(strict.stdout).toContain("✖ 0 errors, 1 warning  (exit 1, strict)");
    } finally {
      repo.cleanup();
    }
  });

  test("--agent emits single-line JSON on failure and stays silent on a clean pass", () => {
    const repo = repoWithConfig();
    try {
      repo.write("a.ts", "a\n");
      repo.write("b.ts", "b\n");

      const failing = runCli(repo.dir, ["--agent"]);
      expect(failing.status).toBe(1);
      expect(failing.stdout.trim().split("\n")).toHaveLength(1);
      const report = JSON.parse(failing.stdout) as RunReport;
      expect(report.version).toBe("0.1.0");
      expect(report.mode).toBe("pre-commit");
      expect(report.ok).toBe(false);
      expect(report.exitCode).toBe(1);
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.severity).toBe("error");
      expect(report.summary.files).toBe(2);

      const clean = runCli(repo.dir, ["--agent", "--max-files", "10"]);
      expect(clean.status).toBe(0);
      expect(clean.stdout).toBe("");
      expect(clean.stderr).toBe("");
    } finally {
      repo.cleanup();
    }
  });

  test("--format json and --format compact produce the documented shapes", () => {
    const repo = repoWithConfig();
    try {
      repo.write("src/a.ts", "a\n");
      repo.write("src/b.ts", "b\n");

      const json = runCli(repo.dir, ["--format", "json"]);
      expect(json.status).toBe(1);
      expect(json.stdout).toContain("\n  ");
      const report = JSON.parse(json.stdout) as RunReport;
      expect(report.files).toEqual(["src/a.ts", "src/b.ts"]);
      expect(report.findings[0]!.ruleId).toBe("scope/blast-radius");
      expect(report.summary).toMatchObject({ files: 2, errors: 1, warnings: 0 });

      const compact = runCli(repo.dir, ["-f", "compact"]);
      expect(compact.status).toBe(1);
      expect(compact.stdout.trim()).toBe(
        "repository:1:1 [error] scope/blast-radius Pre-commit touches 2 files across 1 directory (limit: 1)",
      );

      const badFormat = runCli(repo.dir, ["--format", "sarif"]);
      expect(badFormat.status).toBe(2);
      expect(badFormat.stderr).toContain('Unknown format "sarif"');
    } finally {
      repo.cleanup();
    }
  });

  test("--quiet hides warnings from findings while keeping summary counts", () => {
    const repo = repoWithConfig({ scope: { maxFiles: 1 } });
    try {
      repo.write("a.ts", "a\n");
      repo.write("b.ts", "b\n");
      const res = runCli(repo.dir, ["--quiet"]);
      expect(res.status).toBe(0);
      expect(res.stdout).not.toContain("Pre-commit touches");
      expect(res.stdout).not.toContain("scope/blast-radius");
      expect(res.stdout).toContain("0 errors, 1 warning  (exit 0)");
    } finally {
      repo.cleanup();
    }
  });

  test("--quiet-pass suppresses clean output only", () => {
    const repo = repoWithConfig();
    try {
      repo.write("a.ts", "a\n");
      const clean = runCli(repo.dir, ["--quiet-pass"]);
      expect(clean.status).toBe(0);
      expect(clean.stdout).toBe("");

      repo.write("b.ts", "b\n");
      const failing = runCli(repo.dir, ["--quiet-pass"]);
      expect(failing.status).toBe(1);
      expect(failing.stdout).toContain("scope/blast-radius");
    } finally {
      repo.cleanup();
    }
  });

  test("--only, --skip and --max-files control which rules run and their thresholds", () => {
    const repo = repoWithConfig();
    try {
      repo.write("a.ts", "a\n");
      repo.write("b.ts", "b\n");

      const only = runCli(repo.dir, ["--only", "scope/blast-radius", "--format", "compact"]);
      expect(only.status).toBe(1);
      expect(only.stdout).toContain("scope/blast-radius");

      const skip = runCli(repo.dir, ["--skip", "scope/blast-radius"]);
      expect(skip.status).toBe(0);
      expect(skip.stdout).toContain("No policy violations");

      const relaxed = runCli(repo.dir, ["--max-files", "2"]);
      expect(relaxed.status).toBe(0);
      expect(relaxed.stdout).toContain("No policy violations");

      const unknownOnly = runCli(repo.dir, ["--only", "nope/rule"]);
      expect(unknownOnly.status).toBe(2);
      expect(unknownOnly.stderr).toContain("Unknown rule id: nope/rule");

      const unknownSkip = runCli(repo.dir, ["--skip", "nope/rule"]);
      expect(unknownSkip.status).toBe(2);

      const badMax = runCli(repo.dir, ["--max-files", "0"]);
      expect(badMax.status).toBe(2);
      expect(badMax.stderr).toContain("--max-files must be a positive integer");

      const nanMax = runCli(repo.dir, ["--max-files", "abc"]);
      expect(nanMax.status).toBe(2);
    } finally {
      repo.cleanup();
    }
  });

  test("--files accepts comma-separated and space-separated globs", () => {
    const repo = repoWithConfig();
    try {
      repo.write("src/a.ts", "a\n");
      repo.write("lib/b.ts", "b\n");

      const single = runCli(repo.dir, ["--files", "src/**"]);
      expect(single.status).toBe(0);
      expect(single.stdout).toContain("No policy violations");

      const spaced = runCli(repo.dir, ["--files", "src/**", "lib/**", "--format", "json"]);
      expect(spaced.status).toBe(1);
      expect((JSON.parse(spaced.stdout) as RunReport).files).toEqual(["lib/b.ts", "src/a.ts"]);

      const comma = runCli(repo.dir, ["--files", "src/**,lib/**", "--format", "compact"]);
      expect(comma.status).toBe(1);
      expect(comma.stdout.trim()).toContain("Pre-commit touches 2 files");

      const noMatch = runCli(repo.dir, ["--files", "docs/**", "--format", "json"]);
      expect(noMatch.status).toBe(0);
      expect((JSON.parse(noMatch.stdout) as RunReport).files).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });
});

describe("CLI: pre-commit targets", () => {
  test("--staged, --working and default pre-commit select different file sets", () => {
    const repo = createRepo();
    try {
      repo.write("tracked.txt", "one\n");
      repo.commit("base");
      repo.write("staged.ts", "s\n");
      repo.add("staged.ts");
      repo.write("tracked.txt", "one\ntwo\n");

      const staged = runCli(repo.dir, ["--staged", "--format", "json"]);
      expect(staged.status).toBe(0);
      expect((JSON.parse(staged.stdout) as RunReport).files).toEqual(["staged.ts"]);

      const working = runCli(repo.dir, ["--working", "--format", "json"]);
      expect(working.status).toBe(0);
      expect((JSON.parse(working.stdout) as RunReport).files).toEqual(["tracked.txt"]);

      const preCommit = runCli(repo.dir, ["--format", "json"]);
      expect(preCommit.status).toBe(0);
      expect((JSON.parse(preCommit.stdout) as RunReport).files).toEqual([
        "staged.ts",
        "tracked.txt",
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("--base compares HEAD against the base ref and --commit inspects a single commit", () => {
    const repo = createRepo();
    try {
      repo.write("main.ts", "m\n");
      repo.commit("main");
      repo.git("checkout", "-q", "-b", "feature");
      repo.write("feature.ts", "f\n");
      repo.write("main.ts", "m\nfeature\n");
      const featureSha = repo.commit("feature work");

      const base = runCli(repo.dir, ["--base", "main", "--format", "json"]);
      expect(base.status).toBe(0);
      const baseReport = JSON.parse(base.stdout) as RunReport;
      expect(baseReport.mode).toBe("base");
      expect(baseReport.base).toBe("main");
      expect(baseReport.files).toEqual(["feature.ts", "main.ts"]);

      const commit = runCli(repo.dir, ["--commit", featureSha, "--format", "json"]);
      expect(commit.status).toBe(0);
      const commitReport = JSON.parse(commit.stdout) as RunReport;
      expect(commitReport.mode).toBe("commit");
      expect(commitReport.commit).toBe(featureSha);
      expect(commitReport.files).toEqual(["feature.ts", "main.ts"]);

      const commitHead = runCli(repo.dir, ["--commit", "HEAD", "--format", "compact"]);
      expect(commitHead.status).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("rejects invalid targets and conflicting target flags with exit code 2", () => {
    const repo = createRepo();
    try {
      repo.write("a.ts", "a\n");
      repo.commit("base");

      const badBase = runCli(repo.dir, ["--base", "nope"]);
      expect(badBase.status).toBe(2);
      expect(badBase.stderr).toContain("Invalid base ref: nope");

      const badCommit = runCli(repo.dir, ["--commit", "deadbeef"]);
      expect(badCommit.status).toBe(2);
      expect(badCommit.stderr).toContain("Invalid commit: deadbeef");

      const conflicting = runCli(repo.dir, ["--staged", "--working"]);
      expect(conflicting.status).toBe(2);
      expect(conflicting.stderr).toContain("Choose only one target option: --staged, --working");

      const conflictingBase = runCli(repo.dir, ["--staged", "--base", "main"]);
      expect(conflictingBase.status).toBe(2);
      expect(conflictingBase.stderr).toContain("--staged, --base");
    } finally {
      repo.cleanup();
    }
  });
});

describe("CLI: output handling", () => {
  test("-o writes the report to a file (creating directories) and keeps stdout empty", () => {
    const repo = repoWithConfig();
    try {
      repo.write("a.ts", "a\n");
      repo.write("b.ts", "b\n");

      const res = runCli(repo.dir, [
        "--format",
        "json",
        "-o",
        "reports/out/report.json",
      ]);
      expect(res.status).toBe(1);
      expect(res.stdout).toBe("");
      const outFile = join(repo.dir, "reports/out/report.json");
      expect(existsSync(outFile)).toBe(true);
      const report = JSON.parse(readFileSync(outFile, "utf8")) as RunReport;
      expect(report.findings).toHaveLength(1);
      expect(report.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("colors are enabled for TTY/forced pretty output and disabled by --no-color or -o", () => {
    const repo = repoWithConfig();
    try {
      repo.write("a.ts", "a\n");
      repo.write("b.ts", "b\n");

      const colored = runCli(repo.dir, [], { env: { NO_COLOR: undefined, FORCE_COLOR: "1" } });
      expect(colored.stdout).toContain("\x1b[");

      const noColor = runCli(repo.dir, ["--no-color"], {
        env: { NO_COLOR: undefined, FORCE_COLOR: "1" },
      });
      expect(noColor.stdout).not.toContain("\x1b[");

      const piped = runCli(repo.dir, ["--format", "json"], {
        env: { NO_COLOR: undefined, FORCE_COLOR: "1" },
      });
      expect(piped.stdout).not.toContain("\x1b[");

      const toFile = runCli(repo.dir, ["-o", "pretty.txt"], {
        env: { NO_COLOR: undefined, FORCE_COLOR: "1" },
      });
      expect(toFile.status).toBe(1);
      expect(readFileSync(join(repo.dir, "pretty.txt"), "utf8")).not.toContain("\x1b[");
    } finally {
      repo.cleanup();
    }
  });
});

describe("CLI: errors", () => {
  test("not a git repository exits 2", () => {
    const repo = createRepo();
    try {
      rmSync(join(repo.dir, ".git"), { recursive: true, force: true });
      const res = runCli(repo.dir, []);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("Not a git repository");
      expect(res.stdout).toBe("");
    } finally {
      repo.cleanup();
    }
  });

  test("unknown options, bad config files and missing values exit 2", () => {
    const repo = createRepo();
    try {
      const unknown = runCli(repo.dir, ["--bogus"]);
      expect(unknown.status).toBe(2);
      expect(unknown.stderr).toContain("Unknown option");

      const missingConfig = runCli(repo.dir, ["-c", "missing.json"]);
      expect(missingConfig.status).toBe(2);
      expect(missingConfig.stderr).toContain("Config file not found: missing.json");

      repo.write(".commit-snifferrc.json", "{ not json");
      const badJson = runCli(repo.dir, []);
      expect(badJson.status).toBe(2);
      expect(badJson.stderr).toContain("commit-sniffer:");
      expect(badJson.stderr).toContain("Failed to parse JSON config");

      repo.write(".commit-snifferrc.json", JSON.stringify({ rules: { "x/y": "error" } }));
      const badRule = runCli(repo.dir, []);
      expect(badRule.status).toBe(2);
      expect(badRule.stderr).toContain("Invalid config");
      expect(badRule.stderr).toContain('Unknown rule id "x/y"');

      const unknownCommand = runCli(repo.dir, ["frobnicate"]);
      expect(unknownCommand.status).toBe(2);
    } finally {
      repo.cleanup();
    }
  });
});

describe("CLI: rules and explain commands", () => {
  test("rules lists rules with effective severities, in text and JSON", () => {
    const repo = repoWithConfig({ rules: { "scope/blast-radius": "off" } });
    try {
      const text = runCli(repo.dir, ["rules", "--no-color"]);
      expect(text.status).toBe(0);
      expect(text.stdout).toContain("scope/blast-radius");
      expect(text.stdout).toContain("off");
      expect(text.stdout).toContain("Governance");
      expect(text.stdout).toContain("deps/install-script");

      const configured = runCli(repo.dir, ["rules"]); // default on
      expect(configured.status).toBe(0);

      const json = runCli(repo.dir, ["rules", "--format", "json"]);
      expect(json.status).toBe(0);
      const parsed = JSON.parse(json.stdout) as {
        version: string;
        rules: Array<{
          id: string;
          severity: string;
          defaultSeverity: string;
          category: string;
          description: string;
        }>;
      };
      expect(parsed.version).toBe("0.1.0");
      expect(parsed.rules.map((r) => r.id)).toEqual([
        "env/undeclared-var",
        "deps/install-script",
        "deps/unpinned-or-suspicious",
        "deps/lockfile-drift",
        "security/unsafe-sink",
        "security/hardcoded-secret",
        "scope/sensitive-zone",
        "scope/blast-radius",
        "tests/missing-test-update",
        "tests/test-sabotage",
        "types/type-escape",
      ]);
      expect(parsed.rules.find((r) => r.id === "security/unsafe-sink")).toMatchObject({
        severity: "error",
        defaultSeverity: "error",
        category: "Security",
      });
      expect(parsed.rules.find((r) => r.id === "security/hardcoded-secret")).toMatchObject({
        severity: "error",
        defaultSeverity: "error",
        category: "Security",
      });
      expect(parsed.rules.find((r) => r.id === "tests/test-sabotage")).toMatchObject({
        severity: "error",
        defaultSeverity: "error",
        category: "Quality",
      });
      expect(parsed.rules.find((r) => r.id === "scope/sensitive-zone")).toMatchObject({
        severity: "warn",
        defaultSeverity: "warn",
        category: "Governance",
      });
      expect(parsed.rules.find((r) => r.id === "tests/missing-test-update")).toMatchObject({
        severity: "warn",
        defaultSeverity: "warn",
        category: "Quality",
      });
      expect(parsed.rules.find((r) => r.id === "types/type-escape")).toMatchObject({
        severity: "warn",
        defaultSeverity: "warn",
        category: "Quality",
      });
      expect(parsed.rules.find((r) => r.id === "scope/blast-radius")).toMatchObject({
        severity: "off",
        defaultSeverity: "warn",
        category: "Governance",
      });
      expect(parsed.rules.find((r) => r.id === "env/undeclared-var")).toMatchObject({
        severity: "error",
        defaultSeverity: "error",
        category: "Runtime Safety",
      });
      expect(parsed.rules.find((r) => r.id === "deps/install-script")).toMatchObject({
        severity: "error",
        defaultSeverity: "error",
        category: "Supply Chain",
      });
      expect(parsed.rules.find((r) => r.id === "deps/unpinned-or-suspicious")).toMatchObject({
        severity: "warn",
        defaultSeverity: "warn",
        category: "Supply Chain",
      });
      expect(parsed.rules.find((r) => r.id === "deps/lockfile-drift")).toMatchObject({
        severity: "error",
        defaultSeverity: "error",
        category: "Supply Chain",
      });

      const badFormat = runCli(repo.dir, ["rules", "--format", "xml"]);
      expect(badFormat.status).toBe(2);
    } finally {
      repo.cleanup();
    }
  });

  test("explain prints rule docs and current severity", () => {
    const repo = repoWithConfig({ rules: { "scope/blast-radius": "error" } });
    try {
      const res = runCli(repo.dir, ["explain", "scope/blast-radius", "--no-color"]);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("scope/blast-radius — Governance");
      expect(res.stdout).toContain("Severity: error (default: warn)");
      expect(res.stdout).toContain("Detects:");
      expect(res.stdout).toContain("Remediation:");
      expect(res.stdout).toContain("--max-files");

      const unknown = runCli(repo.dir, ["explain", "nope/rule"]);
      expect(unknown.status).toBe(2);
      expect(unknown.stderr).toContain('Unknown rule id "nope/rule"');

      // Every rule id in the schema now has a registered rule implementation.
      for (const rule of (JSON.parse(
        runCli(repo.dir, ["rules", "--format", "json"]).stdout,
      ) as { rules: Array<{ id: string }> }).rules) {
        expect(getRule(rule.id)).toBeDefined();
      }

      const missingArg = runCli(repo.dir, ["explain"]);
      expect(missingArg.status).toBe(2);
    } finally {
      repo.cleanup();
    }
  });
});

describe("CLI: help, version and config loading", () => {
  test("--help, check --help, --version and -v", () => {
    const dir = mkdtempSync(join(tmpdir(), "commit-sniffer-help-"));
    try {
      const help = runCli(dir, ["--help"]);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("commit-sniffer/0.1.0");
      expect(help.stdout).toContain("check");
      expect(help.stdout).toContain("rules");
      expect(help.stdout).toContain("explain <rule-id>");

      const checkHelp = runCli(dir, ["check", "--help"]);
      expect(checkHelp.status).toBe(0);
      expect(checkHelp.stdout).toContain("--staged");
      expect(checkHelp.stdout).toContain("--max-files <n>");
      expect(checkHelp.stdout).toContain("--agent");
      expect(checkHelp.stdout).toContain("--quiet-pass");

      for (const args of [["--version"], ["-v"], ["check", "--version"]]) {
        const version = runCli(dir, args);
        expect(version.status).toBe(0);
        expect(version.stdout.trim()).toBe("commit-sniffer/0.1.0");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loads commit-sniffer.config.ts through the CLI and applies it", () => {
    const repo = createRepo();
    try {
      repo.write(
        "commit-sniffer.config.ts",
        [
          `import { defineConfig } from "commit-sniffer";`,
          `export default defineConfig({`,
          `  rules: { "scope/blast-radius": "error" },`,
          `  scope: { maxFiles: 1 },`,
          `});`,
          ``,
        ].join("\n"),
      );
      repo.commit("config");
      repo.write("a.ts", "a\n");
      repo.write("b.ts", "b\n");

      const res = runCli(repo.dir, ["--format", "json"]);
      expect(res.status).toBe(1);
      const report = JSON.parse(res.stdout) as RunReport;
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.severity).toBe("error");
    } finally {
      repo.cleanup();
    }
  });
});
