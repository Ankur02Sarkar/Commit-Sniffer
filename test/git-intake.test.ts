import { describe, expect, test } from "bun:test";
import { GitError } from "../src/errors.js";
import { collectPreCommit } from "../src/git/pre-commit.js";
import { createRepo } from "./helpers/git-repo.js";

const PRE_COMMIT = { mode: "pre-commit" } as const;
const STAGED = { mode: "staged" } as const;
const WORKING = { mode: "working" } as const;

describe("collectPreCommit: pre-commit mode (default)", () => {
  test("collects untracked files and modified tracked files with exact added ranges", async () => {
    const repo = createRepo();
    try {
      repo.write("a.ts", "line1\nline2\nline3\n");
      repo.commit("init");

      repo.write("a.ts", "line1 changed\nline2\nline3\nline4\nline5\n");
      repo.write("new/file.ts", "x\ny\n");

      const result = await collectPreCommit({ cwd: repo.dir, target: PRE_COMMIT });
      expect(result.files.map((f) => f.path)).toEqual(["a.ts", "new/file.ts"]);

      const a = result.files[0]!;
      expect(a.status).toBe("modified");
      expect(a.untracked).toBe(false);
      expect(a.addedRanges).toEqual([
        { start: 1, end: 1 },
        { start: 4, end: 5 },
      ]);
      expect(a.addedLines).toBe(3);
      expect(a.deletedLines).toBe(1);
      expect(result.contents.get("a.ts")).toBe(
        "line1 changed\nline2\nline3\nline4\nline5\n",
      );

      const n = result.files[1]!;
      expect(n.status).toBe("added");
      expect(n.untracked).toBe(true);
      expect(n.addedRanges).toEqual([{ start: 1, end: 2 }]);
      expect(n.addedLines).toBe(2);
      expect(result.contents.get("new/file.ts")).toBe("x\ny\n");
    } finally {
      repo.cleanup();
    }
  });

  test("includes staged changes that are not restaged in the working tree", async () => {
    const repo = createRepo();
    try {
      repo.write("base.ts", "base\n");
      repo.commit("init");

      repo.write("staged.ts", "s1\ns2\n");
      repo.add("staged.ts");

      const result = await collectPreCommit({ cwd: repo.dir, target: PRE_COMMIT });
      expect(result.files.map((f) => f.path)).toEqual(["staged.ts"]);
      expect(result.files[0]!.status).toBe("added");
      expect(result.files[0]!.untracked).toBe(false);
      expect(result.files[0]!.addedRanges).toEqual([{ start: 1, end: 2 }]);
    } finally {
      repo.cleanup();
    }
  });

  test("works in a repository with an unborn HEAD (no commits yet)", async () => {
    const repo = createRepo();
    try {
      repo.write("staged.txt", "one\ntwo\n");
      repo.add("staged.txt");
      repo.write("untracked.txt", "three\n");

      const result = await collectPreCommit({ cwd: repo.dir, target: PRE_COMMIT });
      expect(result.files.map((f) => f.path)).toEqual(["staged.txt", "untracked.txt"]);
      expect(result.files[0]!.status).toBe("added");
      expect(result.files[0]!.addedRanges).toEqual([{ start: 1, end: 2 }]);
      expect(result.files[1]!.untracked).toBe(true);
      expect(result.files[1]!.addedRanges).toEqual([{ start: 1, end: 1 }]);
    } finally {
      repo.cleanup();
    }
  });

  test("handles empty files, missing trailing newlines and deletions", async () => {
    const repo = createRepo();
    try {
      repo.write("delete-me.txt", "bye\n");
      repo.commit("init");

      repo.remove("delete-me.txt");
      repo.write("empty.txt", "");
      repo.write("no-newline.txt", "a\nb");

      const result = await collectPreCommit({ cwd: repo.dir, target: PRE_COMMIT });
      const byPath = new Map(result.files.map((f) => [f.path, f]));

      expect(byPath.get("empty.txt")!.addedLines).toBe(0);
      expect(byPath.get("empty.txt")!.addedRanges).toEqual([]);

      const noNewline = byPath.get("no-newline.txt")!;
      expect(noNewline.addedLines).toBe(2);
      expect(noNewline.addedRanges).toEqual([{ start: 1, end: 2 }]);

      const deleted = byPath.get("delete-me.txt")!;
      expect(deleted.status).toBe("deleted");
      expect(deleted.addedLines).toBe(0);
      expect(deleted.addedRanges).toEqual([]);
      expect(deleted.deletedLines).toBe(1);
      expect(result.contents.has("delete-me.txt")).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  test("records pure line deletions with zero added lines", async () => {
    const repo = createRepo();
    try {
      repo.write("a.ts", "one\ntwo\nthree\n");
      repo.commit("init");
      repo.write("a.ts", "one\nthree\n");

      const result = await collectPreCommit({ cwd: repo.dir, target: PRE_COMMIT });
      const a = result.files[0]!;
      expect(a.status).toBe("modified");
      expect(a.addedLines).toBe(0);
      expect(a.addedRanges).toEqual([]);
      expect(a.deletedLines).toBe(1);
      expect(result.contents.get("a.ts")).toBe("one\nthree\n");
    } finally {
      repo.cleanup();
    }
  });

  test("marks binary untracked and modified files without loading their contents", async () => {
    const repo = createRepo();
    try {
      repo.write("tracked.bin", new Uint8Array([1, 2, 3]));
      repo.commit("init");
      repo.write("icon.bin", new Uint8Array([0, 1, 2, 3, 4]));
      repo.write("tracked.bin", new Uint8Array([1, 2, 3, 0, 5]));

      const result = await collectPreCommit({ cwd: repo.dir, target: PRE_COMMIT });
      const byPath = new Map(result.files.map((f) => [f.path, f]));

      const icon = byPath.get("icon.bin")!;
      expect(icon.binary).toBe(true);
      expect(icon.addedLines).toBe(0);
      expect(icon.addedRanges).toEqual([]);
      expect(result.contents.has("icon.bin")).toBe(false);

      const tracked = byPath.get("tracked.bin")!;
      expect(tracked.binary).toBe(true);
      expect(tracked.addedLines).toBe(0);
      expect(result.contents.has("tracked.bin")).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  test("merges contiguous added ranges within a hunk", async () => {
    const repo = createRepo();
    try {
      repo.write("a.ts", "1\n2\n3\n4\n5\n");
      repo.commit("init");
      repo.write("a.ts", "1 changed\n2 changed\n3 changed\n4\n5\n");

      const result = await collectPreCommit({ cwd: repo.dir, target: PRE_COMMIT });
      expect(result.files[0]!.addedRanges).toEqual([{ start: 1, end: 3 }]);
      expect(result.files[0]!.addedLines).toBe(3);
    } finally {
      repo.cleanup();
    }
  });

  test("applies default and custom ignore globs", async () => {
    const repo = createRepo();
    try {
      repo.write("src/keep.ts", "ok\n");
      repo.write("dist/out.js", "built\n");
      repo.write("node_modules/pkg/index.js", "pkg\n");
      repo.write("fixtures/data.json", "{}\n");
      repo.write("docs/readme.md", "# hi\n");

      const withDefaults = await collectPreCommit({
        cwd: repo.dir,
        target: PRE_COMMIT,
        ignore: ["**/node_modules/**", "**/dist/**"],
      });
      expect(withDefaults.files.map((f) => f.path)).toEqual([
        "docs/readme.md",
        "fixtures/data.json",
        "src/keep.ts",
      ]);

      const withCustom = await collectPreCommit({
        cwd: repo.dir,
        target: PRE_COMMIT,
        ignore: ["**/node_modules/**", "**/dist/**", "fixtures/**", "**/*.md"],
      });
      expect(withCustom.files.map((f) => f.path)).toEqual(["src/keep.ts"]);
    } finally {
      repo.cleanup();
    }
  });

  test("restricts files with --files globs", async () => {
    const repo = createRepo();
    try {
      repo.write("src/a.ts", "a\n");
      repo.write("lib/b.ts", "b\n");
      repo.write("docs/c.md", "c\n");

      const result = await collectPreCommit({
        cwd: repo.dir,
        target: PRE_COMMIT,
        fileGlobs: ["src/**", "lib/**"],
      });
      expect(result.files.map((f) => f.path)).toEqual(["lib/b.ts", "src/a.ts"]);
    } finally {
      repo.cleanup();
    }
  });

  test("throws GitError outside a git repository", async () => {
    const repo = createRepo();
    try {
      const nonRepoDir = repo.dir;
      repo.cleanup();
      await expect(collectPreCommit({ cwd: nonRepoDir, target: PRE_COMMIT })).rejects.toBeInstanceOf(
        GitError,
      );
    } finally {
      repo.cleanup();
    }
  });
});

describe("collectPreCommit: staged mode", () => {
  test("inspects staged changes and reads content from the index", async () => {
    const repo = createRepo();
    try {
      repo.write("a.ts", "one\n");
      repo.commit("init");

      // Stage an added line, then add another unstaged line in the working tree.
      repo.write("a.ts", "one\ntwo\n");
      repo.add("a.ts");
      repo.write("a.ts", "one\ntwo\nthree\n");

      // Untracked file that is not staged must be excluded.
      repo.write("untracked.ts", "u\n");

      const result = await collectPreCommit({ cwd: repo.dir, target: STAGED });
      expect(result.files.map((f) => f.path)).toEqual(["a.ts"]);
      const a = result.files[0]!;
      expect(a.status).toBe("modified");
      expect(a.addedRanges).toEqual([{ start: 2, end: 2 }]);
      expect(a.addedLines).toBe(1);
      // Index content, not the working tree version.
      expect(result.contents.get("a.ts")).toBe("one\ntwo\n");
    } finally {
      repo.cleanup();
    }
  });
});

describe("collectPreCommit: working mode", () => {
  test("inspects only unstaged modifications to tracked files", async () => {
    const repo = createRepo();
    try {
      repo.write("a.ts", "one\n");
      repo.write("b.ts", "keep\n");
      repo.commit("init");

      repo.write("a.ts", "one\ntwo\n"); // unstaged modification
      repo.write("b.ts", "keep\nstaged\n");
      repo.add("b.ts"); // staged only -> excluded from working mode
      repo.write("untracked.ts", "u\n");

      const result = await collectPreCommit({ cwd: repo.dir, target: WORKING });
      expect(result.files.map((f) => f.path)).toEqual(["a.ts"]);
      expect(result.files[0]!.addedRanges).toEqual([{ start: 2, end: 2 }]);
      expect(result.contents.get("a.ts")).toBe("one\ntwo\n");
    } finally {
      repo.cleanup();
    }
  });
});

describe("collectPreCommit: base mode", () => {
  test("compares HEAD against the merge-base with the base ref and reads committed content", async () => {
    const repo = createRepo();
    try {
      repo.write("shared.ts", "base\n");
      repo.commit("init");
      repo.git("checkout", "-q", "-b", "feature");
      repo.write("shared.ts", "base\nfeature\n");
      repo.write("feature.ts", "f1\nf2\n");
      repo.commit("feature work");

      // Working tree edits after the commit must not be read in base mode.
      repo.write("shared.ts", "base\nfeature\nworktree-only\n");

      const result = await collectPreCommit({
        cwd: repo.dir,
        target: { mode: "base", base: "main" },
      });
      expect(result.files.map((f) => f.path)).toEqual(["feature.ts", "shared.ts"]);
      const feature = result.files[0]!;
      expect(feature.status).toBe("added");
      expect(feature.addedRanges).toEqual([{ start: 1, end: 2 }]);
      expect(result.contents.get("feature.ts")).toBe("f1\nf2\n");
      expect(result.contents.get("shared.ts")).toBe("base\nfeature\n");
    } finally {
      repo.cleanup();
    }
  });

  test("rejects an invalid base ref", async () => {
    const repo = createRepo();
    try {
      repo.write("a.ts", "a\n");
      repo.commit("init");
      await expect(
        collectPreCommit({ cwd: repo.dir, target: { mode: "base", base: "does-not-exist" } }),
      ).rejects.toThrow("Invalid base ref: does-not-exist");
    } finally {
      repo.cleanup();
    }
  });
});

describe("collectPreCommit: commit mode", () => {
  test("inspects a single commit against its first parent", async () => {
    const repo = createRepo();
    try {
      repo.write("a.ts", "one\n");
      const first = repo.commit("first");

      repo.write("a.ts", "one\ntwo\n");
      repo.write("b.ts", "b\n");
      const second = repo.commit("second");

      // Worktree change after the commit must not leak in.
      repo.write("a.ts", "worktree\n");

      const result = await collectPreCommit({
        cwd: repo.dir,
        target: { mode: "commit", commit: second },
      });
      expect(result.files.map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
      expect(result.files[0]!.addedRanges).toEqual([{ start: 2, end: 2 }]);
      expect(result.files[1]!.status).toBe("added");
      expect(result.contents.get("a.ts")).toBe("one\ntwo\n");

      // Root commit: diff against the empty tree.
      const root = await collectPreCommit({
        cwd: repo.dir,
        target: { mode: "commit", commit: first },
      });
      expect(root.files.map((f) => f.path)).toEqual(["a.ts"]);
      expect(root.files[0]!.status).toBe("added");
      expect(root.files[0]!.addedRanges).toEqual([{ start: 1, end: 1 }]);
    } finally {
      repo.cleanup();
    }
  });

  test("rejects an invalid commit ref", async () => {
    const repo = createRepo();
    try {
      repo.write("a.ts", "a\n");
      repo.commit("init");
      await expect(
        collectPreCommit({ cwd: repo.dir, target: { mode: "commit", commit: "deadbeef" } }),
      ).rejects.toThrow("Invalid commit: deadbeef");
    } finally {
      repo.cleanup();
    }
  });
});
