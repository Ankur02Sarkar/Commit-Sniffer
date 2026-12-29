import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config/loader.js";
import {
  DEFAULT_IGNORE,
  RULE_DEFAULTS,
  parseUserConfig,
  resolveConfig,
} from "../src/config/schema.js";
import { runPreCommit } from "../src/engine.js";
import { ConfigError, UsageError } from "../src/errors.js";
import { createRepo } from "./helpers/git-repo.js";

describe("config schema", () => {
  test("resolves documented defaults", () => {
    const cfg = resolveConfig();
    expect(cfg.rules).toEqual(RULE_DEFAULTS);
    expect(cfg.scope.maxFiles).toBe(25);
    expect(cfg.scope.maxLinesAdded).toBe(800);
    expect(cfg.ignore).toEqual(DEFAULT_IGNORE);
    expect(cfg.env.sources).toContain(".env.example");
    expect(cfg.deps.blockUnpinned).toBe(true);
    expect(cfg.deps.allowInstallScripts).toEqual([]);
    expect(cfg.deps.allowlist).toEqual([]);
    expect(cfg.scope.sensitiveZones.length).toBeGreaterThan(0);
  });

  test("merges partial config and keeps default ignore patterns", () => {
    const cfg = parseUserConfig({
      ignore: ["fixtures/**"],
      rules: { "scope/blast-radius": "error" },
      scope: { maxFiles: 3 },
      deps: { allowInstallScripts: ["esbuild"] },
      env: { ignoreVars: ["VERCEL_URL"] },
    });
    expect(cfg.rules["scope/blast-radius"]).toBe("error");
    expect(cfg.rules["env/undeclared-var"]).toBe("error");
    expect(cfg.scope.maxFiles).toBe(3);
    expect(cfg.scope.maxLinesAdded).toBe(800);
    expect(cfg.ignore).toContain("**/node_modules/**");
    expect(cfg.ignore).toContain("fixtures/**");
    expect(cfg.deps.allowInstallScripts).toEqual(["esbuild"]);
    expect(cfg.env.ignoreVars).toEqual(["VERCEL_URL"]);
  });

  test("accepts the documented sample config shape", () => {
    const cfg = parseUserConfig({
      ignore: ["**/dist/**", "**/coverage/**", "**/*.generated.ts", "fixtures/**"],
      rules: {
        "env/undeclared-var": "error",
        "deps/install-script": "error",
        "deps/lockfile-drift": "error",
        "security/unsafe-sink": "error",
        "security/hardcoded-secret": "error",
        "tests/test-sabotage": "error",
        "scope/sensitive-zone": "warn",
        "scope/blast-radius": "warn",
        "tests/missing-test-update": "warn",
        "types/type-escape": "off",
      },
      env: {
        sources: [".env.example", "docker-compose.yml", "wrangler.toml", "src/env.ts"],
        ignoreVars: ["VERCEL_URL", "NEXT_RUNTIME"],
      },
      deps: {
        allowInstallScripts: ["esbuild", "sharp", "prisma"],
        allowlist: [],
        blockUnpinned: true,
      },
      scope: {
        maxFiles: 25,
        maxLinesAdded: 800,
        sensitiveZones: [
          { name: "Authentication", pattern: "src/auth/**", requireTests: true },
        ],
      },
      customRules: [
        {
          id: "custom/no-console-in-api",
          severity: "warn",
          description: "Avoid raw console.log in API routes; use structured logger.",
          matchFiles: ["src/app/api/**/*.ts"],
          check: () => [],
        },
      ],
    });
    expect(cfg.rules["types/type-escape"]).toBe("off");
    expect(cfg.scope.sensitiveZones).toHaveLength(1);
    expect(cfg.scope.sensitiveZones[0]!.requireTests).toBe(true);
    expect(cfg.customRules).toHaveLength(1);
    expect(cfg.customRules[0]!.id).toBe("custom/no-console-in-api");
    expect(cfg.customRules[0]!.matchFiles).toEqual(["src/app/api/**/*.ts"]);
    expect(typeof cfg.customRules[0]!.check).toBe("function");
  });

  test("rejects unknown rule ids and invalid values with readable errors", () => {
    expect(() => parseUserConfig({ rules: { "env/nope": "error" } })).toThrow(ConfigError);
    expect(() => parseUserConfig({ rules: { "env/nope": "error" } })).toThrow(
      /Unknown rule id "env\/nope"/,
    );
    expect(() => parseUserConfig({ rules: { "scope/blast-radius": "fatal" } })).toThrow(ConfigError);
    expect(() => parseUserConfig({ scope: { maxFiles: 0 } })).toThrow(ConfigError);
    expect(() => parseUserConfig({ unknownKey: true })).toThrow(/Unrecognized key/);
    expect(() => parseUserConfig({ scope: { maxFiles: 1, bogus: 2 } })).toThrow(ConfigError);
  });
});

describe("config loader", () => {
  test("uses defaults when no config file exists", async () => {
    const repo = createRepo();
    try {
      const loaded = await loadConfig({ cwd: repo.dir });
      expect(loaded.source).toBeNull();
      expect(loaded.config.rules).toEqual(RULE_DEFAULTS);
    } finally {
      repo.cleanup();
    }
  });

  test("loads .commit-snifferrc.json", async () => {
    const repo = createRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({ rules: { "scope/blast-radius": "error" }, scope: { maxFiles: 2 } }),
      );
      const loaded = await loadConfig({ cwd: repo.dir });
      expect(loaded.source).toContain(".commit-snifferrc.json");
      expect(loaded.config.rules["scope/blast-radius"]).toBe("error");
      expect(loaded.config.scope.maxFiles).toBe(2);
    } finally {
      repo.cleanup();
    }
  });

  test("loads commit-sniffer.config.mjs", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "commit-sniffer.config.mjs",
        `export default { rules: { "scope/blast-radius": "off" }, scope: { maxLinesAdded: 10 } };\n`,
      );
      const loaded = await loadConfig({ cwd: repo.dir });
      expect(loaded.source).toContain("commit-sniffer.config.mjs");
      expect(loaded.config.rules["scope/blast-radius"]).toBe("off");
      expect(loaded.config.scope.maxLinesAdded).toBe(10);
    } finally {
      repo.cleanup();
    }
  });

  test("loads commit-sniffer.config.ts importing defineConfig from commit-sniffer", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "commit-sniffer.config.ts",
        [
          `import { defineConfig } from "commit-sniffer";`,
          `export default defineConfig({`,
          `  scope: { maxFiles: 4 },`,
          `  rules: { "scope/blast-radius": "error" },`,
          `  ignore: ["fixtures/**"],`,
          `});`,
          ``,
        ].join("\n"),
      );
      const loaded = await loadConfig({ cwd: repo.dir });
      expect(loaded.source).toContain("commit-sniffer.config.ts");
      expect(loaded.config.scope.maxFiles).toBe(4);
      expect(loaded.config.rules["scope/blast-radius"]).toBe("error");
      expect(loaded.config.ignore).toContain("fixtures/**");
    } finally {
      repo.cleanup();
    }
  });

  test("prefers commit-sniffer.config.ts over other config files", async () => {
    const repo = createRepo();
    try {
      repo.write(".commit-snifferrc.json", JSON.stringify({ scope: { maxFiles: 10 } }));
      repo.write("commit-sniffer.config.mjs", `export default { scope: { maxFiles: 20 } };\n`);
      repo.write("commit-sniffer.config.ts", `export default { scope: { maxFiles: 30 } };\n`);
      const loaded = await loadConfig({ cwd: repo.dir });
      expect(loaded.config.scope.maxFiles).toBe(30);
    } finally {
      repo.cleanup();
    }
  });

  test("loads an explicit config path and errors when missing", async () => {
    const repo = createRepo();
    try {
      repo.write("configs/sniffer.json", JSON.stringify({ scope: { maxFiles: 7 } }));
      const loaded = await loadConfig({ cwd: repo.dir, configPath: "configs/sniffer.json" });
      expect(loaded.config.scope.maxFiles).toBe(7);

      await expect(
        loadConfig({ cwd: repo.dir, configPath: "configs/missing.json" }),
      ).rejects.toThrow("Config file not found: configs/missing.json");
    } finally {
      repo.cleanup();
    }
  });

  test("reports invalid JSON, unknown extensions, missing default exports and syntax errors", async () => {
    const repo = createRepo();
    try {
      repo.write("bad.json", "{ not json");
      await expect(loadConfig({ cwd: repo.dir, configPath: "bad.json" })).rejects.toThrow(
        /Failed to parse JSON config/,
      );

      repo.write("config.yaml", "rules: {}\n");
      await expect(loadConfig({ cwd: repo.dir, configPath: "config.yaml" })).rejects.toThrow(
        /Unsupported config file extension/,
      );

      repo.write("no-default.ts", "export const x = 1;\n");
      await expect(loadConfig({ cwd: repo.dir, configPath: "no-default.ts" })).rejects.toThrow(
        /must have a default export/,
      );

      repo.write("broken.ts", "export default {\n");
      await expect(loadConfig({ cwd: repo.dir, configPath: "broken.ts" })).rejects.toThrow(
        /Failed to load config/,
      );

      repo.write("invalid-shape.json", JSON.stringify({ rules: { "nope/id": "error" } }));
      await expect(loadConfig({ cwd: repo.dir, configPath: "invalid-shape.json" })).rejects.toThrow(
        /Unknown rule id/,
      );
    } finally {
      repo.cleanup();
    }
  });
});

describe("rule selection and overrides through runPreCommit", () => {
  function setupRepo(): ReturnType<typeof createRepo> {
    const repo = createRepo();
    repo.write(".commit-snifferrc.json", JSON.stringify({ scope: { maxFiles: 1 } }));
    repo.commit("config");
    repo.write("a.ts", "a\n");
    repo.write("b.ts", "b\n");
    return repo;
  }

  test("applies config severity and --strict", async () => {
    const repo = setupRepo();
    try {
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.severity).toBe("warn");
      expect(report.findings[0]!.ruleId).toBe("scope/blast-radius");
      expect(report.exitCode).toBe(0);
      expect(report.ok).toBe(true);
      expect(report.strict).toBe(false);

      const strict = await runPreCommit({ cwd: repo.dir, strict: true });
      expect(strict.exitCode).toBe(1);
      expect(strict.ok).toBe(false);
      expect(strict.strict).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  test("respects rules severity overrides including off", async () => {
    const repo = setupRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({ rules: { "scope/blast-radius": "error" }, scope: { maxFiles: 1 } }),
      );
      repo.add(".commit-snifferrc.json");
      repo.git("commit", "-q", "-m", "config error severity");
      const asError = await runPreCommit({ cwd: repo.dir });
      expect(asError.findings[0]!.severity).toBe("error");
      expect(asError.exitCode).toBe(1);

      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({ rules: { "scope/blast-radius": "off" }, scope: { maxFiles: 1 } }),
      );
      repo.add(".commit-snifferrc.json");
      repo.git("commit", "-q", "-m", "config off");
      const off = await runPreCommit({ cwd: repo.dir });
      expect(off.findings).toHaveLength(0);
      expect(off.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("filters rules with only/skip and rejects unknown ids", async () => {
    const repo = setupRepo();
    try {
      const only = await runPreCommit({ cwd: repo.dir, only: ["scope/blast-radius"] });
      expect(only.findings).toHaveLength(1);

      const skip = await runPreCommit({ cwd: repo.dir, skip: ["scope/blast-radius"] });
      expect(skip.findings).toHaveLength(0);

      await expect(runPreCommit({ cwd: repo.dir, only: ["nope/rule"] })).rejects.toBeInstanceOf(
        UsageError,
      );
      await expect(runPreCommit({ cwd: repo.dir, skip: ["nope/rule"] })).rejects.toThrow(
        "Unknown rule id: nope/rule",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("maxFiles option overrides config and validates input", async () => {
    const repo = setupRepo();
    try {
      const relaxed = await runPreCommit({ cwd: repo.dir, maxFiles: 5 });
      expect(relaxed.findings).toHaveLength(0);

      await expect(runPreCommit({ cwd: repo.dir, maxFiles: 0 })).rejects.toBeInstanceOf(UsageError);
      await expect(runPreCommit({ cwd: repo.dir, maxFiles: 1.5 })).rejects.toThrow(
        "--max-files must be a positive integer",
      );
    } finally {
      repo.cleanup();
    }
  });
});
