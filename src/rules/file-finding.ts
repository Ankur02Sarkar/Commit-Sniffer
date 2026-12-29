import { LineIndex } from "../ast/line-index.js";
import type { PreCommitFile, RuleFinding } from "../types.js";

/**
 * Build a file-level finding anchored at 1:1 that spans the whole file, so an
 * inline `commit-sniffer-ignore-next-line <rule-id> -- reason` directive placed
 * anywhere in the file counts as an explicit acknowledgement.
 */
export function fileLevelFinding(
  readFile: (path: string) => string | undefined,
  file: PreCommitFile,
  message: string,
  suggestion?: string,
): RuleFinding {
  const finding: RuleFinding = { file: file.path, line: 1, column: 1, message };
  if (suggestion !== undefined) finding.suggestion = suggestion;

  const text = readFile(file.path);
  if (text !== undefined) {
    const index = new LineIndex(text);
    finding.endLine = index.lineOf(text.length);
    const excerptLine = file.addedRanges[0]?.start ?? 1;
    const excerpt = index.lineText(excerptLine).trim();
    if (excerpt !== "") finding.excerpt = excerpt;
  }
  return finding;
}
