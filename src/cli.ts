#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cac, type CAC } from "cac";
import { loadConfig } from "./config/loader.js";
import { RULE_IDS, type ResolvedConfig } from "./config/schema.js";
import { CommitSnifferError, UsageError } from "./errors.js";
import { runPreCommit } from "./engine.js";
import { detectedToolLabels, initConfig } from "./init.js";
import { createPalette } from "./reporters/color.js";
import {
  OUTPUT_FORMATS,
  formatReport,
  isOutputFormat,
  type OutputFormat,
  type ReportOptions,
} from "./reporters/index.js";
import { BUILTIN_RULES, getRule } from "./rules/registry.js";
import type { Severity, TargetSpec } from "./types.js";
import { VERSION } from "./version.js";

export interface CliState {
  exitCode: number;
}

const COMMANDS = new Set(["check", "init", "rules", "explain"]);

/**
 * Normalize raw argv before handing it to cac:
 * - expand space-separated `--files a b` into repeated `--files` flags
 * - route `-v`/`--version` to the global version flag from any position
 * - insert the implicit `check` command when no command was given
 */
export function preprocessArgv(argv: string[]): string[] {
  const head = argv.slice(0, 2);
  const rest = argv.slice(2);

  const expanded: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg === "--files") {
      const values: string[] = [];
      let j = i + 1;
      while (j < rest.length && !(rest[j] as string).startsWith("-")) {
        values.push(rest[j] as string);
        j++;
      }
      if (values.length === 0) {
        expanded.push("--files");
      } else {
        for (const value of values) expanded.push("--files", value);
      }
      i = j - 1;
      continue;
    }
    expanded.push(arg);
  }

  if (expanded.includes("--version") || expanded.includes("-v")) {
    return [...head, "--version"];
  }

  const first = expanded[0];
  if (first !== undefined && COMMANDS.has(first)) {
    return [...head, ...expanded];
  }
  if (expanded.includes("--help") || expanded.includes("-h")) {
    return [...head, "--help"];
  }
  return [...head, "check", ...expanded];
}

export function buildCli(state: CliState): CAC {
  const cli = cac("commit-sniffer");
  cli.version(VERSION);
  cli.outputVersion = () => {
    process.stdout.write(`commit-sniffer/${VERSION}\n`);
  };
  cli.help();

  cli
    .command("check", "Run policy checks on the pre-commit (untracked + uncommitted edits)")
    .option("--staged", "Inspect staged changes only (git diff --cached)")
    .option("--working", "Inspect unstaged working tree changes")
    .option("--base <ref>", "Compare HEAD against a base branch/ref (e.g., origin/main)")
    .option("--commit <sha>", "Inspect a single commit")
    .option("--files <glob...>", "Restrict analysis to specific file globs")
    .option("-c, --config <path>", "Path to custom config file")
    .option("--strict", "Treat all warnings as errors (exit code 1)")
    .option("--only <rules>", "Comma-separated list of rule IDs to run")
    .option("--skip <rules>", "Comma-separated list of rule IDs to skip")
    .option("--network", "Allow opt-in npm registry lookups for new dependencies")
    .option("--max-files <n>", "Override blast-radius max modified files threshold")
    .option("--no-cache", "Disable persistent content-hash caching")
    .option("--cache-dir <dir>", "Override the persistent cache directory")
    .option("-f, --format <type>", `Output format: ${OUTPUT_FORMATS.join(" | ")}`)
    .option("-o, --output <file>", "Write report output to a file")
    .option(
      "--agent",
      "Shortcut for --format json --quiet-pass on the default pre-commit target",
    )
    .option("--quiet-pass", "Suppress output when there are no findings")
    .option("--quiet", "Only print errors and summary")
    .option("--no-color", "Disable ANSI colors")
    .action(async (options: Record<string, unknown>) => {
      await runCheck(options, state);
    });

  cli
    .command("init", "Generate a commit-sniffer.config.ts tailored to this repo")
    .option("--force", "Overwrite an existing commit-sniffer.config.ts")
    .action(async (options: Record<string, unknown>) => {
      await runInit(options);
    });

  cli
    .command("rules", "List all active rules and their current severities")
    .option("-c, --config <path>", "Path to custom config file")
    .option("-f, --format <type>", "Output format: pretty | json")
    .option("--no-color", "Disable ANSI colors")
    .action(async (options: Record<string, unknown>) => {
      await runRules(options);
    });

  cli
    .command("explain <rule-id>", "Show detailed docs & examples for a specific rule")
    .option("-c, --config <path>", "Path to custom config file")
    .option("--no-color", "Disable ANSI colors")
    .action(async (ruleId: string, options: Record<string, unknown>) => {
      await runExplain(ruleId, options);
    });

  return cli;
}

async function runCheck(options: Record<string, unknown>, state: CliState): Promise<void> {
  const cwd = process.cwd();
  const target = resolveTargetFromOptions(options);
  const only = normalizeList(options.only);
  const skip = normalizeList(options.skip);
  const files = normalizeList(options.files);

  const formatOption = toStringValue(options.format);
  let format: OutputFormat;
  if (formatOption !== undefined) {
    if (!isOutputFormat(formatOption)) {
      throw new UsageError(
        `Unknown format "${formatOption}". Expected one of: ${OUTPUT_FORMATS.join(", ")}`,
      );
    }
    format = formatOption;
  } else {
    format = options.agent === true ? "json" : "pretty";
  }

  const strict = options.strict === true;
  const quiet = options.quiet === true;
  const agent = options.agent === true;
  const quietPass = options.quietPass === true || agent;
  const network = options.network === true;
  const noCache = options.cache === false;

  let maxFiles: number | undefined;
  if (options.maxFiles !== undefined) {
    const n = Number(options.maxFiles);
    if (!Number.isInteger(n) || n <= 0) {
      throw new UsageError("--max-files must be a positive integer");
    }
    maxFiles = n;
  }

  const configPathRaw = toStringValue(options.config);
  if (configPathRaw !== undefined && configPathRaw.trim() === "") {
    throw new UsageError("--config requires a file path");
  }
  const configPath = configPathRaw?.trim() || undefined;

  const cacheDirRaw = toStringValue(options.cacheDir);
  if (cacheDirRaw !== undefined && cacheDirRaw.trim() === "") {
    throw new UsageError("--cache-dir requires a directory path");
  }
  const cacheDir = cacheDirRaw?.trim() || undefined;

  const outputPathRaw = toStringValue(options.output);
  if (outputPathRaw !== undefined && outputPathRaw.trim() === "") {
    throw new UsageError("--output requires a file path");
  }
  const outputPath = outputPathRaw?.trim() || undefined;

  const color = resolveColor(options.color !== false, format, outputPath !== undefined);

  const report = await runPreCommit({
    cwd,
    target,
    files,
    configPath,
    strict,
    only,
    skip,
    maxFiles,
    network,
    noCache,
    cacheDir,
  });

  const reportOptions: ReportOptions = {
    color,
    quiet,
    compactJson: agent && format === "json",
  };
  const text = formatReport(format, report, reportOptions);

  if (outputPath !== undefined) {
    const outFile = resolve(cwd, outputPath);
    try {
      await mkdir(dirname(outFile), { recursive: true });
      await writeFile(outFile, text === "" ? "" : `${text}\n`, "utf8");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new CommitSnifferError(`Failed to write output file ${outputPath}: ${message}`);
    }
  } else if (!(quietPass && report.findings.length === 0)) {
    if (text !== "") process.stdout.write(`${text}\n`);
  }

  state.exitCode = report.exitCode;
}

async function runInit(options: Record<string, unknown>): Promise<void> {
  const result = await initConfig({
    cwd: process.cwd(),
    force: options.force === true,
  });
  const detected = detectedToolLabels(result.detected);
  process.stdout.write(
    `Detected tooling: ${detected.length > 0 ? detected.join(", ") : "none"}\n`,
  );
  process.stdout.write(`Created ${result.relativePath}\n`);
}

async function runRules(options: Record<string, unknown>): Promise<void> {
  const cwd = process.cwd();
  const configPathRaw = toStringValue(options.config);
  const configPath = configPathRaw?.trim() || undefined;
  const { config } = await loadConfig({ cwd, configPath });

  const format = toStringValue(options.format) ?? "pretty";
  if (format !== "pretty" && format !== "json") {
    throw new UsageError(`Unknown format "${format}". Expected one of: pretty, json`);
  }

  const rows: Array<{
    id: string;
    severity: Severity;
    defaultSeverity: Severity;
    category: string;
    description: string;
    custom?: boolean;
    plugin?: string;
  }> = BUILTIN_RULES.map((rule) => {
    const severity = effectiveSeverity(config, rule.id, rule.defaultSeverity);
    return {
      id: rule.id,
      severity,
      defaultSeverity: rule.defaultSeverity,
      category: rule.category,
      description: rule.summary,
    };
  });
  for (const custom of config.customRules) {
    rows.push({
      id: custom.id,
      severity: effectiveSeverity(config, custom.id, custom.severity),
      defaultSeverity: custom.severity,
      category: custom.category,
      description: custom.description,
      custom: true,
      ...(custom.pluginId !== undefined ? { plugin: custom.pluginId } : {}),
    });
  }

  if (format === "json") {
    process.stdout.write(`${JSON.stringify({ version: VERSION, rules: rows }, null, 2)}\n`);
    return;
  }

  const c = createPalette(resolveColor(options.color !== false, "pretty", false));
  const idWidth = Math.max(4, ...rows.map((row) => row.id.length));
  const severityWidth = Math.max(8, ...rows.map((row) => row.severity.length));
  const categoryWidth = Math.max(8, ...rows.map((row) => row.category.length));

  const lines: string[] = [];
  lines.push(
    `${c.bold("commit-sniffer")} ${c.dim(`v${VERSION}`)}  ${c.dim("•")}  ${rows.length} ${
      rows.length === 1 ? "rule" : "rules"
    }`,
  );
  lines.push("");
  lines.push(
    `  ${c.dim(padEnd("RULE", idWidth))}  ${c.dim(padEnd("SEVERITY", severityWidth))}  ${c.dim(
      padEnd("CATEGORY", categoryWidth),
    )}  ${c.dim("DESCRIPTION")}`,
  );
  for (const row of rows) {
    const severityText = padEnd(row.severity, severityWidth);
    const coloredSeverity =
      row.severity === "error"
        ? c.red(severityText)
        : row.severity === "warn"
          ? c.yellow(severityText)
          : c.dim(severityText);
    lines.push(
      `  ${padEnd(row.id, idWidth)}  ${coloredSeverity}  ${padEnd(
        row.category,
        categoryWidth,
      )}  ${row.description}`,
    );
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function runExplain(ruleId: string, options: Record<string, unknown>): Promise<void> {
  const cwd = process.cwd();
  const configPathRaw = toStringValue(options.config);
  const configPath = configPathRaw?.trim() || undefined;
  const { config } = await loadConfig({ cwd, configPath });

  const rule = getRule(ruleId);
  const custom =
    rule === undefined ? config.customRules.find((candidate) => candidate.id === ruleId) : undefined;
  if (rule === undefined && custom === undefined) {
    if ((RULE_IDS as string[]).includes(ruleId)) {
      throw new UsageError(`Rule "${ruleId}" is not available in this build yet.`);
    }
    throw new UsageError(
      `Unknown rule id "${ruleId}". Run \`commit-sniffer rules\` to list available rules.`,
    );
  }

  const defaultSeverity: Severity =
    rule !== undefined ? rule.defaultSeverity : (custom as NonNullable<typeof custom>).severity;
  const configured = effectiveSeverity(config, ruleId, defaultSeverity);
  const category = rule !== undefined ? rule.category : (custom as NonNullable<typeof custom>).category;
  const summary = rule !== undefined ? rule.summary : (custom as NonNullable<typeof custom>).description;
  const docs = rule !== undefined ? rule.docs : (custom as NonNullable<typeof custom>).docs;

  const c = createPalette(resolveColor(options.color !== false, "pretty", false));
  const coloredSeverity =
    configured === "error" ? c.red(configured) : configured === "warn" ? c.yellow(configured) : c.dim(configured);

  const lines: string[] = [];
  lines.push(`${c.bold(ruleId)} ${c.dim("—")} ${c.dim(category)}`);
  lines.push(
    `${c.dim("  Severity: ")}${coloredSeverity}${c.dim(` (default: ${defaultSeverity})`)}`,
  );
  lines.push(`${c.dim("  Summary:  ")}${summary}`);
  lines.push("");
  lines.push(docs);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function resolveTargetFromOptions(options: Record<string, unknown>): TargetSpec {
  const chosen: string[] = [];
  if (options.staged === true) chosen.push("--staged");
  if (options.working === true) chosen.push("--working");
  if (options.base !== undefined) chosen.push("--base");
  if (options.commit !== undefined) chosen.push("--commit");
  if (chosen.length > 1) {
    throw new UsageError(`Choose only one target option: ${chosen.join(", ")}`);
  }
  if (options.staged === true) return { mode: "staged" };
  if (options.working === true) return { mode: "working" };
  if (options.base !== undefined) {
    const base = String(options.base).trim();
    if (base === "") throw new UsageError("--base requires a git ref");
    return { mode: "base", base };
  }
  if (options.commit !== undefined) {
    const commit = String(options.commit).trim();
    if (commit === "") throw new UsageError("--commit requires a commit ref");
    return { mode: "commit", commit };
  }
  return { mode: "pre-commit" };
}

function effectiveSeverity(
  config: ResolvedConfig,
  ruleId: string,
  fallback: Severity,
): Severity {
  const configured = (config.rules as Record<string, Severity | undefined>)[ruleId];
  return configured ?? fallback;
}

function toStringValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return String(value);
}

function normalizeList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = Array.isArray(value) ? value : [value];
  const items = raw
    .flatMap((item) => String(item).split(","))
    .map((item) => item.trim())
    .filter((item) => item !== "");
  return items.length > 0 ? items : undefined;
}

function resolveColor(enabled: boolean, format: OutputFormat, writingToFile: boolean): boolean {
  if (format !== "pretty" || writingToFile) return false;
  if (!enabled) return false;
  const force = process.env.FORCE_COLOR;
  if (force !== undefined && force !== "") return force !== "0" && force !== "false";
  const no = process.env.NO_COLOR;
  if (no !== undefined && no !== "") return false;
  return Boolean(process.stdout.isTTY);
}

function padEnd(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - text.length));
}

function reportError(err: unknown): number {
  if (err instanceof CommitSnifferError) {
    process.stderr.write(`commit-sniffer: ${err.message}\n`);
    return err.exitCode;
  }
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`commit-sniffer: ${message}\n`);
  if (process.env.COMMIT_SNIFFER_DEBUG && err instanceof Error && err.stack) {
    process.stderr.write(`${err.stack}\n`);
  }
  return 2;
}

export async function main(argv: string[] = process.argv): Promise<number> {
  const state: CliState = { exitCode: 0 };
  const cli = buildCli(state);
  try {
    cli.parse(preprocessArgv(argv), { run: false });
    await cli.runMatchedCommand();
    return state.exitCode;
  } catch (err) {
    return reportError(err);
  }
}

function isDirectRun(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.exitCode = reportError(err);
    });
}
