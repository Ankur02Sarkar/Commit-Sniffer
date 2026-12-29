import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CACHE_DIR_NAME,
  CACHE_FORMAT_VERSION,
  CACHE_MAX_ENTRIES,
  cacheEntryPath,
  canCacheConfig,
  defineConfig,
  definePlugin,
  defineRule,
  hashContent,
  parseUserConfig,
  readCacheEntry,
  resolveCacheDir,
  runPreCommit,
  stableSerialize,
  writeCacheEntry,
  type CacheEntry,
  type RunReport,
} from "../src/index.js";
import { createRepo, runCli } from "./helpers/git-repo.js";

function tempParent(): string {
  return mkdtempSync(join(tmpdir(), "commit-sniffer-cache-test-"));
}

describe("content hash cache utilities", () => {
  test("hashContent and stableSerialize are deterministic", () => {
    expect(hashContent("hello")).toBe(
      createHash("sha256").update("hello").digest("hex"),
    );
    expect(hashContent(new TextEncoder().encode("hello"))).toBe(hashContent("hello"));
    expect(stableSerialize({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(stableSerialize({ a: { d: 4, c: 3 }, list: [2, { y: 1, x: 2 }, 1] })).toBe(
      '{"a":{"c":3,"d":4},"list":[2,{"x":2,"y":1},1]}',
    );
    expect(stableSerialize({ a: 1, skip: undefined })).toBe('{"a":1}');
    expect(stableSerialize([undefined, null, true])).toBe("[null,null,true]");
    expect(CACHE_MAX_ENTRIES).toBe(200);
    expect(CACHE_DIR_NAME).toBe("commit-sniffer-cache");
  });

  test("resolveCacheDir precedence: explicit > env > git dir", async () => {
    const repo = createRepo();
    const parent = tempParent();
    try {
      const explicit = join(parent, "explicit");
      const fromEnv = join(parent, "from-env");

      expect(await resolveCacheDir(repo.dir, { env: {} })).toBe(
        join(repo.dir, ".git", "commit-sniffer-cache"),
      );
      expect(
        await resolveCacheDir(repo.dir, {
          env: { COMMIT_SNIFFER_CACHE_DIR: fromEnv },
        }),
      ).toBe(fromEnv);
      expect(
        await resolveCacheDir(repo.dir, {
          cacheDir: explicit,
          env: { COMMIT_SNIFFER_CACHE_DIR: fromEnv },
        }),
      ).toBe(explicit);
      expect(
        await resolveCacheDir(repo.dir, { cacheDir: "relative-cache", env: {} }),
      ).toBe(join(repo.dir, "relative-cache"));
      expect(
        await resolveCacheDir(repo.dir, {
          env: { COMMIT_SNIFFER_CACHE_DIR: "env-relative" },
        }),
      ).toBe(join(repo.dir, "env-relative"));
      expect(
        await resolveCacheDir(repo.dir, {
          env: { COMMIT_SNIFFER_CACHE_DIR: "   " },
        }),
      ).toBe(join(repo.dir, ".git", "commit-sniffer-cache"));
    } finally {
      repo.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("write/read cache entries round-trip atomically and ignore corruption/mismatches", async () => {
    const repo = createRepo();
    const parent = tempParent();
    try {
      const cacheDir = join(parent, "cache");
      const report: RunReport = {
        version: "0.5.0",
        mode: "pre-commit",
        strict: false,
        ok: true,
        exitCode: 0,
        files: [],
        findings: [],
        summary: { files: 0, errors: 0, warnings: 0, durationMs: 1 },
        cache: { enabled: true, hit: false, key: "abc" },
      };
      const key = "key-123";
      const file = cacheEntryPath(cacheDir, key);
      expect(file).toBe(join(cacheDir, `v${CACHE_FORMAT_VERSION}`, "key-123.json"));

      await writeCacheEntry(cacheDir, key, report, { now: Date.parse("2026-01-01T00:00:00Z") });
      expect(existsSync(file)).toBe(true);
      expect(await readCacheEntry(cacheDir, key)).toEqual(report);
      const stored = JSON.parse(readFileSync(file, "utf8")) as CacheEntry;
      expect(stored).toMatchObject({
        format: CACHE_FORMAT_VERSION,
        version: "0.5.0",
        key,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      expect(readFileSync(file, "utf8")).not.toContain(".tmp");

      // Miss key
      expect(await readCacheEntry(cacheDir, "missing")).toBeUndefined();
      // Corrupt JSON
      writeFileSync(file, "{ not json");
      expect(await readCacheEntry(cacheDir, key)).toBeUndefined();
      // Wrong format version
      writeFileSync(
        file,
        JSON.stringify({ format: CACHE_FORMAT_VERSION + 1, version: "0.5.0", key, createdAt: "", report }),
      );
      expect(await readCacheEntry(cacheDir, key)).toBeUndefined();
      // Wrong key
      writeFileSync(
        file,
        JSON.stringify({ format: CACHE_FORMAT_VERSION, version: "0.5.0", key: "other", createdAt: "", report }),
      );
      expect(await readCacheEntry(cacheDir, key)).toBeUndefined();
      // Invalid report shape
      writeFileSync(
        file,
        JSON.stringify({
          format: CACHE_FORMAT_VERSION,
          version: "0.5.0",
          key,
          createdAt: "",
          report: { version: 1 },
        }),
      );
      expect(await readCacheEntry(cacheDir, key)).toBeUndefined();
    } finally {
      repo.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("canCacheConfig allows defaults and built-in packs, rejects custom rules/plugins", () => {
    expect(canCacheConfig(parseUserConfig({}))).toBe(true);
    expect(canCacheConfig(parseUserConfig({ plugins: ["nextjs", "drizzle", "cloudflare-workers"] }))).toBe(
      true,
    );

    const customRuleConfig = parseUserConfig({
      customRules: [defineRule({ id: "custom/noop", check: () => [] })],
    });
    expect(canCacheConfig(customRuleConfig)).toBe(false);

    const customPluginConfig = parseUserConfig({
      plugins: [definePlugin({ id: "acme", rules: [defineRule({ id: "acme/noop", check: () => [] })] })],
    });
    expect(canCacheConfig(customPluginConfig)).toBe(false);

    // A plugin masquerading with a built-in id but a different check is rejected.
    const spoofedNext = parseUserConfig({
      plugins: [
        definePlugin({
          id: "nextjs",
          rules: [
            defineRule({
              id: "next/spoofed",
              check: () => [],
            }),
          ],
        }),
      ],
    });
    expect(canCacheConfig(spoofedNext)).toBe(false);
  });
});

describe("runPreCommit content-hash caching", () => {
  test("serves identical second runs from cache and invalidates when content changes", async () => {
    const repo = createRepo();
    const parent = tempParent();
    try {
      const cacheDir = join(parent, "cache");
      repo.write("src/app.ts", "eval(code);\n");
      const opts = {
        cwd: repo.dir,
        only: ["security/unsafe-sink"],
        cacheDir,
      };

      const first = await runPreCommit(opts);
      expect(first.cache).toMatchObject({ enabled: true, hit: false });
      expect(first.cache?.key).toMatch(/^[0-9a-f]{64}$/);
      expect(first.findings).toHaveLength(1);
      expect(first.exitCode).toBe(1);

      const key = first.cache?.key as string;
      const file = cacheEntryPath(cacheDir, key);
      expect(existsSync(file)).toBe(true);
      const entry = JSON.parse(readFileSync(file, "utf8")) as CacheEntry;
      expect(entry.key).toBe(key);
      expect(entry.report.findings).toEqual(first.findings);

      const second = await runPreCommit(opts);
      expect(second.cache).toEqual({ enabled: true, hit: true, key });
      expect(second.findings).toEqual(first.findings);
      expect(second.files).toEqual(first.files);
      expect(second.exitCode).toBe(first.exitCode);
      expect(second.ok).toBe(first.ok);
      expect(second.summary.files).toBe(first.summary.files);
      expect(second.summary.errors).toBe(first.summary.errors);
      expect(second.summary.warnings).toBe(first.summary.warnings);
      expect(typeof second.summary.durationMs).toBe("number");

      repo.write("src/app.ts", "eval(code);\neval(other);\n");
      const changed = await runPreCommit(opts);
      expect(changed.cache).toMatchObject({ enabled: true, hit: false });
      expect(changed.cache?.key).not.toBe(key);
      expect(changed.findings).toHaveLength(2);

      // Reverting to the original content hits the earlier cached entry.
      repo.write("src/app.ts", "eval(code);\n");
      const reverted = await runPreCommit(opts);
      expect(reverted.cache).toEqual({ enabled: true, hit: true, key });
      expect(reverted.findings).toHaveLength(1);
    } finally {
      repo.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("invalidates when config, strict mode or selected rules change", async () => {
    const repo = createRepo();
    const parent = tempParent();
    try {
      const cacheDir = join(parent, "cache");
      repo.write("src/app.ts", "eval(code);\n");
      const base = { cwd: repo.dir, cacheDir, only: ["security/unsafe-sink"] };

      const errorCfg = defineConfig({ rules: { "security/unsafe-sink": "error" } });
      const first = await runPreCommit({ ...base, config: errorCfg });
      expect(first.cache?.hit).toBe(false);
      expect(first.findings[0]!.severity).toBe("error");

      const second = await runPreCommit({ ...base, config: errorCfg });
      expect(second.cache?.hit).toBe(true);
      expect(second.cache?.key).toBe(first.cache?.key);

      const warnCfg = defineConfig({ rules: { "security/unsafe-sink": "warn" } });
      const warn = await runPreCommit({ ...base, config: warnCfg });
      expect(warn.cache?.hit).toBe(false);
      expect(warn.cache?.key).not.toBe(first.cache?.key);
      expect(warn.findings[0]!.severity).toBe("warn");
      expect(warn.exitCode).toBe(0);

      const strictWarn = await runPreCommit({ ...base, config: warnCfg, strict: true });
      expect(strictWarn.cache?.hit).toBe(false);
      expect(strictWarn.cache?.key).not.toBe(warn.cache?.key);
      expect(strictWarn.exitCode).toBe(1);

      // Same config and strict as the first run hits cache again.
      const back = await runPreCommit({ ...base, config: errorCfg });
      expect(back.cache?.hit).toBe(true);
      expect(back.cache?.key).toBe(first.cache?.key);

      // Changing selected rules changes the fingerprint.
      const differentRule = await runPreCommit({ ...base, config: errorCfg, skip: ["security/unsafe-sink"] });
      expect(differentRule.cache?.hit).toBe(false);
      expect(differentRule.cache?.key).not.toBe(first.cache?.key);
    } finally {
      repo.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("invalidates when env ground-truth sources change even if touched files are identical", async () => {
    const repo = createRepo();
    const parent = tempParent();
    try {
      const cacheDir = join(parent, "cache");
      repo.write(".env.example", "A=1\n");
      repo.write("src/app.ts", "export const a = 1;\n");
      repo.commit("base");
      // Stage an edit that adds a line referencing B so the staged target has a touched line.
      repo.write("src/app.ts", "export const a = 1;\nexport const b = process.env.B;\n");
      repo.add("src/app.ts");

      const opts = {
        cwd: repo.dir,
        target: { mode: "staged" as const },
        only: ["env/undeclared-var"],
        cacheDir,
      };
      const first = await runPreCommit(opts);
      expect(first.cache?.hit).toBe(false);
      expect(first.findings).toHaveLength(1);
      expect(first.findings[0]!.message).toContain("B");

      const second = await runPreCommit(opts);
      expect(second.cache?.hit).toBe(true);
      expect(second.findings).toHaveLength(1);

      // Update .env.example on disk without staging it; the staged diff is unchanged
      // but env-ground-truth content changed, so the cache key must change.
      repo.write(".env.example", "A=1\nB=1\n");
      const afterEnv = await runPreCommit(opts);
      expect(afterEnv.cache?.hit).toBe(false);
      expect(afterEnv.cache?.key).not.toBe(first.cache?.key);
      expect(afterEnv.findings).toEqual([]);
    } finally {
      repo.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("invalidates when node_modules install-script evidence changes", async () => {
    const repo = createRepo();
    const parent = tempParent();
    try {
      const cacheDir = join(parent, "cache");
      repo.write(".gitignore", "node_modules\n");
      repo.write("package.json", JSON.stringify({ name: "demo", dependencies: {} }, null, 2));
      repo.commit("base");
      repo.write(
        "package.json",
        JSON.stringify({ name: "demo", dependencies: { "left-pad": "1.0.0" } }, null, 2) + "\n",
      );

      const opts = {
        cwd: repo.dir,
        only: ["deps/install-script"],
        cacheDir,
      };
      const first = await runPreCommit(opts);
      expect(first.cache?.hit).toBe(false);
      expect(first.findings).toEqual([]);

      const second = await runPreCommit(opts);
      expect(second.cache?.hit).toBe(true);
      expect(second.findings).toEqual([]);

      repo.write(
        "node_modules/left-pad/package.json",
        JSON.stringify({ name: "left-pad", version: "1.0.0", scripts: { postinstall: "node evil.js" } }),
      );
      const afterInstall = await runPreCommit(opts);
      expect(afterInstall.cache?.hit).toBe(false);
      expect(afterInstall.cache?.key).not.toBe(first.cache?.key);
      expect(afterInstall.findings.map((f) => f.message)).toEqual([
        "Newly added package `left-pad@1.0.0` defines a `postinstall` script",
      ]);
    } finally {
      repo.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("recovers from corrupt cache entries and rewrites them", async () => {
    const repo = createRepo();
    const parent = tempParent();
    try {
      const cacheDir = join(parent, "cache");
      repo.write("src/app.ts", "eval(code);\n");
      const opts = { cwd: repo.dir, only: ["security/unsafe-sink"], cacheDir };

      const first = await runPreCommit(opts);
      const key = first.cache?.key as string;
      const file = cacheEntryPath(cacheDir, key);
      writeFileSync(file, "{ corrupted");

      const second = await runPreCommit(opts);
      expect(second.cache).toEqual({ enabled: true, hit: false, key });
      expect(second.findings).toEqual(first.findings);
      expect(() => JSON.parse(readFileSync(file, "utf8")) as CacheEntry).not.toThrow();

      const third = await runPreCommit(opts);
      expect(third.cache).toEqual({ enabled: true, hit: true, key });
    } finally {
      repo.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("--no-cache and --network disable caching; custom rules also disable it", async () => {
    const repo = createRepo();
    const parent = tempParent();
    try {
      const noCacheDir = join(parent, "no-cache");
      const networkDir = join(parent, "network");
      const customDir = join(parent, "custom");
      repo.write("src/app.ts", "eval(code);\n");

      const noCache1 = await runPreCommit({
        cwd: repo.dir,
        only: ["security/unsafe-sink"],
        cacheDir: noCacheDir,
        noCache: true,
      });
      const noCache2 = await runPreCommit({
        cwd: repo.dir,
        only: ["security/unsafe-sink"],
        cacheDir: noCacheDir,
        noCache: true,
      });
      expect(noCache1.cache).toEqual({ enabled: false, hit: false, key: null });
      expect(noCache2.cache).toEqual({ enabled: false, hit: false, key: null });
      expect(existsSync(noCacheDir)).toBe(false);

      const networkRun = await runPreCommit({
        cwd: repo.dir,
        only: ["security/unsafe-sink"],
        cacheDir: networkDir,
        network: true,
      });
      expect(networkRun.cache).toEqual({ enabled: false, hit: false, key: null });
      expect(existsSync(networkDir)).toBe(false);

      let customCalls = 0;
      const customConfig = defineConfig({
        customRules: [
          defineRule({
            id: "custom/count",
            check() {
              customCalls++;
              return [];
            },
          }),
        ],
      });
      const custom1 = await runPreCommit({
        cwd: repo.dir,
        config: customConfig,
        only: ["custom/count"],
        cacheDir: customDir,
      });
      const custom2 = await runPreCommit({
        cwd: repo.dir,
        config: customConfig,
        only: ["custom/count"],
        cacheDir: customDir,
      });
      expect(custom1.cache).toEqual({ enabled: false, hit: false, key: null });
      expect(custom2.cache).toEqual({ enabled: false, hit: false, key: null });
      expect(customCalls).toBe(2);
      expect(existsSync(customDir)).toBe(false);
    } finally {
      repo.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("built-in framework packs are cacheable", async () => {
    const repo = createRepo();
    const parent = tempParent();
    try {
      const cacheDir = join(parent, "cache");
      repo.write(
        "app/page.tsx",
        ['"use client";', "export async function Page() {", "  return null;", "}", ""].join(
          "\n",
        ),
      );
      const config = defineConfig({ plugins: ["nextjs"] });
      const opts = {
        cwd: repo.dir,
        config,
        only: ["next/async-client-component"],
        cacheDir,
      };
      const first = await runPreCommit(opts);
      expect(first.cache).toMatchObject({ enabled: true, hit: false });
      expect(first.findings).toHaveLength(1);
      const firstKey = first.cache!.key;

      const second = await runPreCommit(opts);
      expect(second.cache).toEqual({ enabled: true, hit: true, key: firstKey });
      expect(second.findings).toEqual(first.findings);
    } finally {
      repo.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("CLI exposes cache metadata, --no-cache and --cache-dir", () => {
    const repo = createRepo();
    const parent = tempParent();
    try {
      const envCacheDir = join(parent, "env-cache");
      const overrideCacheDir = join(parent, "override-cache");
      repo.write("src/app.ts", "eval(code);\n");

      const baseEnv = { COMMIT_SNIFFER_CACHE_DIR: envCacheDir };
      const args = ["--only", "security/unsafe-sink", "--format", "json"];
      const first = runCli(repo.dir, args, { env: baseEnv });
      expect(first.status).toBe(1);
      const report1 = JSON.parse(first.stdout) as RunReport;
      expect(report1.cache).toMatchObject({ enabled: true, hit: false });
      expect(existsSync(cacheEntryPath(envCacheDir, report1.cache?.key as string))).toBe(true);

      const second = runCli(repo.dir, args, { env: baseEnv });
      expect(second.status).toBe(1);
      const report2 = JSON.parse(second.stdout) as RunReport;
      expect(report2.cache).toEqual({
        enabled: true,
        hit: true,
        key: report1.cache!.key,
      });

      const pretty = runCli(repo.dir, ["--only", "security/unsafe-sink", "--no-color"], {
        env: baseEnv,
      });
      expect(pretty.status).toBe(1);
      expect(pretty.stdout).toContain("cache hit");

      const disabled = runCli(repo.dir, [...args, "--no-cache"], { env: baseEnv });
      expect(disabled.status).toBe(1);
      const reportDisabled = JSON.parse(disabled.stdout) as RunReport;
      expect(reportDisabled.cache).toEqual({ enabled: false, hit: false, key: null });

      const customDirRun = runCli(repo.dir, [...args, "--cache-dir", overrideCacheDir], {
        env: baseEnv,
      });
      expect(customDirRun.status).toBe(1);
      const reportCustom = JSON.parse(customDirRun.stdout) as RunReport;
      expect(reportCustom.cache).toMatchObject({ enabled: true, hit: false });
      expect(existsSync(cacheEntryPath(overrideCacheDir, reportCustom.cache?.key as string))).toBe(
        true,
      );
    } finally {
      repo.cleanup();
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
