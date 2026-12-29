import { runGit } from "./exec.js";

/** Repository-relative paths of tracked and untracked (non-ignored) files, sorted. */
export async function listRepoFiles(cwd: string): Promise<string[]> {
  const result = await runGit(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd);
  if (result.exitCode !== 0) return [];
  return result.stdout
    .toString("utf8")
    .split("\0")
    .filter((path) => path !== "")
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
