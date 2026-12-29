import type { DependencyChange } from "../context/manifests.js";
import type { RuleFinding } from "../types.js";

/** Build a finding anchored at a dependency entry in package.json. */
export function findingForDependencyChange(
  change: DependencyChange,
  message: string,
  suggestion?: string,
): RuleFinding {
  const finding: RuleFinding = { file: change.manifestPath, message };
  if (change.line !== undefined) finding.line = change.line;
  if (change.column !== undefined) finding.column = change.column;
  if (change.excerpt !== undefined) finding.excerpt = change.excerpt;
  if (suggestion !== undefined) finding.suggestion = suggestion;
  return finding;
}
