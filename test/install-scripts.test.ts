import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  findInstallScriptEvidence,
  isSafePackageName,
} from "../src/context/install-scripts.js";

function withTempDir(files: Record<string, string>, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "commit-sniffer-install-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("install-script evidence", () => {
  test("extracts lifecycle scripts in canonical order from node_modules package.json", async () => {
    const files = {
      "node_modules/sketchy/package.json": JSON.stringify({
        name: "sketchy",
        scripts: {
          prepare: "husky install",
          test: "echo test",
          postinstall: "node evil.js",
          preinstall: "echo pre",
          install: "echo install",
        },
      }),
    };
    await withTempDir(files, async (dir) => {
      const evidence = await findInstallScriptEvidence({
        root: dir,
        packageName: "sketchy",
        manifestPath: "package.json",
        lockfileFlags: new Map(),
      });
      expect(evidence.scripts).toEqual(["preinstall", "install", "postinstall", "prepare"]);
      expect(evidence.lockfiles).toEqual([]);
    });
  });

  test("ignores non-lifecycle scripts and empty script values", async () => {
    const files = {
      "node_modules/ok/package.json": JSON.stringify({
        name: "ok",
        scripts: { build: "tsc", test: "bun test", postinstall: "   ", prepare: "" },
      }),
    };
    await withTempDir(files, async (dir) => {
      const evidence = await findInstallScriptEvidence({
        root: dir,
        packageName: "ok",
        manifestPath: "package.json",
        lockfileFlags: new Map(),
      });
      expect(evidence.scripts).toEqual([]);
    });
  });

  test("checks package-local node_modules for workspace manifests and unions with root", async () => {
    const files = {
      "node_modules/pkg/package.json": JSON.stringify({ scripts: { postinstall: "root" } }),
      "packages/app/node_modules/pkg/package.json": JSON.stringify({
        scripts: { preinstall: "local", prepare: "local prepare" },
      }),
    };
    await withTempDir(files, async (dir) => {
      const evidence = await findInstallScriptEvidence({
        root: dir,
        packageName: "pkg",
        manifestPath: "packages/app/package.json",
        lockfileFlags: new Map(),
      });
      expect(evidence.scripts).toEqual(["preinstall", "postinstall", "prepare"]);
    });
  });

  test("scoped packages resolve under node_modules/@scope/name", async () => {
    const files = {
      "node_modules/@scope/native/package.json": JSON.stringify({
        scripts: { install: "node-gyp rebuild" },
      }),
    };
    await withTempDir(files, async (dir) => {
      const evidence = await findInstallScriptEvidence({
        root: dir,
        packageName: "@scope/native",
        manifestPath: "package.json",
        lockfileFlags: new Map(),
      });
      expect(evidence.scripts).toEqual(["install"]);
    });
  });

  test("returns lockfile flags when no node_modules metadata exists", async () => {
    await withTempDir({}, async (dir) => {
      const flags = new Map<string, string[]>([["sharp", ["bun.lock"]]]);
      const evidence = await findInstallScriptEvidence({
        root: dir,
        packageName: "sharp",
        manifestPath: "package.json",
        lockfileFlags: flags,
      });
      expect(evidence).toEqual({ scripts: [], lockfiles: ["bun.lock"] });
    });
  });

  test("tolerates invalid package.json in node_modules", async () => {
    await withTempDir({ "node_modules/broken/package.json": "{ nope" }, async (dir) => {
      const evidence = await findInstallScriptEvidence({
        root: dir,
        packageName: "broken",
        manifestPath: "package.json",
        lockfileFlags: new Map(),
      });
      expect(evidence).toEqual({ scripts: [], lockfiles: [] });
    });
  });

  test("rejects unsafe package names so lookups cannot escape node_modules", async () => {
    expect(isSafePackageName("left-pad")).toBe(true);
    expect(isSafePackageName("@scope/native")).toBe(true);
    expect(isSafePackageName("pkg.name_1~2")).toBe(true);
    expect(isSafePackageName("../etc/passwd")).toBe(false);
    expect(isSafePackageName("a/../../b")).toBe(false);
    expect(isSafePackageName("/abs/path")).toBe(false);
    expect(isSafePackageName("a\\b")).toBe(false);
    expect(isSafePackageName(".")).toBe(false);
    expect(isSafePackageName("@scope/..")).toBe(false);

    await withTempDir(
      { "outside/package.json": JSON.stringify({ scripts: { postinstall: "node x" } }) },
      async (dir) => {
        const evidence = await findInstallScriptEvidence({
          root: dir,
          packageName: "../outside",
          manifestPath: "package.json",
          lockfileFlags: new Map(),
        });
        expect(evidence).toEqual({ scripts: [], lockfiles: [] });
      },
    );
  });
});
