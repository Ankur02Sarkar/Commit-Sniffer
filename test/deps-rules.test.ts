import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runPreCommit } from "../src/engine.js";
import { createRepo, runCli, type FixtureRepo } from "./helpers/git-repo.js";

function pretty(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

interface RepoOptions {
  config?: Record<string, unknown>;
  files?: Record<string, string>;
}

function pkgRepo(pkg: Record<string, unknown>, options: RepoOptions = {}): FixtureRepo {
  const repo = createRepo();
  repo.write("package.json", pretty(pkg));
  if (options.config !== undefined) {
    repo.write(".commit-snifferrc.json", JSON.stringify(options.config));
  }
  for (const [rel, content] of Object.entries(options.files ?? {})) {
    repo.write(rel, content);
  }
  repo.commit("base");
  return repo;
}

function updatePkg(repo: FixtureRepo, pkg: Record<string, unknown>, relPath = "package.json"): void {
  repo.write(relPath, pretty(pkg));
}

function locationIn(repo: FixtureRepo, relPath: string, name: string): { line: number; column: number } {
  const lines = readFileSync(join(repo.dir, relPath), "utf8").split("\n");
  const line = lines.findIndex((l) => l.trimStart().startsWith(`"${name}":`)) + 1;
  if (line === 0) throw new Error(`Dependency ${name} not found in ${relPath}`);
  return { line, column: (lines[line - 1] as string).indexOf('"') + 1 };
}

function writeNodeModulesPkg(repo: FixtureRepo, name: string, scripts: Record<string, string>): void {
  repo.write(`node_modules/${name}/package.json`, JSON.stringify({ name, scripts }));
}

describe("deps/install-script", () => {
  test("flags a newly added package with node_modules postinstall script and exact location", async () => {
    const repo = pkgRepo({ name: "demo", dependencies: { "left-pad": "1.3.0" } });
    try {
      updatePkg(repo, {
        name: "demo",
        dependencies: { "left-pad": "1.3.0", "sketchy-helper": "1.0.2" },
      });
      writeNodeModulesPkg(repo, "sketchy-helper", { postinstall: "node evil.js" });

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/install-script"] });
      expect(report.findings).toHaveLength(1);
      const finding = report.findings[0]!;
      const loc = locationIn(repo, "package.json", "sketchy-helper");
      expect(finding.ruleId).toBe("deps/install-script");
      expect(finding.severity).toBe("error");
      expect(finding.file).toBe("package.json");
      expect(finding.line).toBe(loc.line);
      expect(finding.column).toBe(loc.column);
      expect(finding.message).toBe(
        "Newly added package `sketchy-helper@1.0.2` defines a `postinstall` script",
      );
      expect(finding.suggestion).toContain("deps.allowInstallScripts");
      expect(finding.excerpt).toBe('"sketchy-helper": "1.0.2"');
      expect(report.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("honours deps.allowInstallScripts", async () => {
    const repo = pkgRepo(
      { name: "demo", dependencies: { "left-pad": "1.3.0" } },
      { config: { deps: { allowInstallScripts: ["sketchy-helper"] } } },
    );
    try {
      updatePkg(repo, {
        name: "demo",
        dependencies: { "left-pad": "1.3.0", "sketchy-helper": "1.0.2" },
      });
      writeNodeModulesPkg(repo, "sketchy-helper", { postinstall: "node evil.js" });

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/install-script"] });
      expect(report.findings).toEqual([]);
      expect(report.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("flags bumped packages and lists multiple lifecycle scripts in canonical order", async () => {
    const repo = pkgRepo({ name: "demo", dependencies: { "pkg-a": "1.0.0" } });
    try {
      updatePkg(repo, { name: "demo", dependencies: { "pkg-a": "2.0.0" } });
      writeNodeModulesPkg(repo, "pkg-a", {
        prepare: "husky install",
        build: "tsc",
        preinstall: "echo pre",
      });

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/install-script"] });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.message).toBe(
        "Updated package `pkg-a@2.0.0` defines `preinstall`, `prepare` scripts",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("detects install-script flags in bun.lock, package-lock.json and pnpm-lock.yaml", async () => {
    const cases: Array<{ dep: string; lockfile: string; content: string }> = [
      {
        dep: "sharp",
        lockfile: "bun.lock",
        content:
          '{"lockfileVersion":2,"packages":{"sharp":["sharp@0.33.0","",{"hasInstallScript":true},"sha512-x"],},}\n',
      },
      {
        dep: "native-build",
        lockfile: "package-lock.json",
        content: JSON.stringify(
          { lockfileVersion: 3, packages: { "node_modules/native-build": { hasInstallScript: true } } },
          null,
          2,
        ),
      },
      {
        dep: "pnpm-build",
        lockfile: "pnpm-lock.yaml",
        content: "packages:\n  pnpm-build@1.0.0:\n    requiresBuild: true\n",
      },
    ];

    for (const testCase of cases) {
      const repo = pkgRepo({ name: "demo", dependencies: {} });
      try {
        updatePkg(repo, { name: "demo", dependencies: { [testCase.dep]: "1.0.0" } });
        repo.write(testCase.lockfile, testCase.content);

        const report = await runPreCommit({ cwd: repo.dir, only: ["deps/install-script"] });
        expect(report.findings).toHaveLength(1);
        expect(report.findings[0]!.message).toBe(
          `Newly added package \`${testCase.dep}@1.0.0\` has a lifecycle install script flagged in ${testCase.lockfile}`,
        );
      } finally {
        repo.cleanup();
      }
    }
  });

  test("prefers node_modules script names over lockfile-only evidence", async () => {
    const repo = pkgRepo({ name: "demo", dependencies: {} });
    try {
      updatePkg(repo, { name: "demo", dependencies: { sharp: "0.33.0" } });
      writeNodeModulesPkg(repo, "sharp", { install: "node install.js" });
      repo.write(
        "bun.lock",
        '{"lockfileVersion":2,"packages":{"sharp":["sharp@0.33.0","",{"hasInstallScript":true},"sha"],}}',
      );

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/install-script"] });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.message).toBe(
        "Newly added package `sharp@0.33.0` defines an `install` script",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("ignores unchanged dependencies even when they have install scripts", async () => {
    const repo = pkgRepo({ name: "demo", dependencies: { "safe-dep": "1.0.0" } });
    try {
      writeNodeModulesPkg(repo, "safe-dep", { postinstall: "node build.js" });
      updatePkg(repo, { name: "demo", description: "docs only", dependencies: { "safe-dep": "1.0.0" } });

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/install-script"] });
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("flags install scripts for a brand-new untracked package.json", async () => {
    const repo = createRepo();
    try {
      repo.write("package.json", pretty({ name: "demo", dependencies: { sketchy: "1.0.0" } }));
      writeNodeModulesPkg(repo, "sketchy", { postinstall: "node evil.js" });

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/install-script"] });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.message).toBe(
        "Newly added package `sketchy@1.0.0` defines a `postinstall` script",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("checks package-local node_modules for workspace manifests", async () => {
    const repo = pkgRepo(
      { name: "root", private: true, workspaces: ["packages/*"] },
      { files: { "packages/app/package.json": pretty({ name: "app", dependencies: { a: "1.0.0" } }) } },
    );
    try {
      updatePkg(repo, { name: "app", dependencies: { a: "1.0.0", "postinstall-pkg": "2.0.0" } }, "packages/app/package.json");
      repo.write(
        "packages/app/node_modules/postinstall-pkg/package.json",
        JSON.stringify({ name: "postinstall-pkg", scripts: { postinstall: "node x.js" } }),
      );

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/install-script"] });
      expect(report.findings).toHaveLength(1);
      const finding = report.findings[0]!;
      expect(finding.file).toBe("packages/app/package.json");
      const loc = locationIn(repo, "packages/app/package.json", "postinstall-pkg");
      expect(finding.line).toBe(loc.line);
      expect(finding.column).toBe(loc.column);
      expect(finding.message).toBe(
        "Newly added package `postinstall-pkg@2.0.0` defines a `postinstall` script",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("checks all four dependency sections", async () => {
    const repo = pkgRepo({ name: "demo" });
    try {
      updatePkg(repo, {
        name: "demo",
        devDependencies: { "dev-build": "1.0.0" },
        optionalDependencies: { "opt-build": "1.0.0" },
        peerDependencies: { "peer-build": "1.0.0" },
      });
      repo.write(
        "bun.lock",
        JSON.stringify(
          {
            lockfileVersion: 2,
            packages: {
              "dev-build": ["dev-build@1.0.0", "", { hasInstallScript: true }, ""],
              "opt-build": ["opt-build@1.0.0", "", { hasInstallScript: true }, ""],
              "peer-build": ["peer-build@1.0.0", "", { hasInstallScript: true }, ""],
            },
          },
          null,
          2,
        ),
      );

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/install-script"] });
      expect(report.findings.map((f) => f.message.split("`")[1])).toEqual([
        "dev-build@1.0.0",
        "opt-build@1.0.0",
        "peer-build@1.0.0",
      ]);
    } finally {
      repo.cleanup();
    }
  });
});

describe("deps/unpinned-or-suspicious", () => {
  test("flags wildcard specs but allows semver ranges, exact versions and workspace specs", async () => {
    const repo = pkgRepo({ name: "demo", dependencies: {} });
    try {
      updatePkg(repo, {
        name: "demo",
        dependencies: {
          wild: "*",
          "tag-latest": "latest",
          "x-range": "1.x",
          "star-range": "1.2.*",
          "x-alone": "x",
          caret: "^1.2.3",
          tilde: "~1.2.3",
          exact: "1.2.3",
          workspace: "workspace:*",
        },
      });

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/unpinned-or-suspicious"] });
      expect(report.findings.map((f) => f.message.split("`")[1])).toEqual([
        "wild",
        "tag-latest",
        "x-range",
        "star-range",
        "x-alone",
      ]);
      for (const finding of report.findings) {
        expect(finding.ruleId).toBe("deps/unpinned-or-suspicious");
        expect(finding.severity).toBe("warn");
        expect(finding.message).toContain("uses an unpinned version specifier");
      }
      const wild = report.findings[0]!;
      const loc = locationIn(repo, "package.json", "wild");
      expect(wild.line).toBe(loc.line);
      expect(wild.column).toBe(loc.column);
      expect(wild.suggestion).toContain("Pin `wild` to an exact version");
      expect(report.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("flags git URL dependency specs", async () => {
    const repo = pkgRepo({ name: "demo", dependencies: {} });
    try {
      updatePkg(repo, {
        name: "demo",
        dependencies: {
          "from-git-plus": "git+https://github.com/user/repo.git",
          "from-git-protocol": "git://github.com/user/repo.git",
          "from-ssh": "git@github.com:user/repo.git",
          "gh-short": "github:user/repo",
          "gl-short": "gitlab:user/repo",
          "bb-short": "bitbucket:user/repo",
          "github-url": "https://github.com/user/repo",
          "dotgit-url": "https://example.com/repo.git",
          tarball: "https://example.com/pkg.tgz",
        },
      });

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/unpinned-or-suspicious"] });
      expect(report.findings.map((f) => f.message.split("`")[1])).toEqual([
        "from-git-plus",
        "from-git-protocol",
        "from-ssh",
        "gh-short",
        "gl-short",
        "bb-short",
        "github-url",
        "dotgit-url",
      ]);
      for (const finding of report.findings) {
        expect(finding.message).toContain("points to a git URL");
      }
    } finally {
      repo.cleanup();
    }
  });

  test("enforces a non-empty allowlist and accepts allowlisted packages without warning", async () => {
    const repo = pkgRepo(
      { name: "demo", dependencies: {} },
      { config: { deps: { allowlist: ["approved-pkg"] } } },
    );
    try {
      updatePkg(repo, {
        name: "demo",
        dependencies: {
          "approved-pkg": "*",
          "other-pkg": "1.2.3",
          "wild-other": "*",
        },
      });

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/unpinned-or-suspicious"] });
      expect(report.findings.map((f) => f.message.split("`")[1])).toEqual([
        "other-pkg",
        "wild-other",
      ]);
      for (const finding of report.findings) {
        expect(finding.message).toBe(
          `Dependency \`${finding.message.split("`")[1]}\` is not in the dependency allowlist`,
        );
        expect(finding.suggestion).toContain("deps.allowlist");
      }
    } finally {
      repo.cleanup();
    }
  });

  test("deps.blockUnpinned=false allows wildcards but still flags git URLs", async () => {
    const repo = pkgRepo(
      { name: "demo", dependencies: {} },
      { config: { deps: { blockUnpinned: false } } },
    );
    try {
      updatePkg(repo, {
        name: "demo",
        dependencies: {
          wild: "*",
          gitdep: "github:user/repo",
          "latest-dep": "latest",
        },
      });

      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/unpinned-or-suspicious"] });
      expect(report.findings.map((f) => f.message.split("`")[1])).toEqual(["gitdep"]);
      expect(report.findings[0]!.message).toContain("points to a git URL");
    } finally {
      repo.cleanup();
    }
  });

  test("flags a pinned dependency bumped to a wildcard and ignores removals", async () => {
    const repo = pkgRepo({ name: "demo", dependencies: { a: "1.0.0", gone: "1.0.0" } });
    try {
      updatePkg(repo, { name: "demo", dependencies: { a: "*" } });
      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/unpinned-or-suspicious"] });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.message).toContain("Dependency `a` uses an unpinned version specifier `*`");
    } finally {
      repo.cleanup();
    }
  });

  test("respects severity overrides", async () => {
    const repo = pkgRepo(
      { name: "demo", dependencies: {} },
      { config: { rules: { "deps/unpinned-or-suspicious": "error" } } },
    );
    try {
      updatePkg(repo, { name: "demo", dependencies: { wild: "*" } });
      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/unpinned-or-suspicious"] });
      expect(report.findings[0]!.severity).toBe("error");
      expect(report.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });
});

describe("deps/lockfile-drift", () => {
  test("flags an added dependency when no lockfile is updated (full default run)", async () => {
    const repo = pkgRepo({ name: "demo", dependencies: {} });
    try {
      updatePkg(repo, { name: "demo", dependencies: { "new-dep": "1.0.0" } });
      const report = await runPreCommit({ cwd: repo.dir });

      expect(report.findings).toHaveLength(1);
      const finding = report.findings[0]!;
      expect(finding.ruleId).toBe("deps/lockfile-drift");
      expect(finding.severity).toBe("error");
      expect(finding.file).toBe("package.json");
      expect(finding.message).toBe("Dependencies changed in package.json without updating a lockfile");
      expect(finding.suggestion).toContain("bun install");
      expect(finding.suggestion).toContain("bun.lock, package-lock.json, pnpm-lock.yaml");
      const loc = locationIn(repo, "package.json", "new-dep");
      expect(finding.line).toBe(loc.line);
      expect(finding.column).toBe(loc.column);
      expect(finding.excerpt).toBe('"new-dep": "1.0.0"');
      expect(report.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("flags bumped and removed dependencies without a lockfile update", async () => {
    const bumpRepo = pkgRepo({ name: "demo", dependencies: { a: "1.0.0" } });
    try {
      updatePkg(bumpRepo, { name: "demo", dependencies: { a: "1.1.0" } });
      const bumped = await runPreCommit({ cwd: bumpRepo.dir, only: ["deps/lockfile-drift"] });
      expect(bumped.findings).toHaveLength(1);
      expect(bumped.findings[0]!.excerpt).toBe('"a": "1.1.0"');
    } finally {
      bumpRepo.cleanup();
    }

    const removeRepo = pkgRepo({ name: "demo", dependencies: { gone: "1.0.0" } });
    try {
      updatePkg(removeRepo, { name: "demo", dependencies: {} });
      const removed = await runPreCommit({ cwd: removeRepo.dir, only: ["deps/lockfile-drift"] });
      expect(removed.findings).toHaveLength(1);
      expect(removed.findings[0]!.file).toBe("package.json");
      expect(removed.findings[0]!.line).toBeUndefined();
      expect(removed.findings[0]!.message).toBe(
        "Dependencies changed in package.json without updating a lockfile",
      );
    } finally {
      removeRepo.cleanup();
    }
  });

  test("passes when any supported lockfile is updated in the same pre-commit", async () => {
    const lockfiles = ["bun.lock", "package-lock.json", "pnpm-lock.yaml"];
    for (const lockfile of lockfiles) {
      const repo = pkgRepo(
        { name: "demo", dependencies: {} },
        { files: { "bun.lock": '{"lockfileVersion":2,"packages":{}}\n' } },
      );
      try {
        updatePkg(repo, { name: "demo", dependencies: { "new-dep": "1.0.0" } });
        if (lockfile === "bun.lock") {
          repo.write("bun.lock", '{"lockfileVersion":2,"packages":{"new-dep":["new-dep@1.0.0","",{},"sha"],}}\n');
        } else if (lockfile === "package-lock.json") {
          repo.write("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: {} }));
        } else {
          repo.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
        }
        const report = await runPreCommit({ cwd: repo.dir });
        expect(report.findings).toEqual([]);
        expect(report.exitCode).toBe(0);
      } finally {
        repo.cleanup();
      }
    }
  });

  test("a deleted lockfile does not satisfy the update requirement", async () => {
    const repo = pkgRepo(
      { name: "demo", dependencies: {} },
      { files: { "bun.lock": '{"lockfileVersion":2,"packages":{}}\n' } },
    );
    try {
      updatePkg(repo, { name: "demo", dependencies: { "new-dep": "1.0.0" } });
      repo.remove("bun.lock");
      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/lockfile-drift"] });
      expect(report.findings).toHaveLength(1);
    } finally {
      repo.cleanup();
    }
  });

  test("non-dependency edits do not require a lockfile update", async () => {
    const repo = pkgRepo({
      name: "demo",
      version: "1.0.0",
      scripts: { test: "bun test" },
      dependencies: { a: "1.0.0" },
    });
    try {
      updatePkg(repo, {
        name: "demo-renamed",
        version: "2.0.0",
        description: "updated",
        scripts: { test: "bun test", build: "bun run build" },
        dependencies: { a: "1.0.0" },
      });
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings).toEqual([]);
      expect(report.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("dev, optional and peer dependency changes all trigger drift", async () => {
    const repo = pkgRepo({
      name: "demo",
      dependencies: { a: "1.0.0" },
      devDependencies: { b: "1.0.0" },
    });
    try {
      updatePkg(repo, {
        name: "demo",
        dependencies: { a: "1.0.0" },
        devDependencies: { b: "1.0.0", c: "1.0.0" },
        optionalDependencies: { d: "1.0.0" },
        peerDependencies: { e: "1.0.0" },
      });
      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/lockfile-drift"] });
      expect(report.findings).toHaveLength(1);
    } finally {
      repo.cleanup();
    }
  });

  test("handles workspace package.json manifests", async () => {
    const repo = pkgRepo(
      { name: "root", private: true, workspaces: ["packages/*"] },
      {
        files: {
          "bun.lock": '{"lockfileVersion":2,"packages":{}}\n',
          "packages/app/package.json": pretty({ name: "app", dependencies: { a: "1.0.0" } }),
        },
      },
    );
    try {
      updatePkg(repo, { name: "app", dependencies: { a: "1.0.0", b: "1.0.0" } }, "packages/app/package.json");
      const drifted = await runPreCommit({ cwd: repo.dir, only: ["deps/lockfile-drift"] });
      expect(drifted.findings).toHaveLength(1);
      expect(drifted.findings[0]!.file).toBe("packages/app/package.json");
      expect(drifted.findings[0]!.message).toBe(
        "Dependencies changed in packages/app/package.json without updating a lockfile",
      );

      repo.write("bun.lock", '{"lockfileVersion":2,"packages":{"b":["b@1.0.0","",{},"sha"],}}\n');
      const synced = await runPreCommit({ cwd: repo.dir, only: ["deps/lockfile-drift"] });
      expect(synced.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("flags a new untracked package.json with dependencies", async () => {
    const repo = createRepo();
    try {
      repo.write("package.json", pretty({ name: "demo", dependencies: { a: "1.0.0" } }));
      const report = await runPreCommit({ cwd: repo.dir, only: ["deps/lockfile-drift"] });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.file).toBe("package.json");
    } finally {
      repo.cleanup();
    }
  });

  test("uses the correct baseline per target mode (staged, working, base, commit)", async () => {
    const repo = createRepo();
    try {
      repo.write("package.json", pretty({ name: "demo", dependencies: { a: "1.0.0" } }));
      repo.write("bun.lock", '{"lockfileVersion":2,"packages":{}}\n');
      repo.commit("base");

      // Stage a dependency addition without touching the lockfile.
      updatePkg(repo, { name: "demo", dependencies: { a: "1.0.0", b: "1.0.0" } });
      repo.add("package.json");

      const staged = await runPreCommit({
        cwd: repo.dir,
        target: { mode: "staged" },
        only: ["deps/lockfile-drift"],
      });
      expect(staged.findings).toHaveLength(1);

      // In working mode the baseline is the index (which already contains b), so a
      // non-dependency unstaged edit must not look like a dependency change.
      updatePkg(repo, {
        name: "demo",
        description: "worktree edit",
        dependencies: { a: "1.0.0", b: "1.0.0" },
      });
      const working = await runPreCommit({
        cwd: repo.dir,
        target: { mode: "working" },
        only: ["deps/lockfile-drift"],
      });
      expect(working.findings).toEqual([]);

      // Default pre-commit compares against HEAD, where b did not exist.
      const preCommit = await runPreCommit({
        cwd: repo.dir,
        only: ["deps/lockfile-drift"],
      });
      expect(preCommit.findings).toHaveLength(1);

      // Reset the worktree/index, then test --base and --commit baselines.
      repo.git("reset", "--hard", "-q", "HEAD");
      repo.git("checkout", "-q", "-b", "feature");
      updatePkg(repo, { name: "demo", dependencies: { a: "1.0.0", b: "1.0.0" } });
      const featureSha = repo.commit("add b");
      updatePkg(repo, { name: "demo", dependencies: { a: "1.0.0", b: "1.0.0" } });
      repo.write("bun.lock", '{"lockfileVersion":2,"packages":{"b":["b@1.0.0","",{},"sha"],}}\n');
      const lockSha = repo.commit("update lock");

      const commitDrift = await runPreCommit({
        cwd: repo.dir,
        target: { mode: "commit", commit: featureSha },
        only: ["deps/lockfile-drift"],
      });
      expect(commitDrift.findings).toHaveLength(1);

      const baseDrift = await runPreCommit({
        cwd: repo.dir,
        target: { mode: "base", base: "main" },
        only: ["deps/lockfile-drift"],
      });
      expect(baseDrift.findings).toEqual([]);

      const commitNoChange = await runPreCommit({
        cwd: repo.dir,
        target: { mode: "commit", commit: lockSha },
        only: ["deps/lockfile-drift"],
      });
      expect(commitNoChange.findings).toEqual([]);

      // A feature commit that adds a dep without a lockfile is caught by --base.
      repo.git("checkout", "-q", "-b", "risky");
      updatePkg(repo, { name: "demo", dependencies: { a: "1.0.0", b: "1.0.0", c: "1.0.0" } });
      repo.commit("add c without lock");
      const baseRisky = await runPreCommit({
        cwd: repo.dir,
        target: { mode: "base", base: "feature" },
        only: ["deps/lockfile-drift"],
      });
      expect(baseRisky.findings).toHaveLength(1);
    } finally {
      repo.cleanup();
    }
  });
});

describe("dependency rules via CLI", () => {
  test("combined report shows install-script, unpinned and lockfile-drift findings", () => {
    const repo = pkgRepo(
      { name: "demo", dependencies: { "left-pad": "1.3.0" } },
      { files: { "bun.lock": '{"lockfileVersion":2,"packages":{}}\n' } },
    );
    try {
      updatePkg(repo, {
        name: "demo",
        dependencies: {
          "left-pad": "1.3.0",
          "sketchy-helper": "1.0.2",
          "wild-card": "*",
          "git-dep": "github:user/repo",
        },
      });
      writeNodeModulesPkg(repo, "sketchy-helper", { postinstall: "node evil.js" });

      const pretty = runCli(repo.dir, ["--no-color"]);
      expect(pretty.status).toBe(1);
      expect(pretty.stdout).toContain("package.json");
      expect(pretty.stdout).toContain("deps/install-script");
      expect(pretty.stdout).toContain("deps/unpinned-or-suspicious");
      expect(pretty.stdout).toContain("deps/lockfile-drift");
      expect(pretty.stdout).toContain("Newly added package `sketchy-helper@1.0.2` defines a `postinstall` script");
      expect(pretty.stdout).toContain("Dependency `wild-card` uses an unpinned version specifier `*`");
      expect(pretty.stdout).toContain("Dependency `git-dep` points to a git URL");
      expect(pretty.stdout).toContain("Dependencies changed in package.json without updating a lockfile");
      expect(pretty.stdout).toContain("✖ 2 errors, 2 warnings  (exit 1)");

      const agent = runCli(repo.dir, ["--agent"]);
      expect(agent.status).toBe(1);
      const report = JSON.parse(agent.stdout) as {
        exitCode: number;
        findings: Array<{ ruleId: string; severity: string; line?: number; column?: number }>;
      };
      expect(report.exitCode).toBe(1);
      expect(report.findings.map((f) => f.ruleId)).toEqual([
        "deps/install-script",
        "deps/lockfile-drift",
        "deps/unpinned-or-suspicious",
        "deps/unpinned-or-suspicious",
      ]);
      expect(report.findings.map((f) => f.severity)).toEqual(["error", "error", "warn", "warn"]);
      // Lockfile-drift anchors at the earliest change entry ("sketchy-helper" line).
      const install = report.findings[0]!;
      const drift = report.findings[1]!;
      expect(drift.line).toBe(install.line);
      expect(drift.column).toBe(install.column);

      const skipErrors = runCli(repo.dir, [
        "--skip",
        "deps/lockfile-drift,deps/install-script",
        "--format",
        "json",
      ]);
      expect(skipErrors.status).toBe(0);
      const skipReport = JSON.parse(skipErrors.stdout) as { findings: Array<{ ruleId: string }> };
      expect(skipReport.findings.map((f) => f.ruleId)).toEqual([
        "deps/unpinned-or-suspicious",
        "deps/unpinned-or-suspicious",
      ]);

      const explain = runCli(repo.dir, ["explain", "deps/install-script", "--no-color"]);
      expect(explain.status).toBe(0);
      expect(explain.stdout).toContain("deps/install-script — Supply Chain");
      expect(explain.stdout).toContain("deps.allowInstallScripts");
    } finally {
      repo.cleanup();
    }
  });
});
