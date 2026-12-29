#!/usr/bin/env bun
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VERSION } from "../src/version.js";

export interface PackFileInfo {
  path: string;
  size: number;
  mode: number;
}

export interface PackEntry {
  id?: string;
  name: string;
  version: string;
  size?: number;
  unpackedSize?: number;
  shasum?: string;
  integrity?: string;
  filename: string;
  entryCount?: number;
  files: PackFileInfo[];
}

export interface PackageJsonLike {
  name?: unknown;
  version?: unknown;
  type?: unknown;
  license?: unknown;
  bin?: unknown;
  exports?: unknown;
  files?: unknown;
  engines?: unknown;
  scripts?: unknown;
  dependencies?: unknown;
}

export const REQUIRED_PACK_PATHS = [
  "package.json",
  "README.md",
  "LICENSE",
  "dist/cli.js",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/cli.d.ts",
  "dist/types.d.ts",
  "dist/engine.d.ts",
  "dist/cache/content-cache.d.ts",
  "dist/rules/types.d.ts",
  "dist/plugins/registry.d.ts",
] as const;

export const FORBIDDEN_PACK_PREFIXES = [
  "src/",
  "test/",
  "tests/",
  "bench/",
  "scripts/",
  "node_modules/",
  ".git/",
  ".github/",
  "coverage/",
] as const;

export const FORBIDDEN_PACK_BASENAMES = new Set([
  ".DS_Store",
  ".env",
  "PLAN.md",
  "CLAUDE.md",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
  "tsconfig.build.json",
]);

export interface VerifyReleaseOptions {
  cwd?: string;
  /** Skip executing the extracted CLI/library smoke tests (metadata/tarball checks still run). */
  skipSmoke?: boolean;
  /** Keep the temporary directory for inspection. */
  keepTemp?: boolean;
}

export interface VerifyReleaseReport {
  version: string;
  tarball: string;
  tarballBytes: number;
  entryCount: number;
  files: string[];
  checks: string[];
}

/** Validate the repository package.json for release readiness. */
export function validatePackageMetadata(
  root: string,
  pkg: PackageJsonLike,
  expectedVersion: string = VERSION,
): string[] {
  const issues: string[] = [];
  if (pkg.name !== "commit-sniffer") issues.push(`package.json name must be "commit-sniffer"`);
  if (pkg.version !== expectedVersion) {
    issues.push(
      `package.json version ${String(pkg.version)} does not match expected ${expectedVersion}`,
    );
  }
  if (pkg.type !== "module") issues.push('package.json must have "type": "module"');
  if (pkg.license !== "MIT") issues.push('package.json must declare "license": "MIT"');

  const bin = pkg.bin as Record<string, unknown> | undefined;
  if (bin?.["commit-sniffer"] !== "./dist/cli.js") {
    issues.push('package.json bin must map "commit-sniffer" to "./dist/cli.js"');
  }

  const exportsField = pkg.exports as Record<string, unknown> | undefined;
  const rootExport = exportsField?.["."] as Record<string, unknown> | undefined;
  if (rootExport?.import !== "./dist/index.js" || rootExport?.types !== "./dist/index.d.ts") {
    issues.push('package.json exports["."] must map import/types to dist/index.js and dist/index.d.ts');
  }

  const files = Array.isArray(pkg.files) ? pkg.files : [];
  for (const required of ["dist", "README.md", "LICENSE"]) {
    if (!files.includes(required)) issues.push(`package.json files must include "${required}"`);
  }

  const engines = pkg.engines as Record<string, unknown> | undefined;
  if (typeof engines?.node !== "string" || !engines.node.includes("20")) {
    issues.push('package.json engines.node must declare Node >= 20');
  }

  const scripts = pkg.scripts as Record<string, unknown> | undefined;
  for (const script of ["build", "test", "typecheck", "prepack", "prepublishOnly", "release:verify"]) {
    if (typeof scripts?.[script] !== "string") {
      issues.push(`package.json scripts.${script} is missing`);
    }
  }
  if (typeof scripts?.prepack === "string" && !scripts.prepack.includes("build")) {
    issues.push("package.json scripts.prepack must build dist before packing");
  }

  const dependencies = pkg.dependencies as Record<string, unknown> | undefined;
  for (const dep of ["cac", "jiti", "oxc-parser", "picomatch", "smol-toml", "yaml", "zod"]) {
    if (typeof dependencies?.[dep] !== "string") {
      issues.push(`package.json dependencies must include runtime dependency "${dep}"`);
    }
  }

  const licensePath = join(root, "LICENSE");
  if (!existsSync(licensePath)) {
    issues.push("LICENSE file is missing");
  } else {
    const license = readFileSync(licensePath, "utf8");
    if (!license.includes("MIT License")) issues.push("LICENSE must contain the MIT license text");
  }

  const readmePath = join(root, "README.md");
  if (!existsSync(readmePath) || readFileSync(readmePath, "utf8").trim().length === 0) {
    issues.push("README.md is missing or empty");
  }

  return issues;
}

/** Validate npm pack --json metadata and file list against release expectations. */
export function validatePackEntry(entry: PackEntry, expectedVersion: string): string[] {
  const issues: string[] = [];
  if (entry.name !== "commit-sniffer") issues.push(`packed package name is "${entry.name}"`);
  if (entry.version !== expectedVersion) {
    issues.push(`packed version ${entry.version} does not match ${expectedVersion}`);
  }
  const expectedFilename = `commit-sniffer-${expectedVersion}.tgz`;
  if (entry.filename !== expectedFilename) {
    issues.push(`pack filename ${entry.filename} does not match ${expectedFilename}`);
  }
  if (!Array.isArray(entry.files)) {
    issues.push("pack output has no file list");
    return issues;
  }

  const byPath = new Map(entry.files.map((file) => [file.path, file]));
  for (const required of REQUIRED_PACK_PATHS) {
    if (!byPath.has(required)) issues.push(`tarball is missing required file: ${required}`);
  }

  for (const file of entry.files) {
    const normalized = file.path.replace(/\\/g, "/");
    if (
      normalized.startsWith("/") ||
      normalized.split("/").includes("..") ||
      normalized.includes("\0")
    ) {
      issues.push(`tarball contains unsafe path: ${file.path}`);
      continue;
    }
    for (const prefix of FORBIDDEN_PACK_PREFIXES) {
      if (normalized.startsWith(prefix)) {
        issues.push(`tarball must not include ${prefix} (found ${normalized})`);
      }
    }
    if (FORBIDDEN_PACK_BASENAMES.has(basename(normalized))) {
      issues.push(`tarball must not include repository file ${normalized}`);
    }
    if (normalized.endsWith(".tgz") || normalized.endsWith(".mp4") || normalized.endsWith(".png")) {
      issues.push(`tarball must not include artifact ${normalized}`);
    }
    if (file.size <= 0) issues.push(`tarball file is empty: ${normalized}`);
  }

  const cli = byPath.get("dist/cli.js");
  if (cli !== undefined && (cli.mode & 0o111) === 0) {
    issues.push("dist/cli.js is not executable in the tarball");
  }
  return issues;
}

function run(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: 32 * 1024 * 1024,
  });
}

function commandName(name: string): string {
  return process.platform === "win32" ? `${name}.cmd` : name;
}

function runOrThrow(command: string, args: string[], cwd: string, label: string): string {
  const result = run(command, args, cwd);
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    const detail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
    throw new Error(`${label} failed (exit ${String(result.status)}):\n${detail}`);
  }
  return result.stdout ?? "";
}

function parsePackJson(stdout: string): PackEntry {
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  const raw = start !== -1 && end > start ? stdout.slice(start, end + 1) : stdout;
  const parsed: unknown = JSON.parse(raw);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const entry = list[0] as PackEntry | undefined;
  if (entry === undefined || typeof entry !== "object") {
    throw new Error("npm pack did not return a package entry");
  }
  return entry;
}

/** Build, pack, inspect and smoke-test the publishable package tarball. */
export async function verifyRelease(options: VerifyReleaseOptions = {}): Promise<VerifyReleaseReport> {
  const root = resolve(options.cwd ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
  const checks: string[] = [];
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as PackageJsonLike;
  const version = typeof pkg.version === "string" ? pkg.version : VERSION;

  const metadataIssues = validatePackageMetadata(root, pkg, VERSION);
  if (metadataIssues.length > 0) {
    throw new Error(`Release metadata check failed:\n- ${metadataIssues.join("\n- ")}`);
  }
  checks.push("package metadata, LICENSE and README");

  const tempRoot = mkdtempSync(join(tmpdir(), "commit-sniffer-release-verify-"));
  try {
    const packDir = join(tempRoot, "pack");
    mkdirSync(packDir, { recursive: true });

    // eslint-disable-next-line no-console
    const rawPack = runOrThrow(
      commandName("npm"),
      ["pack", "--json", "--pack-destination", packDir],
      root,
      "npm pack",
    ).trim();
    const entry = parsePackJson(rawPack);
    const packIssues = validatePackEntry(entry, version);
    if (packIssues.length > 0) {
      throw new Error(`Tarball content check failed:\n- ${packIssues.join("\n- ")}`);
    }
    checks.push(`npm pack (${entry.filename}, ${entry.files.length} files)`);

    const tarball = join(packDir, entry.filename);
    if (!existsSync(tarball)) throw new Error(`npm pack did not create ${entry.filename}`);
    const tarballBytes = statSync(tarball).size;

    const tarList = runOrThrow(commandName("tar"), ["-tzf", tarball], tempRoot, "tar -tzf").split(
      /\r?\n/,
    );
    const tarPaths = new Set(tarList.filter((line) => line.startsWith("package/")));
    for (const required of REQUIRED_PACK_PATHS) {
      if (!tarPaths.has(`package/${required}`)) {
        throw new Error(`tarball is missing package/${required}`);
      }
    }
    for (const forbidden of FORBIDDEN_PACK_PREFIXES) {
      if ([...tarPaths].some((path) => path.startsWith(`package/${forbidden}`))) {
        throw new Error(`tarball contains forbidden package/${forbidden}`);
      }
    }
    checks.push(`tar listing verified (${tarPaths.size} entries)`);

    const extractDir = join(tempRoot, "extract");
    mkdirSync(extractDir, { recursive: true });
    runOrThrow(
      commandName("tar"),
      ["-xzf", tarball, "-C", extractDir],
      tempRoot,
      "tar -xzf",
    );
    const packageDir = join(extractDir, "package");
    const packedPkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as PackageJsonLike;
    if (packedPkg.version !== version) {
      throw new Error(`packed package.json version ${String(packedPkg.version)} != ${version}`);
    }
    const packedCli = join(packageDir, "dist", "cli.js");
    const packedIndex = join(packageDir, "dist", "index.js");
    if (!existsSync(packedCli) || !existsSync(packedIndex)) {
      throw new Error("packed dist/cli.js or dist/index.js is missing after extraction");
    }
    if ((statSync(packedCli).mode & 0o111) === 0) {
      throw new Error("extracted dist/cli.js is not executable");
    }
    checks.push("extracted tarball package.json, dist entrypoints and CLI mode");

    if (options.skipSmoke !== true) {
      // Provide the repository's installed dependencies for the extracted package (same lockfile).
      const nodeModules = join(root, "node_modules");
      if (!existsSync(nodeModules)) {
        throw new Error("node_modules is missing; run `bun install` before release verification");
      }
      symlinkSync(nodeModules, join(extractDir, "node_modules"), "dir");

      const versionRun = runOrThrow(
        process.execPath,
        [packedCli, "--version"],
        extractDir,
        "packaged CLI --version",
      ).trim();
      if (versionRun !== `commit-sniffer/${version}`) {
        throw new Error(`packaged CLI reported "${versionRun}", expected "commit-sniffer/${version}"`);
      }
      checks.push(`packaged CLI --version (${versionRun})`);

      const fixture = join(tempRoot, "smoke-repo");
      mkdirSync(join(fixture, "src"), { recursive: true });
      runOrThrow(commandName("git"), ["init", "-q"], fixture, "git init smoke fixture");
      writeFileSync(join(fixture, "src", "app.ts"), 'eval(userInput);\n');

      const cliRun = run(
        process.execPath,
        [packedCli, "--only", "security/unsafe-sink", "--format", "json", "--no-cache"],
        fixture,
      );
      if (cliRun.status !== 1) {
        throw new Error(
          `packaged CLI smoke test exited ${String(cliRun.status)} (expected 1):\n${cliRun.stderr}`,
        );
      }
      const report = JSON.parse(cliRun.stdout) as {
        findings?: Array<{ ruleId?: string; file?: string; line?: number }>;
        exitCode?: number;
      };
      const finding = report.findings?.[0];
      if (report.exitCode !== 1 || finding?.ruleId !== "security/unsafe-sink") {
        throw new Error(`packaged CLI smoke test returned unexpected report: ${cliRun.stdout}`);
      }
      checks.push("packaged CLI smoke test (security/unsafe-sink finding, exit 1)");

      const libScript = join(tempRoot, "smoke-lib.mjs");
      writeFileSync(
        libScript,
        [
          `import { VERSION, formatReport, runPreCommit } from ${JSON.stringify(pathToFileURL(packedIndex).href)};`,
          `const report = await runPreCommit({ cwd: process.cwd(), only: ["security/unsafe-sink"], noCache: true });`,
          `if (VERSION !== ${JSON.stringify(version)}) throw new Error("VERSION mismatch: " + VERSION);`,
          `if (report.findings[0]?.ruleId !== "security/unsafe-sink") throw new Error("library finding missing");`,
          `const compact = formatReport("compact", report, { color: false, quiet: false });`,
          `console.log(VERSION, compact.split("\\n")[0]);`,
          "",
        ].join("\n"),
      );
      const libRun = runOrThrow(
        process.execPath,
        [libScript],
        fixture,
        "packaged library smoke test",
      ).trim();
      if (!libRun.startsWith(`${version} src/app.ts:1:1`)) {
        throw new Error(`packaged library smoke test returned unexpected output: ${libRun}`);
      }
      checks.push("packaged library import + runPreCommit + formatReport");
    }

    return {
      version,
      tarball,
      tarballBytes,
      entryCount: entry.files.length,
      files: entry.files.map((file) => file.path),
      checks,
    };
  } finally {
    if (options.keepTemp === true) {
      process.stderr.write(`kept release verification temp dir: ${tempRoot}\n`);
    } else {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      [
        "Usage: bun run release:verify [--skip-smoke] [--keep] [--json]",
        "",
        "Builds via `npm pack` (prepack -> bun run build), validates the tarball",
        "contents and smoke-tests the extracted CLI and library.",
      ].join("\n"),
    );
    return;
  }

  const report = await verifyRelease({
    skipSmoke: args.includes("--skip-smoke"),
    keepTemp: args.includes("--keep"),
  });

  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  console.log(`commit-sniffer release verification (v${report.version})`);
  for (const check of report.checks) console.log(`  ✓ ${check}`);
  console.log(
    `  ✓ tarball ${basename(report.tarball)} (${(report.tarballBytes / 1024).toFixed(1)} kB, ${report.entryCount} files)`,
  );
  console.log("Release verification passed.");
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
