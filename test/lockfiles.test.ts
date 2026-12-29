import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isLockfilePath,
  loadLockfileInstallFlags,
  normalizeLockPackageName,
  parseJsonc,
  parseLockfileInstallScripts,
} from "../src/context/lockfiles.js";

describe("parseJsonc", () => {
  test("parses strict JSON and JSONC with comments and trailing commas", () => {
    expect(parseJsonc('{"a":1}')).toEqual({ a: 1 });
    const jsonc = [
      "{",
      "  // line comment",
      '  "a": [1, 2,],',
      "  /* block",
      "     comment */",
      '  "b": { "s": "x, } // not a comment", },',
      "}",
    ].join("\n");
    expect(parseJsonc(jsonc)).toEqual({ a: [1, 2], b: { s: "x, } // not a comment" } });
  });

  test("throws on invalid JSONC", () => {
    expect(() => parseJsonc("{ nope")).toThrow();
  });
});

describe("normalizeLockPackageName", () => {
  test("strips versions, peer suffixes and legacy leading slashes", () => {
    expect(normalizeLockPackageName("esbuild")).toBe("esbuild");
    expect(normalizeLockPackageName("esbuild@0.28.2")).toBe("esbuild");
    expect(normalizeLockPackageName("@scope/pkg")).toBe("@scope/pkg");
    expect(normalizeLockPackageName("@scope/pkg@1.2.3")).toBe("@scope/pkg");
    expect(normalizeLockPackageName("/@scope/pkg@1.2.3(react@18.0.0)")).toBe("@scope/pkg");
    expect(normalizeLockPackageName("pkg@1.0.0(peer@1.0.0)")).toBe("pkg");
  });
});

describe("lockfile install-script parsing", () => {
  test("bun.lock detects hasInstallScript entries", () => {
    const text = `{
  "lockfileVersion": 2,
  "workspaces": {
    "": { "name": "demo", },
  },
  "packages": {
    "esbuild": ["esbuild@0.28.2", "", { "hasInstallScript": true, "bin": { "esbuild": "bin/esbuild" } }, "sha512-aaa=="],
    "left-pad": ["left-pad@1.3.0", "", {}, "sha512-bbb=="],
    "@scope/native": ["@scope/native@2.0.0", "", { "hasInstallScript": true }, "sha512-ccc=="],
    "not-flagged": ["not-flagged@1.0.0", "", { "hasInstallScript": false }, "sha512-ddd=="],
  },
}`;
    expect(parseLockfileInstallScripts("bun.lock", text)).toEqual(["esbuild", "@scope/native"]);
  });

  test("package-lock.json detects hasInstallScript entries under node_modules paths", () => {
    const lock = {
      name: "demo",
      lockfileVersion: 3,
      packages: {
        "": { name: "demo", dependencies: { foo: "1.0.0" } },
        "node_modules/foo": { version: "1.0.0", hasInstallScript: true },
        "node_modules/bar": { version: "2.0.0" },
        "node_modules/@scope/baz": { version: "3.0.0", hasInstallScript: true },
        "node_modules/foo/node_modules/nested": { version: "0.1.0", hasInstallScript: true },
        "packages/workspace": { name: "workspace", hasInstallScript: true },
      },
    };
    expect(parseLockfileInstallScripts("package-lock.json", JSON.stringify(lock))).toEqual([
      "foo",
      "@scope/baz",
      "nested",
    ]);
  });

  test("pnpm-lock.yaml detects requiresBuild in packages and snapshots", () => {
    const text = [
      "lockfileVersion: '9.0'",
      "packages:",
      "  esbuild@0.21.5:",
      "    resolution: {integrity: sha512-x}",
      "    requiresBuild: true",
      "  '@scope/native@2.0.0':",
      "    resolution: {integrity: sha512-y}",
      "    requiresBuild: true",
      "  left-pad@1.3.0:",
      "    resolution: {integrity: sha512-z}",
      "snapshots:",
      "  esbuild@0.21.5: {}",
      "  foo@1.0.0(react@18.2.0):",
      "    requiresBuild: true",
      "  '/@scope/legacy@1.2.3':",
      "    requiresBuild: true",
      "",
    ].join("\n");
    expect(parseLockfileInstallScripts("pnpm-lock.yaml", text)).toEqual([
      "esbuild",
      "@scope/native",
      "foo",
      "@scope/legacy",
    ]);
  });

  test("unknown lockfile names return no packages", () => {
    expect(parseLockfileInstallScripts("yarn.lock", "whatever")).toEqual([]);
  });
});

describe("isLockfilePath", () => {
  test("matches supported lockfile basenames at any depth", () => {
    expect(isLockfilePath("bun.lock")).toBe(true);
    expect(isLockfilePath("package-lock.json")).toBe(true);
    expect(isLockfilePath("pnpm-lock.yaml")).toBe(true);
    expect(isLockfilePath("packages/app/package-lock.json")).toBe(true);
    expect(isLockfilePath("yarn.lock")).toBe(false);
    expect(isLockfilePath("bun.lockb")).toBe(false);
    expect(isLockfilePath("src/bun.lock.ts")).toBe(false);
  });
});

describe("loadLockfileInstallFlags", () => {
  test("reads root lockfiles from disk and merges multiple sources", async () => {
    const dir = mkdtempSync(join(tmpdir(), "commit-sniffer-locks-"));
    try {
      writeFileSync(
        join(dir, "bun.lock"),
        '{"lockfileVersion":2,"packages":{"esbuild":["esbuild@1.0.0","",{"hasInstallScript":true},""],}}',
      );
      writeFileSync(
        join(dir, "package-lock.json"),
        JSON.stringify({
          packages: {
            "node_modules/sharp": { hasInstallScript: true },
            "node_modules/esbuild": { hasInstallScript: true },
          },
        }),
      );
      const flags = await loadLockfileInstallFlags({ cwd: dir, readFile: () => undefined });
      expect(flags.get("esbuild")).toEqual(["bun.lock", "package-lock.json"]);
      expect(flags.get("sharp")).toEqual(["package-lock.json"]);
      expect(flags.has("left-pad")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prefers analyzed content from ctx.readFile and skips malformed lockfiles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "commit-sniffer-locks-"));
    try {
      writeFileSync(join(dir, "bun.lock"), "{ this is not valid json or jsonc");
      const pnpmContent = [
        "packages:",
        "  pkg@1.0.0:",
        "    requiresBuild: true",
        "",
      ].join("\n");
      const files = new Map<string, string>([["pnpm-lock.yaml", pnpmContent]]);
      const flags = await loadLockfileInstallFlags({
        cwd: dir,
        readFile: (path) => files.get(path),
      });
      expect(flags.get("pkg")).toEqual(["pnpm-lock.yaml"]);
      expect([...flags.keys()]).toEqual(["pkg"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns an empty map when no lockfile exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "commit-sniffer-locks-"));
    try {
      const flags = await loadLockfileInstallFlags({ cwd: dir, readFile: () => undefined });
      expect(flags.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
