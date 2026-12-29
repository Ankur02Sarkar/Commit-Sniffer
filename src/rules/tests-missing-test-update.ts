import picomatch from "picomatch";
import { isJsLikePath } from "../ast/parser.js";
import {
  hasTestUpdate,
  isPairedTestPath,
  isTestFilePath,
  suggestTestPath,
} from "../context/test-files.js";
import { listRepoFiles } from "../git/repo-files.js";
import type { RuleFinding } from "../types.js";
import { fileLevelFinding } from "./file-finding.js";
import type { RuleDefinition } from "./types.js";

const DOCS = `Flags logic changes in critical modules that are not accompanied by a
corresponding test update in the same pre-commit.

Critical modules are:
  • non-test JS/TS/JSX/TSX files matching a scope.sensitiveZones entry with
    requireTests: true
  • any non-test source file that already has a paired test file in the
    repository (paired by stem: foo.ts <-> foo.test.ts, foo.spec.ts,
    __tests__/foo.test.ts, tests/foo.test.ts, ...)

A test update is any touched (non-deleted) file that:
  • pairs with the source file by the heuristic above, or
  • matches one of scope.testPatterns

Note: sensitive modules with requireTests: true can also be reported by
scope/sensitive-zone; use --only/--skip or severity overrides to run just one.`;

export const testsMissingTestUpdateRule: RuleDefinition = {
  id: "tests/missing-test-update",
  category: "Quality",
  defaultSeverity: "warn",
  summary: "Logic modified in critical modules without a corresponding test update",
  docs: DOCS,
  async check(ctx) {
    const { sensitiveZones, testPatterns } = ctx.config.scope;
    const criticalZoneMatchers = sensitiveZones
      .filter((zone) => zone.requireTests)
      .map((zone) => picomatch(zone.pattern, { dot: true }));

    const repoFiles = await listRepoFiles(ctx.cwd);
    const repoTestFiles = repoFiles.filter(
      (filePath) => isJsLikePath(filePath) && isTestFilePath(filePath),
    );

    const existingTestCache = new Map<string, boolean>();
    const hasExistingPairedTest = (sourcePath: string): boolean => {
      const cached = existingTestCache.get(sourcePath);
      if (cached !== undefined) return cached;
      const found = repoTestFiles.some((candidate) =>
        isPairedTestPath(sourcePath, candidate),
      );
      existingTestCache.set(sourcePath, found);
      return found;
    };

    const findings: RuleFinding[] = [];
    for (const file of ctx.files) {
      if (file.binary) continue;
      if (!isJsLikePath(file.path)) continue;
      if (isTestFilePath(file.path, testPatterns)) continue;

      const inCriticalZone = criticalZoneMatchers.some((matches) => matches(file.path));
      const critical = inCriticalZone || hasExistingPairedTest(file.path);
      if (!critical) continue;
      if (hasTestUpdate(file.path, ctx.files, testPatterns)) continue;

      findings.push(
        fileLevelFinding(
          ctx.readFile,
          file,
          `Logic modified in critical module \`${file.path}\` without a corresponding test update`,
          `Add or update a paired test file (e.g. \`${suggestTestPath(file.path)}\`) in this pre-commit, or suppress with a reason if intentional.`,
        ),
      );
    }

    return findings;
  },
};
