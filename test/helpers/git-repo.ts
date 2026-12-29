import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface FixtureRepo {
  dir: string;
  git(...args: string[]): string;
  write(relPath: string, content: string | Uint8Array): void;
  remove(relPath: string): void;
  add(...paths: string[]): void;
  commit(message: string): string;
  cleanup(): void;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
}

export function createRepo(): FixtureRepo {
  const dir = mkdtempSync(join(tmpdir(), "commit-sniffer-test-"));
  const git = (...args: string[]): string =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: gitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test User");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");

  return {
    dir,
    git,
    write(relPath, content) {
      const abs = join(dir, relPath);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    },
    remove(relPath) {
      rmSync(join(dir, relPath), { force: true });
    },
    add(...paths) {
      git("add", "--", ...paths);
    },
    commit(message) {
      git("add", "-A");
      git("commit", "-q", "-m", message);
      return git("rev-parse", "HEAD").trim();
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const SOURCE_CLI = resolve(import.meta.dir, "../../src/cli.ts");

export interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface RunCliOptions {
  env?: Record<string, string | undefined>;
  runtime?: "bun" | "node";
  cliPath?: string;
}

/** Spawn the CLI against `cwd` and capture exit code, stdout and stderr. */
export function runCli(cwd: string, args: string[], options: RunCliOptions = {}): CliResult {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
  delete env.FORCE_COLOR;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }

  const result = spawnSync(options.runtime ?? "bun", [options.cliPath ?? SOURCE_CLI, ...args], {
    cwd,
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  if (result.error) throw result.error;

  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}
