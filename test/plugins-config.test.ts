import { describe, expect, test } from "bun:test";
import {
  BUILTIN_PLUGINS,
  BUILTIN_PLUGIN_IDS,
  CommitSnifferError,
  ConfigError,
  UsageError,
  canonicalPluginId,
  cloudflareWorkersPlugin,
  defineConfig,
  definePlugin,
  defineRule,
  drizzlePlugin,
  getBuiltinPlugin,
  listBuiltinPlugins,
  nextjsPlugin,
  parseUserConfig,
  resolveConfig,
  runPreCommit,
  type PluginDefinition,
  type RuleContext,
} from "../src/index.js";
import { createRepo, runCli } from "./helpers/git-repo.js";

describe("built-in plugin registry", () => {
  test("lists built-in framework packs and resolves aliases", () => {
    expect(BUILTIN_PLUGIN_IDS).toEqual(["nextjs", "drizzle", "cloudflare-workers"]);
    expect(listBuiltinPlugins().map((plugin) => plugin.id)).toEqual([
      "nextjs",
      "drizzle",
      "cloudflare-workers",
    ]);
    expect(BUILTIN_PLUGINS.map((plugin) => plugin.id)).toEqual([
      "nextjs",
      "drizzle",
      "cloudflare-workers",
    ]);

    expect(canonicalPluginId("nextjs")).toBe("nextjs");
    expect(canonicalPluginId("Next.js")).toBe("nextjs");
    expect(canonicalPluginId("  next ")).toBe("nextjs");
    expect(canonicalPluginId("drizzle-orm")).toBe("drizzle");
    expect(canonicalPluginId("cloudflare")).toBe("cloudflare-workers");
    expect(canonicalPluginId("workers")).toBe("cloudflare-workers");
    expect(canonicalPluginId("cf-workers")).toBe("cloudflare-workers");
    expect(canonicalPluginId("svelte")).toBeUndefined();

    expect(getBuiltinPlugin("next")?.id).toBe("nextjs");
    expect(getBuiltinPlugin("drizzle")?.id).toBe("drizzle");
    expect(getBuiltinPlugin("cloudflare")?.id).toBe("cloudflare-workers");
    expect(getBuiltinPlugin("unknown")).toBeUndefined();
  });

  test("pack definitions expose metadata, ignores and documented rules", () => {
    const next = nextjsPlugin();
    expect(next).toMatchObject({
      id: "nextjs",
      ignore: ["**/.next/**"],
    });
    expect(next.description).toContain("Next.js");
    expect(next.rules.map((rule) => rule.id)).toEqual([
      "next/client-secret-env",
      "next/async-client-component",
    ]);
    for (const rule of next.rules) {
      expect(rule.category).toBe("Next.js");
      expect(typeof rule.check).toBe("function");
      expect(rule.description).toBeTruthy();
      expect(rule.docs).toContain("Remediation:");
      expect(rule.severity).toBe("error");
    }

    const drizzle = drizzlePlugin();
    expect(drizzle).toMatchObject({ id: "drizzle", ignore: ["**/drizzle/meta/**"] });
    expect(drizzle.rules.map((rule) => rule.id)).toEqual([
      "drizzle/immutable-migration",
      "drizzle/destructive-migration",
    ]);
    expect(drizzle.rules.every((rule) => rule.category === "Drizzle")).toBe(true);
    expect(drizzle.rules.every((rule) => typeof rule.check === "function")).toBe(true);

    const cloudflare = cloudflareWorkersPlugin();
    expect(cloudflare).toMatchObject({ id: "cloudflare-workers", ignore: ["**/.wrangler/**"] });
    expect(cloudflare.rules.map((rule) => rule.id)).toEqual([
      "cloudflare/no-node-builtins",
      "cloudflare/wrangler-compatibility-date",
    ]);
    expect(cloudflare.rules.every((rule) => rule.category === "Cloudflare Workers")).toBe(true);
  });
});

describe("plugins in configuration", () => {
  test("resolves built-in plugin names into plugins, rules, ignores and severity overrides", () => {
    const cfg = parseUserConfig({
      plugins: ["nextjs", "drizzle", "cloudflare-workers"],
      ignore: ["**/.next/**"],
      rules: {
        "drizzle/destructive-migration": "off",
        "cloudflare/wrangler-compatibility-date": "error",
      },
    });

    expect(resolveConfig().plugins).toEqual([]);
    expect(resolveConfig().customRules).toEqual([]);

    expect(cfg.plugins.map((plugin) => plugin.id)).toEqual([
      "nextjs",
      "drizzle",
      "cloudflare-workers",
    ]);
    expect(cfg.plugins[0]).toMatchObject({
      id: "nextjs",
      ruleIds: ["next/client-secret-env", "next/async-client-component"],
      ignore: ["**/.next/**"],
    });
    expect(cfg.plugins[1]!.ruleIds).toEqual([
      "drizzle/immutable-migration",
      "drizzle/destructive-migration",
    ]);
    expect(cfg.plugins[2]!.ruleIds).toEqual([
      "cloudflare/no-node-builtins",
      "cloudflare/wrangler-compatibility-date",
    ]);

    expect(cfg.customRules.map((rule) => [rule.id, rule.pluginId, rule.category, rule.severity])).toEqual([
      ["next/client-secret-env", "nextjs", "Next.js", "error"],
      ["next/async-client-component", "nextjs", "Next.js", "error"],
      ["drizzle/immutable-migration", "drizzle", "Drizzle", "error"],
      ["drizzle/destructive-migration", "drizzle", "Drizzle", "error"],
      ["cloudflare/no-node-builtins", "cloudflare-workers", "Cloudflare Workers", "error"],
      [
        "cloudflare/wrangler-compatibility-date",
        "cloudflare-workers",
        "Cloudflare Workers",
        "warn",
      ],
    ]);
    expect(cfg.customRules.find((r) => r.id === "drizzle/immutable-migration")!.matchFiles).toEqual([
      "drizzle/**/*.sql",
      "**/drizzle/**/*.sql",
    ]);

    expect(cfg.ignore.filter((pattern) => pattern === "**/.next/**")).toHaveLength(1);
    expect(cfg.ignore).toContain("**/drizzle/meta/**");
    expect(cfg.ignore).toContain("**/.wrangler/**");

    expect(cfg.rules["drizzle/destructive-migration"]).toBe("off");
    expect(cfg.rules["cloudflare/wrangler-compatibility-date"]).toBe("error");
    expect(cfg.rules["next/client-secret-env"]).toBe("error");
  });

  test("canonicalizes built-in aliases and rejects unknown/duplicate plugins", () => {
    const cfg = parseUserConfig({ plugins: ["next", "drizzle-orm", "cloudflare"] });
    expect(cfg.plugins.map((plugin) => plugin.id)).toEqual([
      "nextjs",
      "drizzle",
      "cloudflare-workers",
    ]);

    expect(() => parseUserConfig({ plugins: ["svelte"] })).toThrow(ConfigError);
    expect(() => parseUserConfig({ plugins: ["svelte"] })).toThrow(
      /Unknown plugin "svelte"\. Available built-in plugins: nextjs, drizzle, cloudflare-workers/,
    );

    expect(() => parseUserConfig({ plugins: ["nextjs", "next"] })).toThrow(
      /Duplicate plugin "nextjs"/,
    );
    expect(() => parseUserConfig({ plugins: [nextjsPlugin(), "nextjs"] })).toThrow(
      /Duplicate plugin "nextjs"/,
    );
    expect(() =>
      parseUserConfig({
        plugins: [
          definePlugin({ id: "acme", rules: [] }),
          definePlugin({ id: "acme", rules: [] }),
        ],
      }),
    ).toThrow(/Duplicate plugin "acme"/);
  });

  test("resolves programmatic plugin definitions with metadata, defaults and additive ignore", () => {
    const plugin: PluginDefinition = definePlugin({
      id: "acme",
      description: "Acme policy pack",
      version: "1.2.3",
      ignore: ["**/generated/**"],
      rules: [
        defineRule({
          id: "acme/no-foo",
          description: "Avoid foo()",
          category: "Acme",
          severity: "warn",
          check(ctx) {
            return ctx.findAddedCalls("foo").map((hit) => ({
              file: hit.file,
              line: hit.line,
              message: "Avoid foo()",
            }));
          },
        }),
        defineRule({
          id: "acme/no-bar",
          check: () => [],
        }),
      ],
    });

    const cfg = parseUserConfig({
      plugins: [plugin],
      rules: { "acme/no-foo": "error" },
    });

    expect(cfg.plugins).toEqual([
      {
        id: "acme",
        description: "Acme policy pack",
        version: "1.2.3",
        ignore: ["**/generated/**"],
        ruleIds: ["acme/no-foo", "acme/no-bar"],
      },
    ]);
    expect(cfg.customRules[0]).toMatchObject({
      id: "acme/no-foo",
      pluginId: "acme",
      category: "Acme",
      severity: "warn",
      description: "Avoid foo()",
    });
    expect(cfg.customRules[1]).toMatchObject({
      id: "acme/no-bar",
      pluginId: "acme",
      category: "acme",
      severity: "warn",
      description: "Custom rule acme/no-bar",
      matchFiles: [],
    });
    expect(cfg.customRules[1]!.docs).toContain("Add a `docs` field");
    expect(cfg.rules["acme/no-foo"]).toBe("error");
    expect(cfg.ignore).toContain("**/generated/**");
  });

  test("validates plugin and plugin-rule shapes, conflicts and reserved ids", () => {
    const okCheck = () => [];
    const plugin = (overrides: Record<string, unknown>): PluginDefinition =>
      overrides as unknown as PluginDefinition;

    expect(() => parseUserConfig({ plugins: [{ id: "acme" }] })).toThrow(ConfigError);
    expect(() => parseUserConfig({ plugins: [{ id: "acme", rules: "nope" }] })).toThrow(ConfigError);
    expect(() => parseUserConfig({ plugins: [{ id: " acme", rules: [] }] })).toThrow(
      /Plugin id must not be empty or have leading\/trailing whitespace/,
    );
    expect(() => parseUserConfig({ plugins: [{ id: "", rules: [] }] })).toThrow(ConfigError);
    expect(() =>
      parseUserConfig({ plugins: [{ id: "acme", description: 5, rules: [] }] }),
    ).toThrow(ConfigError);
    expect(() =>
      parseUserConfig({ plugins: [{ id: "acme", ignore: "src/**", rules: [] }] }),
    ).toThrow(ConfigError);
    expect(() =>
      parseUserConfig({ plugins: [{ id: "acme", extraField: true, rules: [] }] }),
    ).toThrow(ConfigError);
    expect(() =>
      parseUserConfig({
        plugins: [{ id: "acme", rules: [{ id: "acme/no-check", severity: "warn" }] }],
      }),
    ).toThrow(/must define a check\(ctx\) function/);

    expect(() =>
      parseUserConfig({
        plugins: [
          plugin({
            id: "acme",
            rules: [{ id: "security/unsafe-sink", check: okCheck }],
          }),
        ],
      }),
    ).toThrow(/Plugin "acme" rule id "security\/unsafe-sink" conflicts with a built-in rule/);

    expect(() =>
      parseUserConfig({
        plugins: [
          plugin({
            id: "acme",
            rules: [{ id: "suppression/no-reason", check: okCheck }],
          }),
        ],
      }),
    ).toThrow(/Plugin "acme" rule id "suppression\/no-reason" is reserved/);

    expect(() =>
      parseUserConfig({
        customRules: [{ id: "custom/dup", check: okCheck }],
        plugins: [
          plugin({
            id: "acme",
            rules: [{ id: "custom/dup", check: okCheck }],
          }),
        ],
      }),
    ).toThrow(/Plugin "acme" rule id "custom\/dup" conflicts with another custom\/plugin rule/);

    expect(() =>
      parseUserConfig({
        plugins: [
          plugin({
            id: "acme",
            rules: [
              { id: "acme/dup", check: okCheck },
              { id: "acme/dup", check: okCheck },
            ],
          }),
        ],
      }),
    ).toThrow(/Plugin "acme" rule id "acme\/dup" conflicts with another custom\/plugin rule/);

    expect(() =>
      parseUserConfig({
        plugins: [
          plugin({ id: "acme", rules: [{ id: "acme/shared", check: okCheck }] }),
          plugin({ id: "other", rules: [{ id: "acme/shared", check: okCheck }] }),
        ],
      }),
    ).toThrow(/Plugin "other" rule id "acme\/shared" conflicts/);

    expect(() =>
      parseUserConfig({
        plugins: [plugin({ id: "acme", rules: [{ id: "acme/no-foo", check: okCheck }] })],
        rules: { "acme/missing": "error" },
      }),
    ).toThrow(/Unknown rule id "acme\/missing"/);
  });

  test("direct resolveConfig resolves plugins too and rejects unknown plugin names", () => {
    const cfg = resolveConfig({ plugins: ["nextjs"] } as never);
    expect(cfg.plugins.map((p) => p.id)).toEqual(["nextjs"]);
    expect(cfg.customRules.map((r) => r.id)).toContain("next/client-secret-env");
    expect(() => resolveConfig({ plugins: ["unknown-plugin"] } as never)).toThrow(ConfigError);
  });
});

describe("plugin rules execution", () => {
  function acmePlugin(): PluginDefinition {
    return definePlugin({
      id: "acme",
      description: "Acme",
      ignore: ["**/generated/**"],
      rules: [
        defineRule({
          id: "acme/no-foo",
          severity: "warn",
          description: "Avoid foo()",
          category: "Acme",
          check(ctx) {
            return ctx.findAddedCalls("foo").map((hit) => ({
              file: hit.file,
              line: hit.line,
              column: hit.column,
              message: "Avoid foo()",
            }));
          },
        }),
        defineRule({
          id: "acme/boom",
          check() {
            throw new Error("boom");
          },
        }),
        defineRule({
          id: "acme/bad",
          check() {
            return "not an array" as never;
          },
        }),
      ],
    });
  }

  test("runs plugin rules, honors severity overrides/off, filters and ignore globs", async () => {
    const repo = createRepo();
    try {
      repo.write("src/a.ts", "foo();\n");
      repo.write("generated/b.ts", "foo();\n");

      const baseConfig = defineConfig({ plugins: [acmePlugin()] });
      const report = await runPreCommit({
        cwd: repo.dir,
        config: baseConfig,
        only: ["acme/no-foo"],
      });
      expect(report.findings).toEqual([
        {
          ruleId: "acme/no-foo",
          severity: "warn",
          file: "src/a.ts",
          line: 1,
          column: 1,
          message: "Avoid foo()",
        },
      ]);
      expect(report.files).toEqual(["src/a.ts"]);
      expect(report.exitCode).toBe(0);

      const errorConfig = defineConfig({
        plugins: [acmePlugin()],
        rules: { "acme/no-foo": "error" },
      });
      const errorReport = await runPreCommit({
        cwd: repo.dir,
        config: errorConfig,
        only: ["acme/no-foo"],
      });
      expect(errorReport.findings[0]!.severity).toBe("error");
      expect(errorReport.exitCode).toBe(1);

      const offConfig = defineConfig({
        plugins: [acmePlugin()],
        rules: { "acme/no-foo": "off" },
      });
      expect(
        (await runPreCommit({ cwd: repo.dir, config: offConfig, only: ["acme/no-foo"] })).findings,
      ).toEqual([]);

      await expect(
        runPreCommit({
          cwd: repo.dir,
          config: errorConfig,
          only: ["acme/no-foo"],
          skip: ["acme/no-foo"],
        }),
      ).resolves.toMatchObject({ findings: [] });

      await expect(
        runPreCommit({ cwd: repo.dir, config: errorConfig, only: ["acme/missing"] }),
      ).rejects.toThrow(UsageError);
    } finally {
      repo.cleanup();
    }
  });

  test("supports inline suppressions and strict reason checks for plugin rule ids", async () => {
    const repo = createRepo();
    try {
      const config = defineConfig({ plugins: [acmePlugin()] });
      repo.write(
        "src/a.ts",
        [
          "// commit-sniffer-ignore-next-line acme/no-foo -- reviewed",
          "foo();",
          "",
        ].join("\n"),
      );
      const suppressed = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["acme/no-foo"],
      });
      expect(suppressed.findings).toEqual([]);
      const strictWithReason = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["acme/no-foo"],
        strict: true,
      });
      expect(strictWithReason.findings).toEqual([]);
      expect(strictWithReason.exitCode).toBe(0);

      repo.write(
        "src/a.ts",
        ["// commit-sniffer-ignore-next-line acme/no-foo", "foo();", ""].join("\n"),
      );
      const strict = await runPreCommit({
        cwd: repo.dir,
        config,
        only: ["acme/no-foo"],
        strict: true,
      });
      expect(strict.findings.map((f) => f.ruleId)).toEqual(["suppression/no-reason"]);
      expect(strict.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("wraps plugin rule failures and invalid returns like custom rules", async () => {
    const repo = createRepo();
    try {
      repo.write("src/a.ts", "export const a = 1;\n");
      const config = defineConfig({ plugins: [acmePlugin()] });
      await expect(
        runPreCommit({ cwd: repo.dir, config, only: ["acme/boom"] }),
      ).rejects.toThrow(CommitSnifferError);
      await expect(
        runPreCommit({ cwd: repo.dir, config, only: ["acme/boom"] }),
      ).rejects.toThrow("Rule acme/boom failed: boom");
      await expect(
        runPreCommit({ cwd: repo.dir, config, only: ["acme/bad"] }),
      ).rejects.toThrow(/returned an invalid result/);
    } finally {
      repo.cleanup();
    }
  });

  test("scopes matchFiles and exposes ctx.findAddedCalls to plugin rules", async () => {
    const repo = createRepo();
    try {
      repo.write("src/app/a.ts", "foo();\n");
      repo.write("src/other/b.ts", "foo();\n");
      const seen: string[][] = [];
      const plugin = definePlugin({
        id: "scoped",
        rules: [
          defineRule({
            id: "scoped/no-foo",
            severity: "warn",
            matchFiles: ["src/app/**"],
            check(ctx: RuleContext) {
              seen.push(ctx.files.map((file) => file.path));
              return ctx.findAddedCalls("foo").map((hit) => ({
                file: hit.file,
                line: hit.line,
                message: "Scoped foo",
              }));
            },
          }),
        ],
      });
      const report = await runPreCommit({
        cwd: repo.dir,
        config: { plugins: [plugin] },
        only: ["scoped/no-foo"],
      });
      expect(seen).toEqual([["src/app/a.ts"]]);
      expect(report.findings.map((f) => [f.file, f.ruleId])).toEqual([
        ["src/app/a.ts", "scoped/no-foo"],
      ]);
    } finally {
      repo.cleanup();
    }
  });
});

describe("plugin CLI integration", () => {
  test("works with TS config using definePlugin and lists plugin rules in rules/explain", () => {
    const repo = createRepo();
    try {
      repo.write(
        "commit-sniffer.config.ts",
        [
          'import { defineConfig, definePlugin, defineRule } from "commit-sniffer";',
          "",
          "export default defineConfig({",
          "  plugins: [",
          '    "nextjs",',
          "    definePlugin({",
          '      id: "acme",',
          '      description: "Acme custom pack",',
          "      rules: [",
          "        defineRule({",
          '          id: "acme/no-foo",',
          '          severity: "warn",',
          '          description: "Avoid foo()",',
          '          category: "Acme",',
          '          docs: "Long acme docs.",',
          "          check(ctx) {",
          '            return ctx.findAddedCalls("foo").map((hit) => ({',
          "              file: hit.file,",
          "              line: hit.line,",
          '              message: "Avoid foo()",',
          "            }));",
          "          },",
          "        }),",
          "      ],",
          "    }),",
          "  ],",
          "});",
          "",
        ].join("\n"),
      );

      repo.write(
        "app/page.tsx",
        [
          '"use client";',
          "export async function Page() {",
          "  return process.env.SECRET_TOKEN;",
          "}",
          "",
        ].join("\n"),
      );
      repo.write("src/foo.ts", "foo();\n");

      const rulesJson = runCli(repo.dir, ["rules", "--format", "json"]);
      expect(rulesJson.status).toBe(0);
      const parsed = JSON.parse(rulesJson.stdout) as {
        rules: Array<{
          id: string;
          custom?: boolean;
          plugin?: string;
          category: string;
          description: string;
        }>;
      };
      expect(parsed.rules.map((r) => r.id)).toEqual([
        ...parsed.rules.slice(0, 11).map((r) => r.id),
        "next/client-secret-env",
        "next/async-client-component",
        "acme/no-foo",
      ]);
      expect(parsed.rules.find((r) => r.id === "next/client-secret-env")).toMatchObject({
        custom: true,
        plugin: "nextjs",
        category: "Next.js",
      });
      expect(parsed.rules.find((r) => r.id === "acme/no-foo")).toMatchObject({
        custom: true,
        plugin: "acme",
        category: "Acme",
        description: "Avoid foo()",
      });
      expect(parsed.rules.find((r) => r.id === "env/undeclared-var")?.plugin).toBeUndefined();

      const explain = runCli(repo.dir, ["explain", "next/client-secret-env", "--no-color"]);
      expect(explain.status).toBe(0);
      expect(explain.stdout).toContain("next/client-secret-env — Next.js");
      expect(explain.stdout).toContain("Remediation:");

      const explainCustom = runCli(repo.dir, ["explain", "acme/no-foo", "--no-color"]);
      expect(explainCustom.status).toBe(0);
      expect(explainCustom.stdout).toContain("acme/no-foo — Acme");
      expect(explainCustom.stdout).toContain("Long acme docs.");

      const check = runCli(repo.dir, [
        "--only",
        "next/async-client-component,next/client-secret-env,acme/no-foo",
        "--no-color",
      ]);
      expect(check.status).toBe(1);
      expect(check.stdout).toContain("next/async-client-component");
      expect(check.stdout).toContain("next/client-secret-env");
      expect(check.stdout).toContain("acme/no-foo");

      const skipped = runCli(repo.dir, [
        "--only",
        "next/async-client-component,next/client-secret-env,acme/no-foo",
        "--skip",
        "acme/no-foo,next/client-secret-env",
        "--no-color",
      ]);
      expect(skipped.stdout).toContain("next/async-client-component");
      expect(skipped.stdout).not.toContain("next/client-secret-env");
      expect(skipped.stdout).not.toContain("acme/no-foo");
    } finally {
      repo.cleanup();
    }
  });

  test("enables built-in packs from JSON string config", () => {
    const repo = createRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({ plugins: ["drizzle"] }),
      );
      repo.commit("config");
      repo.write("drizzle/0001_drop.sql", "DROP TABLE legacy;\n");

      const res = runCli(repo.dir, ["--only", "drizzle/destructive-migration", "--no-color"]);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain("drizzle/destructive-migration");
      expect(res.stdout).toContain("Destructive SQL statement `DROP TABLE` in Drizzle migration");
    } finally {
      repo.cleanup();
    }
  });
});
