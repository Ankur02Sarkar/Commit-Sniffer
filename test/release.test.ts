import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  REQUIRED_PACK_PATHS,
  validatePackageMetadata,
  validatePackEntry,
  type PackEntry,
  type PackageJsonLike,
} from "../scripts/verify-release.js";
import { VERSION } from "../src/index.js";

const root = join(import.meta.dir, "..");

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, path), "utf8")) as Record<string, unknown>;
}

function packageJson(): PackageJsonLike & Record<string, unknown> {
  return readJson("package.json") as PackageJsonLike & Record<string, unknown>;
}

function validPackEntry(overrides: Partial<PackEntry> = {}): PackEntry {
  const files = REQUIRED_PACK_PATHS.map((path) => ({
    path,
    size: path === "dist/index.js" ? 1024 : 128,
    mode: path === "dist/cli.js" ? 0o755 : 0o644,
  }));
  return {
    name: "commit-sniffer",
    version: VERSION,
    filename: `commit-sniffer-${VERSION}.tgz`,
    files,
    entryCount: files.length,
    ...overrides,
  };
}

describe("release package metadata", () => {
  test("package.json, LICENSE and README are publish-ready", () => {
    const pkg = packageJson();
    expect(validatePackageMetadata(root, pkg, VERSION)).toEqual([]);
    expect(pkg.version).toBe(VERSION);
    expect(pkg.license).toBe("MIT");
    expect(pkg.author).toBe("Ankur Sarkar");
    expect(pkg.repository).toEqual({
      type: "git",
      url: "git+https://github.com/Ankur02Sarkar/Commit-Sniffer.git",
    });
    expect(pkg.homepage).toBe("https://github.com/Ankur02Sarkar/Commit-Sniffer#readme");
    expect(pkg.bin).toEqual({ "commit-sniffer": "./dist/cli.js" });
    expect(pkg.engines).toEqual({ node: ">=20.0.0" });
    expect(pkg.files).toEqual(["dist", "README.md", "LICENSE"]);
    expect(pkg.scripts).toMatchObject({
      prepack: "bun run build",
      prepublishOnly: "bun run typecheck && bun run test && bun run build",
      "release:verify": "bun run scripts/verify-release.ts",
    });

    const license = readFileSync(join(root, "LICENSE"), "utf8");
    expect(license).toContain("MIT License");
    expect(license).toContain("Copyright (c) 2026 Ankur Sarkar");
    expect(license).toContain("THE SOFTWARE IS PROVIDED \"AS IS\"");

    const readme = readFileSync(join(root, "README.md"), "utf8");
    expect(readme).toContain("## Releasing");
    expect(readme).toContain("bun run release:verify");
    expect(readme).toContain("npm publish --dry-run");
  });

  test("validatePackageMetadata reports every missing or mismatched field", () => {
    const pkg = packageJson();
    const issues = validatePackageMetadata(
      root,
      {
        ...pkg,
        name: "other",
        version: "0.0.1",
        type: "commonjs",
        license: "ISC",
        bin: { "commit-sniffer": "./cli.js" },
        exports: {},
        files: ["dist"],
        engines: { node: ">=18" },
        scripts: {},
        dependencies: {},
      },
      VERSION,
    );
    const text = issues.join("\n");
    expect(text).toContain("name must be");
    expect(text).toContain("version 0.0.1 does not match");
    expect(text).toContain("type");
    expect(text).toContain("license");
    expect(text).toContain("bin must map");
    expect(text).toContain("exports");
    expect(text).toContain('files must include "README.md"');
    expect(text).toContain('files must include "LICENSE"');
    expect(text).toContain("engines.node");
    expect(text).toContain("scripts.build");
    expect(text).toContain("scripts.prepack");
    expect(text).toContain("dependencies must include runtime dependency");
  });

  test("prepack builds and prepublishOnly gates publish", () => {
    const pkg = packageJson();
    const scripts = pkg.scripts as Record<string, string>;
    expect(scripts.prepack).toContain("bun run build");
    expect(scripts.prepublishOnly).toContain("bun run typecheck");
    expect(scripts.prepublishOnly).toContain("bun run test");
    expect(scripts.prepublishOnly).toContain("bun run build");
    expect(scripts["release:dry-run"]).toContain("npm publish --dry-run");
  });
});

describe("release tarball validation", () => {
  test("accepts a valid pack entry with the required files and executable CLI", () => {
    expect(validatePackEntry(validPackEntry(), VERSION)).toEqual([]);
  });

  test("rejects missing required files and metadata mismatches", () => {
    const missing = validPackEntry({
      files: validPackEntry().files.filter((file) => file.path !== "LICENSE"),
    });
    expect(validatePackEntry(missing, VERSION).join("\n")).toContain(
      "tarball is missing required file: LICENSE",
    );

    const wrongMeta = validPackEntry({
      name: "wrong",
      version: "9.9.9",
      filename: "wrong-9.9.9.tgz",
    });
    const issues = validatePackEntry(wrongMeta, VERSION).join("\n");
    expect(issues).toContain('packed package name is "wrong"');
    expect(issues).toContain("packed version 9.9.9");
    expect(issues).toContain("pack filename wrong-9.9.9.tgz");
  });

  test("rejects forbidden source, test, bench, script and repository files", () => {
    for (const path of [
      "src/index.ts",
      "test/cli.test.ts",
      "tests/helper.ts",
      "bench/benchmark.ts",
      "scripts/verify-release.ts",
      "node_modules/cac/index.js",
      ".github/workflows/ci.yml",
      "PLAN.md",
      "CLAUDE.md",
      "bun.lock",
      ".env",
      ".DS_Store",
      "tsconfig.json",
      "coverage/lcov.info",
      "../outside.js",
      "/abs/path.js",
      "some.tgz",
      "logo.png",
    ]) {
      const entry = validPackEntry();
      entry.files.push({ path, size: 10, mode: 0o644 });
      expect(validatePackEntry(entry, VERSION).length).toBeGreaterThan(0);
    }
  });

  test("requires a non-executable issue-free CLI and non-empty files", () => {
    const files = validPackEntry().files.map((file) =>
      file.path === "dist/cli.js" ? { ...file, mode: 0o644 } : file,
    );
    expect(validatePackEntry(validPackEntry({ files }), VERSION).join("\n")).toContain(
      "dist/cli.js is not executable",
    );

    const emptyFiles = validPackEntry().files.map((file) =>
      file.path === "README.md" ? { ...file, size: 0 } : file,
    );
    expect(validatePackEntry(validPackEntry({ files: emptyFiles }), VERSION).join("\n")).toContain(
      "tarball file is empty: README.md",
    );
  });
});

interface WorkflowStep {
  name?: string;
  run?: string;
  if?: string;
  uses?: string;
  env?: Record<string, string>;
}

interface Workflow {
  on?: Record<string, unknown>;
  jobs?: Record<
    string,
    {
      strategy?: { matrix?: Record<string, unknown> };
      steps?: WorkflowStep[];
    }
  >;
}

describe("CI and release workflows", () => {
  test("CI matrix covers Node 20, 22 and 24 with Bun and runs pack verification", () => {
    const path = join(root, ".github/workflows/ci.yml");
    expect(existsSync(path)).toBe(true);
    const workflow = parseYaml(readFileSync(path, "utf8")) as Workflow;
    expect(workflow.on?.push).toBeTruthy();
    expect(workflow.on?.pull_request).toBeDefined();
    expect(workflow.jobs?.test?.strategy?.matrix?.node).toEqual(["20", "22", "24"]);

    const testSteps = workflow.jobs?.test?.steps ?? [];
    const testRuns = testSteps.map((step) => step.run ?? "").join("\n");
    expect(testRuns).toContain("bun install --frozen-lockfile");
    expect(testRuns).toContain("bun run typecheck");
    expect(testRuns).toContain("bun test");
    expect(testRuns).toContain("bun run build");
    expect(testRuns).toContain("node dist/cli.js --version");
    expect(testSteps.some((step) => step.uses?.startsWith("oven-sh/setup-bun@"))).toBe(true);
    expect(
      testSteps.some(
        (step) => step.uses?.startsWith("actions/setup-node@") && step.uses !== undefined,
      ),
    ).toBe(true);

    const packSteps = workflow.jobs?.pack?.steps ?? [];
    const packRuns = packSteps.map((step) => step.run ?? "").join("\n");
    expect(packRuns).toContain("bun run release:verify");
    expect(packRuns).toContain("npm publish --dry-run --access public");
  });

  test("release workflow is manual-only and defaults to dry-run", () => {
    const workflow = parseYaml(
      readFileSync(join(root, ".github/workflows/release.yml"), "utf8"),
    ) as Workflow;
    expect(workflow.on?.push).toBeUndefined();
    expect(workflow.on?.release).toBeUndefined();
    const dispatch = workflow.on?.workflow_dispatch as
      | { inputs?: Record<string, { default?: string; options?: string[] }> }
      | undefined;
    expect(dispatch?.inputs?.mode?.default).toBe("dry-run");
    expect(dispatch?.inputs?.mode?.options).toEqual(["dry-run", "publish"]);

    const steps = workflow.jobs?.release?.steps ?? [];
    const dryRunStep = steps.find((step) => step.name === "npm publish dry run");
    const publishStep = steps.find((step) => step.name === "Publish to npm");
    expect(dryRunStep?.if).toContain("inputs.mode == 'dry-run'");
    expect(dryRunStep?.run).toContain("npm publish --dry-run");
    expect(publishStep?.if).toContain("inputs.mode == 'publish'");
    expect(publishStep?.run).toContain("npm publish --access public --provenance");
    expect(publishStep?.env?.NODE_AUTH_TOKEN).toContain("secrets.NPM_TOKEN");
  });
});
