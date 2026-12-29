import { describe, expect, test } from "bun:test";
import { runPreCommit } from "../src/engine.js";
import { defineConfig, type PluginDefinition } from "../src/index.js";
import { createRepo, type FixtureRepo } from "./helpers/git-repo.js";

async function runWithPlugins(
  repo: FixtureRepo,
  plugins: Array<string | PluginDefinition>,
  only: string[],
  files: Record<string, string>,
) {
  for (const [path, content] of Object.entries(files)) repo.write(path, content);
  return await runPreCommit({
    cwd: repo.dir,
    config: defineConfig({ plugins }),
    only,
  });
}

describe("Next.js pack", () => {
  test("next/client-secret-env flags server env reads in use client files only", async () => {
    const repo = createRepo();
    try {
      const clientLines = [
        '"use client";',
        'import { useState } from "react";',
        "export default function Page() {",
        "  const secret = process.env.STRIPE_SECRET_KEY;",
        '  const token = process.env["API_TOKEN"];',
        "  const { DB_PASSWORD } = process.env;",
        "  const pub = process.env.NEXT_PUBLIC_API_URL;",
        "  const env = process.env.NODE_ENV;",
        "  // process.env.COMMENTED_SECRET",
        '  const str = "process.env.STRING_SECRET";',
        "  return <div>{secret}{pub}{env}</div>;",
        "}",
        "",
      ];
      const report = await runWithPlugins(repo, ["nextjs"], ["next/client-secret-env"], {
        "app/page.tsx": clientLines.join("\n"),
        "app/server.ts": "export const key = process.env.SERVER_SECRET;\n",
        "app/public.tsx": [
          '"use client";',
          "export const url = process.env.NEXT_PUBLIC_ONLY;",
          "",
        ].join("\n"),
      });

      expect(report.findings.map((f) => [f.file, f.line, f.message])).toEqual([
        [
          "app/page.tsx",
          4,
          'Server-only environment variable `STRIPE_SECRET_KEY` is referenced in a `"use client"` file',
        ],
        [
          "app/page.tsx",
          5,
          'Server-only environment variable `API_TOKEN` is referenced in a `"use client"` file',
        ],
        [
          "app/page.tsx",
          6,
          'Server-only environment variable `DB_PASSWORD` is referenced in a `"use client"` file',
        ],
      ]);
      expect(report.findings[0]).toMatchObject({
        ruleId: "next/client-secret-env",
        severity: "error",
        column: clientLines[3]!.indexOf("STRIPE_SECRET_KEY") + 1,
        endLine: 4,
        excerpt: clientLines[3]!.trim(),
      });
      expect(report.findings[1]!.column).toBe(clientLines[4]!.indexOf('"API_TOKEN"') + 1);
      expect(report.findings[2]!.column).toBe(clientLines[5]!.indexOf("DB_PASSWORD") + 1);
      for (const finding of report.findings) {
        expect(finding.suggestion).toContain("NEXT_PUBLIC_");
      }
      expect(report.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("next/async-client-component flags async exports in use client files; ignores helpers/server files", async () => {
    const repo = createRepo();
    try {
      const lines = [
        '"use client";',
        "export async function Page() { return null; }",
        "export const Widget = async () => null;",
        "export default async function () { return null; }",
        "async function helper() { return null; }",
        "export function Sync() { return null; }",
        "",
      ];
      const report = await runWithPlugins(repo, ["nextjs"], ["next/async-client-component"], {
        "app/client.tsx": lines.join("\n"),
        "app/server.tsx": '"use server";\nexport async function ServerComp() {}\n',
      });

      expect(report.findings.map((f) => [f.line, f.message])).toEqual([
        [2, 'Async component `Page` cannot be exported from a `"use client"` file'],
        [3, 'Async component `Widget` cannot be exported from a `"use client"` file'],
        [4, 'Async component cannot be exported from a `"use client"` file'],
      ]);
      expect(report.findings[0]).toMatchObject({
        ruleId: "next/async-client-component",
        severity: "error",
        file: "app/client.tsx",
        column: 1,
        excerpt: lines[1],
      });
      expect(report.findings[0]!.suggestion).toContain("Client Components cannot be async");
    } finally {
      repo.cleanup();
    }
  });

  test("next rules only inspect added lines", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "app/client.tsx",
        ['"use client";', "export async function Old() { return process.env.OLD_SECRET; }", ""].join(
          "\n",
        ),
      );
      repo.commit("base");
      repo.write(
        "app/client.tsx",
        [
          '"use client";',
          "export async function Old() { return process.env.OLD_SECRET; }",
          "export const ok = true;",
          "",
        ].join("\n"),
      );
      const clean = await runWithPlugins(
        repo,
        ["nextjs"],
        ["next/async-client-component", "next/client-secret-env"],
        {},
      );
      expect(clean.findings).toEqual([]);

      repo.write(
        "app/client.tsx",
        [
          '"use client";',
          "export async function Old() { return process.env.OLD_SECRET; }",
          "export async function NewlyAdded() { return process.env.NEW_SECRET; }",
          "",
        ].join("\n"),
      );
      const flagged = await runWithPlugins(
        repo,
        ["nextjs"],
        ["next/async-client-component", "next/client-secret-env"],
        {},
      );
      expect(flagged.findings.map((f) => [f.ruleId, f.line])).toEqual([
        ["next/async-client-component", 3],
        ["next/client-secret-env", 3],
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("nextjs plugin ignore excludes .next files from collection", async () => {
    const repo = createRepo();
    try {
      repo.write(".next/build/app.js", "eval(code);\n");
      const withPlugin = await runWithPlugins(repo, ["nextjs"], ["security/unsafe-sink"], {});
      expect(withPlugin.findings).toEqual([]);
      expect(withPlugin.files).toEqual([]);

      const withoutPlugin = await runPreCommit({
        cwd: repo.dir,
        config: defineConfig({}),
        only: ["security/unsafe-sink"],
      });
      expect(withoutPlugin.files).toEqual([".next/build/app.js"]);
      expect(withoutPlugin.findings).toHaveLength(1);
    } finally {
      repo.cleanup();
    }
  });
});

describe("Drizzle pack", () => {
  test("drizzle/destructive-migration flags destructive SQL in added lines and ignores comments/strings", async () => {
    const repo = createRepo();
    try {
      const sqlLines = [
        "DROP TABLE old_users;",
        "TRUNCATE TABLE logs;",
        "DELETE FROM sessions WHERE expired = true;",
        "DELETE FROM sessions;",
        "ALTER TABLE users DROP COLUMN nickname;",
        "-- DROP TABLE in a comment",
        "/* DROP TABLE in block comment */",
        "INSERT INTO audit (msg) VALUES ('DROP TABLE in string');",
        "CREATE TABLE fine (id int);",
        "",
      ];
      const report = await runWithPlugins(repo, ["drizzle"], ["drizzle/destructive-migration"], {
        "drizzle/0001_cleanup.sql": sqlLines.join("\n"),
      });

      expect(report.findings.map((f) => [f.line, f.message])).toEqual([
        [1, "Destructive SQL statement `DROP TABLE` in Drizzle migration"],
        [2, "Destructive SQL statement `TRUNCATE` in Drizzle migration"],
        [3, "Destructive SQL statement `DELETE FROM` in Drizzle migration"],
        [4, "Destructive SQL statement `DELETE FROM` in Drizzle migration"],
        [5, "Destructive SQL statement `DROP COLUMN` in Drizzle migration"],
      ]);
      expect(report.findings[0]).toMatchObject({
        ruleId: "drizzle/destructive-migration",
        severity: "error",
        file: "drizzle/0001_cleanup.sql",
        column: 1,
        excerpt: "DROP TABLE old_users;",
      });
      expect(report.findings[4]!.column).toBe(sqlLines[4]!.indexOf("DROP COLUMN") + 1);
      expect(report.findings[0]!.suggestion).toContain("back up");
      expect(report.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("drizzle/destructive-migration inspects only added lines in modified migrations", async () => {
    const repo = createRepo();
    try {
      repo.write("drizzle/0000_init.sql", "CREATE TABLE users (id int);\nDROP TABLE old;\n");
      repo.commit("base");
      repo.write("drizzle/0000_init.sql", "CREATE TABLE users (id int);\nDROP TABLE old;\nSELECT 1;\n");
      const clean = await runWithPlugins(repo, ["drizzle"], ["drizzle/destructive-migration"], {});
      expect(clean.findings).toEqual([]);

      repo.write(
        "drizzle/0000_init.sql",
        "CREATE TABLE users (id int);\nDROP TABLE old;\nSELECT 1;\nDROP TABLE newer;\n",
      );
      const flagged = await runWithPlugins(repo, ["drizzle"], ["drizzle/destructive-migration"], {});
      expect(flagged.findings.map((f) => [f.line, f.message])).toEqual([
        [4, "Destructive SQL statement `DROP TABLE` in Drizzle migration"],
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("drizzle/immutable-migration flags modified and deleted existing migrations, allows new ones", async () => {
    const repo = createRepo();
    try {
      repo.write("drizzle/0000_init.sql", "CREATE TABLE users (id int);\n");
      repo.commit("base");

      repo.write(
        "drizzle/0000_init.sql",
        "CREATE TABLE users (id int);\nALTER TABLE users DROP COLUMN email;\n",
      );
      repo.write("drizzle/0001_new.sql", "CREATE TABLE posts (id int);\n");
      repo.write("drizzle/meta/_journal.json", "{}\n");

      const modified = await runWithPlugins(
        repo,
        ["drizzle"],
        ["drizzle/immutable-migration"],
        {},
      );
      expect(modified.findings).toHaveLength(1);
      expect(modified.findings[0]).toMatchObject({
        ruleId: "drizzle/immutable-migration",
        severity: "error",
        file: "drizzle/0000_init.sql",
        line: 1,
        column: 1,
        message: "Existing Drizzle migration `drizzle/0000_init.sql` was modified",
      });
      expect(modified.findings[0]!.suggestion).toContain("new migration file");
      // drizzle/meta is ignored by the pack.
      expect(modified.files).not.toContain("drizzle/meta/_journal.json");

      repo.remove("drizzle/0000_init.sql");
      const deleted = await runWithPlugins(
        repo,
        ["drizzle"],
        ["drizzle/immutable-migration"],
        {},
      );
      expect(deleted.findings.map((f) => [f.file, f.message])).toEqual([
        [
          "drizzle/0000_init.sql",
          "Existing Drizzle migration `drizzle/0000_init.sql` was deleted",
        ],
      ]);
      expect(deleted.findings[0]!.endLine).toBeUndefined();
    } finally {
      repo.cleanup();
    }
  });

  test("drizzle pack ignores files outside drizzle directories and non-SQL files", async () => {
    const repo = createRepo();
    try {
      const report = await runWithPlugins(
        repo,
        ["drizzle"],
        ["drizzle/destructive-migration", "drizzle/immutable-migration"],
        {
          "migrations/0001.sql": "DROP TABLE old;\n",
          "drizzle/notes.md": "DROP TABLE old;\n",
          "src/schema.ts": 'export const sql = "DROP TABLE old";\n',
        },
      );
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });
});

describe("Cloudflare Workers pack", () => {
  test("cloudflare/no-node-builtins flags unsupported imports/import()/require()", async () => {
    const repo = createRepo();
    try {
      const lines = [
        'import fs from "node:fs";',
        'import { helper } from "./helper";',
        'export { read } from "fs/promises";',
        'const cp = await import("child_process");',
        'const threads = require("node:worker_threads");',
        'const db = require("./db");',
        'import type { X } from "node:net";',
        'import crypto from "node:crypto";',
        "",
      ];
      const report = await runWithPlugins(repo, ["cloudflare-workers"], ["cloudflare/no-node-builtins"], {
        "src/worker.ts": lines.join("\n"),
      });

      expect(report.findings.map((f) => [f.line, f.message])).toEqual([
        [1, "Node.js built-in module `node:fs` is not supported in Cloudflare Workers"],
        [3, "Node.js built-in module `fs/promises` is not supported in Cloudflare Workers"],
        [4, "Node.js built-in module `child_process` is not supported in Cloudflare Workers"],
        [5, "Node.js built-in module `node:worker_threads` is not supported in Cloudflare Workers"],
      ]);
      expect(report.findings[0]).toMatchObject({
        ruleId: "cloudflare/no-node-builtins",
        severity: "error",
        file: "src/worker.ts",
        column: 1,
        excerpt: lines[0],
      });
      expect(report.findings[0]!.suggestion).toContain("nodejs_compat");
      expect(report.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("cloudflare/no-node-builtins is skipped when nodejs_compat is configured", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "wrangler.toml",
        ['name = "demo"', 'compatibility_flags = ["nodejs_compat"]', ""].join("\n"),
      );
      const report = await runWithPlugins(repo, ["cloudflare-workers"], ["cloudflare/no-node-builtins"], {
        "src/worker.ts": 'import fs from "node:fs";\n',
      });
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("cloudflare/no-node-builtins only inspects added lines", async () => {
    const repo = createRepo();
    try {
      repo.write("src/worker.ts", 'import fs from "node:fs";\n');
      repo.commit("base");
      repo.write("src/worker.ts", 'import fs from "node:fs";\nexport const ok = true;\n');
      const clean = await runWithPlugins(repo, ["cloudflare-workers"], ["cloudflare/no-node-builtins"], {});
      expect(clean.findings).toEqual([]);

      repo.write(
        "src/worker.ts",
        'import fs from "node:fs";\nexport const ok = true;\nimport path from "node:child_process";\n',
      );
      const flagged = await runWithPlugins(
        repo,
        ["cloudflare-workers"],
        ["cloudflare/no-node-builtins"],
        {},
      );
      expect(flagged.findings.map((f) => [f.line, f.message])).toEqual([
        [3, "Node.js built-in module `node:child_process` is not supported in Cloudflare Workers"],
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("cloudflare/wrangler-compatibility-date checks touched TOML and JSON configs", async () => {
    const repo = createRepo();
    try {
      const missing = await runWithPlugins(
        repo,
        ["cloudflare-workers"],
        ["cloudflare/wrangler-compatibility-date"],
        {
          "wrangler.toml": 'name = "demo"\nmain = "src/worker.ts"\n',
        },
      );
      expect(missing.findings).toHaveLength(1);
      expect(missing.findings[0]).toMatchObject({
        ruleId: "cloudflare/wrangler-compatibility-date",
        severity: "warn",
        file: "wrangler.toml",
        line: 1,
        column: 1,
        message: "`wrangler.toml` is missing `compatibility_date`",
        excerpt: 'name = "demo"',
      });
      expect(missing.findings[0]!.suggestion).toContain("compatibility_date");
      expect(missing.exitCode).toBe(0);

      const withDate = await runWithPlugins(
        repo,
        ["cloudflare-workers"],
        ["cloudflare/wrangler-compatibility-date"],
        {
          "wrangler.toml": 'name = "demo"\ncompatibility_date = "2026-01-01"\n',
        },
      );
      expect(withDate.findings).toEqual([]);

      const commented = await runWithPlugins(
        repo,
        ["cloudflare-workers"],
        ["cloudflare/wrangler-compatibility-date"],
        {
          "wrangler.toml": 'name = "demo"\n# compatibility_date = "2026-01-01"\n',
        },
      );
      expect(commented.findings).toHaveLength(1);
      repo.remove("wrangler.toml");

      const jsonMissing = await runWithPlugins(
        repo,
        ["cloudflare-workers"],
        ["cloudflare/wrangler-compatibility-date"],
        {
          "wrangler.json": '{\n  "name": "demo"\n}\n',
        },
      );
      expect(jsonMissing.findings).toHaveLength(1);
      expect(jsonMissing.findings[0]!.message).toBe("`wrangler.json` is missing `compatibility_date`");
      repo.remove("wrangler.json");

      const jsonWithDate = await runWithPlugins(
        repo,
        ["cloudflare-workers"],
        ["cloudflare/wrangler-compatibility-date"],
        {
          "wrangler.jsonc": '{\n  // workers config\n  "compatibility_date": "2026-01-01"\n}\n',
        },
      );
      expect(jsonWithDate.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("cloudflare/wrangler-compatibility-date reports edited configs and skips deleted ones", async () => {
    const repo = createRepo();
    try {
      repo.write("wrangler.toml", 'name = "demo"\n');
      repo.commit("base");

      repo.write("wrangler.toml", 'name = "demo"\nmain = "src/index.ts"\n');
      const edited = await runWithPlugins(
        repo,
        ["cloudflare-workers"],
        ["cloudflare/wrangler-compatibility-date"],
        {},
      );
      expect(edited.findings).toHaveLength(1);

      repo.remove("wrangler.toml");
      const deleted = await runWithPlugins(
        repo,
        ["cloudflare-workers"],
        ["cloudflare/wrangler-compatibility-date"],
        {},
      );
      expect(deleted.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("cloudflare-workers plugin ignore excludes .wrangler files", async () => {
    const repo = createRepo();
    try {
      repo.write(".wrangler/tmp/app.js", "eval(code);\n");
      repo.write("src/app.js", "eval(code);\n");
      const report = await runWithPlugins(repo, ["cloudflare-workers"], ["security/unsafe-sink"], {});
      expect(report.files).toEqual(["src/app.js"]);
      expect(report.findings.map((f) => f.file)).toEqual(["src/app.js"]);
    } finally {
      repo.cleanup();
    }
  });
});
