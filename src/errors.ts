/** Base class for all expected errors that should terminate the CLI with exit code 2. */
export class CommitSnifferError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = new.target.name;
    this.exitCode = exitCode;
  }
}

/** Invalid or unreadable configuration. */
export class ConfigError extends CommitSnifferError {}

/** Invalid CLI usage (unknown flags, conflicting targets, bad values). */
export class UsageError extends CommitSnifferError {}

/** Git invocation or repository state error. */
export class GitError extends CommitSnifferError {}
