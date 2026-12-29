import { isJsLikePath, lineInRanges } from "../ast/parser.js";
import { collectEnvReferences } from "../ast/queries.js";
import { loadEnvGroundTruth, type EnvGroundTruth, type EnvSourceSummary } from "../context/env-sources.js";
import type { RuleFinding } from "../types.js";
import type { RuleDefinition } from "./types.js";

/** Variables provided by the runtime/platform itself and never required in env files. */
export const RUNTIME_BUILTIN_VARS = [
  "NODE_ENV",
  "CI",
  "TZ",
  "PORT",
  "PWD",
  "HOME",
  "BUN_ENV",
] as const;

const DOCS = `Flags references to environment variables that are not declared in any
configured env declaration source (.env.example, compose environment: entries,
wrangler.toml [vars], or a Zod env schema like src/env.ts).

Detects (on lines added by the pre-commit only):
  • process.env.FOO, process.env["FOO"], process.env[\`FOO\`]
  • Bun.env.FOO and import.meta.env.VITE_FOO
  • destructuring: const { FOO, BAR: baz } = process.env

Ignores:
  • built-in runtime vars: NODE_ENV, CI, TZ, PORT, PWD, HOME, BUN_ENV
  • names listed in env.ignoreVars
  • names declared in configured env.sources

Remediation:
  Declare the variable in an env source, fix the typo (the closest declared
  name is suggested when one exists), or add it to env.ignoreVars.
  For a one-off exception, use an inline suppression with a reason:
    // commit-sniffer-ignore-next-line env/undeclared-var -- injected by platform

Configuration:
  env.sources     files to read declarations from
  env.ignoreVars  extra variable names to allow

Example:
  const key = process.env.STRIPE_WEBHOOK_V2_SECRET; // error if undeclared`;

export const envUndeclaredRule: RuleDefinition = {
  id: "env/undeclared-var",
  category: "Runtime Safety",
  defaultSeverity: "error",
  summary: "References to env vars missing from configured env declaration sources",
  docs: DOCS,
  async check(ctx) {
    const groundTruth = await loadEnvGroundTruth(ctx.cwd, ctx.config.env.sources);
    const ignored = new Set<string>([...RUNTIME_BUILTIN_VARS, ...ctx.config.env.ignoreVars]);
    const findings: RuleFinding[] = [];

    for (const file of ctx.files) {
      if (file.binary || file.status === "deleted" || file.addedRanges.length === 0) continue;
      if (!isJsLikePath(file.path)) continue;
      const parsed = ctx.parseFile(file.path);
      if (parsed === undefined) continue;

      for (const reference of collectEnvReferences(parsed.program)) {
        if (ignored.has(reference.name) || groundTruth.declared.has(reference.name)) continue;
        const position = parsed.lineIndex.positionOf(reference.start);
        if (!lineInRanges(position.line, file.addedRanges)) continue;

        const finding: RuleFinding = {
          file: file.path,
          line: position.line,
          column: position.column,
          message: undeclaredMessage(reference.name, groundTruth.sources),
          suggestion: suggestionFor(reference.name, groundTruth),
        };
        const excerpt = parsed.lineIndex.lineText(position.line).trim();
        if (excerpt !== "") finding.excerpt = excerpt;
        findings.push(finding);
      }
    }

    return findings;
  },
};

function undeclaredMessage(name: string, sources: EnvSourceSummary[]): string {
  if (sources.length === 0) {
    return `\`${name}\` is not declared in any configured env source (none found)`;
  }
  const paths = sources.map((source) => source.path).join(", ");
  return `\`${name}\` is not declared in ${paths}`;
}

function suggestionFor(name: string, groundTruth: EnvGroundTruth): string {
  const closest = findClosestName(name, groundTruth.declared);
  if (closest !== null) return `Did you mean \`${closest}\`?`;
  const target = groundTruth.sources[0]?.path ?? groundTruth.configured[0] ?? ".env.example";
  return `Declare \`${name}\` in \`${target}\` or add it to \`env.ignoreVars\`.`;
}

/** Closest declared name within a length-scaled edit distance, or null when nothing is close. */
export function findClosestName(name: string, candidates: Iterable<string>): string | null {
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    const distance = levenshtein(name, candidate);
    if (
      distance < bestDistance ||
      (distance === bestDistance && best !== null && candidate < best)
    ) {
      best = candidate;
      bestDistance = distance;
    }
  }

  if (best === null) return null;
  const limit = Math.max(3, Math.floor(Math.max(name.length, best.length) * 0.4));
  return bestDistance <= limit ? best : null;
}

export function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let previous = Array.from({ length: n + 1 }, (_, index) => index);
  let current = new Array<number>(n + 1).fill(0);

  for (let i = 1; i <= m; i++) {
    current[0] = i;
    for (let j = 1; j <= n; j++) {
      const substitution = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const deletion = (previous[j] as number) + 1;
      const insertion = (current[j - 1] as number) + 1;
      const replace = (previous[j - 1] as number) + substitution;
      current[j] = Math.min(deletion, insertion, replace);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }

  return previous[n] as number;
}
