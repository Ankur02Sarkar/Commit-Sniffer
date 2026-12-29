import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OUTPUT_FORMATS,
  formatMarkdown,
  formatReport,
  formatSarif,
  isOutputFormat,
} from "../src/index.js";
import type { RunReport } from "../src/types.js";
import { createRepo, runCli } from "./helpers/git-repo.js";

const NO_COLOR = { color: false, quiet: false };

function sampleReport(overrides: Partial<RunReport> = {}): RunReport {
  return {
    version: "0.4.0",
    mode: "pre-commit",
    strict: false,
    ok: false,
    exitCode: 1,
    files: ["package.json", "src/app.ts"],
    findings: [
      {
        ruleId: "security/unsafe-sink",
        severity: "error",
        file: "src/app.ts",
        line: 12,
        column: 5,
        endLine: 14,
        message: "Interpolated template passed to `db.execute()`",
        suggestion: "Use parameterized queries.",
        excerpt: "db.execute(`SELECT ${id}`);",
      },
      {
        ruleId: "deps/unpinned-or-suspicious",
        severity: "warn",
        file: "package.json",
        line: 5,
        column: 5,
        message: "Dependency `wild-card` uses an unpinned version specifier `*`",
      },
      {
        ruleId: "tests/test-sabotage",
        severity: "error",
        file: "tests/math.test.ts",
        message: "Test assertions removed without adding new ones",
        suggestion: "Fix assertions.",
      },
      {
        ruleId: "custom/no-console-in-api",
        severity: "warn",
        file: "src/app/api/route.ts",
        line: 2,
        column: 3,
        message: "Use `logger.info()` instead of `console.log()`",
        suggestion: "Import logger.",
      },
      {
        ruleId: "env/undeclared-var",
        severity: "error",
        message: "Repository-level finding",
      },
      {
        ruleId: "types/type-escape",
        severity: "warn",
        file: "src/my file#1.ts",
        line: 1,
        column: 1,
        message: "Explicit `any` type bypasses type checking",
      },
    ],
    summary: { files: 2, errors: 3, warnings: 3, durationMs: 64 },
    ...overrides,
  };
}

function cleanReport(overrides: Partial<RunReport> = {}): RunReport {
  return {
    version: "0.4.0",
    mode: "pre-commit",
    strict: false,
    ok: true,
    exitCode: 0,
    files: ["src/app.ts"],
    findings: [],
    summary: { files: 1, errors: 0, warnings: 0, durationMs: 10 },
    ...overrides,
  };
}

describe("SARIF reporter", () => {
  test("produces SARIF v2.1.0 with tool metadata, rule catalog and results", () => {
    const output = formatSarif(sampleReport(), NO_COLOR);
    const sarif = JSON.parse(output) as {
      $schema: string;
      version: string;
      runs: Array<{
        tool: {
          driver: {
            name: string;
            version: string;
            semanticVersion: string;
            rules: Array<{
              id: string;
              shortDescription: { text: string };
              fullDescription?: { text: string };
              help?: { text: string };
              defaultConfiguration: { level: string };
              properties: { category: string };
            }>;
          };
        };
        columnKind: string;
        invocations: Array<{ executionSuccessful: boolean }>;
        results: Array<Record<string, unknown>>;
      }>;
    };

    expect(sarif.$schema).toBe("https://json.schemastore.org/sarif-2.1.0.json");
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs).toHaveLength(1);
    const run = sarif.runs[0]!;
    expect(run.tool.driver.name).toBe("commit-sniffer");
    expect(run.tool.driver.version).toBe("0.4.0");
    expect(run.tool.driver.semanticVersion).toBe("0.4.0");
    expect(run.columnKind).toBe("utf16CodeUnits");
    expect(run.invocations).toEqual([{ executionSuccessful: true }]);

    // 11 built-in rules + the custom rule seen in findings, in deterministic order.
    expect(run.tool.driver.rules).toHaveLength(12);
    expect(run.tool.driver.rules.slice(0, 11).map((rule) => rule.id)).toEqual([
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
    const unsafeRule = run.tool.driver.rules.find((r) => r.id === "security/unsafe-sink")!;
    expect(unsafeRule.shortDescription.text).toContain("XSS");
    expect(unsafeRule.fullDescription?.text).toContain("XSS");
    expect(unsafeRule.help?.text).toContain("Remediation:");
    expect(unsafeRule.defaultConfiguration).toEqual({ level: "error" });
    expect(unsafeRule.properties).toEqual({ category: "Security" });
    const warnRule = run.tool.driver.rules.find((r) => r.id === "deps/unpinned-or-suspicious")!;
    expect(warnRule.defaultConfiguration).toEqual({ level: "warning" });
    const customRule = run.tool.driver.rules.find((r) => r.id === "custom/no-console-in-api")!;
    expect(customRule).toMatchObject({
      shortDescription: { text: "Custom rule custom/no-console-in-api" },
      defaultConfiguration: { level: "warning" },
      properties: { category: "Custom" },
    });

    expect(run.results).toHaveLength(6);
    const ruleIndex = (id: string): number =>
      run.tool.driver.rules.findIndex((rule) => rule.id === id);

    expect(run.results[0]).toEqual({
      ruleId: "security/unsafe-sink",
      ruleIndex: ruleIndex("security/unsafe-sink"),
      level: "error",
      message: { text: "Interpolated template passed to `db.execute()`" },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: "src/app.ts" },
            region: { startLine: 12, startColumn: 5, endLine: 14 },
          },
        },
      ],
      properties: {
        suggestion: "Use parameterized queries.",
        excerpt: "db.execute(`SELECT ${id}`);",
      },
    });

    expect(run.results[1]).toEqual({
      ruleId: "deps/unpinned-or-suspicious",
      ruleIndex: ruleIndex("deps/unpinned-or-suspicious"),
      level: "warning",
      message: { text: "Dependency `wild-card` uses an unpinned version specifier `*`" },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: "package.json" },
            region: { startLine: 5, startColumn: 5 },
          },
        },
      ],
    });

    // File-level finding (no line): artifact location without a region.
    expect(run.results[2]).toEqual({
      ruleId: "tests/test-sabotage",
      ruleIndex: ruleIndex("tests/test-sabotage"),
      level: "error",
      message: { text: "Test assertions removed without adding new ones" },
      locations: [
        {
          physicalLocation: { artifactLocation: { uri: "tests/math.test.ts" } },
        },
      ],
      properties: { suggestion: "Fix assertions." },
    });

    expect(run.results[3]).toMatchObject({
      ruleId: "custom/no-console-in-api",
      ruleIndex: ruleIndex("custom/no-console-in-api"),
      level: "warning",
    });

    // Repository-level finding: no locations.
    expect(run.results[4]).toEqual({
      ruleId: "env/undeclared-var",
      ruleIndex: ruleIndex("env/undeclared-var"),
      level: "error",
      message: { text: "Repository-level finding" },
    });

    // URI encoding for spaces and reserved characters.
    const last = run.results[5] as {
      locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }>;
    };
    expect(last.locations[0]!.physicalLocation.artifactLocation.uri).toBe("src/my%20file%231.ts");

    // Deterministic output.
    expect(formatSarif(sampleReport(), NO_COLOR)).toBe(output);
  });

  test("quiet filters warning results; clean report has empty results but full rule catalog", () => {
    const quiet = JSON.parse(
      formatSarif(sampleReport(), { color: false, quiet: true }),
    ) as { runs: Array<{ results: Array<{ level: string }> }> };
    expect(quiet.runs[0]!.results).toHaveLength(3);
    expect(quiet.runs[0]!.results.every((result) => result.level === "error")).toBe(true);

    const clean = JSON.parse(formatSarif(cleanReport(), NO_COLOR)) as {
      runs: Array<{ results: unknown[]; tool: { driver: { rules: unknown[] } } }>;
    };
    expect(clean.runs[0]!.results).toEqual([]);
    expect(clean.runs[0]!.tool.driver.rules).toHaveLength(11);
  });

  test("ignores color and is routed by formatReport / OUTPUT_FORMATS", () => {
    const report = sampleReport();
    expect(formatReport("sarif", report, { color: true, quiet: false })).toBe(
      formatSarif(report, NO_COLOR),
    );
    expect(OUTPUT_FORMATS).toEqual(["pretty", "compact", "json", "sarif", "markdown"]);
    expect(isOutputFormat("sarif")).toBe(true);
    expect(isOutputFormat("markdown")).toBe(true);
  });
});

describe("Markdown reporter", () => {
  test("renders a heading, summary line and markdown table", () => {
    const output = formatMarkdown(sampleReport(), NO_COLOR);
    const lines = output.split("\n");
    expect(lines[0]).toBe("## commit-sniffer report");
    expect(lines[1]).toBe("");
    expect(lines[2]).toBe(
      "**✖ 3 errors, 3 warnings** · exit 1 · mode: `pre-commit` · 2 files · commit-sniffer v0.4.0",
    );
    expect(lines[3]).toBe("");
    expect(lines[4]).toBe("| Severity | Rule | Location | Message |");
    expect(lines[5]).toBe("| :--- | :--- | :--- | :--- |");
    expect(lines[6]).toBe(
      "| error | `security/unsafe-sink` | `src/app.ts:12:5` | Interpolated template passed to `db.execute()`<br>↳ Use parameterized queries. |",
    );
    expect(lines[7]).toBe(
      "| warn | `deps/unpinned-or-suspicious` | `package.json:5:5` | Dependency `wild-card` uses an unpinned version specifier `*` |",
    );
    expect(lines[8]).toBe(
      "| error | `tests/test-sabotage` | `tests/math.test.ts` | Test assertions removed without adding new ones<br>↳ Fix assertions. |",
    );
    expect(lines[9]).toContain("| warn | `custom/no-console-in-api` | `src/app/api/route.ts:2:3` |");
    expect(lines[10]).toBe(
      "| error | `env/undeclared-var` | repository | Repository-level finding |",
    );
    expect(lines[11]).toContain("| warn | `types/type-escape` | `src/my file#1.ts:1:1` |");
    expect(lines).toHaveLength(12);
  });

  test("renders a clean pass without a table", () => {
    const output = formatMarkdown(cleanReport(), NO_COLOR);
    expect(output).toBe(
      [
        "## commit-sniffer report",
        "",
        "**✔ No policy violations** · exit 0 · mode: `pre-commit` · 1 file · commit-sniffer v0.4.0",
      ].join("\n"),
    );
    expect(output).not.toContain("| Severity |");
  });

  test("escapes pipes and newlines in table cells", () => {
    const report = cleanReport({
      ok: false,
      exitCode: 1,
      findings: [
        {
          ruleId: "custom/pipe",
          severity: "warn",
          file: "src/a.ts",
          line: 3,
          column: 7,
          message: "first | second\nthird line",
          suggestion: "use `a | b`",
        },
      ],
      summary: { files: 1, errors: 0, warnings: 1, durationMs: 1 },
    });
    const output = formatMarkdown(report, NO_COLOR);
    expect(output).toContain(
      "| warn | `custom/pipe` | `src/a.ts:3:7` | first \\| second<br>third line<br>↳ use `a \\| b` |",
    );
  });

  test("strict warnings, base/commit modes, quiet filtering and color independence", () => {
    const strictWarn = cleanReport({
      strict: true,
      ok: false,
      exitCode: 1,
      findings: [
        {
          ruleId: "scope/blast-radius",
          severity: "warn",
          message: "Pre-commit touches many files",
        },
      ],
      summary: { files: 1, errors: 0, warnings: 1, durationMs: 1 },
    });
    const strictOut = formatMarkdown(strictWarn, NO_COLOR);
    expect(strictOut).toContain(
      "**✖ 0 errors, 1 warning** · exit 1, strict · mode: `pre-commit`",
    );
    expect(strictOut).toContain("| warn | `scope/blast-radius` | repository | Pre-commit touches many files |");

    const baseOut = formatMarkdown(cleanReport({ mode: "base", base: "main" }), NO_COLOR);
    expect(baseOut).toContain("mode: `base main`");
    const commitOut = formatMarkdown(
      cleanReport({ mode: "commit", commit: "1234567890abcdef" }),
      NO_COLOR,
    );
    expect(commitOut).toContain("mode: `commit 1234567`");

    const quietOut = formatMarkdown(sampleReport(), { color: false, quiet: true });
    expect(quietOut).not.toContain("| warn |");
    expect(quietOut).toContain("| error | `security/unsafe-sink` |");
    expect(quietOut).toContain("**✖ 3 errors, 3 warnings**");

    const report = sampleReport();
    expect(formatReport("markdown", report, { color: true, quiet: false })).toBe(
      formatMarkdown(report, NO_COLOR),
    );
    expect(formatMarkdown(report, NO_COLOR)).not.toContain("\u001b[");
  });
});

describe("SARIF and Markdown via the CLI", () => {
  test("--format sarif and --format markdown print and write output files", () => {
    const repo = createRepo();
    try {
      repo.write("src/app.ts", "eval(code);\n");

      const sarifOut = runCli(repo.dir, [
        "--only",
        "security/unsafe-sink",
        "--format",
        "sarif",
      ]);
      expect(sarifOut.status).toBe(1);
      const sarif = JSON.parse(sarifOut.stdout) as {
        version: string;
        runs: Array<{
          results: Array<{
            ruleId: string;
            level: string;
            locations: Array<{
              physicalLocation: {
                artifactLocation: { uri: string };
                region: { startLine: number; startColumn: number };
              };
            }>;
          }>;
        }>;
      };
      expect(sarif.version).toBe("2.1.0");
      expect(sarif.runs[0]!.results[0]).toMatchObject({
        ruleId: "security/unsafe-sink",
        level: "error",
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: "src/app.ts" },
              region: { startLine: 1, startColumn: 1 },
            },
          },
        ],
      });

      const markdownOut = runCli(repo.dir, [
        "--only",
        "security/unsafe-sink",
        "--format",
        "markdown",
      ]);
      expect(markdownOut.status).toBe(1);
      expect(markdownOut.stdout).toContain("## commit-sniffer report");
      expect(markdownOut.stdout).toContain("**✖ 1 error, 0 warnings** · exit 1");
      expect(markdownOut.stdout).toContain("| error | `security/unsafe-sink` | `src/app.ts:1:1` |");
      expect(markdownOut.stdout).toContain(
        "| error | `security/unsafe-sink` | `src/app.ts:1:1` | `eval()` executes dynamically generated code",
      );

      const sarifFile = runCli(repo.dir, [
        "--only",
        "security/unsafe-sink",
        "--format",
        "sarif",
        "-o",
        "reports/out.sarif",
      ]);
      expect(sarifFile.status).toBe(1);
      expect(sarifFile.stdout).toBe("");
      const sarifPath = join(repo.dir, "reports/out.sarif");
      expect(existsSync(sarifPath)).toBe(true);
      expect((JSON.parse(readFileSync(sarifPath, "utf8")) as { version: string }).version).toBe(
        "2.1.0",
      );

      const mdFile = runCli(repo.dir, [
        "--only",
        "security/unsafe-sink",
        "--format",
        "markdown",
        "-o",
        "reports/out.md",
      ]);
      expect(mdFile.status).toBe(1);
      expect(mdFile.stdout).toBe("");
      expect(readFileSync(join(repo.dir, "reports/out.md"), "utf8")).toContain(
        "| error | `security/unsafe-sink` | `src/app.ts:1:1` |",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("--agent still defaults to single-line JSON while explicit sarif/markdown formats work", () => {
    const repo = createRepo();
    try {
      repo.write("src/app.ts", "eval(code);\n");
      const agent = runCli(repo.dir, ["--agent", "--only", "security/unsafe-sink"]);
      expect(agent.status).toBe(1);
      expect(agent.stdout.trim().split("\n")).toHaveLength(1);
      expect((JSON.parse(agent.stdout) as RunReport).version).toBe("0.4.0");

      const explicitSarif = runCli(repo.dir, [
        "--agent",
        "--only",
        "security/unsafe-sink",
        "--format",
        "sarif",
      ]);
      expect(explicitSarif.status).toBe(1);
      expect(JSON.parse(explicitSarif.stdout).version).toBe("2.1.0");

      const unknown = runCli(repo.dir, ["--format", "xml"]);
      expect(unknown.status).toBe(2);
      expect(unknown.stderr).toContain('Unknown format "xml"');
      expect(unknown.stderr).toContain("pretty, compact, json, sarif, markdown");
    } finally {
      repo.cleanup();
    }
  });
});
