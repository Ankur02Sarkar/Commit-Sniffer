import { describe, expect, test } from "bun:test";
import {
  hasTestUpdate,
  isPairedTestPath,
  isTestFilePath,
  matchesAnyPattern,
  suggestTestPath,
} from "../src/context/test-files.js";

describe("test file heuristics", () => {
  test("honors extra testPatterns globs", () => {
    expect(isTestFilePath("e2e/checkout.ts")).toBe(false);
    expect(isTestFilePath("e2e/checkout.ts", ["e2e/**"])).toBe(true);
    expect(isTestFilePath("tests/helper.ts")).toBe(true);
    expect(matchesAnyPattern("e2e/a/b.ts", ["e2e/**"])).toBe(true);
    expect(matchesAnyPattern("e2e/a/b.ts", ["specs/**"])).toBe(false);
    expect(matchesAnyPattern("e2e/a/b.ts", [])).toBe(false);
  });

  test("isPairedTestPath pairs by source stem with conventional test files", () => {
    expect(isPairedTestPath("src/auth/session.ts", "src/auth/session.test.ts")).toBe(true);
    expect(isPairedTestPath("src/auth/session.ts", "src/auth/session.spec.tsx")).toBe(true);
    expect(isPairedTestPath("src/auth/session.ts", "src/auth/__tests__/session.test.ts")).toBe(true);
    expect(isPairedTestPath("src/auth/session.ts", "tests/auth/session.test.ts")).toBe(true);
    expect(isPairedTestPath("src/auth/session.ts", "src/auth/session-test.js")).toBe(true);
    expect(isPairedTestPath("src/auth/session.ts", "src/auth/session.test.tsx")).toBe(true);
    expect(isPairedTestPath("src/foo.d.ts", "src/foo.test.ts")).toBe(true);

    expect(isPairedTestPath("src/auth/session.ts", "src/auth/session.ts")).toBe(false);
    expect(isPairedTestPath("src/auth/session.ts", "src/auth/other.test.ts")).toBe(false);
    expect(isPairedTestPath("src/auth/session.ts", "src/other/session.ts")).toBe(false);
    expect(isPairedTestPath("src/auth/session.ts", "src/other/session.test.md")).toBe(false);
    expect(isPairedTestPath("README.md", "tests/README.test.ts")).toBe(false);
  });

  test("hasTestUpdate considers paired files and configured testPatterns, ignoring deleted files", () => {
    const touched = (path: string, status: "added" | "modified" | "deleted" = "modified") => ({
      path,
      status,
    });

    expect(hasTestUpdate("src/auth/session.ts", [touched("src/auth/session.test.ts")])).toBe(true);
    expect(
      hasTestUpdate("src/auth/session.ts", [touched("src/auth/session.test.ts", "added")]),
    ).toBe(true);
    expect(
      hasTestUpdate("src/auth/session.ts", [touched("src/auth/session.test.ts", "deleted")]),
    ).toBe(false);
    expect(hasTestUpdate("src/auth/session.ts", [touched("src/auth/session.ts")])).toBe(false);
    expect(
      hasTestUpdate("src/auth/session.ts", [touched("src/other/other.test.ts")]),
    ).toBe(false);

    expect(
      hasTestUpdate("src/auth/session.ts", [touched("e2e/auth.ts")], ["e2e/**"]),
    ).toBe(true);
    expect(hasTestUpdate("src/auth/session.ts", [touched("e2e/auth.ts")], [])).toBe(false);
    expect(
      hasTestUpdate("src/auth/session.ts", [touched("tests/anything.ts")], ["tests/**"]),
    ).toBe(true);
    expect(
      hasTestUpdate("src/auth/session.ts", [touched("e2e/auth.ts", "deleted")], ["e2e/**"]),
    ).toBe(false);
  });

  test("suggestTestPath keeps directory and extension", () => {
    expect(suggestTestPath("src/auth/session.ts")).toBe("src/auth/session.test.ts");
    expect(suggestTestPath("foo.ts")).toBe("foo.test.ts");
    expect(suggestTestPath("src/C.tsx")).toBe("src/C.test.tsx");
    expect(suggestTestPath("src/a.mts")).toBe("src/a.test.mts");
    expect(suggestTestPath("src/foo.d.ts")).toBe("src/foo.test.ts");
  });
});
