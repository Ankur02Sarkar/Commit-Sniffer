import { spawn } from "node:child_process";
import { GitError } from "../errors.js";

export interface GitResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number;
}

/** Spawn `git` with arguments in `cwd`, collecting raw stdout/stderr without throwing on non-zero exit. */
export function runGit(args: string[], cwd: string): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GIT_PAGER: "cat",
        LC_ALL: "C",
      },
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err) => {
      reject(new GitError(`Failed to run git: ${err.message}`));
    });
    child.on("close", (code) => {
      resolve({
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        exitCode: code ?? 1,
      });
    });
  });
}

/** Run git and throw a GitError when it exits non-zero. */
export async function runGitChecked(args: string[], cwd: string): Promise<Buffer> {
  const result = await runGit(args, cwd);
  if (result.exitCode !== 0) {
    const message = result.stderr.toString("utf8").trim();
    throw new GitError(message || `git ${args[0] ?? ""} exited with code ${result.exitCode}`);
  }
  return result.stdout;
}
