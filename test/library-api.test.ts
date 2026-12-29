import { describe, expect, test } from "bun:test";
import {
  BUILTIN_RULES,
  CommitSnifferError,
  CONFIG_FILES,
  ConfigError,
  DEFAULT_ENV_SOURCES,
  DEFAULT_IGNORE,
  DEFAULT_SENSITIVE_ZONES,
  GitError,
  LineIndex,
  OUTPUT_FORMATS,
  RULE_DEFAULTS,
  RULE_IDS,
  UsageError,
  VERSION,
  createCallMatcher,
  createFileParser,
  defineConfig,
  defineRule,
  findAddedCallsInFiles,
  formatReport,
  getRule,
  isOutputFormat,
  listRules,
  loadConfig,
  parseSource,
  parseUserConfig,
  resolveConfig,
  runPreCommit,
  type CustomRuleConfig,
  type ReportOptions,
  type RunReport,
  type UserConfig,
} from "../src/index.js";
import { createRepo } from "./helpers/git-repo.js";

const BASE_REPORT_OPTIONS: ReportOptions = { color: false, quiet: false };

describe("public library API exports", () => {
  test("exports helpers, registries, errors and constants", () => {
    expect(typeof VERSION).toBe("string");
    expect(typeof defineConfig).toBe("function");
    expect(typeof defineRule).toBe("function");
    expect(typeof runPreCommit).toBe("function");
    expect(typeof loadConfig).toBe("function");
    expect(typeof parseUserConfig).toBe("function");
    expect(typeof resolveConfig).toBe("function");
    expect(typeof formatReport).toBe("function");
    expect(typeof parseSource).toBe("function");
    expect(typeof createFileParser).toBe("function");
    expect(typeof createCallMatcher).toBe("function");
    expect(typeof findAddedCallsInFiles).toBe("function");

    expect(RULE_IDS).toHaveLength(11);
    expect(Object.keys(RULE_DEFAULTS)).toHaveLength(11);
    expect(BUILTIN_RULES).toHaveLength(11);
    expect(listRules()).toHaveLength(11);
    expect(getRule("scope/blast-radius")?.id).toBe("scope/blast-radius");
    expect(getRule("nope/rule")).toBeUndefined();
    expect(CONFIG_FILES).toContain("commit-sniffer.config.ts");
    expect(DEFAULT_IGNORE).toContain("**/node_modules/**");
    expect(DEFAULT_ENV_SOURCES).toContain(".env.example");
    expect(DEFAULT_SENSITIVE_ZONES.length).toBeGreaterThan(0);

    expect(OUTPUT_FORMATS).toEqual(["pretty", "compact", "json", "sarif", "markdown"]);
    expect(isOutputFormat("json")).toBe(true);
    expect(isOutputFormat("sarif")).toBe(true);
    expect(isOutputFormat("markdown")).toBe(true);
    expect(isOutputFormat("xml")).toBe(false);

    const cfg = defineConfig({ rules: { "scope/blast-radius": "error" } });
    expect(cfg.rules).toEqual({ "scope/blast-radius": "error" });
    const rule = defineRule({
      id: "custom/example",
      severity: "warn",
      check: () => [],
    });
    expect(rule.id).toBe("custom/example");
    expect(typeof rule.check).toBe("function");
  });

  test("exports error classes with exitCode 2 and names", () => {
    const err = new ConfigError("bad config");
    expect(err).toBeInstanceOf(CommitSnifferError);
    expect(err).toBeInstanceOf(Error);
    expect(err.exitCode).toBe(2);
    expect(err.name).toBe("ConfigError");
    expect(new UsageError("bad usage").name).toBe("UsageError");
    expect(new GitError("bad git").name).toBe("GitError");
    expect(new CommitSnifferError("generic", 1).exitCode).toBe(1);
  });

  test("exports AST and line-index utilities", () => {
    const source = "const x = 1;\n// émoji 😀\nconsole.log(x);\n";
    const parsed = parseSource("src/a.ts", source);
    expect(parsed.program.type).toBe("Program");
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.errorCount).toBe(0);

    const lineIndex = new LineIndex(source);
    expect(lineIndex.positionOf(source.indexOf("console.log"))).toEqual({
      line: 3,
      column: 1,
    });
    expect(lineIndex.lineText(2)).toBe("// émoji 😀");

    const parser = createFileParser(new Map([["src/a.ts", source]]));
    const first = parser("src/a.ts");
    expect(first).toBeDefined();
    expect(parser("src/a.ts")).toBe(first);
    expect(parser("src/a.js")).toBeUndefined();
    expect(parser("README.md")).toBeUndefined();
  });

  test("formats reports programmatically in all formats", async () => {
    const repo = createRepo();
    try {
      repo.write("src/app.ts", "eval(code);\n");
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
                column: hit.column,
                message: "Avoid eval",
                suggestion: "Use explicit logic.",
              }));
            },
          }),
        ],
      });
      const report = await runPreCommit({ cwd: repo.dir, config, only: ["custom/no-eval"] });

      expect(report.version).toBe(VERSION);
      expect(report.mode).toBe("pre-commit");
      expect(report.strict).toBe(false);
      expect(report.ok).toBe(true);
      expect(report.exitCode).toBe(0);
      expect(report.files).toEqual(["src/app.ts"]);
      expect(report.summary).toMatchObject({ files: 1, errors: 0, warnings: 1 });
      expect(typeof report.summary.durationMs).toBe("number");
      expect(report.findings).toHaveLength(1);

      const compact = formatReport("compact", report, BASE_REPORT_OPTIONS);
      expect(compact).toBe("src/app.ts:1:1 [warn] custom/no-eval Avoid eval");
      expect(formatReport("compact", report, { color: false, quiet: true })).toBe("");

      const pretty = formatReport("pretty", report, BASE_REPORT_OPTIONS);
      expect(pretty).toContain("custom/no-eval");
      expect(pretty).toContain("Avoid eval");
      expect(pretty).toContain("✔ 0 errors, 1 warning  (exit 0)");
      expect(pretty).not.toContain("\u001b[");

      const json = formatReport("json", report, BASE_REPORT_OPTIONS);
      expect(JSON.parse(json) as RunReport).toEqual(report);
      const compactJson = formatReport("json", report, {
        color: false,
        quiet: false,
        compactJson: true,
      });
      expect(compactJson).not.toContain("\n");
      expect((JSON.parse(compactJson) as RunReport).findings[0]!.ruleId).toBe("custom/no-eval");
    } finally {
      repo.cleanup();
    }
  });
});

describe("programmatic runPreCommit", () => {
  test("accepts an inline config with custom rules and ignores config files on disk", async () => {
    const repo = createRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({ rules: { "security/unsafe-sink": "off" } }),
      );
      repo.write("src/app.ts", "eval(code);\n");

      const custom: CustomRuleConfig = defineRule({
        id: "custom/inline-eval",
        severity: "warn",
        check(ctx) {
          return ctx.findAddedCalls("eval").map((hit) => ({
            file: hit.file,
            line: hit.line,
            message: "inline eval",
          }));
        },
      });
      const config = defineConfig({ customRules: [custom] });

      const report = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["custom/inline-eval"],
      });
      expect(report.findings).toEqual([
        {
          ruleId: "custom/inline-eval",
          severity: "warn",
          file: "src/app.ts",
          line: 1,
          message: "inline eval",
        },
      ]);

      const strict = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["custom/inline-eval"],
        strict: true,
      });
      expect(strict.strict).toBe(true);
      expect(strict.ok).toBe(false);
      expect(strict.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("rejects config + configPath together and invalid inline config", async () => {
    const repo = createRepo();
    try {
      repo.write("src/app.ts", "export const a = 1;\n");
      await expect(
        runPreCommit({
          cwd: repo.dir,
          config: {},
          configPath: "commit-sniffer.config.ts",
        }),
      ).rejects.toThrow(UsageError);
      await expect(
        runPreCommit({
          cwd: repo.dir,
          config: {},
          configPath: "commit-sniffer.config.ts",
        }),
      ).rejects.toThrow(/Provide either `config` or `configPath`, not both/);

      await expect(
        runPreCommit({
          cwd: repo.dir,
          config: { rules: { "custom/ghost": "error" } } as UserConfig,
        }),
      ).rejects.toThrow(ConfigError);

      await expect(
        runPreCommit({
          cwd: repo.dir,
          config: {
            customRules: [{ id: "custom/no-check" }],
          } as unknown as UserConfig,
        }),
      ).rejects.toThrow(ConfigError);
    } finally {
      repo.cleanup();
    }
  });

  test("loadConfig/parseUserConfig expose the loaded configuration", async () => {
    const repo = createRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({ rules: { "scope/blast-radius": "error" }, scope: { maxFiles: 5 } }),
      );
      const loaded = await loadConfig({ cwd: repo.dir });
      expect(loaded.source).toContain(".commit-snifferrc.json");
      expect(loaded.config.rules["scope/blast-radius"]).toBe("error");
      expect(loaded.config.scope.maxFiles).toBe(5);

      const parsed = parseUserConfig({ deps: { allowlist: ["left-pad"] } });
      expect(parsed.deps.allowlist).toEqual(["left-pad"]);
      expect(parsed.rules["security/hardcoded-secret"]).toBe("error");

      const resolved = resolveConfig();
      expect(resolved.customRules).toEqual([]);
      expect(resolved.rules).toEqual(RULE_DEFAULTS);

      await expect(
        loadConfig({ cwd: repo.dir, configPath: "missing.json" }),
      ).rejects.toThrow(ConfigError);
    } finally {
      repo.cleanup();
    }
  });

  test("passes target and files options through the programmatic API", async () => {
    const repo = createRepo();
    try {
      repo.write("src/a.ts", "export const a = 1;\n");
      repo.write("src/b.ts", "export const b = 2;\n");
      repo.commit("base");
      repo.write("src/a.ts", "export const a = 2;\n");
      repo.write("src/b.ts", "export const b = 3;\n");
      repo.add("src/a.ts");

      const staged = await runPreCommit({
        cwd: repo.dir,
        target: { mode: "staged" },
        files: ["src/**"],
        config: { rules: { "scope/blast-radius": "off" } },
        only: ["scope/blast-radius"],
      });
      expect(staged.mode).toBe("staged");
      expect(staged.files).toEqual(["src/a.ts"]);
      expect(staged.findings).toEqual([]);

      const working = await runPreCommit({
        cwd: repo.dir,
        target: { mode: "working" },
        config: { rules: { "scope/blast-radius": "off" } },
        only: ["scope/blast-radius"],
      });
      expect(working.mode).toBe("working");
      // Working mode diffs against the index: src/a.ts is already staged, only src/b.ts differs.
      expect(working.files).toEqual(["src/b.ts"]);
    } finally {
      repo.cleanup();
    }
  });
});
