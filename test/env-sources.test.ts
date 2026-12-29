import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadEnvGroundTruth } from "../src/context/env-sources.js";

function withFiles<T>(
  files: Record<string, string>,
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "commit-sniffer-env-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("env source extraction", () => {
  test("parses dotenv files", async () => {
    const content = [
      "# comment",
      "FOO=bar",
      "export EXPORTED=1",
      "  SPACED = value",
      "INVALID-KEY=x",
      "EMPTY=",
      "=no",
      "url=https://example.com?a=b#frag",
      "#COMMENTED=1",
      "FOO=duplicate",
      "",
    ].join("\n");
    await withFiles({ ".env.example": content }, async (dir) => {
      const truth = await loadEnvGroundTruth(dir, [".env.example"]);
      expect(truth.sources).toHaveLength(1);
      expect(truth.sources[0]).toMatchObject({ path: ".env.example", kind: "dotenv" });
      expect(truth.sources[0]!.vars).toEqual(["FOO", "EXPORTED", "SPACED", "EMPTY", "url"]);
      expect(truth.declared.has("FOO")).toBe(true);
      expect(truth.declared.has("INVALID-KEY")).toBe(false);
    });
  });

  test("parses docker-compose environment lists and maps", async () => {
    const content = [
      "services:",
      "  api:",
      "    image: node",
      "    environment:",
      "      - DATABASE_URL=postgres://user:pass@localhost/db",
      "      - REDIS_URL",
      "      - FLAG",
      "      - KEY_WITH_EQUALS=a=b",
      "      - NESTED_ITEM: val",
      "  worker:",
      "    environment:",
      "      QUEUE_NAME: q",
      '      API_TOKEN: "secret"',
      "  plain:",
      "    image: x",
      "",
    ].join("\n");
    await withFiles({ "docker-compose.yml": content }, async (dir) => {
      const truth = await loadEnvGroundTruth(dir, ["docker-compose.yml"]);
      expect(truth.sources[0]).toMatchObject({ kind: "compose" });
      expect(truth.sources[0]!.vars).toEqual([
        "DATABASE_URL",
        "REDIS_URL",
        "FLAG",
        "KEY_WITH_EQUALS",
        "NESTED_ITEM",
        "QUEUE_NAME",
        "API_TOKEN",
      ]);
    });
  });

  test("parses wrangler.toml [vars] and per-environment vars", async () => {
    const content = [
      'name = "worker"',
      'main = "src/index.ts"',
      "",
      "[vars]",
      'PUBLIC_URL = "https://example.com"',
      'API_BASE = "x"',
      "",
      "[env.staging.vars]",
      'STAGING_FLAG = "1"',
      "",
      "[env.production]",
      'name = "prod"',
      "",
    ].join("\n");
    await withFiles({ "wrangler.toml": content }, async (dir) => {
      const truth = await loadEnvGroundTruth(dir, ["wrangler.toml"]);
      expect(truth.sources[0]).toMatchObject({ kind: "wrangler" });
      expect(truth.sources[0]!.vars).toEqual(["PUBLIC_URL", "API_BASE", "STAGING_FLAG"]);
    });
  });

  test("extracts keys from root Zod object schemas only", async () => {
    const content = [
      'import { z } from "zod";',
      "",
      "export const envSchema = z.object({",
      "  DATABASE_URL: z.string().url(),",
      '  "QUOTED_KEY": z.string(),',
      "  NESTED: z.object({ INNER_NOT_ENV: z.string() }),",
      "  ...sharedShape,",
      "});",
      "",
      "const strict = z.strictObject({ STRICT_VAR: z.string() });",
      'const loose = z.looseObject({ "LOOSE_VAR": z.number() });',
      "",
      'export default z.object({ DEFAULT_EXPORT_VAR: z.string() });',
      "const notRoot = z.object({ INSIDE_CHAIN: z.string() }).parse({});",
      "",
    ].join("\n");
    await withFiles({ "src/env.ts": content }, async (dir) => {
      const truth = await loadEnvGroundTruth(dir, ["src/env.ts"]);
      expect(truth.sources[0]).toMatchObject({ path: "src/env.ts", kind: "zod" });
      expect(truth.sources[0]!.vars).toEqual([
        "DATABASE_URL",
        "QUOTED_KEY",
        "NESTED",
        "STRICT_VAR",
        "LOOSE_VAR",
        "DEFAULT_EXPORT_VAR",
      ]);
      expect(truth.declared.has("INNER_NOT_ENV")).toBe(false);
      expect(truth.declared.has("INSIDE_CHAIN")).toBe(false);
    });
  });

  test("loads multiple sources, skips missing files and deduplicates declared names", async () => {
    const files = {
      ".env.example": "FOO=1\nSHARED=1\n",
      "docker-compose.yml": [
        "services:",
        "  api:",
        "    environment:",
        "      COMPOSE_VAR: x",
        "      SHARED: y",
        "",
      ].join("\n"),
      "wrangler.toml": '[vars]\nWRANGLER_VAR = "v"\n',
      "src/env.ts": 'import { z } from "zod";\nexport const env = z.object({ ZOD_VAR: z.string() });\n',
    };
    await withFiles(files, async (dir) => {
      const configured = [
        ".env.example",
        "docker-compose.yml",
        "wrangler.toml",
        "src/env.ts",
        "missing.env",
      ];
      const truth = await loadEnvGroundTruth(dir, configured);
      expect(truth.configured).toEqual(configured);
      expect(truth.sources.map((s) => [s.path, s.kind])).toEqual([
        [".env.example", "dotenv"],
        ["docker-compose.yml", "compose"],
        ["wrangler.toml", "wrangler"],
        ["src/env.ts", "zod"],
      ]);
      expect([...truth.declared].sort()).toEqual([
        "COMPOSE_VAR",
        "FOO",
        "SHARED",
        "WRANGLER_VAR",
        "ZOD_VAR",
      ]);
    });
  });

  test("returns empty ground truth when no configured source exists", async () => {
    await withFiles({}, async (dir) => {
      const truth = await loadEnvGroundTruth(dir, [".env.example", "wrangler.toml"]);
      expect(truth.sources).toEqual([]);
      expect(truth.declared.size).toBe(0);
      expect(truth.configured).toEqual([".env.example", "wrangler.toml"]);
    });
  });

  test("skips malformed YAML/TOML sources without throwing", async () => {
    const files = {
      "docker-compose.yml": "services: [unclosed\n",
      "wrangler.toml": "[vars\nBROKEN = ",
      "broken.ts": "export const x = ;\n",
    };
    await withFiles(files, async (dir) => {
      const truth = await loadEnvGroundTruth(dir, [
        "docker-compose.yml",
        "wrangler.toml",
        "broken.ts",
      ]);
      expect(truth.sources.map((s) => s.kind)).toEqual(["zod"]);
      expect(truth.declared.size).toBe(0);
    });
  });
});
