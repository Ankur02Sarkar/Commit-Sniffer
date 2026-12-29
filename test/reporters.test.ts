import { describe, expect, test } from "bun:test";
import { formatCompact } from "../src/reporters/compact.js";
import { formatJson } from "../src/reporters/json.js";
import { formatReport, isOutputFormat, OUTPUT_FORMATS } from "../src/reporters/index.js";
import { formatPretty } from "../src/reporters/pretty.js";
import type { RunReport } from "../src/types.js";

function makeReport(overrides: Partial<RunReport> = {}): RunReport {
  return {
    version: "0.3.0",
    mode: "pre-commit",
    strict: false,
    ok: false,
    exitCode: 1,
    files: ["package.json", "src/app/checkout/route.ts", "src/auth/session.ts"],
    findings: [
      {
        ruleId: "env/undeclared-var",
        severity: "error",
        file: "src/app/checkout/route.ts",
        line: 42,
        column: 18,
        message: "`STRIPE_TAX_MODE` is not declared in .env.example",
        suggestion: "Did you mean `STRIPE_PRICE_ID`?",
      },
      {
        ruleId: "security/unsafe-sink",
        severity: "error",
        file: "src/app/checkout/route.ts",
        line: 67,
        column: 12,
        message: "Interpolated template passed to `db.execute()`",
        suggestion: "Use parameterized queries or Drizzle `sql` tag.",
      },
      {
        ruleId: "scope/sensitive-zone",
        severity: "warn",
        file: "src/auth/session.ts",
        line: 1,
        column: 1,
        message: "Modified sensitive zone [Authentication] without a matching test update",
      },
    ],
    summary: { files: 3, errors: 2, warnings: 1, durationMs: 64 },
    ...overrides,
  };
}

const NO_COLOR = { color: false, quiet: false };

describe("pretty reporter", () => {
  test("renders header, grouped findings, suggestions and summary", () => {
    const output = formatPretty(makeReport(), NO_COLOR);
    const lines = output.split("\n");

    expect(lines[0]).toBe(
      "commit-sniffer v0.3.0  •  mode: pre-commit  •  3 pre-commit files (64ms)",
    );
    expect(output).toContain("  src/app/checkout/route.ts\n");
    expect(output).toContain("  src/auth/session.ts\n");
    expect(output).toMatch(/42:18\s+error\s+env\/undeclared-var\s+`STRIPE_TAX_MODE`/);
    expect(output).toMatch(/67:12\s+error\s+security\/unsafe-sink\s+Interpolated template/);
    expect(output).toMatch(/1:1\s+warn\s+scope\/sensitive-zone\s+Modified sensitive/);
    expect(output).toContain("↳ Did you mean `STRIPE_PRICE_ID`?");
    expect(output).toContain("↳ Use parameterized queries or Drizzle `sql` tag.");
    expect(output).toContain("─".repeat(72));
    expect(output).toContain("✖ 2 errors, 1 warning  (exit 1)");
    expect(output).toContain("Run `commit-sniffer explain <rule-id>` for remediation details.");
    expect(output).not.toContain("\x1b[");
  });

  test("renders a clean pass", () => {
    const report = makeReport({
      findings: [],
      ok: true,
      exitCode: 0,
      summary: { files: 1, errors: 0, warnings: 0, durationMs: 5 },
    });
    const output = formatPretty(report, NO_COLOR);
    expect(output).toContain("1 pre-commit file (5ms)");
    expect(output).toContain("✔ No policy violations  (exit 0)");
    expect(output).not.toContain("─");
  });

  test("renders warnings-only exit 0 and strict exit 1", () => {
    const warn = makeReport({
      findings: [makeReport().findings[2]!],
      ok: true,
      exitCode: 0,
      summary: { files: 1, errors: 0, warnings: 1, durationMs: 10 },
    });
    const warnOut = formatPretty(warn, NO_COLOR);
    expect(warnOut).toContain("✔ 0 errors, 1 warning  (exit 0)");
    expect(warnOut).not.toContain("explain <rule-id>");

    const strictOut = formatPretty({ ...warn, strict: true, ok: false, exitCode: 1 }, NO_COLOR);
    expect(strictOut).toContain("✖ 0 errors, 1 warning  (exit 1, strict)");
    expect(strictOut).toContain("explain <rule-id>");
  });

  test("quiet hides warnings but keeps full counts", () => {
    const output = formatPretty(makeReport(), { color: false, quiet: true });
    expect(output).not.toContain("Modified sensitive zone");
    expect(output).not.toContain("src/auth/session.ts");
    expect(output).toContain("✖ 2 errors, 1 warning  (exit 1)");
  });

  test("renders repository-level findings and optional excerpts", () => {
    const report = makeReport({
      findings: [
        {
          ruleId: "scope/blast-radius",
          severity: "warn",
          message: "Pre-commit touches 2 files across 1 directory (limit: 1)",
        },
        {
          ruleId: "security/unsafe-sink",
          severity: "error",
          file: "src/a.ts",
          line: 3,
          column: 5,
          message: "Interpolated template passed to `db.execute()`",
          excerpt: "const x = process.env.STRIPE_TAX_MODE;",
        },
      ],
      summary: { files: 2, errors: 1, warnings: 1, durationMs: 8 },
    });
    const output = formatPretty(report, NO_COLOR);
    expect(output).toContain("  repository\n");
    expect(output).toMatch(/\s+-\s+warn\s+scope\/blast-radius\s+Pre-commit touches/);
    expect(output).toContain("│ const x = process.env.STRIPE_TAX_MODE;");
  });

  test("labels base and short commit modes", () => {
    const base = formatPretty(
      makeReport({ mode: "base", base: "origin/main" }),
      NO_COLOR,
    );
    expect(base).toContain("mode: base origin/main");

    const commit = formatPretty(
      makeReport({ mode: "commit", commit: "abcdef1234567890" }),
      NO_COLOR,
    );
    expect(commit).toContain("mode: commit abcdef1");
  });

  test("emits ANSI colors only when color is enabled", () => {
    const colored = formatPretty(makeReport(), { color: true, quiet: false });
    expect(colored).toContain("\x1b[");
    expect(colored).toContain("\x1b[31m");
    expect(colored).toContain("\x1b[33m");
    expect(colored.replace(/\x1b\[[0-9;]*m/g, "")).toBe(
      formatPretty(makeReport(), NO_COLOR),
    );
  });
});

describe("compact reporter", () => {
  test("emits one line per finding in file:line:col format", () => {
    const output = formatCompact(makeReport(), NO_COLOR);
    expect(output.split("\n")).toEqual([
      "src/app/checkout/route.ts:42:18 [error] env/undeclared-var `STRIPE_TAX_MODE` is not declared in .env.example",
      "src/app/checkout/route.ts:67:12 [error] security/unsafe-sink Interpolated template passed to `db.execute()`",
      "src/auth/session.ts:1:1 [warn] scope/sensitive-zone Modified sensitive zone [Authentication] without a matching test update",
    ]);
  });

  test("handles global findings, multiline messages, quiet mode and empty reports", () => {
    const report = makeReport({
      findings: [
        {
          ruleId: "scope/blast-radius",
          severity: "warn",
          message: "line one\n  line two",
        },
        makeReport().findings[0]!,
      ],
    });
    expect(formatCompact(report, NO_COLOR).split("\n")[0]).toBe(
      "repository:1:1 [warn] scope/blast-radius line one line two",
    );

    const quiet = formatCompact(report, { color: false, quiet: true });
    expect(quiet).toBe(
      "src/app/checkout/route.ts:42:18 [error] env/undeclared-var `STRIPE_TAX_MODE` is not declared in .env.example",
    );

    expect(formatCompact(makeReport({ findings: [] }), NO_COLOR)).toBe("");
  });
});

describe("json reporter", () => {
  test("emits the full structured report", () => {
    const report = makeReport();
    const parsed = JSON.parse(formatJson(report, NO_COLOR)) as RunReport;
    expect(parsed).toEqual(report);
    expect(parsed.summary).toEqual({ files: 3, errors: 2, warnings: 1, durationMs: 64 });
    expect(parsed.findings[0]!.suggestion).toBe("Did you mean `STRIPE_PRICE_ID`?");
    expect(formatJson(report, NO_COLOR)).toContain("\n  ");
  });

  test("omits undefined optional fields and supports compact single-line output", () => {
    const report = makeReport({
      findings: [
        {
          ruleId: "scope/blast-radius",
          severity: "warn",
          message: "Pre-commit touches 2 files (limit: 1)",
        },
      ],
    });
    const parsed = JSON.parse(formatJson(report, NO_COLOR)) as { findings: Array<Record<string, unknown>> };
    expect(Object.hasOwn(parsed.findings[0]!, "file")).toBe(false);
    expect(Object.hasOwn(parsed.findings[0]!, "line")).toBe(false);
    expect(Object.hasOwn(parsed.findings[0]!, "suggestion")).toBe(false);

    const compact = formatJson(report, { color: false, quiet: false, compactJson: true });
    expect(compact).not.toContain("\n");
    expect(JSON.parse(compact)).toEqual(report);
  });

  test("quiet mode filters findings to errors without changing summary", () => {
    const parsed = JSON.parse(
      formatJson(makeReport(), { color: false, quiet: true }),
    ) as RunReport;
    expect(parsed.findings).toHaveLength(2);
    expect(parsed.findings.every((f) => f.severity === "error")).toBe(true);
    expect(parsed.summary.warnings).toBe(1);
  });
});

describe("format dispatcher", () => {
  test("routes to pretty, compact and json", () => {
    const report = makeReport();
    expect(OUTPUT_FORMATS).toEqual(["pretty", "compact", "json", "sarif", "markdown"]);
    expect(isOutputFormat("sarif")).toBe(true);
    expect(isOutputFormat("markdown")).toBe(true);
    expect(isOutputFormat("json")).toBe(true);
    expect(formatReport("pretty", report, NO_COLOR)).toContain("commit-sniffer v0.3.0");
    expect(formatReport("compact", report, NO_COLOR)).toContain("src/app/checkout/route.ts:42:18");
    expect(JSON.parse(formatReport("json", report, NO_COLOR)).version).toBe("0.3.0");
  });
});
