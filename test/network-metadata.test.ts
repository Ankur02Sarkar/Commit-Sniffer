import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPreCommit } from "../src/engine.js";
import { defineConfig } from "../src/index.js";
import { createRepo, runCli, type FixtureRepo } from "./helpers/git-repo.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function pretty(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

interface PackumentOptions {
  version?: string;
  timeDays?: number;
  deprecated?: string;
  scripts?: Record<string, string>;
  provenance?: boolean;
}

function makePackument(name: string, options: PackumentOptions = {}): Record<string, unknown> {
  const version = options.version ?? "1.0.0";
  const versionMeta: Record<string, unknown> = { name, version };
  if (options.scripts !== undefined) versionMeta.scripts = options.scripts;
  if (options.deprecated !== undefined) versionMeta.deprecated = options.deprecated;
  versionMeta.dist =
    options.provenance === false
      ? {}
      : {
          attestations: {
            url: `https://registry.test/-/attestations/${name}@${version}`,
            provenance: { predicateType: "https://slsa.dev/provenance/v1" },
          },
        };
  return {
    name,
    "dist-tags": { latest: version },
    versions: { [version]: versionMeta },
    time: { [version]: isoDaysAgo(options.timeDays ?? 90) },
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function withFetchMock<T>(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
  fn: (calls: string[]) => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : ((input as { url?: string }).url ?? String(input));
    calls.push(url);
    return handler(url, init);
  }) as unknown as typeof fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function dependencyLine(repo: FixtureRepo, name: string): { line: number; column: number; text: string } {
  const lines = readFileSync(join(repo.dir, "package.json"), "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trimStart();
    if (trimmed.startsWith(`"${name}":`)) {
      return {
        line: i + 1,
        column: (lines[i] as string).indexOf(`"${name}"`) + 1,
        text: trimmed,
      };
    }
  }
  throw new Error(`Dependency ${name} not found in package.json`);
}

describe("deps/install-script --network metadata checks", () => {
  test("is off by default and reports age, deprecation, provenance and online scripts when enabled", async () => {
    const repo = createRepo();
    try {
      repo.write("package.json", pretty({ name: "demo", dependencies: {} }));
      repo.commit("base");

      const dependencies: Record<string, string> = {
        "old-ok": "^1.0.0",
        "fresh-pkg": "^1.0.0",
        "deprecated-pkg": "2.0.0",
        "no-provenance-pkg": "1.0.0",
        "online-script-pkg": "^1.2.0",
        "clean-old": "1.0.0",
        "allowlisted-pkg": "1.0.0",
      };
      repo.write("package.json", pretty({ name: "demo", dependencies }));

      const packuments: Record<string, Record<string, unknown>> = {
        "old-ok": makePackument("old-ok", {
          version: "1.0.0",
          timeDays: 30,
          scripts: { build: "tsc" },
        }),
        "fresh-pkg": makePackument("fresh-pkg", {
          version: "1.0.0",
          timeDays: 2,
        }),
        "deprecated-pkg": makePackument("deprecated-pkg", {
          version: "2.0.0",
          timeDays: 100,
          deprecated: "use maintained-pkg instead",
        }),
        "no-provenance-pkg": makePackument("no-provenance-pkg", {
          version: "1.0.0",
          timeDays: 100,
          provenance: false,
        }),
        "online-script-pkg": makePackument("online-script-pkg", {
          version: "1.2.0",
          timeDays: 100,
          scripts: { postinstall: "node install.js", test: "bun test" },
        }),
        "clean-old": makePackument("clean-old", { version: "1.0.0", timeDays: 100 }),
        "allowlisted-pkg": makePackument("allowlisted-pkg", {
          version: "1.0.0",
          timeDays: 1,
          deprecated: "should be skipped",
          scripts: { postinstall: "node evil.js" },
          provenance: false,
        }),
      };

      const handler = (url: string): Response => {
        const name = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
        const packument = packuments[name];
        return packument === undefined ? jsonResponse({ error: "not found" }, 404) : jsonResponse(packument);
      };
      const config = defineConfig({
        deps: {
          registryUrl: "https://registry.test",
          allowInstallScripts: ["allowlisted-pkg"],
        },
      });

      await withFetchMock(handler, async (calls) => {
        const offline = await runPreCommit({
          cwd: repo.dir,
          config,
          only: ["deps/install-script"],
        });
        expect(offline.findings).toEqual([]);
        expect(offline.exitCode).toBe(0);
        expect(calls).toEqual([]);
      });

      await withFetchMock(handler, async (calls) => {
        const online = await runPreCommit({
          cwd: repo.dir,
          config,
          only: ["deps/install-script"],
          network: true,
        });

        expect(calls.map((url) => url.replace("https://registry.test/", "")).sort()).toEqual([
          "clean-old",
          "deprecated-pkg",
          "fresh-pkg",
          "no-provenance-pkg",
          "old-ok",
          "online-script-pkg",
        ]);
        expect(calls).toHaveLength(6);

        const fresh = dependencyLine(repo, "fresh-pkg");
        const deprecated = dependencyLine(repo, "deprecated-pkg");
        const noProvenance = dependencyLine(repo, "no-provenance-pkg");
        const onlineScript = dependencyLine(repo, "online-script-pkg");

        expect(online.findings.map((f) => [f.file, f.line, f.message])).toEqual([
          [
            "package.json",
            fresh.line,
            "Package `fresh-pkg@1.0.0` is less than 7 days old (published 2 days ago)",
          ],
          [
            "package.json",
            deprecated.line,
            "Package `deprecated-pkg@2.0.0` is deprecated: use maintained-pkg instead",
          ],
          [
            "package.json",
            noProvenance.line,
            "Package `no-provenance-pkg@1.0.0` has no provenance attestation",
          ],
          [
            "package.json",
            onlineScript.line,
            "Newly added package `online-script-pkg@1.2.0` defines a `postinstall` script",
          ],
        ]);

        for (const finding of online.findings) {
          expect(finding.ruleId).toBe("deps/install-script");
          expect(finding.severity).toBe("error");
          expect(finding.column).toBeGreaterThan(1);
          expect(finding.excerpt).toContain(":");
          expect(finding.suggestion).toBeDefined();
        }
        expect(online.findings[0]).toMatchObject({
          column: fresh.column,
          excerpt: fresh.text,
        });
        expect(online.findings[0]!.suggestion).toContain("7 days");
        expect(online.findings[1]!.suggestion).toContain("deprecated");
        expect(online.findings[2]!.suggestion).toContain("provenance");
        expect(online.findings[3]!.suggestion).toContain("allowInstallScripts");
        expect(online.exitCode).toBe(1);
      });
    } finally {
      repo.cleanup();
    }
  });

  test("flags updated packages, selects the matching range version and avoids duplicate script findings", async () => {
    const repo = createRepo();
    try {
      repo.write("package.json", pretty({ name: "demo", dependencies: { "bumped-pkg": "^1.0.0" } }));
      repo.commit("base");
      repo.write(
        "package.json",
        pretty({
          name: "demo",
          dependencies: { "bumped-pkg": "^2.0.0", "offline-script-pkg": "1.0.0" },
        }),
      );
      repo.write(
        "node_modules/offline-script-pkg/package.json",
        JSON.stringify({ name: "offline-script-pkg", scripts: { postinstall: "node local.js" } }),
      );

      const packuments: Record<string, Record<string, unknown>> = {
        "bumped-pkg": {
          name: "bumped-pkg",
          "dist-tags": { latest: "2.0.0" },
          versions: {
            "1.0.0": {
              name: "bumped-pkg",
              version: "1.0.0",
              dist: { attestations: { provenance: { predicateType: "slsa" } } },
            },
            "2.0.0": {
              name: "bumped-pkg",
              version: "2.0.0",
              scripts: { prepare: "husky install", build: "tsc" },
              dist: { attestations: { provenance: { predicateType: "slsa" } } },
            },
          },
          time: { "1.0.0": isoDaysAgo(200), "2.0.0": isoDaysAgo(60) },
        },
        "offline-script-pkg": makePackument("offline-script-pkg", {
          version: "1.0.0",
          timeDays: 60,
          scripts: { postinstall: "node remote.js" },
        }),
      };

      const handler = (url: string): Response => {
        const name = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
        const packument = packuments[name];
        return packument === undefined ? jsonResponse({ error: "not found" }, 404) : jsonResponse(packument);
      };

      await withFetchMock(handler, async () => {
        const report = await runPreCommit({
          cwd: repo.dir,
          config: defineConfig({ deps: { registryUrl: "https://registry.test" } }),
          only: ["deps/install-script"],
          network: true,
        });
        expect(report.findings.map((f) => f.message)).toEqual([
          "Updated package `bumped-pkg@2.0.0` defines a `prepare` script",
          "Newly added package `offline-script-pkg@1.0.0` defines a `postinstall` script",
        ]);
        expect(report.findings[0]!.line).toBe(dependencyLine(repo, "bumped-pkg").line);
        expect(report.findings[1]!.line).toBe(dependencyLine(repo, "offline-script-pkg").line);
        expect(report.findings[1]!.excerpt).toContain("offline-script-pkg");
      });
    } finally {
      repo.cleanup();
    }
  });

  test("skips failed and 404 lookups gracefully without failing the check", async () => {
    const repo = createRepo();
    try {
      repo.write("package.json", pretty({ name: "demo", dependencies: {} }));
      repo.commit("base");
      repo.write(
        "package.json",
        pretty({
          name: "demo",
          dependencies: { "boom-pkg": "1.0.0", "missing-pkg": "1.0.0" },
        }),
      );

      await withFetchMock(
        (url) => {
          if (url.endsWith("/boom-pkg")) throw new Error("network down");
          return jsonResponse({ error: "not found" }, 404);
        },
        async (calls) => {
          const report = await runPreCommit({
            cwd: repo.dir,
            config: defineConfig({ deps: { registryUrl: "https://registry.test" } }),
            only: ["deps/install-script"],
            network: true,
          });
          expect(report.findings).toEqual([]);
          expect(report.exitCode).toBe(0);
          expect(calls).toHaveLength(2);
        },
      );
    } finally {
      repo.cleanup();
    }
  });

  test("does not perform registry lookups for non-registry specs or when offline", async () => {
    const repo = createRepo();
    try {
      repo.write("package.json", pretty({ name: "demo", dependencies: {} }));
      repo.commit("base");
      repo.write(
        "package.json",
        pretty({
          name: "demo",
          dependencies: {
            "git-pkg": "github:user/repo",
            "workspace-pkg": "workspace:*",
            "file-pkg": "file:../local",
          },
        }),
      );

      await withFetchMock(
        () => jsonResponse({ error: "should not be called" }, 500),
        async (calls) => {
          const report = await runPreCommit({
            cwd: repo.dir,
            config: defineConfig({ deps: { registryUrl: "https://registry.test" } }),
            only: ["deps/install-script"],
            network: true,
          });
          expect(calls).toEqual([]);
          expect(report.findings).toEqual([]);
        },
      );
    } finally {
      repo.cleanup();
    }
  });

  test("includes suggestions for metadata findings in pretty and json reports", async () => {
    const repo = createRepo();
    try {
      repo.write("package.json", pretty({ name: "demo", dependencies: {} }));
      repo.commit("base");
      repo.write("package.json", pretty({ name: "demo", dependencies: { "fresh-pkg": "1.0.0" } }));

      await withFetchMock(
        () => jsonResponse(makePackument("fresh-pkg", { version: "1.0.0", timeDays: 1 })),
        async () => {
          const report = await runPreCommit({
            cwd: repo.dir,
            config: defineConfig({ deps: { registryUrl: "https://registry.test" } }),
            only: ["deps/install-script"],
            network: true,
          });
          expect(report.findings).toHaveLength(1);
          expect(report.findings[0]!.message).toContain("less than 7 days old");
          expect(report.findings[0]!.excerpt).toBe('"fresh-pkg": "1.0.0"');
        },
      );
    } finally {
      repo.cleanup();
    }
  });
});

interface MockRegistry {
  url: string;
  requests(): string[];
  stop(): void;
}

async function startMockRegistry(
  packuments: Record<string, Record<string, unknown>>,
): Promise<MockRegistry> {
  const logDir = mkdtempSync(join(tmpdir(), "commit-sniffer-registry-"));
  const logFile = join(logDir, "requests.log");
  const script = `
    const { appendFileSync } = require("node:fs");
    const packuments = JSON.parse(process.env.PACKUMENTS ?? "{}");
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        appendFileSync(process.env.LOG_FILE, url.pathname + "\\n");
        const name = decodeURIComponent(url.pathname.replace(/^\\//, ""));
        const packument = packuments[name];
        if (packument === undefined) {
          return new Response(JSON.stringify({ error: "not found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify(packument), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    console.log(String(server.port));
    process.on("SIGTERM", () => { server.stop(true); process.exit(0); });
  `;
  const proc = Bun.spawn({
    cmd: ["bun", "-e", script],
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PACKUMENTS: JSON.stringify(packuments),
      LOG_FILE: logFile,
    },
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + 5000;
  while (!buffer.includes("\n")) {
    if (Date.now() > deadline) throw new Error("mock registry did not start in time");
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
  }
  const port = Number(buffer.split("\n")[0]?.trim() ?? "");
  if (!Number.isInteger(port) || port <= 0) {
    proc.kill();
    throw new Error(`mock registry returned an invalid port: ${buffer}`);
  }
  return {
    url: `http://127.0.0.1:${port}`,
    requests() {
      if (!existsSync(logFile)) return [];
      return readFileSync(logFile, "utf8").split("\n").filter((line) => line !== "");
    },
    stop() {
      proc.kill();
      rmSync(logDir, { recursive: true, force: true });
    },
  };
}

describe("deps/install-script --network CLI", () => {
  test(
    "CLI makes no requests without --network and queries COMMIT_SNIFFER_NPM_REGISTRY with it",
    async () => {
      const packuments: Record<string, Record<string, unknown>> = {
        "fresh-cli": makePackument("fresh-cli", { version: "1.0.0", timeDays: 1 }),
        "deprecated-cli": makePackument("deprecated-cli", {
          version: "2.0.0",
          timeDays: 80,
          deprecated: "use other",
        }),
      };
      const registry = await startMockRegistry(packuments);

      const repo = createRepo();
      try {
        repo.write("package.json", pretty({ name: "demo", dependencies: {} }));
        repo.commit("base");
        repo.write(
          "package.json",
          pretty({
            name: "demo",
            dependencies: {
              "fresh-cli": "^1.0.0",
              "deprecated-cli": "2.0.0",
              "missing-cli": "1.0.0",
            },
          }),
        );

        const offline = runCli(repo.dir, ["--only", "deps/install-script", "--no-color"]);
        expect(offline.status).toBe(0);
        expect(offline.stdout).toContain("No policy violations");
        expect(registry.requests()).toEqual([]);

        const online = runCli(
          repo.dir,
          ["--only", "deps/install-script", "--network", "--no-color"],
          { env: { COMMIT_SNIFFER_NPM_REGISTRY: registry.url } },
        );
        expect(online.status).toBe(1);
        expect(online.stdout).toContain("deps/install-script");
        expect(online.stdout).toContain("Package `fresh-cli@1.0.0` is less than 7 days old");
        expect(online.stdout).toContain("Package `deprecated-cli@2.0.0` is deprecated: use other");
        expect(online.stdout).not.toContain("missing-cli");
        expect(registry.requests().slice().sort()).toEqual([
          "/deprecated-cli",
          "/fresh-cli",
          "/missing-cli",
        ]);

        // A second run without --network must not hit the registry again.
        const before = registry.requests().length;
        const offlineAgain = runCli(repo.dir, ["--only", "deps/install-script", "--no-color"], {
          env: { COMMIT_SNIFFER_NPM_REGISTRY: registry.url },
        });
        expect(offlineAgain.status).toBe(0);
        expect(registry.requests()).toHaveLength(before);
      } finally {
        repo.cleanup();
        registry.stop();
      }
    },
    15_000,
  );
});
