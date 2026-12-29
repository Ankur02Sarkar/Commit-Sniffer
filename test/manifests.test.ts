import { describe, expect, test } from "bun:test";
import {
  collectManifestDiffs,
  findDependencyEntryPosition,
  type ManifestDiffContext,
} from "../src/context/manifests.js";
import type { PreCommitFile } from "../src/types.js";

function file(path: string, overrides: Partial<PreCommitFile> = {}): PreCommitFile {
  return {
    path,
    status: "modified",
    untracked: false,
    addedRanges: [{ start: 1, end: 99 }],
    addedLines: 99,
    deletedLines: 0,
    binary: false,
    ...overrides,
  };
}

function context(
  files: PreCommitFile[],
  current: Record<string, string>,
  base: Record<string, string | null>,
): ManifestDiffContext {
  return {
    files,
    readFile: (path) => current[path],
    readBaseFile: async (path) => {
      const value = base[path];
      return value === null ? undefined : value;
    },
  };
}

function prettyJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

describe("findDependencyEntryPosition", () => {
  test("locates keys inside the correct section even with lookalike text elsewhere", () => {
    const text = prettyJson({
      name: "demo",
      scripts: { dependencies: "echo dependencies: {" },
      dependencies: {
        "left-pad": "1.3.0",
        "@scope/pkg": "^2.0.0",
      },
      devDependencies: {
        "left-pad": "1.3.0",
      },
    });
    const lines = text.split("\n");
    const depLine = lines.findIndex((l) => l.includes('"left-pad"') && l.includes("1.3.0")) + 1;
    expect(findDependencyEntryPosition(text, "dependencies", "left-pad")).toEqual({
      line: depLine,
      column: 5,
    });

    const scoped = findDependencyEntryPosition(text, "dependencies", "@scope/pkg")!;
    expect(scoped.line).toBe(lines.findIndex((l) => l.includes('"@scope/pkg"')) + 1);
    expect(scoped.column).toBe(5);

    const devLine = lines.findLastIndex((l) => l.includes('"left-pad"')) + 1;
    expect(findDependencyEntryPosition(text, "devDependencies", "left-pad")).toEqual({
      line: devLine,
      column: 5,
    });
    expect(devLine).not.toBe(depLine);
  });

  test("returns null for missing sections/keys or malformed JSON", () => {
    const text = prettyJson({ dependencies: { a: "1.0.0" } });
    expect(findDependencyEntryPosition(text, "devDependencies", "a")).toBeNull();
    expect(findDependencyEntryPosition(text, "dependencies", "b")).toBeNull();
    expect(findDependencyEntryPosition('{"dependencies": {', "dependencies", "a")).toBeNull();
    expect(findDependencyEntryPosition("not json", "dependencies", "a")).toBeNull();
  });
});

describe("collectManifestDiffs", () => {
  test("isolates added, bumped and removed dependencies across all sections", async () => {
    const base = prettyJson({
      name: "demo",
      dependencies: { "left-pad": "1.3.0", removed: "1.0.0" },
      devDependencies: { typescript: "^5.0.0" },
    });
    const current = prettyJson({
      name: "demo",
      dependencies: { "left-pad": "1.3.1", added: "^2.0.0" },
      devDependencies: { typescript: "^5.0.0", vitest: "^1.0.0" },
      optionalDependencies: { fsevents: "^2.0.0" },
      peerDependencies: { react: ">=18" },
    });
    const diffs = await collectManifestDiffs(
      context([file("package.json")], { "package.json": current }, { "package.json": base }),
    );

    expect(diffs).toHaveLength(1);
    const diff = diffs[0]!;
    expect(diff.path).toBe("package.json");
    expect(diff.isNewFile).toBe(false);
    expect(diff.hasChanges).toBe(true);

    const lines = current.split("\n");
    const lineOf = (needle: string): number => lines.findIndex((l) => l.includes(needle)) + 1;

    expect(diff.changes.map((c) => `${c.section}:${c.name}:${c.kind}:${c.spec}`)).toEqual([
      "dependencies:added:added:^2.0.0",
      "dependencies:left-pad:bumped:1.3.1",
      "devDependencies:vitest:added:^1.0.0",
      "optionalDependencies:fsevents:added:^2.0.0",
      "peerDependencies:react:added:>=18",
    ]);
    const bumped = diff.changes.find((c) => c.name === "left-pad")!;
    expect(bumped.previousSpec).toBe("1.3.0");
    expect(bumped.line).toBe(lineOf('"left-pad"'));
    expect(bumped.column).toBe(5);
    expect(bumped.excerpt).toBe('"left-pad": "1.3.1",');

    const added = diff.changes.find((c) => c.name === "added")!;
    expect(added.previousSpec).toBeNull();
    expect(added.line).toBe(lineOf('"added"'));

    expect(diff.removed).toEqual([
      { manifestPath: "package.json", section: "dependencies", name: "removed", previousSpec: "1.0.0" },
    ]);
  });

  test("treats a missing baseline manifest as empty (new/untracked package.json)", async () => {
    const current = prettyJson({ dependencies: { alpha: "1.0.0" } });
    const diffs = await collectManifestDiffs(
      context([file("package.json", { untracked: true, status: "added" })], { "package.json": current }, {}),
    );
    expect(diffs[0]!.isNewFile).toBe(true);
    expect(diffs[0]!.changes).toHaveLength(1);
    expect(diffs[0]!.changes[0]).toMatchObject({
      name: "alpha",
      kind: "added",
      previousSpec: null,
    });
  });

  test("reports no changes for identical dependency sections and ignores non-dependency edits", async () => {
    const base = prettyJson({ name: "demo", version: "1.0.0", dependencies: { a: "1.0.0" } });
    const current = prettyJson({
      name: "renamed",
      version: "2.0.0",
      scripts: { test: "bun test" },
      dependencies: { a: "1.0.0" },
    });
    const diffs = await collectManifestDiffs(
      context([file("package.json")], { "package.json": current }, { "package.json": base }),
    );
    expect(diffs[0]!.changes).toEqual([]);
    expect(diffs[0]!.removed).toEqual([]);
    expect(diffs[0]!.hasChanges).toBe(false);
  });

  test("supports workspace package.json files and skips unrelated or unreadable files", async () => {
    const base = prettyJson({ dependencies: { old: "1.0.0" } });
    const current = prettyJson({ dependencies: { old: "1.0.0", fresh: "2.0.0" } });
    const diffs = await collectManifestDiffs(
      context(
        [
          file("package.json.txt"),
          file("packages/app/package.json"),
          file("packages/broken/package.json"),
          file("packages/deleted/package.json", { status: "deleted" }),
          file("packages/binary/package.json", { binary: true }),
          file("README.md"),
        ],
        {
          "package.json.txt": current,
          "packages/app/package.json": current,
          "packages/broken/package.json": "{ invalid",
          "README.md": current,
        },
        { "packages/app/package.json": base },
      ),
    );
    expect(diffs.map((d) => d.path)).toEqual(["packages/app/package.json"]);
    expect(diffs[0]!.changes[0]).toMatchObject({
      manifestPath: "packages/app/package.json",
      name: "fresh",
      kind: "added",
    });
  });

  test("falls back to an empty base when the baseline manifest is invalid JSON", async () => {
    const current = prettyJson({ dependencies: { a: "1.0.0" } });
    const diffs = await collectManifestDiffs(
      context([file("package.json")], { "package.json": current }, { "package.json": "{ nope" }),
    );
    expect(diffs[0]!.changes).toHaveLength(1);
    expect(diffs[0]!.changes[0]!.kind).toBe("added");
  });

  test("handles sorting deterministically regardless of key order in JSON", async () => {
    const base = prettyJson({ dependencies: { b: "1.0.0", a: "1.0.0" } });
    const current = prettyJson({ dependencies: { z: "1.0.0", a: "2.0.0", b: "1.0.0" } });
    const diffs = await collectManifestDiffs(
      context([file("package.json")], { "package.json": current }, { "package.json": base }),
    );
    expect(diffs[0]!.changes.map((c) => [c.name, c.kind])).toEqual([
      ["a", "bumped"],
      ["z", "added"],
    ]);
  });
});
