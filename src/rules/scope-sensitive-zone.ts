import picomatch from "picomatch";
import { hasTestUpdate, isTestFilePath, suggestTestPath } from "../context/test-files.js";
import type { RuleFinding } from "../types.js";
import { fileLevelFinding } from "./file-finding.js";
import type { RuleDefinition } from "./types.js";

const DOCS = `Flags edits to protected paths (scope.sensitiveZones) that lack a required
test update or explicit acknowledgement.

How it works:
  • Every touched file is matched against each configured sensitiveZones
    pattern (glob, e.g. src/auth/** or **/migrations/**).
  • Test files themselves (and files matching scope.testPatterns) are skipped —
    editing a test inside a zone is itself a test update.
  • Zone entries with requireTests: true (default) need a test update in the
    same pre-commit: a paired test file (foo.ts -> foo.test.ts, foo.spec.ts,
    __tests__/foo.test.ts, tests/foo.test.ts, ...) or any file matching
    scope.testPatterns. Without one:
      "Modified sensitive zone [Name] without a matching test update"
  • Zone entries with requireTests: false cannot be cleared by tests; every
    edit emits a warning requiring explicit acknowledgement (an inline
    suppression with a reason, or turning the zone/rule off).

Findings are anchored at 1:1 and span the whole file, so a suppression comment
placed anywhere in the file acknowledges the edit:
  // commit-sniffer-ignore-next-line scope/sensitive-zone -- reviewed by security

Configuration:
  scope.sensitiveZones  [{ name, pattern, requireTests }]
  scope.testPatterns    extra globs that count as matching test updates`;

export const scopeSensitiveZoneRule: RuleDefinition = {
  id: "scope/sensitive-zone",
  category: "Governance",
  defaultSeverity: "warn",
  summary: "Edits to protected paths without a matching test update or explicit acknowledgement",
  docs: DOCS,
  check(ctx) {
    const zones = ctx.config.scope.sensitiveZones;
    if (zones.length === 0 || ctx.files.length === 0) return [];

    const testPatterns = ctx.config.scope.testPatterns;
    const compiled = zones.map((zone) => ({
      zone,
      matches: picomatch(zone.pattern, { dot: true }),
    }));
    const findings: RuleFinding[] = [];

    for (const file of ctx.files) {
      // Editing a test file inside a zone is itself a test update.
      if (isTestFilePath(file.path, testPatterns)) continue;

      for (const { zone, matches } of compiled) {
        if (!matches(file.path)) continue;

        if (zone.requireTests) {
          if (hasTestUpdate(file.path, ctx.files, testPatterns)) continue;
          findings.push(
            fileLevelFinding(
              ctx.readFile,
              file,
              `Modified sensitive zone [${zone.name}] without a matching test update`,
              `Add or update a matching test file (e.g. \`${suggestTestPath(file.path)}\`) in this pre-commit, or suppress with a reason if intentional.`,
            ),
          );
        } else {
          findings.push(
            fileLevelFinding(
              ctx.readFile,
              file,
              `Modified sensitive zone [${zone.name}] without an explicit acknowledgement`,
              "Review this protected change carefully. If intentional, suppress it with `// commit-sniffer-ignore-next-line scope/sensitive-zone -- reason` in the file.",
            ),
          );
        }
      }
    }

    return findings;
  },
};
