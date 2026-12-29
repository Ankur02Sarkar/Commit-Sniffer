import type { RunReport } from "../types.js";
import type { ReportOptions } from "./types.js";

/** Single-line `file:line:col [severity] rule-id message` output for IDE problem matchers. */
export function formatCompact(report: RunReport, options: ReportOptions): string {
  const visible = options.quiet
    ? report.findings.filter((finding) => finding.severity === "error")
    : report.findings;

  return visible
    .map((finding) => {
      const file = finding.file ?? "repository";
      const line = finding.line ?? 1;
      const column = finding.column ?? 1;
      const message = finding.message.replace(/\s*\n\s*/g, " ").trim();
      return `${file}:${line}:${column} [${finding.severity}] ${finding.ruleId} ${message}`;
    })
    .join("\n");
}
