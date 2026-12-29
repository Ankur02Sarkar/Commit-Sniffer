#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { VERSION, runPreCommit } from "../src/index.js";

interface ScenarioConfig {
  name: string;
  files: number;
  packages: number;
  changed: number;
}

interface ScenarioResult {
  name: string;
  files: number;
  packages: number;
  changed: number;
  coldRuns: number;
  warmRuns: number;
  coldMedianMs: number;
  warmMedianMs: number;
  speedup: number;
  findings: number;
}

interface BenchmarkOptions {
  files: number[];
  iterations: number;
  changed?: number;
  json: boolean;
}

function parseOptions(argv: string[]): BenchmarkOptions {
  let files = [150, 600];
  let iterations = 3;
  let changed: number | undefined;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--files") {
      const value = argv[++i];
      if (value === undefined) throw new Error("--files requires a comma-separated list");
      files = value
        .split(",")
        .map((part) => Number.parseInt(part.trim(), 10))
        .filter((n) => Number.isInteger(n) && n > 0);
      if (files.length === 0) throw new Error("--files requires positive integers");
    } else if (arg === "--iterations") {
      const value = argv[++i];
      const parsed = Number.parseInt(value ?? "", 10);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error("--iterations requires a positive integer");
      }
      iterations = parsed;
    } else if (arg === "--changed") {
      const value = argv[++i];
      const parsed = Number.parseInt(value ?? "", 10);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error("--changed requires a positive integer");
      }
      changed = parsed;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun run bench [--files 150,600] [--iterations 3] [--changed 15] [--json]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown benchmark option: ${arg}`);
    }
  }
  return { files, iterations, changed, json };
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    },
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function createScenarioRepo(root: string, config: ScenarioConfig): string {
  const repo = join(root, config.name, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "bench@example.com"]);
  git(repo, ["config", "user.name", "Benchmark"]);
  git(repo, ["config", "commit.gpgsign", "false"]);

  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  writeFileSync(join(repo, ".env.example"), "BASE_URL=https://example.test\n");

  const perPackage = Math.max(1, Math.ceil(config.files / config.packages));
  for (let p = 0; p < config.packages; p++) {
    const pkgDir = join(repo, "packages", `pkg-${p}`);
    const srcDir = join(pkgDir, "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: `@bench/pkg-${p}`, version: "0.0.0", private: true }, null, 2) + "\n",
    );

    const count = p === config.packages - 1 ? config.files - p * perPackage : perPackage;
    for (let j = 0; j < count; j++) {
      const file = join(srcDir, `module-${j}.ts`);
      writeFileSync(
        file,
        [
          `export interface Model${j} { id: number; label: string }`,
          `export function create${j}(value: number): Model${j} {`,
          `  return { id: value + ${j}, label: "module-${p}-${j}" };`,
          "}",
          `export const config${j} = { retries: 3, timeoutMs: ${100 + j} };`,
          "",
        ].join("\n"),
      );
    }
  }

  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "benchmark base"]);

  // Modify a fixed slice of files so every run analyzes the same pre-commit diff.
  let remaining = Math.min(config.changed, config.files);
  let index = 0;
  while (remaining > 0) {
    const p = index % config.packages;
    const j = Math.floor(index / config.packages);
    const file = join(repo, "packages", `pkg-${p}`, "src", `module-${j}.ts`);
    try {
      writeFileSync(
        file,
        [
          `export interface Model${j} { id: number; label: string }`,
          `export function create${j}(value: number): Model${j} {`,
          `  return { id: value + ${j}, label: "module-${p}-${j}" };`,
          "}",
          `export const config${j} = { retries: 3, timeoutMs: ${100 + j} };`,
          `export const lookup${index} = process.env.BENCH_UNDECLARED_${index};`,
          "",
        ].join("\n"),
      );
    } catch {
      // If the index exceeded the generated files in this package, skip it.
      break;
    }
    remaining--;
    index++;
    if (index > config.files * 4) break;
  }

  return repo;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] as number;
  return ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

async function runScenario(root: string, config: ScenarioConfig, iterations: number): Promise<ScenarioResult> {
  const repo = createScenarioRepo(root, config);
  const coldTimes: number[] = [];
  const warmTimes: number[] = [];
  let findings = 0;

  for (let i = 0; i < iterations; i++) {
    const cacheDir = join(root, config.name, `cold-cache-${i}`);
    const started = performance.now();
    const report = await runPreCommit({ cwd: repo, cacheDir });
    coldTimes.push(performance.now() - started);
    if (report.cache?.enabled !== true || report.cache.hit !== false) {
      throw new Error(`expected a cold cache miss, got ${JSON.stringify(report.cache)}`);
    }
    findings = report.findings.length;
  }

  const warmCacheDir = join(root, config.name, "warm-cache");
  await runPreCommit({ cwd: repo, cacheDir: warmCacheDir }); // prime the cache
  for (let i = 0; i < iterations; i++) {
    const started = performance.now();
    const report = await runPreCommit({ cwd: repo, cacheDir: warmCacheDir });
    warmTimes.push(performance.now() - started);
    if (report.cache?.enabled !== true || report.cache.hit !== true) {
      throw new Error(`expected a warm cache hit, got ${JSON.stringify(report.cache)}`);
    }
  }

  const coldMedianMs = median(coldTimes);
  const warmMedianMs = median(warmTimes);
  return {
    name: config.name,
    files: config.files,
    packages: config.packages,
    changed: config.changed,
    coldRuns: iterations,
    warmRuns: iterations,
    coldMedianMs,
    warmMedianMs,
    speedup: warmMedianMs > 0 ? coldMedianMs / warmMedianMs : 0,
    findings,
  };
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const root = mkdtempSync(join(tmpdir(), "commit-sniffer-bench-"));
  try {
    const results: ScenarioResult[] = [];
    for (const files of options.files) {
      const packages = Math.max(2, Math.min(50, Math.round(files / 25)));
      const changed = options.changed ?? Math.min(120, Math.max(5, Math.round(files * 0.25)));
      const config: ScenarioConfig = {
        name: `monorepo-${files}`,
        files,
        packages,
        changed,
      };
      results.push(await runScenario(root, config, options.iterations));
    }

    if (options.json) {
      process.stdout.write(`${JSON.stringify({ version: VERSION, scenarios: results }, null, 2)}\n`);
      return;
    }

    console.log(`commit-sniffer benchmark (v${VERSION})`);
    const header = ["Scenario", "Files", "Pkgs", "Changed", "Cold (ms)", "Warm (ms)", "Speedup", "Findings"];
    const rows = results.map((result) => [
      result.name,
      String(result.files),
      String(result.packages),
      String(result.changed),
      result.coldMedianMs.toFixed(1),
      result.warmMedianMs.toFixed(1),
      `${result.speedup.toFixed(2)}x`,
      String(result.findings),
    ]);
    const widths = header.map((title, i) =>
      Math.max(title.length, ...rows.map((row) => (row[i] as string).length)),
    );
    const formatRow = (row: string[]): string =>
      row
        .map((cell, i) => (i === 0 ? cell.padEnd(widths[i] as number) : cell.padStart(widths[i] as number)))
        .join("  ");
    console.log(formatRow(header));
    console.log(widths.map((width) => "-".repeat(width)).join("  "));
    for (const row of rows) console.log(formatRow(row));
    console.log("");
    console.log(`Medians over ${options.iterations} cold and ${options.iterations} warm runs; warm runs are cache hits.`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
