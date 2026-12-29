import { describe, expect, test } from "bun:test";
import {
  ConfigError,
  CommitSnifferError,
  UsageError,
  defineConfig,
  defineRule,
  parseUserConfig,
  runPreCommit,
  type CustomRuleConfig,
  type RuleFinding,
} from "../src/index.js";
import { createRepo, runCli, type FixtureRepo } from "./helpers/git-repo.js";

function pretty(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

const NO_CONSOLE_CONFIG = [
  'import { defineConfig, defineRule } from "commit-sniffer";',
  "",
  "export default defineConfig({",
  "  customRules: [",
  "    defineRule({",
  '      id: "custom/no-console-in-api",',
  '      severity: "warn",',
  '      description: "Avoid raw console.log in API routes; use structured logger.",',
  '      category: "API Hygiene",',
  '      docs: "Detailed custom docs for the API console rule.",',
  '      matchFiles: ["src/app/api/**/*.ts"],',
  "      check(ctx) {",
  '        return ctx.findAddedCalls("console.log").map((hit) => ({',
  "          file: hit.file,",
  "          line: hit.line,",
  "          column: hit.column,",
  "          endLine: hit.endLine,",
  '          message: "Use `logger.info()` instead of `console.log()` in API routes.",',
  '          suggestion: "Import `logger` from `@/lib/logger`.",',
  "          excerpt: hit.excerpt,",
  "        }));",
  "      },",
  "    }),",
  "  ],",
  "});",
  "",
].join("\n");

function customRule(repo: FixtureRepo): void {
  repo.write("commit-sniffer.config.ts", NO_CONSOLE_CONFIG);
  repo.commit("config");
}

describe("custom rules: TypeScript config and ctx.findAddedCalls", () => {
  test("runs a custom rule loaded from commit-sniffer.config.ts with matchFiles scoping", async () => {
    const repo = createRepo();
    try {
      customRule(repo);
      repo.write(
        "src/app/api/checkout/route.ts",
        [
          "export async function POST() {",
          '  console.log("debug", checkout);',
          '  console.warn("legacy");',
          "}",
          "",
        ].join("\n"),
      );
      repo.write("src/lib/util.ts", 'console.log("not api");\n');

      const report = await runPreCommit({
        cwd: repo.dir,
        only: ["custom/no-console-in-api"],
      });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]).toEqual({
        ruleId: "custom/no-console-in-api",
        severity: "warn",
        file: "src/app/api/checkout/route.ts",
        line: 2,
        column: 3,
        endLine: 2,
        message: "Use `logger.info()` instead of `console.log()` in API routes.",
        suggestion: "Import `logger` from `@/lib/logger`.",
        excerpt: 'console.log("debug", checkout);',
      });
      expect(report.exitCode).toBe(0);

      const strict = await runPreCommit({
        cwd: repo.dir,
        only: ["custom/no-console-in-api"],
        strict: true,
      });
      expect(strict.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("ctx.findAddedCalls supports wildcard patterns, arrays, constructors and only added lines", async () => {
    const repo = createRepo();
    try {
      repo.write("src/base.ts", 'console.log("old");\n');
      repo.commit("base");
      repo.write(
        "src/app.ts",
        [
          'console.log("a");',
          'console.error("b");',
          'other.log("c");',
          "eval(code);",
          'new Function("x");',
          "",
        ].join("\n"),
      );

      const observed: Array<{ file: string; line: number; column: number; callee: string; excerpt: string }> = [];
      const config = defineConfig({
        customRules: [
          defineRule({
            id: "custom/console",
            severity: "warn",
            check(ctx) {
              return ctx.findAddedCalls("console.*").map((hit) => ({
                file: hit.file,
                line: hit.line,
                column: hit.column,
                message: `Callee ${hit.callee}`,
                excerpt: hit.excerpt,
              }));
            },
          }),
          defineRule({
            id: "custom/execute",
            severity: "error",
            check(ctx) {
              return ctx.findAddedCalls(["eval", "Function"]).map((hit) => ({
                file: hit.file,
                line: hit.line,
                message: hit.callee,
              }));
            },
          }),
          defineRule({
            id: "custom/observe",
            severity: "warn",
            check(ctx) {
              observed.push(...ctx.findAddedCalls("console.log"));
              return [];
            },
          }),
        ],
      });

      const report = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["custom/console", "custom/execute"],
      });
      expect(report.findings.map((f) => [f.file, f.line, f.ruleId, f.message])).toEqual([
        ["src/app.ts", 1, "custom/console", "Callee console.log"],
        ["src/app.ts", 2, "custom/console", "Callee console.error"],
        ["src/app.ts", 4, "custom/execute", "eval"],
        ["src/app.ts", 5, "custom/execute", "Function"],
      ]);
      expect(report.exitCode).toBe(1);

      await runPreCommit({ cwd: repo.dir, config, only: ["custom/observe"] });
      expect(observed.map((h) => [h.file, h.line, h.column, h.callee, h.excerpt])).toEqual([
        ["src/app.ts", 1, 1, "console.log", 'console.log("a");'],
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("matchFiles scopes ctx.files and skips the rule when no files match", async () => {
    const repo = createRepo();
    try {
      repo.write("src/app/a.ts", "export const a = 1;\n");
      repo.write("src/other/b.ts", "export const b = 2;\n");

      const seen: string[][] = [];
      let calls = 0;
      const config = defineConfig({
        customRules: [
          defineRule({
            id: "custom/scoped",
            severity: "warn",
            matchFiles: ["src/app/**"],
            check(ctx) {
              calls++;
              seen.push(ctx.files.map((file) => file.path));
              return ctx.files.map((file) => ({
                file: file.path,
                line: 1,
                message: "scoped finding",
              }));
            },
          }),
        ],
      });

      const report = await runPreCommit({ cwd: repo.dir, config, only: ["custom/scoped"] });
      expect(calls).toBe(1);
      expect(seen).toEqual([["src/app/a.ts"]]);
      expect(report.findings.map((f) => [f.file, f.ruleId, f.message])).toEqual([
        ["src/app/a.ts", "custom/scoped", "scoped finding"],
      ]);

      repo.remove("src/app/a.ts");
      const noMatch = await runPreCommit({ cwd: repo.dir, config, only: ["custom/scoped"] });
      expect(calls).toBe(1);
      expect(noMatch.findings).toEqual([]);

      // Empty matchFiles means all files are visible.
      const seenAll: string[] = [];
      const allConfig = defineConfig({
        customRules: [
          defineRule({
            id: "custom/all",
            severity: "warn",
            matchFiles: [],
            check(ctx) {
              seenAll.push(...ctx.files.map((file) => file.path));
              return [];
            },
          }),
        ],
      });
      await runPreCommit({ cwd: repo.dir, config: allConfig, only: ["custom/all"] });
      expect(seenAll).toEqual(["src/other/b.ts"]);
    } finally {
      repo.cleanup();
    }
  });
});

describe("custom rules: severities, filtering and suppression", () => {
  function alertRule(overrides: Partial<CustomRuleConfig> = {}): CustomRuleConfig {
    return defineRule({
      id: "custom/no-alert",
      description: "Avoid alert()",
      check(ctx) {
        return ctx.findAddedCalls("alert").map((hit) => ({
          file: hit.file,
          line: hit.line,
          column: hit.column,
          message: "Avoid alert()",
        }));
      },
      ...overrides,
    });
  }

  test("defaults to warn, honors severity and rules overrides, and supports off", async () => {
    const repo = createRepo();
    try {
      repo.write("src/a.ts", 'alert("hi");\n');

      const defaultConfig = defineConfig({ customRules: [alertRule()] });
      const defaultWarn = await runPreCommit({
        cwd: repo.dir,
        config: defaultConfig,
        only: ["custom/no-alert"],
      });
      expect(defaultWarn.findings).toHaveLength(1);
      expect(defaultWarn.findings[0]).toMatchObject({
        ruleId: "custom/no-alert",
        severity: "warn",
        file: "src/a.ts",
        line: 1,
      });
      expect(defaultWarn.exitCode).toBe(0);

      const errorConfig = defineConfig({
        rules: { "custom/no-alert": "error" },
        customRules: [alertRule()],
      });
      const errorReport = await runPreCommit({
        cwd: repo.dir,
        config: errorConfig,
        only: ["custom/no-alert"],
      });
      expect(errorReport.findings[0]!.severity).toBe("error");
      expect(errorReport.exitCode).toBe(1);

      const offConfig = defineConfig({
        rules: { "custom/no-alert": "off" },
        customRules: [alertRule()],
      });
      const offReport = await runPreCommit({
        cwd: repo.dir,
        config: offConfig,
        only: ["custom/no-alert"],
      });
      expect(offReport.findings).toEqual([]);

      const ruleOffConfig = defineConfig({
        customRules: [alertRule({ severity: "off" })],
      });
      const ruleOff = await runPreCommit({
        cwd: repo.dir,
        config: ruleOffConfig,
        only: ["custom/no-alert"],
      });
      expect(ruleOff.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("supports only/skip filtering and rejects unknown custom rule ids", async () => {
    const repo = createRepo();
    try {
      repo.write("src/a.ts", 'alert("hi");\n');
      const config = defineConfig({
        customRules: [
          alertRule(),
          defineRule({
            id: "custom/second",
            severity: "warn",
            check(ctx) {
              return ctx.files.map((file) => ({
                file: file.path,
                line: 1,
                message: "second finding",
              }));
            },
          }),
        ],
      });

      const both = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["custom/no-alert", "custom/second"],
      });
      expect(both.findings.map((f) => f.ruleId).sort()).toEqual([
        "custom/no-alert",
        "custom/second",
      ]);

      const skipped = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["custom/no-alert", "custom/second"],
        skip: ["custom/no-alert"],
      });
      expect(skipped.findings.map((f) => f.ruleId)).toEqual(["custom/second"]);

      await expect(
        runPreCommit({ cwd: repo.dir, config, only: ["custom/missing"] }),
      ).rejects.toThrow(UsageError);
      await expect(
        runPreCommit({ cwd: repo.dir, config, only: ["custom/missing"] }),
      ).rejects.toThrow(/Unknown rule id: custom\/missing/);
    } finally {
      repo.cleanup();
    }
  });

  test("supports inline suppressions for custom rule ids and strict reason checks", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "src/a.ts",
        [
          "// commit-sniffer-ignore-next-line custom/no-alert -- reviewed",
          'alert("hi");',
          "",
        ].join("\n"),
      );
      const config = defineConfig({ customRules: [alertRule()] });
      const suppressed = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["custom/no-alert"],
      });
      expect(suppressed.findings).toEqual([]);
      const strictWithReason = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["custom/no-alert"],
        strict: true,
      });
      expect(strictWithReason.findings).toEqual([]);
      expect(strictWithReason.exitCode).toBe(0);

      repo.write(
        "src/a.ts",
        ["// commit-sniffer-ignore-next-line custom/no-alert", 'alert("hi");', ""].join("\n"),
      );
      const nonStrict = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["custom/no-alert"],
      });
      expect(nonStrict.findings).toEqual([]);
      const strict = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["custom/no-alert"],
        strict: true,
      });
      expect(strict.findings.map((f) => f.ruleId)).toEqual(["suppression/no-reason"]);
      expect(strict.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("supports async checks, per-finding severity and wraps errors/invalid results", async () => {
    const repo = createRepo();
    try {
      repo.write("src/a.ts", "const a = 1;\n");

      const asyncConfig = defineConfig({
        customRules: [
          defineRule({
            id: "custom/async",
            severity: "warn",
            async check() {
              await Promise.resolve();
              return [
                { message: "async finding" },
                { message: "escalated", severity: "error" },
              ];
            },
          }),
        ],
      });
      const report = await runPreCommit({
        cwd: repo.dir,
        config: asyncConfig,
        only: ["custom/async"],
      });
      expect(report.findings).toEqual([
        {
          ruleId: "custom/async",
          severity: "warn",
          message: "async finding",
        },
        {
          ruleId: "custom/async",
          severity: "error",
          message: "escalated",
        },
      ]);
      expect(report.exitCode).toBe(1);

      const boomConfig = defineConfig({
        customRules: [
          defineRule({
            id: "custom/boom",
            check() {
              throw new Error("boom");
            },
          }),
        ],
      });
      await expect(
        runPreCommit({ cwd: repo.dir, config: boomConfig, only: ["custom/boom"] }),
      ).rejects.toThrow(CommitSnifferError);
      await expect(
        runPreCommit({ cwd: repo.dir, config: boomConfig, only: ["custom/boom"] }),
      ).rejects.toThrow("Rule custom/boom failed: boom");

      const badResultConfig = defineConfig({
        customRules: [
          defineRule({
            id: "custom/bad-result",
            check() {
              return "not an array" as unknown as RuleFinding[];
            },
          }),
        ],
      });
      await expect(
        runPreCommit({ cwd: repo.dir, config: badResultConfig, only: ["custom/bad-result"] }),
      ).rejects.toThrow(/returned an invalid result/);

      const badFindingConfig = defineConfig({
        customRules: [
          defineRule({
            id: "custom/bad-finding",
            check() {
              return [{ message: 123 } as unknown as RuleFinding];
            },
          }),
        ],
      });
      await expect(
        runPreCommit({ cwd: repo.dir, config: badFindingConfig, only: ["custom/bad-finding"] }),
      ).rejects.toThrow(/invalid finding at index 0/);
    } finally {
      repo.cleanup();
    }
  });
});

describe("custom rules: configuration validation", () => {
  test("normalizes valid custom rules and allows rules overrides for custom ids", () => {
    const cfg = parseUserConfig({
      rules: { "custom/x": "error" },
      customRules: [
        { id: "custom/x", description: "My rule", check: () => [] },
        {
          id: "custom/y",
          severity: "off",
          docs: "Long docs",
          category: "Team",
          matchFiles: ["src/**"],
          check: () => [],
        },
      ],
    });
    expect(cfg.rules["custom/x"]).toBe("error");
    expect(cfg.customRules[0]).toMatchObject({
      id: "custom/x",
      severity: "warn",
      description: "My rule",
      category: "Custom",
      matchFiles: [],
    });
    expect(cfg.customRules[0]!.docs).toBe("My rule");
    expect(cfg.customRules[1]).toMatchObject({
      id: "custom/y",
      severity: "off",
      description: "Custom rule custom/y",
      docs: "Long docs",
      category: "Team",
      matchFiles: ["src/**"],
    });
    expect(typeof cfg.customRules[0]!.check).toBe("function");
  });

  test("rejects malformed custom rules, conflicts and unknown rule overrides", () => {
    const okCheck = () => [];

    expect(() =>
      parseUserConfig({
        customRules: [{ id: "custom/no-check", severity: "warn" }],
      }),
    ).toThrow(ConfigError);
    expect(() =>
      parseUserConfig({
        customRules: [{ id: "custom/no-check", severity: "warn" }],
      }),
    ).toThrow(/must define a check\(ctx\) function/);

    expect(() =>
      parseUserConfig({
        customRules: [{ id: "security/unsafe-sink", check: okCheck }],
      }),
    ).toThrow(/conflicts with a built-in rule/);

    expect(() =>
      parseUserConfig({
        customRules: [{ id: "suppression/no-reason", check: okCheck }],
      }),
    ).toThrow(/is reserved/);

    expect(() =>
      parseUserConfig({
        customRules: [
          { id: "custom/dup", check: okCheck },
          { id: "custom/dup", check: okCheck },
        ],
      }),
    ).toThrow(/Duplicate custom rule id "custom\/dup"/);

    expect(() =>
      parseUserConfig({
        rules: { "custom/ghost": "error" },
      }),
    ).toThrow(/Unknown rule id "custom\/ghost"/);

    expect(() =>
      parseUserConfig({
        customRules: [{ id: " custom/space", check: okCheck }],
      }),
    ).toThrow(/must not be empty or have leading\/trailing whitespace/);

    expect(() =>
      parseUserConfig({
        customRules: [{ id: "custom/bad-match", matchFiles: "src/**", check: okCheck }],
      }),
    ).toThrow(ConfigError);

    expect(() =>
      parseUserConfig({
        customRules: [{ id: "custom/bad-severity", severity: "fatal", check: okCheck }],
      }),
    ).toThrow(ConfigError);

    expect(() =>
      parseUserConfig({
        customRules: [{ id: "custom/missing-id", severity: "warn", check: okCheck }, { check: okCheck }],
      }),
    ).toThrow(ConfigError);

    expect(() =>
      parseUserConfig({
        customRules: "not-an-array",
      }),
    ).toThrow(ConfigError);
  });

  test("rejects JSON configs declaring customRules without functions", async () => {
    const repo = createRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        pretty({
          customRules: [{ id: "custom/no-console", severity: "warn" }],
        }),
      );
      const res = runCli(repo.dir, ["rules"]);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("Invalid config");
      expect(res.stderr).toContain("check(ctx)");
    } finally {
      repo.cleanup();
    }
  });
});

describe("custom rules: CLI integration", () => {
  test("rules, explain, check and --agent include custom rules", () => {
    const repo = createRepo();
    try {
      repo.write("commit-sniffer.config.ts", NO_CONSOLE_CONFIG);
      repo.write(
        "src/app/api/checkout/route.ts",
        ['console.log("debug");', ""].join("\n"),
      );

      const rulesJson = runCli(repo.dir, ["rules", "--format", "json"]);
      expect(rulesJson.status).toBe(0);
      const parsed = JSON.parse(rulesJson.stdout) as {
        rules: Array<{ id: string; custom?: boolean; category: string; description: string }>;
      };
      expect(parsed.rules.some((r) => r.id === "custom/no-console-in-api")).toBe(true);
      expect(parsed.rules.find((r) => r.id === "custom/no-console-in-api")).toMatchObject({
        severity: "warn",
        defaultSeverity: "warn",
        category: "API Hygiene",
        description: "Avoid raw console.log in API routes; use structured logger.",
        custom: true,
      });

      const rulesText = runCli(repo.dir, ["rules", "--no-color"]);
      expect(rulesText.status).toBe(0);
      expect(rulesText.stdout).toContain("custom/no-console-in-api");
      expect(rulesText.stdout).toContain("API Hygiene");
      expect(rulesText.stdout).toContain("Avoid raw console.log in API routes");

      const explain = runCli(repo.dir, ["explain", "custom/no-console-in-api", "--no-color"]);
      expect(explain.status).toBe(0);
      expect(explain.stdout).toContain("custom/no-console-in-api — API Hygiene");
      expect(explain.stdout).toContain("Severity: warn (default: warn)");
      expect(explain.stdout).toContain("Detailed custom docs for the API console rule.");

      const unknown = runCli(repo.dir, ["explain", "custom/unknown"]);
      expect(unknown.status).toBe(2);
      expect(unknown.stderr).toContain('Unknown rule id "custom/unknown"');

      const prettyOut = runCli(repo.dir, ["--only", "custom/no-console-in-api", "--no-color"]);
      expect(prettyOut.status).toBe(0);
      expect(prettyOut.stdout).toContain("custom/no-console-in-api");
      expect(prettyOut.stdout).toContain("Use `logger.info()` instead of `console.log()` in API routes.");
      expect(prettyOut.stdout).toContain("✔ 0 errors, 1 warning  (exit 0)");

      const strictOut = runCli(repo.dir, [
        "--only",
        "custom/no-console-in-api",
        "--strict",
        "--no-color",
      ]);
      expect(strictOut.status).toBe(1);
      expect(strictOut.stdout).toContain("(exit 1, strict)");

      const agent = runCli(repo.dir, ["--only", "custom/no-console-in-api", "--agent"]);
      expect(agent.status).toBe(0);
      const report = JSON.parse(agent.stdout) as {
        findings: Array<{ ruleId: string; file: string; line: number }>;
      };
      expect(report.findings).toEqual([
        expect.objectContaining({
          ruleId: "custom/no-console-in-api",
          file: "src/app/api/checkout/route.ts",
          line: 1,
        }),
      ]);

      const skipped = runCli(repo.dir, ["--skip", "custom/no-console-in-api", "--no-color"]);
      expect(skipped.status).toBe(0);
      expect(skipped.stdout).not.toContain("custom/no-console-in-api");
    } finally {
      repo.cleanup();
    }
  });

  test("check --only works for inline config custom rules via the library API", async () => {
    const repo = createRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({ rules: { "security/unsafe-sink": "off" } }),
      );
      repo.write("src/a.ts", "eval(code);\n");
      const config = defineConfig({
        customRules: [
          defineRule({
            id: "custom/no-eval",
            severity: "warn",
            description: "Avoid eval",
            check(ctx) {
              return ctx.findAddedCalls("eval").map((hit) => ({
                file: hit.file,
                line: hit.line,
                message: "Avoid eval",
              }));
            },
          }),
        ],
      });
      const report = await runPreCommit({ cwd: repo.dir, config, only: ["custom/no-eval"] });
      expect(report.findings).toEqual([
        { ruleId: "custom/no-eval", severity: "warn", file: "src/a.ts", line: 1, message: "Avoid eval" },
      ]);
    } finally {
      repo.cleanup();
    }
  });
});
